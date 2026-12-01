import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codexDriver } from "../src/workbench/drivers/codex.js";
import type { ExternalAgentEvent } from "../src/workbench/external-agent.js";
import { openJsonLines } from "../src/workbench/json-lines.js";

vi.mock("../src/workbench/json-lines.js", () => ({ openJsonLines: vi.fn() }));

type Envelope = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
const text = { text: "Inspect this workspace", images: [] };
const workspace = "/fixture/workspace";
const threads = { thread: { id: "thread-1" } };
const started = { turn: { id: "turn-1", status: "inProgress" } };

function transport() {
  let endpoint: Parameters<typeof openJsonLines>[2];
  const lines: Envelope[] = [];
  const events: ExternalAgentEvent[] = [];
  const open = vi.mocked(openJsonLines);
  const close = vi.fn(async () => { endpoint.onClose(new Error("Connection closed")); });
  open.mockImplementation((_executable, _args, options) => {
    endpoint = options;
    return {
      write: async (value) => { lines.push(value as Envelope); },
      close,
    };
  });

  const notify = (method: string, params: Record<string, unknown>) => endpoint.onMessage({ method, params });
  const turn = (method: string, params: Record<string, unknown>) => notify(method, { threadId: "thread-1", turnId: "turn-1", ...params });
  const next = async (): Promise<Envelope> => {
    await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0), { interval: 1 });
    return lines.shift()!;
  };
  const respond = (request: Envelope, result: unknown) => endpoint.onMessage({ id: request.id, result });
  const reject = (request: Envelope, code: number, message: string) => endpoint.onMessage({ id: request.id, error: { code, message } });

  return {
    open, close, lines, events, next, notify, turn, respond, reject,
    request: (id: number | string, method: string, params: Record<string, unknown>) => endpoint.onMessage({ id, method, params }),
    disconnect: () => endpoint.onClose(new Error("Agent pipe closed")),
    async start(remoteSessionId?: string, failure?: string) {
      const signal = new AbortController().signal;
      const pending = codexDriver.connect({ executable: "/fixture/bin/codex", cwd: workspace, env: { PATH: "/fixture/bin" },
        localSessionId: "local-1", ...(remoteSessionId ? { remoteSessionId } : {}), signal, emit: event => events.push(event) });
      void pending.catch(() => undefined);
      expect(open).toHaveBeenCalledWith("/fixture/bin/codex", ["app-server", "--listen", "stdio://"], expect.objectContaining({
        cwd: workspace, env: { PATH: "/fixture/bin" }, signal,
      }));
      const initialize = await next();
      expect(initialize).toMatchObject({ method: "initialize", params: { clientInfo: { name: "sancho_agent_workbench" } } });
      respond(initialize, {});
      expect(await next()).toMatchObject({ method: "initialized" });
      const thread = await next();
      expect(thread).toMatchObject(remoteSessionId ? { method: "thread/resume", params: { threadId: remoteSessionId, cwd: workspace, excludeTurns: true } }
        : { method: "thread/start", params: { cwd: workspace } });
      if (failure) reject(thread, -32600, failure);
      else respond(thread, threads);
      return pending;
    },
    finish(status: string, error?: string) {
      turn("turn/completed", { turn: { id: "turn-1", status, ...(error ? { error: { message: error } } : {}) } });
    },
  };
}

