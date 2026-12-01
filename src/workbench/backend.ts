import type { JsonRpcNotification } from "../runtime-host/protocol.js";

export const workbenchRequestTimeoutMs = 30_000;

/** The desktop host's local boundary. Individual backends own their transport. */
export interface WorkbenchBackend {
  onNotification: ((message: JsonRpcNotification) => void) | undefined;
  start(defaultWorkspace: string): Promise<void>;
  request(method: string, params?: unknown): Promise<unknown>;
  stop(): Promise<void>;
}
