import { safeDiagnostic, safeDiagnosticData } from "../security/log-redaction.js";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcIncoming = JsonRpcRequest | JsonRpcNotification;
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export function parseJsonRpcLine(line: string): JsonRpcIncoming {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new JsonRpcError(-32700, "Parse error");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new JsonRpcError(-32600, "Invalid Request");
  }
  const message = value as Record<string, unknown>;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method.trim()) {
    throw new JsonRpcError(-32600, "Invalid Request");
  }
  if (
    "id" in message &&
    message.id !== null &&
    typeof message.id !== "string" &&
    typeof message.id !== "number"
  ) {
    throw new JsonRpcError(-32600, "Invalid Request");
  }
  return {
    jsonrpc: "2.0",
    ...(Object.hasOwn(message, "id") ? { id: message.id as JsonRpcId } : {}),
    method: message.method,
    ...(Object.hasOwn(message, "params") ? { params: message.params } : {}),
  } as JsonRpcIncoming;
}

export function successResponse(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

export function errorResponse(id: JsonRpcId, error: unknown): JsonRpcFailure {
  const rpcError = error instanceof JsonRpcError ? error : new JsonRpcError(-32603, formatError(error));
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: rpcError.code,
      message: safeDiagnostic(rpcError.message),
      ...(rpcError.data === undefined ? {} : { data: safeDiagnosticData(rpcError.data) }),
    },
  };
}

export function notification(method: string, params?: unknown): JsonRpcNotification {
  return {
    jsonrpc: "2.0",
    method,
    ...(params === undefined ? {} : { params }),
  };
}

export function serializeJsonRpc(message: JsonRpcIncoming | JsonRpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}