beforeEach(() => { vi.mocked(openJsonLines).mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

it("starts a native thread without overriding its authorization and streams only the accepted turn", async () => {
  const f = transport();
  const session = await f.start();
  expect(session.remoteSessionId).toBe("thread-1");
  expect(session.capabilities).toEqual({ image: true, steer: true, approvals: true });
  const running = session.send({ ...text, images: [{ mimeType: "image/png", data: "aW1hZ2U=" }] });
  const send = await f.next();
  expect(send).toMatchObject({ method: "turn/start", params: {
    threadId: "thread-1", input: [{ type: "text", text: text.text, textElements: [] }, { type: "image", url: "data:image/png;base64,aW1hZ2U=" }],
  } });
  f.turn("item/agentMessage/delta", { itemId: "message-1", delta: "Other turn", turnId: "bogus" });
  f.turn("item/agentMessage/delta", { itemId: "message-1", delta: "Other thread", threadId: "bogus" });
  f.turn("item/reasoning/summaryTextDelta", { itemId: "reason-1", delta: "Considering" });
  f.turn("item/agentMessage/delta", { itemId: "message-1", delta: "One " });
  f.respond(send, started);
  f.turn("item/agentMessage/delta", { itemId: "message-1", delta: "reply" });
  f.turn("item/completed", { item: { type: "agentMessage", id: "message-1", text: "One reply" } });
  f.turn("item/completed", { item: { type: "agentMessage", id: "message-2", text: "Only final" } });
  f.turn("item/started", { item: { type: "commandExecution", id: "tool-1", command: "ls", cwd: workspace } });
  f.turn("item/completed", { item: { type: "commandExecution", id: "tool-1", command: "ls", status: "failed", aggregatedOutput: "fixture" } });
  f.finish("completed");
  await expect(running).resolves.toBe("completed");
  expect(f.events).toEqual([
    { kind: "thought", text: "Considering" },
    { kind: "text", text: "One " }, { kind: "text", text: "reply" }, { kind: "text", text: "Only final" },
    { kind: "tool", id: "tool-1", status: "running", title: "ls", detail: workspace },
    { kind: "tool", id: "tool-1", status: "failed", title: "ls", detail: "fixture" },
  ]);
  await session.close();
  expect(f.events.some(event => event.kind === "disconnect")).toBe(false);
});

it("resumes the recorded thread without resending chat history or falling back to a new thread", async () => {
  const f = transport();
  const session = await f.start("thread-1");
  expect(session.remoteSessionId).toBe("thread-1");
  expect(f.lines).toEqual([]);
  await session.close();

  const refused = transport();
  await expect(refused.start("thread-1", "Provider mismatch")).rejects.toThrow("Provider mismatch");
  expect(refused.lines).toEqual([]);
  expect(refused.close).toHaveBeenCalledOnce();

  const mismatched = transport();
  await expect(mismatched.start("different-thread")).rejects.toThrow("unexpected thread ID");
  expect(mismatched.close).toHaveBeenCalledOnce();
});

it("waits for the accepted turn ID when steering or stopping during turn startup", async () => {
  const f = transport();
  const session = await f.start();
  const sending = session.send(text);
  const request = await f.next();
  const steering = session.steer!({ text: "Change direction", images: [] });
  const cancel = session.cancel();
  const repeated = session.cancel();
  expect(f.lines).toEqual([]);
  f.respond(request, started);
  const steer = await f.next();
  expect(steer).toMatchObject({ method: "turn/steer", params: { threadId: "thread-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "Change direction" }] } });
  f.respond(steer, { turnId: "turn-1" });
  const stop = await f.next();
  expect(stop).toMatchObject({ method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" } });
  f.respond(stop, {});
  await Promise.all([steering, cancel, repeated]);
  let terminal = false;
  void sending.then(() => { terminal = true; });
  await Promise.resolve();
  expect(terminal).toBe(false);
  f.finish("interrupted");
  await expect(sending).resolves.toBe("cancelled");
  expect(f.lines).toEqual([]);
  await session.close();
});

it("round trips only offered native decisions and dismisses backend-resolved approvals without a stale reply", async () => {
  const f = transport();
  const session = await f.start();
  const sending = session.send(text);
  const start = await f.next();
  const route = { threadId: "thread-1", turnId: "turn-1", itemId: "shared-item" };
  f.request(1, "item/commandExecution/requestApproval", {
    ...route, command: "ls", availableDecisions: ["acceptForSession", "cancel", { acceptWithExecpolicyAmendment: {} }],
  });
  f.respond(start, started);
  await vi.waitFor(() => expect(f.events).toHaveLength(1), { interval: 1 });
  const commandApproval = f.events[0];
  expect(commandApproval).toMatchObject({ kind: "approval", id: expect.stringMatching(/:number:1$/), detail: "ls", options: [
    { id: "acceptForSession", label: "Allow for this session" }, { id: "cancel", label: "Deny and interrupt" },
  ] });
  if (!commandApproval || commandApproval.kind !== "approval") throw new Error("Expected command approval");
  await expect(session.respondApproval!(commandApproval.id, "accept")).rejects.toThrow("did not offer");
  await session.respondApproval!(commandApproval.id, "acceptForSession");
  expect(await f.next()).toMatchObject({ id: 1, result: { decision: "acceptForSession" } });
  f.turn("item/started", { item: { id: "shared-item", type: "fileChange", changes: [{ path: "README.md" }] } });
  f.request("1", "item/fileChange/requestApproval", { ...route });
  await vi.waitFor(() => expect(f.events.at(-1)).toMatchObject({ kind: "approval", id: expect.stringMatching(/:string:1$/), detail: "README.md" }), { interval: 1 });
  const fileApproval = f.events.at(-1);
  if (!fileApproval || fileApproval.kind !== "approval") throw new Error("Expected file approval");
  f.notify("serverRequest/resolved", { threadId: "thread-1", requestId: "1" });
  await expect(session.respondApproval!(fileApproval.id, "decline")).rejects.toThrow("no longer pending");
  expect(f.events.at(-1)).toEqual({ kind: "approval_resolved", id: fileApproval.id });
  expect(f.lines).toEqual([]);
  f.request(2, "item/commandExecution/requestApproval", { ...route, turnId: "different-turn" });
  expect(await f.next()).toMatchObject({ id: 2, error: { code: -32602 } });
  f.request(3, "item/tool/requestUserInput", { ...route });
  expect(await f.next()).toMatchObject({ id: 3, error: { code: -32601 } });
  f.finish("completed");
  await expect(sending).resolves.toBe("completed");
  await session.close();
});

it("preserves rejected admission, runtime failure and pipe loss as distinct outcomes", async () => {
  const f = transport();
  const session = await f.start();
  const rejected = session.send(text);
  const rejectedCheck = expect(rejected).rejects.toMatchObject({ message: "Invalid prompt", delivery: "not_started" });
  f.reject(await f.next(), -32602, "Invalid prompt");
  await rejectedCheck;

  const failed = session.send(text);
  const failedCheck = expect(failed).rejects.toThrow("Account quota reached");
  f.respond(await f.next(), started);
  f.turn("error", { error: { message: "Attempt retry" }, willRetry: true });
  f.finish("failed", "Account quota reached");
  await failedCheck;
  expect(f.events).toContainEqual({ kind: "notice", message: "Attempt retry" });

  const disconnected = session.send(text);
  const disconnectedCheck = expect(disconnected).rejects.toThrow("Agent pipe closed");
  f.respond(await f.next(), started);
  f.disconnect();
  await disconnectedCheck;
  expect(f.events.at(-1)).toEqual({ kind: "disconnect", message: "Agent pipe closed" });
  await expect(session.send(text)).rejects.toMatchObject({ delivery: "not_started" });
});

it("retires a connection when a malformed acknowledgement leaves delivery uncertain", async () => {
  const f = transport();
  const session = await f.start();
  const sending = session.send(text);
  const failedCheck = expect(sending).rejects.toThrow("did not return a turn ID");
  const request = await f.next();
  const cancel = session.cancel();
  f.respond(request, { turn: { status: "inProgress" } });
  await failedCheck;
  await cancel;
  expect(f.close).toHaveBeenCalledOnce();
  await expect(session.send(text)).rejects.toMatchObject({ delivery: "not_started" });
  expect(f.lines).toEqual([]);
});

it("cannot apply an approval from an earlier connection when the server reuses its request ID", async () => {
  async function pendingApproval() {
    const f = transport();
    const session = await f.start("thread-1");
    const sending = session.send(text);
    const failedCheck = expect(sending).rejects.toThrow("closed");
    f.respond(await f.next(), started);
    f.request(1, "item/commandExecution/requestApproval", { threadId: "thread-1", turnId: "turn-1", command: "ls" });
    await vi.waitFor(() => expect(f.events.at(-1)).toMatchObject({ kind: "approval" }), { interval: 1 });
    const approval = f.events.at(-1);
    if (!approval || approval.kind !== "approval") throw new Error("Expected approval");
    return { f, session, approval, failedCheck };
  }
  const first = await pendingApproval();
  await first.session.close();
  await first.failedCheck;
  const second = await pendingApproval();
  expect(second.approval.id).not.toBe(first.approval.id);
  await expect(second.session.respondApproval!(first.approval.id, "accept")).rejects.toThrow("no longer pending");
  expect(second.f.lines).toEqual([]);
  await second.session.respondApproval!(second.approval.id, "accept");
  expect(await second.f.next()).toMatchObject({ id: 1, result: { decision: "accept" } });
  await second.session.close();
  await second.failedCheck;
});
