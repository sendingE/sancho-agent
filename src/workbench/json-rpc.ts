import { randomUUID } from "node:crypto";
import type { ExternalAgentConnectOptions } from "./external-agent.js";
import { openJsonLines } from "./json-lines.js";

export const IGNORE_RPC_RESPONSE = Symbol("RPC request was already resolved by the agent");

export class RemoteRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "RemoteRpcError";
  }
}

export interface JsonRpcPeer {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

interface JsonRpcHandlers {
  notification(method: string, params: unknown): void;
  request(method: string, params: unknown, id: string | number): Promise<unknown>;
  disconnect(error: Error): void;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

export function openJsonRpc(options: ExternalAgentConnectOptions, args: readonly string[], handlers: JsonRpcHandlers): JsonRpcPeer {
  const pending = new Map<string, Pending>();
  let disconnected: Error | undefined;
  const take = (id: string) => {
    const entry = pending.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    pending.delete(id);
    return entry;
  };
  const reply = (value: unknown) => { void lines.write(value).catch(() => {}); };
  const lines = openJsonLines(options.executable, args, {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    onClose(error) {
      disconnected = error;
      for (const id of pending.keys()) take(id)?.reject(error);
      handlers.disconnect(error);
    },
    onMessage(value) {
      const message = properties(value);
      if (!message || (message.jsonrpc !== undefined && message.jsonrpc !== "2.0")) return;
      const id = message.id;
      if (typeof message.method === "string") {
        if (typeof id !== "string" && typeof id !== "number") {
          handlers.notification(message.method, message.params);
          return;
        }
        // Register the request synchronously. A following line can cancel it
        // before this handler's eventual reply, even within the same chunk.
        void handlers.request(message.method, message.params, id).then(
          result => {
            if (result !== IGNORE_RPC_RESPONSE) reply({ jsonrpc: "2.0", id, result: result ?? null });
          },
          error => reply({ jsonrpc: "2.0", id, error: error instanceof RemoteRpcError
            ? { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }
            : { code: -32603, message: "Workbench could not complete the request." } }),
        );
        return;
      }
      if (typeof id !== "string") return;
      const entry = take(id);
      if (!entry) return;
      const error = properties(message.error);
      if (error) entry.reject(new RemoteRpcError(typeof error.code === "number" ? error.code : -32603,
        typeof error.message === "string" ? error.message : "The agent rejected the request.", error.data));
      else if ("result" in message) entry.resolve(message.result);
      else entry.reject(new Error("The agent response did not include a result."));
    },
  });
  return {
    request(method, params, timeoutMs = 30_000) {
      if (disconnected) return Promise.reject(disconnected);
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = timeoutMs > 0
          ? setTimeout(() => take(id)?.reject(new Error(`The agent did not reply to ${method}.`)), timeoutMs)
          : undefined;
        pending.set(id, { resolve, reject, ...(timer ? { timer } : {}) });
        void lines.write({ jsonrpc: "2.0", id, method, params }).catch(error => take(id)?.reject(error));
      });
    },
    notify(method, params) { return lines.write({ jsonrpc: "2.0", method, params }); },
    close: lines.close,
  };
}

function properties(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
