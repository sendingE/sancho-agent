import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { redact } from "../credentials/store.js";
import { redactLogText, safeDiagnostic } from "../security/log-redaction.js";
import { isForbiddenMcpEnvKey, type McpScope } from "./config-store.js";

const SAFE_HOST_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "SYSTEMROOT",
] as const;

const MAX_STDERR_LINES = 40;
const MAX_STDERR_LINE_BYTES = 4096;
const MAX_JSON_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface McpTransport {
  readonly kind: "stdio" | "streamable-http" | "sse";
  request(method: string, params?: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  diagnostics(): string[];
  close(): Promise<void>;
}

export interface StdioTransportOptions {
  command: string;
  args: string[];
  env?: Record<string, string>;
  scope?: McpScope;
  cwd?: string;
  redactSecrets?: () => Promise<string[]> | string[];
  onNotification?: (method: string, params: unknown) => void;
  onClose?: (reason: string) => void;
}

export function buildSanitizedMcpEnv(
  explicitEnv: Record<string, string> = {},
  hostEnv: NodeJS.ProcessEnv = process.env,
  scope: McpScope = "global",
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of SAFE_HOST_ENV_KEYS) {
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0) clean[key] = val;
  }
  for (const [key, val] of Object.entries(explicitEnv)) {
    if (!isForbiddenMcpEnvKey(key, scope)) {
      clean[key] = val;
    }
  }
  return clean;
}

export class McpStdioTransport implements McpTransport {
  readonly kind = "stdio" as const;
  private child: ChildProcessWithoutNullStreams | undefined;
  private detachStreams: (() => void) | undefined;
  private removeExitHook: (() => void) | undefined;
  private readonly pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      cleanupAbort?: () => void;
    }
  >();
  private readonly stderrBuffer: string[] = [];
  private closed = false;

  constructor(private readonly options: StdioTransportOptions) {}

  async start(): Promise<void> {
    if (this.child || this.closed) return;
    const env = buildSanitizedMcpEnv(this.options.env, process.env, this.options.scope ?? "global");
    const child = spawn(this.options.command, this.options.args, {
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    child.stdin.on("error", () => {});

    const onParentExit = () => {
      killProcessGroup(child, "SIGKILL");
    };
    process.once("exit", onParentExit);
    this.removeExitHook = () => {
      process.removeListener("exit", onParentExit);
      this.removeExitHook = undefined;
    };

    const detachStdout = attachBoundedLineReader(
      child.stdout,
      MAX_JSON_LINE_BYTES,
      (line) => {
        void this.handleStdoutLine(line);
      },
      () => {
        void this.recordDiagnostic("Dropped oversized stdout JSON-RPC frame exceeding 16 MiB.");
      },
    );

    const detachStderr = attachBoundedLineReader(
      child.stderr,
      MAX_STDERR_LINE_BYTES,
      (line) => {
        void this.recordDiagnostic(line);
      },
      (prefix) => {
        void this.recordDiagnostic(`${prefix}… [truncated stderr line > 4 KiB]`);
      },
    );

    this.detachStreams = () => {
      detachStdout();
      detachStderr();
    };

    await new Promise<void>((resolveStart, rejectStart) => {
      const onSpawn = () => {
        child.removeListener("error", onError);
        child.on("error", (err) => this.failAll(err));
        child.once("exit", (code, sig) => {
          this.removeExitHook?.();
          const reason = `MCP stdio process exited (${sig ?? code ?? "unknown"})`;
          this.failAll(new Error(reason));
          this.options.onClose?.(reason);
        });
        resolveStart();
      };
      const onError = (err: Error) => {
        child.removeListener("spawn", onSpawn);
        this.removeExitHook?.();
        this.detachStreams?.();
        this.closed = true;
        this.child = undefined;
        rejectStart(new Error(`Failed to spawn MCP command "${this.options.command}": ${safeDiagnostic(err)}`));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
  }

  diagnostics(): string[] {
    return [...this.stderrBuffer];
  }

  async notify(method: string, params: unknown = {}): Promise<void> {
    const child = this.child;
    if (!child?.stdin.writable || this.closed) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    await new Promise<void>((resolveWrite) => {
      child.stdin.write(`${payload}\n`, () => resolveWrite());
    });
  }

  async request(
    method: string,
    params: unknown = {},
    signal?: AbortSignal,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    throwIfAborted(signal);
    if (!this.child) await this.start();
    const child = this.child;
    if (!child?.stdin.writable || this.closed) {
      throw new Error("MCP stdio process is not running.");
    }
    const id = randomUUID();

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        void this.notify("notifications/cancelled", { requestId: id, reason: "Cancelled by client" });
        rejectReq(abortError(signal?.reason));
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        entry.cleanupAbort?.();
        this.pending.delete(id);
        void this.notify("notifications/cancelled", { requestId: id, reason: "Request timed out" });
        rejectReq(new Error(`MCP request timed out (${method})`));
      }, timeoutMs);

      const cleanupAbort = signal ? () => signal.removeEventListener("abort", onAbort) : undefined;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer, ...(cleanupAbort ? { cleanupAbort } : {}) });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.pending.delete(id);
        rejectReq(err);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    this.detachStreams?.();
    this.detachStreams = undefined;
    this.failAll(new Error("MCP stdio transport closed."));
    if (!child) {
      this.removeExitHook?.();
      return;
    }

    try {
      child.stdin.end();
    } catch {
      // Ignore broken pipe on shutdown.
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      this.removeExitHook?.();
      return;
    }

    await new Promise<void>((done) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        this.removeExitHook?.();
        done();
      };
      const killTimer = setTimeout(() => {
        killProcessGroup(child, "SIGKILL");
      }, 1200);
      const giveUpTimer = setTimeout(finish, 2200);
      killTimer.unref();
      giveUpTimer.unref();
      child.once("exit", finish);
      killProcessGroup(child, "SIGTERM");
    });
  }

  private async recordDiagnostic(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    const secrets = (await this.options.redactSecrets?.()) ?? [];
    const redacted = redactLogText(redact(trimmed.slice(0, 1000), secrets));
    this.stderrBuffer.push(redacted);
    if (this.stderrBuffer.length > MAX_STDERR_LINES) this.stderrBuffer.shift();
  }

  private async handleStdoutLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      await this.recordDiagnostic(`Ignored non-JSON stdout: ${line.slice(0, 200)}`);
      return;
    }
    if (!parsed || typeof parsed !== "object") return;

    // Server-to-client request (has both method and id): deny sampling/untrusted callbacks cleanly.
    if (typeof parsed.method === "string" && "id" in parsed && parsed.id !== undefined) {
      const child = this.child;
      if (child?.stdin.writable && !this.closed) {
        const reply = JSON.stringify({
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32601, message: `Sancho MCP client does not expose ${parsed.method}.` },
        });
        child.stdin.write(`${reply}\n`);
      }
      return;
    }

    // Server notification
    if (typeof parsed.method === "string" && !("id" in parsed)) {
      this.options.onNotification?.(parsed.method, parsed.params);
      return;
    }

    // Response to client request
    if (typeof parsed.id === "string") {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      this.pending.delete(parsed.id);
      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as { message?: unknown; code?: unknown };
        entry.reject(
          new Error(`MCP error (${String(errObj.code ?? "rpc")}): ${safeDiagnostic(String(errObj.message ?? "Unknown MCP error"))}`),
        );
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(error);
    }
    this.pending.clear();
  }
}

