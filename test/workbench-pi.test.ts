import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { piDriver } from "../src/workbench/drivers/pi.js";
import { openJsonLines } from "../src/workbench/json-lines.js";
import type { ExternalAgentEvent } from "../src/workbench/external-agent.js";

vi.mock("../src/workbench/json-lines.js", () => ({ openJsonLines: vi.fn() }));

type Message = Record<string, unknown>;

const input = { text: "Read the project", images: [] };

function fakePi(remoteSessionId?: string, reportedSessionId = "pi-native-id", sessionFile = `/tmp/pi/${reportedSessionId}.jsonl`) {
  let handlers: Parameters<typeof openJsonLines>[2];
  const events: ExternalAgentEvent[] = [];
  const write = vi.fn(async (message: Message) => {
    if (message.type === "get_state") {
      handlers.onMessage({
        id: message.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { sessionId: reportedSessionId, sessionFile },
      });
    }
  });
  const close = vi.fn(async () => { handlers.onClose(new Error("connection closed")); });
  vi.mocked(openJsonLines).mockImplementation((_executable, _args, options) => {
    handlers = options;
    return { write, close };
  });

  const env = { PATH: "/test/bin", PI_CODING_AGENT_DIR: "/test/pi" };
  const signal = new AbortController().signal;
  const connection = piDriver.connect({
    executable: "/test/bin/pi",
    cwd: "/test/workspace",
    localSessionId: "workbench-local-id",
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
    env,
    signal,
    emit: (event) => events.push(event),
  });

  return {
    connection, write, close, events, env, signal,
    event: (value: Message) => handlers.onMessage(value),
    disconnect: () => handlers.onClose(new Error("child exited")),
    ack(command: string, data?: Message) {
      const message = write.mock.calls.findLast(([record]) => record.type === command)?.[0];
      expect(message).toBeDefined();
      handlers.onMessage({ id: message?.id, type: "response", command, success: true, data });
    },
    reject(command: string, error: string) {
      const message = write.mock.calls.findLast(([record]) => record.type === command)?.[0];
      expect(message).toBeDefined();
      handlers.onMessage({ id: message?.id, type: "response", command, success: false, error });
    },
  };
}

afterEach(() => vi.useRealTimers());

