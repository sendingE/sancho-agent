import { randomUUID } from "node:crypto";
import { redactLogValue } from "../../security/log-redaction.js";
import { SANCHO_VERSION } from "../../version.js";
import { ExternalAgentError } from "../external-agent.js";
import type {
  ExternalAgentCapabilities, ExternalAgentConnectOptions, ExternalAgentDriver,
  ExternalAgentEvent, ExternalAgentInput, ExternalAgentSession,
} from "../external-agent.js";
import { openJsonRpc, RemoteRpcError, type JsonRpcPeer } from "../json-rpc.js";

type ToolEvent = Extract<ExternalAgentEvent, { kind: "tool" }>;
type ApprovalOption = Extract<ExternalAgentEvent, { kind: "approval" }>["options"][number];
type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
type PermissionRequest = { requestId: string | number; options: readonly ApprovalOption[]; resolve(outcome: { outcome: PermissionOutcome }): void };
type TurnResult = "completed" | "cancelled";
interface ActiveTurn { prompts: Promise<TurnResult>[]; cancelling?: Promise<void> }

export const agyDriver: ExternalAgentDriver = {
  async connect(options) {
    const session = new AntigravitySession(options);
    try {
      await session.initialize();
      return session;
    } catch (error) {
      await session.close().catch(() => undefined);
      throw error;
    }
  },
};

class AntigravitySession implements ExternalAgentSession {
  remoteSessionId = "";
  capabilities: ExternalAgentCapabilities = { approvals: true, steer: true };
  private readonly peer: JsonRpcPeer;
  private readonly tools = new Map<string, ToolEvent>();
  private readonly approvals = new Map<string, PermissionRequest>();
  private turn: ActiveTurn | undefined;
  private closed = false;
  private ready = false;

  constructor(private readonly options: ExternalAgentConnectOptions) {
    // Antigravity CLI owns authentication and execution. ACP does not give it
    // access to a second file-system or terminal API owned by this client.
    this.peer = openJsonRpc(options, ["acp"], {
      notification: (method, params) => this.handleNotification(method, params),
      request: (method, params, id) => this.handleRequest(method, params, id),
      disconnect: error => {
        this.cancelApprovals();
        if (this.ready && !this.closed) this.options.emit({ kind: "disconnect", message: error.message });
        this.closed = true;
      },
    });
  }

