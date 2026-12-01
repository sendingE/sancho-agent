import type { ChildProcess } from "node:child_process";

type StopSignal = "SIGINT" | "SIGTERM";

/** A cooperative stop completed. Callers still run their normal finally cleanup. */
export class CliInterruptedError extends Error {
  readonly exitCode: number;
  constructor(readonly signal: StopSignal, cause?: unknown) {
    super(`Stopped after ${signal}.`, cause === undefined ? undefined : { cause });
    this.name = "CliInterruptedError";
    this.exitCode = signal === "SIGINT" ? 130 : 143;
  }
}

/** Install only for the lifetime of one foreground CLI operation. No forced exit. */
export function listenForCliSignals(onInterrupt: (reason: Error) => void) {
  const controller = new AbortController();
  let received: StopSignal | undefined;
  const interrupt = (signal: StopSignal) => {
    if (received) return;
    received = signal;
    const reason = new Error(`Stop requested by ${signal}.`);
    reason.name = "AbortError";
    controller.abort(reason);
    onInterrupt(reason);
  };
  const onInt = () => interrupt("SIGINT");
  const onTerm = () => interrupt("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return {
    signal: controller.signal,
    get receivedSignal() { return received; },
    interrupt,
    dispose() {
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
    },
  };
}

/** The proxy-enabled CLI is our own child, so forward signals only to that PID. */
export function waitForCliChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const onInt = () => { child.kill("SIGINT"); };
    const onTerm = () => { child.kill("SIGTERM"); };
    const cleanup = () => {
      process.removeListener("SIGINT", onInt);
      process.removeListener("SIGTERM", onTerm);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1));
    };
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    child.once("error", onError);
    child.once("close", onClose);
  });
}
