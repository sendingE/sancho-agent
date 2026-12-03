import type { JsonRpcNotification } from "../runtime-host/protocol.js";

export const workbenchRequestTimeoutMs = 30_000;

/** The desktop host's local boundary. Individual backends own their transport. */
export interface WorkbenchBackend {
  onNotification: ((message: JsonRpcNotification) => void) | undefined;
  /** The identity of the live runtime; used to reconnect a view to that same runtime. */
  recoveryIdentity(): object | undefined;
  start(defaultWorkspace: string): Promise<void>;
  request(method: string, params?: unknown): Promise<unknown>;
  stop(): Promise<void>;
}