describe("Pi workbench RPC driver", () => {
  it("launches Pi with its native environment and reopens the exact native ID", async () => {
    const fake = fakePi("pi-native-id");
    const session = await fake.connection;

    expect(openJsonLines).toHaveBeenLastCalledWith("/test/bin/pi", ["--mode", "rpc", "--session", "pi-native-id"], {
      cwd: "/test/workspace",
      env: fake.env,
      signal: fake.signal,
      onMessage: expect.any(Function),
      onClose: expect.any(Function),
    });
    expect(session.remoteSessionId).toBe("pi-native-id");
    expect(session.remoteSessionIdProvisional).toBeUndefined();
    expect(session.capabilities).toEqual({ image: true, steer: true });
    await session.close();
  });

  it("refuses a different native session resolved by a prefix", async () => {
    const fake = fakePi("saved-id", "saved-id-other");

    await expect(fake.connection).rejects.toMatchObject({ delivery: "not_started" });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.write.mock.calls.map(([message]) => message.type)).toEqual(["get_state"]);
  });

  it("uses the real native ID, streams content and tool events, and waits beyond agent_end", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    expect(session.remoteSessionId).toBe("pi-native-id");
    expect(session.remoteSessionIdProvisional).toBe(true);
    expect(openJsonLines).toHaveBeenLastCalledWith("/test/bin/pi", ["--mode", "rpc"], expect.any(Object));

    const onSettled = vi.fn();
    const turn = session.send({ text: input.text, images: [{ mimeType: "image/png", data: "YQ==" }] });
    void turn.then(onSettled);
    await Promise.resolve();
    expect(fake.write).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "prompt", message: input.text, images: [{ type: "image", mimeType: "image/png", data: "YQ==" }],
    }));
    fake.event({ type: "agent_settled", aborted: false }); // A startup extension's separate run.
    fake.ack("prompt", { disposition: "started" });
    fake.event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "transient" } });
    fake.event({ type: "agent_end", willRetry: true });
    await Promise.resolve();
    expect(onSettled).not.toHaveBeenCalled();

    fake.event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "Planning" } });
    fake.event({ type: "tool_execution_start", toolCallId: "call", toolName: "read" });
    fake.event({ type: "tool_execution_end", toolCallId: "call", toolName: "read", isError: true });
    fake.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Ready" } });
    fake.event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    fake.event({ type: "agent_end", willRetry: false });
    fake.event({ type: "agent_settled", aborted: false });
    await expect(turn).resolves.toBe("completed");
    expect(fake.events).toEqual([
      { kind: "thought", text: "Planning" },
      { kind: "tool", id: "call", title: "read", status: "running" },
      { kind: "tool", id: "call", title: "read", status: "failed" },
      { kind: "text", text: "Ready" },
    ]);
    await session.close();
  });

  const unwritten = join(tmpdir(), `sancho-unwritten-pi-${randomUUID()}.jsonl`);
  const existing = fileURLToPath(import.meta.url);
  it.each([
    ["fresh and absent", undefined, unwritten, "completed_without_session"],
    ["fresh and present", undefined, existing, "completed"],
    ["fresh and unreadable", undefined, join(existing, "unreadable.jsonl"), "completed"],
    ["fresh with a relative path", undefined, `unwritten-${randomUUID()}.jsonl`, "completed"],
    ["already bound", "pi-native-id", unwritten, "completed"],
  ] as const)("settles a handled prompt without waiting for a native run (%s)", async (_case, remoteId, path, result) => {
    const fake = fakePi(remoteId, "pi-native-id", path);
    const session = await fake.connection;
    const turn = session.send(input);
    await Promise.resolve();
    fake.ack("prompt", { disposition: "handled" });
    await expect(turn).resolves.toBe(result);
    await session.close();
  });

  it("steers only an active and accepted run", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    await expect(session.steer!(input)).rejects.toMatchObject({ delivery: "not_started" });
    const turn = session.send(input);
    const steer = session.steer!({ text: "Read its tests too", images: [] });
    await Promise.resolve();
    expect(fake.write.mock.calls.map(([message]) => message.type)).toEqual(["get_state", "prompt"]);

    fake.ack("prompt", { disposition: "started" });
    await vi.waitFor(() => expect(fake.write.mock.calls.map(([message]) => message.type))
      .toEqual(["get_state", "prompt", "steer"]));
    fake.ack("steer", { disposition: "queued" });
    await expect(steer).resolves.toBeUndefined();
    fake.event({ type: "agent_settled", aborted: false });
    await expect(turn).resolves.toBe("completed");
    await session.close();
  });

  it("sends one abort after acceptance and rejects steering during cancellation", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    const turn = session.send(input);
    const firstAbort = session.cancel();
    const secondAbort = session.cancel();
    const steer = expect(session.steer!(input)).rejects.toMatchObject({ delivery: "not_started" });
    await Promise.resolve();
    expect(fake.write.mock.calls.map(([message]) => message.type)).toEqual(["get_state", "prompt"]);

    fake.ack("prompt", { disposition: "started" });
    await steer;
    expect(fake.write.mock.calls.map(([message]) => message.type)).toEqual(["get_state", "prompt", "abort"]);
    fake.event({ type: "agent_settled", aborted: true });
    fake.ack("abort");

    await expect(Promise.all([firstAbort, secondAbort])).resolves.toEqual([undefined, undefined]);
    await expect(turn).resolves.toBe("cancelled");
    await session.close();
  });

  it("marks the outcome unknown if abort is acknowledged without a terminal event", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    const turn = session.send(input);
    const outcome = expect(turn).rejects.toMatchObject({ delivery: "unknown" });
    await Promise.resolve();
    fake.ack("prompt", { disposition: "started" });

    const cancel = expect(session.cancel()).rejects.toMatchObject({ delivery: "unknown" });
    await vi.waitFor(() => expect(fake.write).toHaveBeenLastCalledWith(expect.objectContaining({ type: "abort" })));
    fake.ack("abort");
    await Promise.all([cancel, outcome]);
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("distinguishes preflight rejection from an accepted run that ends with a model error", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    const rejected = session.send(input);
    await Promise.resolve();
    fake.reject("prompt", "No model selected");
    await expect(rejected).rejects.toMatchObject({ message: "No model selected", delivery: "not_started" });
    expect(fake.close).not.toHaveBeenCalled();

    const failed = session.send(input);
    await Promise.resolve();
    fake.ack("prompt", { disposition: "started" });
    fake.event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Quota exhausted" } });
    fake.event({ type: "agent_settled", aborted: false });
    await expect(failed).rejects.toThrow("Quota exhausted");
    await session.close();
  });

  it("reports unknown delivery and closes when Pi fails to acknowledge the prompt", async () => {
    vi.useFakeTimers();
    const fake = fakePi();
    const session = await fake.connection;
    const turn = session.send(input);
    const outcome = expect(turn).rejects.toMatchObject({ delivery: "unknown" });
    await vi.advanceTimersByTimeAsync(30_000);
    await outcome;
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.write.mock.calls.filter(([message]) => message.type === "prompt")).toHaveLength(1);
  });

  it("reports unknown delivery if the process ends before an accepted run settles", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    const turn = session.send(input);
    await Promise.resolve();
    fake.ack("prompt", { disposition: "started" });
    fake.disconnect();
    await expect(turn).rejects.toMatchObject({ delivery: "unknown" });
    expect(fake.events).toEqual([{ kind: "disconnect", message: "Pi RPC disconnected: child exited" }]);
  });

  it("dismisses unsupported blocking extension UI without granting approval", async () => {
    const fake = fakePi();
    const session = await fake.connection;
    fake.event({ type: "extension_ui_request", id: "dialog", method: "confirm", title: "Continue?" });
    await vi.waitFor(() => expect(fake.events).toEqual([{ kind: "notice", message: expect.stringContaining("dismissed") }]));
    expect(fake.write).toHaveBeenLastCalledWith({ type: "extension_ui_response", id: "dialog", cancelled: true });
    expect(session.respondApproval).toBeUndefined();
    await session.close();
  });
});
