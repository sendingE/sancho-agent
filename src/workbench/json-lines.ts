import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface JsonLines {
  write(value: unknown): Promise<void>;
  close(): Promise<void>;
}

interface JsonLinesOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onMessage(value: unknown): void;
  onClose(error: Error): void;
}

// Bounds an unterminated frame while leaving space for embedded images.
const maxFrameLength = 32 * 1024 * 1024;

export function openJsonLines(executable: string, args: readonly string[], options: JsonLinesOptions): JsonLines {
  options.signal.throwIfAborted();
  const child = spawn(executable, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  let exited = false;
  let markExited: () => void;
  const exit = new Promise<void>(resolve => { markExited = resolve; });
  const finish = (error: Error) => {
    if (failure) return;
    failure = error;
    options.onClose(error);
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = new Promise<void>(resolve => {
      if (exited) { resolve(); return; }
      const terminate = setTimeout(() => child.kill("SIGTERM"), 350);
      const force = setTimeout(() => child.kill("SIGKILL"), 1_500);
      const deadline = setTimeout(resolve, 2_000);
      void exit.then(() => {
        clearTimeout(terminate);
        clearTimeout(force);
        clearTimeout(deadline);
        resolve();
      });
      child.stdin.end();
    });
    finish(new Error("The agent connection was closed."));
    return closing;
  };
  const processExited = () => {
    exited = true;
    markExited();
    options.signal.removeEventListener("abort", abort);
  };
  const abort = () => { void close(); };
  options.signal.addEventListener("abort", abort, { once: true });
  child.once("error", (error: NodeJS.ErrnoException) => {
    finish(new Error(error.code === "ENOENT"
      ? `Could not find ${executable}. Install the agent or configure its executable path in Workbench.`
      : `Could not run ${executable}: ${error.code ?? "process error"}.`));
    processExited();
  });
  child.once("exit", (code, signal) => {
    // stdout can still deliver buffered replies before close.
    processExited();
    if (signal || code !== 0) finish(new Error(`The agent process exited (${signal ?? code}).`));
  });
  child.once("close", (code, signal) => {
    if (!exited) processExited();
    finish(new Error(`The agent connection ended (${signal ?? code ?? "unknown"}).`));
  });
  child.stdin.on("error", () => { finish(new Error("The agent stopped accepting messages.")); void close(); });
  child.stdout.on("error", () => { finish(new Error("The agent output stream failed.")); void close(); });
  // Agents may write diagnostics containing credentials or private prompts.
  child.stderr.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    pending += decoder.write(chunk);
    let offset = 0;
    try {
      let end: number;
      while ((end = pending.indexOf("\n", offset)) !== -1) {
        if (end - offset > maxFrameLength) throw new Error("frame too large");
        const line = pending.slice(offset, end).trim();
        offset = end + 1;
        if (line) options.onMessage(JSON.parse(line));
        if (failure) return;
      }
      pending = pending.slice(offset);
      if (pending.length > maxFrameLength) throw new Error("frame too large");
    } catch {
      finish(new Error("The agent emitted an invalid or oversized protocol message."));
      void close();
    }
  });
  return {
    write(value) {
      if (failure) return Promise.reject(failure);
      return new Promise<void>((resolve, reject) => {
        child.stdin.write(`${JSON.stringify(value)}\n`, error => {
          if (error) reject(new Error("Could not write to the agent."));
          else resolve();
        });
      });
    },
    close,
  };
}
