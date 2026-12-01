#!/usr/bin/env node

import { createInterface } from "node:readline";
import { safeDiagnostic } from "../security/log-redaction.js";
import { RuntimeHost } from "./host.js";
import { TeamPaneBridge, teamPaneResultMethod } from "./team-pane-bridge.js";
import {
  JsonRpcError,
  type JsonRpcId,
  errorResponse,
  notification,
  parseJsonRpcLine,
  serializeJsonRpc,
  successResponse,
} from "./protocol.js";

const defaultWorkspace = process.argv
  .find((argument) => argument.startsWith("--default-workspace="))
  ?.slice("--default-workspace=".length);

let exiting = false;
const write = (
  value: ReturnType<typeof notification> | ReturnType<typeof successResponse> | ReturnType<typeof errorResponse>,
) => {
  process.stdout.write(serializeJsonRpc(value));
};

const emit = (method: string, params?: unknown) => write(notification(method, params));
const teamPaneBridge = process.argv.includes("--desktop-workbench") ? new TeamPaneBridge(emit) : undefined;
const host = new RuntimeHost({
  emit,
  ...(teamPaneBridge ? { attachTeamPane: teamPaneBridge.attach } : {}),
  ...(defaultWorkspace ? { defaultWorkspace } : {}),
});

const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });

input.on("line", (line) => {
  if (!line.trim()) return;
  void handleLine(line);
});

input.on("close", () => {
  if (exiting) return;
  exiting = true;
  void host.shutdown().finally(() => process.exit(0));
});

process.on("SIGTERM", () => void close(0));
process.on("SIGINT", () => void close(0));

async function handleLine(line: string): Promise<void> {
  let id: JsonRpcId = null;
  let expectsResponse = false;
  try {
    const message = parseJsonRpcLine(line);
    if ("id" in message) {
      id = message.id;
      expectsResponse = true;
    }
    const result = teamPaneBridge && message.method === teamPaneResultMethod
      ? teamPaneBridge.accept(message.params) : await host.request(message.method, message.params);
    if ("id" in message) write(successResponse(message.id, result));
    if (message.method === "shutdown") setTimeout(() => void close(0), 0);
  } catch (error) {
    if (error instanceof JsonRpcError || expectsResponse) write(errorResponse(id, error));
    else process.stderr.write(`sancho-runtime-host: ${formatError(error)}\n`);
  }
}

async function close(code: number): Promise<void> {
  if (exiting) return;
  exiting = true;
  input.close();
  await host.shutdown().catch(() => undefined);
  process.exit(code);
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}
