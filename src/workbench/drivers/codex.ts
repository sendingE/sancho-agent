import { randomUUID } from "node:crypto";
import { SANCHO_VERSION } from "../../version.js";
import type {
  ExternalAgentConnectOptions,
  ExternalAgentDriver,
  ExternalAgentEvent,
  ExternalAgentInput,
  ExternalAgentSession,
} from "../external-agent.js";
import { ExternalAgentError } from "../external-agent.js";
import { IGNORE_RPC_RESPONSE, openJsonRpc, RemoteRpcError } from "../json-rpc.js";

type ApprovalOption = Extract<ExternalAgentEvent, { kind: "approval" }>["options"][number];
type Outcome = Awaited<ReturnType<ExternalAgentSession["send"]>>;
type RpcId = string | number;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface ActiveTurn {
  id?: string;
  identity: Deferred<string | undefined>;
  completion: Deferred<Outcome>;
  queued: { method: string; params: Record<string, unknown> }[];
  filePaths: Map<string, string[]>;
  streamedText: Set<string>;
  resolvedRequests: Set<RpcId>;
  interrupt?: Promise<void>;
  lastError?: string;
}

const approvalChoices = new Map<string, ApprovalOption>([
  ["accept", { id: "accept", label: "Allow once", kind: "allow_once" }],
  ["acceptForSession", { id: "acceptForSession", label: "Allow for this session", kind: "allow_always" }],
  ["decline", { id: "decline", label: "Deny", kind: "reject_once" }],
  ["cancel", { id: "cancel", label: "Deny and interrupt", kind: "reject_once" }],
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function encodeInput(input: ExternalAgentInput) {
  return [
    ...(input.text ? [{ type: "text", text: input.text, textElements: [] }] : []),
    ...input.images.map(({ mimeType, data }) => ({ type: "image", url: `data:${mimeType};base64,${data}` })),
  ];
}

function itemEvent(item: Record<string, unknown>, completed: boolean): Extract<ExternalAgentEvent, { kind: "tool" }> | undefined {
  const id = string(item.id);
  if (!id) return;

  let title: string;
  let detail: string | undefined;
  switch (item.type) {
    case "commandExecution":
      title = string(item.command) ?? "Run command";
      detail = string(item.aggregatedOutput) ?? string(item.cwd);
      break;
    case "fileChange":
      title = "Change files";
      detail = filePaths(item).join("\n");
      break;
    case "mcpToolCall":
      title = [string(item.server), string(item.tool)].filter(Boolean).join(" / ") || "MCP tool call";
      detail = string(record(item.error).message);
      break;
    case "dynamicToolCall":
      title = string(item.tool) ?? "Tool call";
      break;
    case "collabAgentToolCall":
      title = string(item.tool) ?? "Subagent tool call";
      break;
    case "webSearch":
      title = "Search the web";
      detail = string(item.query);
      break;
    case "imageView":
      title = "View image";
      detail = string(item.path);
      break;
    case "imageGeneration":
      title = "Generate image";
      break;
    default:
      return;
  }

  const failed = item.status === "failed" || item.status === "declined" || item.status === "cancelled" || item.success === false;
  const status = failed ? "failed" : completed ? "completed" : "running";
  return { kind: "tool", id, title, status, ...(detail ? { detail } : {}) };
}

function filePaths(item: Record<string, unknown>): string[] {
  if (!Array.isArray(item.changes)) return [];
  return item.changes.flatMap(change => string(record(change).path) ?? []);
}

function approvalOptions(method: string, params: Record<string, unknown>): ApprovalOption[] {
  const legacyChoices = method === "item/fileChange/requestApproval"
    ? ["accept", "acceptForSession", "decline", "cancel"]
    : params.kind === "humanCommand"
      ? ["accept", "decline", "cancel"]
      : params.networkApprovalContext ? ["accept", "acceptForSession", "cancel"] : ["accept", "cancel"];
  const offered = Array.isArray(params.availableDecisions) ? params.availableDecisions : legacyChoices;
  return offered.flatMap(decision => typeof decision === "string" ? approvalChoices.get(decision) ?? [] : []);
}

export const codexDriver: ExternalAgentDriver = { connect };

async function connect(options: ExternalAgentConnectOptions): Promise<ExternalAgentSession> {
  const approvalConnectionId = randomUUID();
  let remoteSessionId: string | undefined;
  let active: ActiveTurn | undefined;
  let closing = false;
  let disconnected: Error | undefined;
  const pendingApprovals = new Map<RpcId, {
    id: string;
    options: readonly ApprovalOption[];
    resolve(decision: string | typeof IGNORE_RPC_RESPONSE): void;
  }>();

  const rpc = openJsonRpc(options, ["app-server", "--listen", "stdio://"], {
    notification,
    request: serverRequest,
    disconnect(error) {
      disconnected = error;
      if (active) failTurn(active, error);
      if (!closing && remoteSessionId) options.emit({ kind: "disconnect", message: error.message });
    },
  });

  try {
    await rpc.request("initialize", {
      clientInfo: { name: "sancho_agent_workbench", title: "Sancho Agent Workbench", version: SANCHO_VERSION },
    });
    await rpc.notify("initialized");
    const result = options.remoteSessionId
      ? await rpc.request("thread/resume", { threadId: options.remoteSessionId, cwd: options.cwd, excludeTurns: true })
      : await rpc.request("thread/start", { cwd: options.cwd });
    const thread = record(record(result).thread);
    remoteSessionId = string(thread.id);
    if (!remoteSessionId || (options.remoteSessionId && remoteSessionId !== options.remoteSessionId)) {
      throw new Error("Codex returned an unexpected thread ID");
    }
    if (disconnected) throw disconnected;
  } catch (error) {
    closing = true;
    await rpc.close().catch(() => undefined);
    throw error;
  }

  return {
    remoteSessionId,
    capabilities: { image: true, steer: true, approvals: true },
    async send(input) {
      if (disconnected || closing) throw new ExternalAgentError("Codex connection is closed", "not_started");
      if (active) throw new ExternalAgentError("Codex already has an active turn", "not_started");
      if (!input.text.trim() && !input.images.length) {
        throw new ExternalAgentError("A Codex prompt needs text or an image", "not_started");
      }
      const turn: ActiveTurn = {
        identity: deferred(), completion: deferred(),
        queued: [], filePaths: new Map(), streamedText: new Set(), resolvedRequests: new Set(),
      };
      active = turn;
      // Starting the RPC and receiving the final notification can fail independently.
      void turn.completion.promise.catch(() => undefined);
      try {
        const reply = await rpc.request("turn/start", { threadId: remoteSessionId, input: encodeInput(input) });
        const started = record(record(reply).turn);
        const id = string(started.id);
        if (!id) throw new Error("Codex did not return a turn ID");
        if (active === turn) {
          turn.id = id;
          turn.identity.resolve(id);
          for (const event of turn.queued) turnNotification(turn, event.method, event.params);
          turn.queued.length = 0;
          if (active === turn && started.status !== "inProgress") finishTurn(turn, started);
        }
        return await turn.completion.promise;
      } catch (error) {
        if (active !== turn) throw error;
        clearTurn(turn);
        if (error instanceof RemoteRpcError && [-32600, -32601, -32602].includes(error.code)) {
          throw new ExternalAgentError(error.message, "not_started");
        }
        // The runtime may have accepted the prompt before the reply was lost.
        closing = true;
        await rpc.close().catch(() => undefined);
        throw error;
      }
    },
    async steer(input) {
      const turn = active;
      const expectedTurnId = await turn?.identity.promise;
      if (!expectedTurnId || active !== turn) throw new Error("Codex has no active turn to steer");
      await rpc.request("turn/steer", { threadId: remoteSessionId, expectedTurnId, input: encodeInput(input) });
    },
    async cancel() {
      const turn = active;
      if (!turn) return;
      const turnId = await turn.identity.promise;
      if (!turnId || active !== turn) return;
      turn.interrupt ??= rpc.request("turn/interrupt", { threadId: remoteSessionId, turnId })
        .then(() => undefined)
        .catch(error => {
          delete turn.interrupt;
          if (active === turn) throw error;
        });
      await turn.interrupt;
    },
    async respondApproval(id, optionId) {
      for (const [requestId, approval] of pendingApprovals) {
        if (approval.id !== id) continue;
        if (!approval.options.some(option => option.id === optionId)) {
          throw new Error("Codex did not offer this approval choice");
        }
        pendingApprovals.delete(requestId);
        approval.resolve(optionId);
        options.emit({ kind: "approval_resolved", id });
        return;
      }
      throw new Error("Codex approval is no longer pending");
    },
    async close() {
      closing = true;
      if (active) failTurn(active, new Error("Codex connection is closed"));
      await rpc.close();
    },
  };

  function clearTurn(turn: ActiveTurn): void {
    active = undefined;
    turn.identity.resolve(undefined);
    for (const id of pendingApprovals.keys()) resolveApproval(id);
  }

  function failTurn(turn: ActiveTurn, error: Error): void {
    clearTurn(turn);
    turn.completion.reject(error);
  }

  function finishTurn(turn: ActiveTurn, nativeTurn: Record<string, unknown>): void {
    const status = nativeTurn.status;
    if (status === "completed" || status === "interrupted") {
      clearTurn(turn);
      turn.completion.resolve(status === "completed" ? "completed" : "cancelled");
    } else {
      failTurn(turn, new Error(string(record(nativeTurn.error).message) ?? turn.lastError ?? "Codex turn failed"));
    }
  }

  function notification(method: string, raw: unknown): void {
    const params = record(raw);
    const turn = active;
    if (!turn || !remoteSessionId || params.threadId !== remoteSessionId) return;
    if (method === "serverRequest/resolved") {
      const id = params.requestId;
      if (typeof id === "string" || typeof id === "number") {
        turn.resolvedRequests.add(id);
        resolveApproval(id);
      }
      return;
    }
    if (turn.id) turnNotification(turn, method, params);
    else if (params.turnId || method === "turn/completed") turn.queued.push({ method, params });
  }

  function turnNotification(turn: ActiveTurn, method: string, params: Record<string, unknown>): void {
    if (active !== turn) return;
    if (method === "turn/completed") {
      const nativeTurn = record(params.turn);
      if (nativeTurn.id === turn.id) finishTurn(turn, nativeTurn);
      return;
    }
    if (params.turnId !== turn.id) return;
    switch (method) {
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta": {
        const text = string(params.delta);
        if (!text) break;
        if (method === "item/agentMessage/delta") {
          if (typeof params.itemId === "string") turn.streamedText.add(params.itemId);
          options.emit({ kind: "text", text });
        } else {
          options.emit({ kind: "thought", text });
        }
        break;
      }
      case "item/started":
      case "item/completed": {
        const item = record(params.item);
        const id = string(item.id);
        if (id && item.type === "fileChange") turn.filePaths.set(id, filePaths(item));
        if (id && method === "item/completed" && item.type === "agentMessage" && !turn.streamedText.has(id)) {
          const text = string(item.text);
          if (text) options.emit({ kind: "text", text });
        }
        const event = itemEvent(item, method === "item/completed");
        if (event) options.emit(event);
        break;
      }
      case "error": {
        const message = string(record(params.error).message);
        if (message && params.willRetry) options.emit({ kind: "notice", message });
        else if (message) turn.lastError = message;
        break;
      }
    }
  }

  async function serverRequest(method: string, raw: unknown, requestId: RpcId): Promise<unknown> {
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval") {
      throw new RemoteRpcError(-32601, `Unsupported Codex server request: ${method}`);
    }
    const params = record(raw);
    const turn = active;
    if (!turn || params.threadId !== remoteSessionId || !string(params.turnId)) {
      throw new RemoteRpcError(-32602, "Codex approval does not belong to this turn");
    }
    const turnId = await turn.identity.promise;
    if (active !== turn || turn.resolvedRequests.has(requestId)) return IGNORE_RPC_RESPONSE;
    if (params.turnId !== turnId) throw new RemoteRpcError(-32602, "Codex approval does not belong to this turn");
    if (pendingApprovals.has(requestId)) return IGNORE_RPC_RESPONSE;

    const offered = approvalOptions(method, params);
    if (!offered.length || params.additionalPermissions) {
      throw new RemoteRpcError(-32602, "Codex approval requires choices this workbench cannot display");
    }
    const isFileChange = method === "item/fileChange/requestApproval";
    const network = record(params.networkApprovalContext);
    const host = string(network.host);
    const itemId = string(params.itemId);
    const id = `${approvalConnectionId}:${typeof requestId}:${requestId}`;
    const title = isFileChange ? "Allow file changes?" : host ? `Allow network access to ${host}?` : "Allow this command?";
    const detail = [
      string(params.command), string(params.cwd), string(params.reason), string(params.grantRoot),
      itemId ? turn.filePaths.get(itemId)?.join("\n") : undefined,
    ].filter(Boolean).join("\n");

    const reply = deferred<string | typeof IGNORE_RPC_RESPONSE>();
    pendingApprovals.set(requestId, { id, options: offered, resolve: reply.resolve });
    options.emit({ kind: "approval", id, title, ...(detail ? { detail } : {}), options: offered });
    const decision = await reply.promise;
    return decision === IGNORE_RPC_RESPONSE ? decision : { decision };
  }

  function resolveApproval(requestId: RpcId): void {
    const approval = pendingApprovals.get(requestId);
    if (!approval) return;
    pendingApprovals.delete(requestId);
    approval.resolve(IGNORE_RPC_RESPONSE);
    options.emit({ kind: "approval_resolved", id: approval.id });
  }
}