/**
 * Streaming line reader with a strict per-line byte ceiling prior to UTF-8 string
 * construction, preventing OOM when a child process streams gigabytes without '\n'.
 */
function attachBoundedLineReader(
  stream: Readable,
  maxBytes: number,
  onLine: (line: string) => void,
  onOverflow: (prefixText: string) => void,
): () => void {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let discarding = false;

  const emitBuffered = () => {
    const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
    chunks = [];
    bufferedBytes = 0;
    const text = combined.toString("utf8").replace(/\r$/, "");
    onLine(text);
  };

  const onData = (raw: Buffer | string) => {
    let buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a); // '\n'
      if (discarding) {
        if (nl < 0) return;
        discarding = false;
        buf = buf.subarray(nl + 1);
        continue;
      }
      if (nl >= 0) {
        const slice = buf.subarray(0, nl);
        if (bufferedBytes + slice.length > maxBytes) {
          const prefix = Buffer.concat(chunks, bufferedBytes).subarray(0, 200).toString("utf8");
          chunks = [];
          bufferedBytes = 0;
          onOverflow(prefix);
        } else {
          if (slice.length > 0) {
            chunks.push(slice);
            bufferedBytes += slice.length;
          }
          emitBuffered();
        }
        buf = buf.subarray(nl + 1);
      } else {
        if (bufferedBytes + buf.length > maxBytes) {
          const prefix = Buffer.concat(chunks, bufferedBytes).subarray(0, 200).toString("utf8");
          chunks = [];
          bufferedBytes = 0;
          discarding = true;
          onOverflow(prefix);
          return;
        }
        chunks.push(buf);
        bufferedBytes += buf.length;
        return;
      }
    }
  };

  stream.on("data", onData);
  return () => {
    stream.removeListener("data", onData);
    chunks = [];
    bufferedBytes = 0;
  };
}

function killProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortError(signal.reason);
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(reason === undefined ? "MCP request aborted." : String(reason));
  err.name = "AbortError";
  return err;
}