  async initialize(): Promise<void> {
    const initialized = object(await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { session: { notices: {} } },
      clientInfo: { name: "sancho-workbench", title: "Sancho Workbench", version: SANCHO_VERSION },
    }));
    if (initialized?.protocolVersion !== 1) throw new Error("Antigravity did not negotiate ACP version 1.");
    const capabilities = object(initialized.agentCapabilities);
    this.capabilities = { ...this.capabilities, image: object(capabilities?.promptCapabilities)?.image === true };

    const params = { cwd: this.options.cwd, mcpServers: [] };
    const sessionId = this.options.remoteSessionId;
    if (sessionId === undefined) {
      const created = object(await this.request("session/new", params));
      if (typeof created?.sessionId !== "string" || !created.sessionId) throw new Error("Antigravity did not return a session ID.");
      this.remoteSessionId = created.sessionId;
    } else {
      await this.restore(sessionId, params, capabilities);
      this.remoteSessionId = sessionId;
    }
    if (this.closed) throw new Error("Antigravity disconnected while opening the session.");
    this.ready = true;
  }

  async send(input: ExternalAgentInput): Promise<TurnResult> {
    this.assertOpen();
    if (this.turn) throw new ExternalAgentError("Antigravity is already running a prompt in this session.", "not_started");
    const prompt = this.prompt(input);
    const turn: ActiveTurn = { prompts: [] };
    this.turn = turn;
    turn.prompts.push(this.sendPrompt(prompt));
    let result: TurnResult = "completed";
    let failure: Error | undefined;
    try {
      // agy can finish the original RPC when a newer prompt steers it. The
      // workbench turn remains active until the resulting prompt also ends.
      for (const pending of turn.prompts) {
        try { result = await pending; }
        catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); }
      }
      if (failure) throw turn.prompts.length === 1 ? failure : new Error(failure.message, { cause: failure });
      return result;
    } finally {
      this.turn = undefined;
      this.cancelApprovals();
      this.tools.clear();
    }
  }

  async steer(input: ExternalAgentInput): Promise<void> {
    this.assertOpen();
    if (!this.turn || this.turn.cancelling) throw new ExternalAgentError("There is no active Antigravity turn to steer.", "not_started");
    const pending = this.sendPrompt(this.prompt(input));
    // The original send observes this result, even if it arrives out of order.
    void pending.catch(() => undefined);
    this.turn.prompts.push(pending);
  }

  async cancel(): Promise<void> {
    if (!this.turn || this.closed) return;
    if (!this.turn.cancelling) {
      this.turn.cancelling = this.peer.notify("session/cancel", { sessionId: this.remoteSessionId });
      this.cancelApprovals();
    }
    return this.turn.cancelling;
  }

  async respondApproval(id: string, optionId: string): Promise<void> {
    const approval = this.approvals.get(id);
    if (!approval || this.turn?.cancelling || this.closed) throw new Error("This Antigravity permission request has expired.");
    if (!approval.options.some(option => option.id === optionId)) throw new Error("Antigravity did not offer this permission option.");
    this.resolveApproval(id, approval, { outcome: "selected", optionId });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelApprovals();
    await this.peer.close();
  }

  private async restore(sessionId: string, setup: { cwd: string; mcpServers: never[] }, capabilities: Record<string, unknown> | undefined): Promise<void> {
    const params = { sessionId, ...setup };
    if (object(object(capabilities?.sessionCapabilities)?.resume)) {
      try { await this.request("session/resume", params); return; }
      catch (error) {
        if (!(error instanceof RemoteRpcError) || error.code !== -32601 || capabilities?.loadSession !== true) throw error;
      }
    }
    if (capabilities?.loadSession !== true) throw new Error("This Antigravity CLI cannot restore the saved session.");
    // The workbench already has the local transcript. The ACP replay ends
    // before this request resolves, while the session is still not ready.
    await this.request("session/load", params);
  }

  private prompt(input: ExternalAgentInput) {
    if (!input.text.trim() && !input.images.length) throw new ExternalAgentError("An Antigravity prompt needs text or an image.", "not_started");
    if (input.images.length && !this.capabilities.image) throw new ExternalAgentError("Antigravity did not advertise image input for this connection.", "not_started");
    const images = input.images.map(image => ({ type: "image", mimeType: image.mimeType, data: image.data }));
    return input.text ? [{ type: "text", text: input.text }, ...images] : images;
  }

  private async sendPrompt(prompt: ReturnType<AntigravitySession["prompt"]>): Promise<TurnResult> {
    const result = object(await this.request("session/prompt", { sessionId: this.remoteSessionId, prompt }, 0).catch((error: unknown) => {
      if (error instanceof RemoteRpcError && error.code === -32800) return { stopReason: "cancelled" };
      throw error;
    }));
    switch (result?.stopReason) {
      case "end_turn": return "completed";
      case "cancelled": return "cancelled";
      case "max_tokens": throw new Error("Antigravity stopped after reaching its token limit.");
      case "max_turn_requests": throw new Error("Antigravity stopped after reaching its request limit for this turn.");
      case "refusal": throw new Error("Antigravity refused to continue this turn.");
      default: throw new Error("Antigravity ended the prompt without a recognized stop reason.");
    }
  }

  private async request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    try { return await this.peer.request(method, params, timeoutMs); }
    catch (error) {
      if (error instanceof RemoteRpcError && error.code === -32000) {
        throw new ExternalAgentError("Antigravity authentication is required. Sign in with `agy` or `agy acp --login`, then reconnect.", "not_started");
      }
      throw error;
    }
  }

  private assertOpen(): void {
    if (!this.ready || this.closed) throw new ExternalAgentError("The Antigravity session is disconnected.", "not_started");
  }

  private handleNotification(method: string, value: unknown): void {
    if (!this.ready || this.closed) return;
    const params = object(value);
    if (method === "$/cancel_request") {
      for (const [id, approval] of this.approvals) {
        if (approval.requestId === params?.requestId) this.resolveApproval(id, approval, { outcome: "cancelled" });
      }
      return;
    }
    if (method !== "session/update") return;
    if (params?.sessionId !== this.remoteSessionId) return;
    const update = object(params.update);
    const content = object(update?.content);
    switch (update?.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        if (this.turn && content?.type === "text" && typeof content.text === "string") {
          this.options.emit({ kind: update.sessionUpdate === "agent_message_chunk" ? "text" : "thought", text: content.text });
        }
        break;
      case "tool_call":
      case "tool_call_update":
        if (this.turn) this.emitTool(update);
        break;
      case "notice":
        if (typeof update.title === "string") {
          const message = typeof update.description === "string" ? `${update.title}\n${update.description}` : update.title;
          this.options.emit({ kind: "notice", message });
        }
        break;
    }
  }

  private emitTool(update: Record<string, unknown>): void {
    if (typeof update.toolCallId !== "string") return;
    const previous = this.tools.get(update.toolCallId);
    const detail = toolDetail(update) ?? previous?.detail;
    const event: ToolEvent = {
      kind: "tool", id: update.toolCallId,
      title: typeof update.title === "string" ? update.title : previous?.title ?? "Antigravity tool",
      status: typeof update.status === "string" ? toolStatus(update.status) : previous?.status ?? "running",
      ...(detail ? { detail } : {}),
    };
    this.tools.set(event.id, event);
    this.options.emit(event);
  }

  private async handleRequest(method: string, value: unknown, requestId: string | number): Promise<unknown> {
    if (method !== "session/request_permission") throw new RemoteRpcError(-32601, "ACP client method not supported.");
    const params = object(value);
    if (!this.ready || this.closed || !this.turn || this.turn.cancelling) return { outcome: { outcome: "cancelled" } };
    const tool = object(params?.toolCall);
    const options = permissionOptions(params?.options);
    if (params?.sessionId !== this.remoteSessionId || typeof tool?.toolCallId !== "string" || !options.length) {
      throw new RemoteRpcError(-32602, "Invalid Antigravity permission request.");
    }
    const id = randomUUID();
    const known = this.tools.get(tool.toolCallId);
    const title = typeof tool.title === "string" ? tool.title : known?.title ?? "Antigravity permission request";
    const detail = toolDetail(tool) ?? known?.detail;
    return new Promise(resolve => {
      this.approvals.set(id, { requestId, options, resolve });
      this.options.emit({ kind: "approval", id, title, options, ...(detail ? { detail } : {}) });
    });
  }

  private cancelApprovals(): void {
    for (const [id, approval] of this.approvals) this.resolveApproval(id, approval, { outcome: "cancelled" });
  }

  private resolveApproval(id: string, approval: PermissionRequest, outcome: PermissionOutcome): void {
    this.approvals.delete(id);
    approval.resolve({ outcome });
    this.options.emit({ kind: "approval_resolved", id });
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function permissionOptions(value: unknown): ApprovalOption[] {
  if (!Array.isArray(value)) return [];
  const options: ApprovalOption[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    const option = object(item);
    if (typeof option?.optionId !== "string" || typeof option.name !== "string" || ids.has(option.optionId)) return [];
    const kind = option.kind;
    if (kind !== "allow_once" && kind !== "allow_always" && kind !== "reject_once" && kind !== "reject_always") continue;
    ids.add(option.optionId);
    options.push({ id: option.optionId, label: option.name, kind });
  }
  return options;
}

function toolStatus(status: string): ToolEvent["status"] {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "cancelled") return "failed";
  return "running";
}

function toolDetail(tool: Record<string, unknown>): string | undefined {
  const detail = Object.fromEntries(["kind", "locations", "rawInput"].flatMap(key => tool[key] == null ? [] : [[key, tool[key]]]));
  if (Array.isArray(tool.content)) {
    // A text detail can show a diff or an output excerpt. Binary ACP blocks
    // would only put base64 in the transcript without rendering the image.
    const content = tool.content.filter(value => {
      const entry = object(value);
      return entry?.type === "diff" || entry?.type === "terminal" || (entry?.type === "content" && object(entry.content)?.type === "text");
    });
    if (content.length) detail.content = content;
  }
  return Object.keys(detail).length ? JSON.stringify(redactLogValue(detail), null, 2) : undefined;
}
