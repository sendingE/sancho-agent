import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { JsonRpcFailure, JsonRpcNotification, JsonRpcResponse } from "../runtime-host/protocol.js";
import { forwardDiagnosticLines } from "../security/diagnostic-stream.js";
import { safeDiagnostic } from "../security/log-redaction.js";
import { workbenchRequestTimeoutMs, type WorkbenchBackend } from "./backend.js";

export class SanchoBackend implements WorkbenchBackend {
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: ReadlineInterface | undefined;
  private disconnectReported = false;
  onNotification: ((message: JsonRpcNotification) => void) | undefined;

  constructor(private readonly hostPath: string) {}

  recoveryIdentity(): object | undefined {
    const child = this.child;
    return child && !this.disconnectReported && child.exitCode === null && child.signalCode === null
      && !child.killed && child.stdin.writable ? child : undefined;
  }

  async start(defaultWorkspace: string): Promise<void> {
    if (this.child) return;
    this.disconnectReported = false;
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
    };
    const child = spawn(process.execPath, [this.hostPath, "--desktop-workbench", `--default-workspace=${defaultWorkspace}`], {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    this.lines.on("line", (line) => this.handleLine(line));
    forwardDiagnosticLines(child.stderr, (line) => process.stderr.write(`[runtime] ${line}\n`));
    child.once("error", (error) => this.failAll(error));
    child.once("exit", (code, signal) => {
      this.child = undefined;
      this.lines?.close();
      this.lines = undefined;
      this.failAll(new Error(`Sancho Runtime Host exited (${signal ?? code ?? "unknown"}).`));
    });
  }

  request(method: string, params: unknown = {}): Promise<unknown> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error("Sancho Runtime Host is not running."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Runtime request timed out: ${method}`));
      }, method === "models/list" || method === "connection/check" || method === "mcp/test" || method === "mcp/list" ? 60_000 : workbenchRequestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      });
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await this.request("shutdown");
    } catch {
      child.kill("SIGTERM");
    }
  }

  private handleLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      process.stderr.write(`[runtime] Ignored non-JSON output: ${safeDiagnostic(line)}\n`);
      return;
    }
    if (!value || typeof value !== "object") return;
    const message = value as Partial<JsonRpcResponse & JsonRpcNotification>;
    if (typeof message.method === "string" && !("id" in message)) {
      this.onNotification?.(message as JsonRpcNotification);
      return;
    }
    if (typeof message.id !== "string") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if ("error" in message && message.error) pending.reject(rpcError(message as JsonRpcFailure));
    else pending.resolve((message as { result?: unknown }).result);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (!this.disconnectReported) {
      this.disconnectReported = true;
      this.onNotification?.({ jsonrpc: "2.0", method: "runtime/disconnected", params: { message: error.message } });
    }
  }
}

function rpcError(response: JsonRpcFailure): Error {
  const error = new Error(response.error.message);
  error.name = "RuntimeError";
  return error;
}
