import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClipStore } from "../src/context/clip-store.js";
import type { ExternalAgentConnectOptions, ExternalAgentDriver, ExternalAgentInput, ExternalAgentSendResult } from "../src/workbench/external-agent.js";
import { ExternalAgentError } from "../src/workbench/external-agent.js";
import { ExternalBackend } from "../src/workbench/external-backend.js";
import { ExternalSessionStore, type ExternalSessionRecord } from "../src/workbench/external-store.js";
import type { OpenSession } from "../src/workbench/session.js";

interface SentInput {
  localId: string;
  input: ExternalAgentInput;
  finish(value?: ExternalAgentSendResult): void;
  fail(error: Error): void;
}

const roots: string[] = [];
const backends: ExternalBackend[] = [];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWMwyL/2HwAEvQJ14R2QyAAAAABJRU5ErkJggg==";

afterEach(async () => {
  await Promise.allSettled(backends.splice(0).map(backend => backend.stop()));
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture(hooks: {
  beforeConnect?: (options: ExternalAgentConnectOptions) => Promise<void>;
  steer?: (input: ExternalAgentInput, record: ExternalSessionRecord) => Promise<void>;
  provisionalIdentity?: true;
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-external-backend-")));
  roots.push(root);
  const home = join(root, "data");
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const store = new ExternalSessionStore(home);
  const connections: ExternalAgentConnectOptions[] = [];
  const sent: SentInput[] = [];
  const events: Array<{ method: string; params: unknown }> = [];
  const cancelled: string[] = [];
  const closed: ExternalAgentConnectOptions[] = [];
  const responses: Array<{ localId: string; id: string; optionId: string }> = [];
  const agent = hooks.provisionalIdentity ? "pi" : "agy";
  const driver: ExternalAgentDriver = {
    async connect(options) {
      connections.push(options);
      if (hooks.beforeConnect) await hooks.beforeConnect(options);
      const localId = options.localSessionId;
      const freshProvisionalId = hooks.provisionalIdentity && options.remoteSessionId === undefined;
      let pending: SentInput | undefined;
      const close = () => pending?.fail(new Error("Fixture connection closed"));
      options.signal.addEventListener("abort", close, { once: true });
      return {
        remoteSessionId: options.remoteSessionId ?? `agent-${localId}${freshProvisionalId ? `-${connections.length}` : ""}`,
        ...(freshProvisionalId && { remoteSessionIdProvisional: true }),
        capabilities: { image: true, approvals: true, steer: Boolean(hooks.steer) },
        send(input) {
          return new Promise((resolve, reject) => {
            const active: SentInput = {
              localId, input,
              finish(value = "completed") { if (pending === active) pending = undefined; resolve(value); },
              fail(error) { if (pending === active) pending = undefined; reject(error); },
            };
            pending = active;
            sent.push(active);
          });
        },
        async steer(input) { await hooks.steer?.(input, await store.read(localId)); },
        async cancel() { cancelled.push(localId); },
        async respondApproval(id, optionId) {
          responses.push({ localId, id, optionId });
          options.emit({ kind: "approval_resolved", id });
        },
        async close() { closed.push(options); options.signal.removeEventListener("abort", close); close(); },
      };
    },
  };
  function setup() {
    const runtimeId = `runtime-${backends.length + 1}`;
    const backend = new ExternalBackend({
      home, drivers: { [agent]: driver }, runtimeId: () => runtimeId,
      async resolveExecutable() { return `/fixture/${agent}`; },
      emit(method, params) { events.push({ method, params }); },
    });
    backends.push(backend);
    return backend;
  }
  const backend = setup();
  function connection(sessionId: string) {
    const active = connections.findLast(value => value.localSessionId === sessionId);
    if (!active) throw new Error("Expected the fixture to connect");
    return active;
  }
  async function open(id: string, current = backend) {
    return await current.request(id, "session/open", { cwd }) as OpenSession;
  }
  async function waitForSend(index: number) {
    return await vi.waitFor(() => {
      expect(sent[index]).toBeDefined();
      return sent[index]!;
    });
  }
  async function start(id: string, message: string, current = backend) {
    return await current.request(id, "turn/start", { message }) as { accepted: true; messageId: string };
  }
  return { backend, setup, home, cwd, root, events, sent, connections, store, connection, cancelled, closed, responses, open, start, waitForSend,
    async create(current = backend) { return (await current.create({ cwd, agent })).session.id; },
  };
}

describe("external workbench backend", () => {
  it("keeps the queue paused when Stop arrives during the terminal record write", async () => {
    const test = await fixture();
    const opened = await test.backend.create({ agent: "agy", cwd: test.cwd });
    const id = opened.session.id;
    await test.start(id, "first");
    const active = await test.waitForSend(0);
    const runId = (await test.open(id)).state.activeRunId;
    await test.backend.request(id, "turn/queue", { message: "follow-up" });
    let release!: () => void;
    const terminalOnDisk = new Promise<void>(resolve => { release = resolve; });
    let writing = false;
    const write = ExternalSessionStore.prototype.write;
    const spy = vi.spyOn(ExternalSessionStore.prototype, "write").mockImplementation(async function (record) {
      if (record.id === id && record.phase === "completed" && !record.paused) {
        writing = true;
        await terminalOnDisk;
      }
      return write.call(this, record);
    });
    try {
      active.finish();
      await vi.waitFor(() => expect(writing).toBe(true));
      expect(await test.backend.request(id, "turn/cancel", { runId })).toMatchObject({ cancelled: true });
      release();
      await vi.waitFor(async () => {
        const record = await test.store.read(id);
        expect(record.phase).toBe("completed");
        expect(record.paused).toBe(true);
        expect(record.pending).toHaveLength(1);
        expect(test.sent).toHaveLength(1);
      });
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("redacts tool labels and output in the committed external transcript", async () => {
    const test = await fixture();
    const opened = await test.backend.create({ agent: "agy", cwd: test.cwd });
    const id = opened.session.id;
    await test.start(id, "run command");
    const sent = await test.waitForSend(0);
    const secret = "synthetic-private-value";
    test.connection(id).emit({
      kind: "tool", id: "command", status: "completed",
      title: `env API_KEY=${secret} check`, detail: `token=${secret}`,
    });
    sent.finish();
    await vi.waitFor(async () => {
      const record = await test.store.read(id);
      expect(record.phase).toBe("completed");
      expect(record.transcript.find(entry => entry.kind === "tool"))
        .toMatchObject({ name: "env API_KEY=[REDACTED] check", text: "token=[REDACTED]" });
      expect(JSON.stringify(record)).not.toContain(secret);
    });
  });

  it("creates and opens a local session lazily, then durably registers a prompt before dispatching it", async () => {
    const f = await fixture();
    const id = await f.create();
    expect((await f.store.read(id)).agent).toBe("agy");
    expect(await f.backend.lists()).toMatchObject([{ id, backend: "agy", cwd: f.cwd }]);
    expect((await f.open(id)).state.activeRunId).toBeNull();
    await expect(f.backend.request(id, "session/open", { cwd: f.root })).rejects.toThrow("different workspace");
    expect(f.connections).toEqual([]);

    const clip = await new ClipStore(f.home).save({ kind: "text", title: "Fixture reference", text: "Context to send", source: { workspace: "/unshared/source" } });
    const admission = await f.backend.request(id, "turn/start", { message: "Look at this", contextClipIds: [clip.id] });
    expect(admission).toMatchObject({ accepted: true, messageId: expect.any(String) });
    const send = await f.waitForSend(0);
    const onDisk = await f.store.read(id);
    expect(onDisk.active?.id).toBe((admission as { messageId: string }).messageId);
    expect(onDisk.remoteSessionId).toBe(`agent-${id}`);
    expect(onDisk.transcript).toMatchObject([{ kind: "user", text: "Look at this", presentation: { contextClipIds: [clip.id] } }]);
    expect(send.input).toEqual({ text: "Look at this\n\n[Reference: Fixture reference]\nContext to send", images: [] });
    f.connection(id).emit({ kind: "text", text: "Answer" });
    expect(f.events).toContainEqual({ method: "turn/text_delta", params: expect.objectContaining({ sessionId: id, delta: "Answer" }) });
    expect((await f.open(id)).streamingText).toBe("Answer");
    send.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
    expect((await f.store.read(id)).transcript.map(item => [item.kind, item.text])).toEqual([["user", "Look at this"], ["assistant", "Answer"]]);
  });

  it("sends a chosen Context Tray original as MIME and base64 while retaining its local image reference", async () => {
    const f = await fixture();
    const id = await f.create();
    const clip = await new ClipStore(f.home).save({ kind: "image", title: "Fixture image.png", mimeType: "image/png", base64: png });
    await f.backend.request(id, "turn/start", { message: "Use this image", contextClipIds: [clip.id], contextOriginalImageIds: [clip.id] });
    const send = await f.waitForSend(0);
    expect(send.input).toEqual({ text: "Use this image", images: [{ mimeType: "image/png", data: png }] });
    expect((await f.store.read(id)).active?.images).toMatchObject([{ assetId: clip.image?.assetId, clipId: clip.id, sendOriginal: true }]);
    send.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
  });

  it("does not replay an ambiguous delivery and leaves later input queued until explicit resume", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    await f.start(id, "possibly delivered");
    const first = await f.waitForSend(0);
    await f.backend.request(id, "turn/queue", { message: "queued follow-up" });
    f.connection(id).emit({ kind: "disconnect", message: "fixture EOF" });
    first.fail(new Error("fixture EOF"));
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "failed", activeRunId: null, queuePaused: true }));
    const saved = await f.store.read(id);
    expect(saved.pending.map(input => input.text)).toEqual(["queued follow-up"]);
    expect(saved.remoteSessionId).toBe(`agent-${id}-1`);
    expect(saved.transcript).toMatchObject([
      { kind: "user", text: "possibly delivered" },
      { kind: "notice", text: expect.stringContaining("will not be sent again automatically") },
    ]);
    await f.backend.stop();

    const restored = f.setup();
    expect((await f.open(id, restored)).state.queuePaused).toBe(true);
    expect(f.connections).toHaveLength(1);
    expect(f.sent).toHaveLength(1);
    await restored.request(id, "session/queue/resume", {});
    const next = await f.waitForSend(1);
    expect(f.connection(id).remoteSessionId).toBe(saved.remoteSessionId);
    expect(next.input.text).toBe("queued follow-up");
    next.finish();
    await vi.waitFor(async () => expect((await f.open(id, restored)).state.phase).toBe("completed"));
  });

  it("recovers a persisted active input as uncertain without dispatching it", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    await f.start(id, "interrupted turn");
    await f.waitForSend(0);
    await f.backend.request(id, "turn/queue", { message: "keep queued" });
    const duringTurn = await f.store.read(id);
    expect(duringTurn.active?.text).toBe("interrupted turn");
    await f.backend.stop();
    // Simulate a hard app exit by restoring the last record committed while
    // the turn was active, before graceful shutdown could record failure.
    await f.store.write(duringTurn);
    const restored = f.setup();
    expect((await f.open(id, restored)).state).toMatchObject({ phase: "failed", activeRunId: null, queuePaused: true });
    const recovered = await f.store.read(id);
    expect(recovered.active).toBeUndefined();
    expect(recovered.remoteSessionId).toBe(`agent-${id}-1`);
    expect(recovered.pending.map(input => input.text)).toEqual(["keep queued"]);
    expect(recovered.transcript.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("before the agent confirmed") });
    expect(f.sent.map(call => call.input.text)).toEqual(["interrupted turn"]);
  });

  it("retires a cached connection after uncertain delivery and reconnects to the same native ID on the next send", async () => {
    const f = await fixture();
    const id = await f.create();
    await f.start(id, "possibly applied");
    const first = await f.waitForSend(0);
    const original = f.connection(id);
    const sessionId = (await f.store.read(id)).remoteSessionId;
    first.fail(new Error("lost prompt result without process exit"));
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "failed", activeRunId: null }));
    expect(original.signal.aborted).toBe(true);
    expect(f.closed).toContain(original);

    await f.start(id, "check what happened");
    const next = await f.waitForSend(1);
    expect(next.input.text).toBe("check what happened");
    expect(f.connections).toHaveLength(2);
    expect(f.connection(id).remoteSessionId).toBe(sessionId);
    expect(f.sent.map(call => call.input.text)).toEqual(["possibly applied", "check what happened"]);
    next.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
  });

  it("durably records steering before dispatch and refuses a stale run without queuing its draft", async () => {
    const receipts: Array<{ input: ExternalAgentInput; record: ExternalSessionRecord }> = [];
    const f = await fixture({ async steer(input, record) { receipts.push({ input, record }); } });
    const id = await f.create();
    const admission = await f.start(id, "base turn");
    const active = await f.waitForSend(0);
    await expect(f.backend.request(id, "turn/steer", { runId: "older-run", message: "stale steer" })).rejects.toThrow("Your draft was kept");
    expect(receipts).toEqual([]);
    expect((await f.store.read(id)).pending).toEqual([]);

    const result = await f.backend.request(id, "turn/steer", { runId: admission.messageId, message: "live steer" }) as { accepted: boolean; messageId: string };
    expect(result.accepted).toBe(true);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.input.text).toBe("live steer");
    expect(receipts[0]!.record.steering).toEqual({ id: result.messageId, runId: admission.messageId });
    expect(receipts[0]!.record.transcript.at(-1)).toMatchObject({ kind: "user", text: "live steer" });
    const saved = await f.store.read(id);
    expect(saved.steering).toBeUndefined();
    expect(saved.transcript.map(item => item.text)).toEqual(["base turn", "live steer"]);
    active.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
  });

  it("keeps the queue paused when steering acknowledgement times out but the active turn completes", async () => {
    const steeringAttempts: string[] = [];
    const f = await fixture({ async steer(input) {
      steeringAttempts.push(input.text);
      throw new Error("fixture: turn/steer reply timed out");
    } });
    const id = await f.create();
    const admission = await f.start(id, "base turn");
    const active = await f.waitForSend(0);
    await f.backend.request(id, "turn/queue", { message: "queued follow-up" });

    await expect(f.backend.request(id, "turn/steer", { runId: admission.messageId, message: "extra instruction" }))
      .resolves.toMatchObject({ accepted: true });
    const uncertain = await f.open(id);
    expect(uncertain.state.activeRunId).toBe(admission.messageId);
    expect(uncertain.transcript).toContainEqual(expect.objectContaining({ kind: "notice", text: expect.stringContaining("did not acknowledge") }));
    active.finish("completed");

    await vi.waitFor(async () => expect((await f.store.read(id)).phase).toBe("completed"));
    const saved = await f.store.read(id);
    expect(saved.paused).toBe(true);
    expect(saved.active).toBeUndefined();
    expect(saved.pending.map(input => input.text)).toEqual(["queued follow-up"]);
    expect((await f.open(id)).state.queuePaused).toBe(true);
    expect(f.sent.map(call => call.input.text)).toEqual(["base turn"]);
    expect(steeringAttempts).toEqual(["extra instruction"]);

    await f.backend.request(id, "session/queue/resume", {});
    const next = await f.waitForSend(1);
    expect(next.input.text).toBe("queued follow-up");
    next.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "completed", activeRunId: null, queuePaused: false }));
    expect(f.sent.map(call => call.input.text)).toEqual(["base turn", "queued follow-up"]);
    expect(steeringAttempts).toEqual(["extra instruction"]);
  });

  it("preserves streamed text and a tool update received during the steering admission write", async () => {
    const f = await fixture({ async steer() {} });
    const id = await f.create();
    const admission = await f.start(id, "base turn");
    const active = await f.waitForSend(0);
    const connection = f.connection(id);
    let release!: () => void;
    const writeGate = new Promise<void>(resolve => { release = resolve; });
    let writing = false;
    const write = ExternalSessionStore.prototype.write;
    const spy = vi.spyOn(ExternalSessionStore.prototype, "write").mockImplementation(async function (record) {
      await write.call(this, record);
      if (record.id === id && record.steering?.runId === admission.messageId) {
        writing = true;
        await writeGate;
      }
    });

    const steer = f.backend.request(id, "turn/steer", { runId: admission.messageId, message: "extra instruction" });
    try {
      await vi.waitFor(() => expect(writing).toBe(true));
      connection.emit({ kind: "text", text: "Still " });
      connection.emit({ kind: "text", text: "working" });
      connection.emit({ kind: "tool", id: "fixture-tool", title: "Fixture tool", status: "running" });
      connection.emit({ kind: "tool", id: "fixture-tool", title: "Fixture tool", detail: "Fixture result", status: "completed" });

      const during = (await f.open(id)).transcript.filter(item => item.kind === "assistant" || item.kind === "tool");
      expect(during).toMatchObject([
        { kind: "assistant", text: "Still working" },
        { kind: "tool", name: "Fixture tool", text: "Fixture result", ok: true },
      ]);
      release();
      await expect(steer).resolves.toMatchObject({ accepted: true });
      expect((await f.open(id)).transcript.filter(item => item.kind === "assistant" || item.kind === "tool")).toEqual(during);

      active.finish();
      await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
      const saved = await f.store.read(id);
      expect(saved.transcript.filter(item => item.kind === "assistant" || item.kind === "tool")).toEqual(during);
      expect(saved.transcript.filter(item => item.kind === "user").map(item => item.text)).toEqual(["base turn", "extra instruction"]);
    } finally {
      release();
      await steer.catch(() => undefined);
      spy.mockRestore();
    }
  });

  it("retains a known pre-dispatch rejection for manual retry without a duplicate user entry", async () => {
    const f = await fixture();
    const id = await f.create();
    const admission = await f.start(id, "sign-in needed");
    const first = await f.waitForSend(0);
    first.fail(new ExternalAgentError("Sign in first", "not_started"));
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "failed", queuePaused: true }));
    const paused = await f.store.read(id);
    expect(paused.pending).toMatchObject([{ id: admission.messageId, text: "sign-in needed" }]);
    expect(paused.transcript.filter(item => item.kind === "user")).toEqual([]);
    expect(f.sent).toHaveLength(1);
    await f.backend.request(id, "session/queue/resume", {});
    const retry = await f.waitForSend(1);
    retry.finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
    expect((await f.open(id)).transcript.filter(item => item.kind === "user")).toHaveLength(1);
  });

  it("releases a new provisional ID after explicit rejection and retries with a fresh native session after reopening", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    const admission = await f.start(id, "first prompt");
    const first = await f.waitForSend(0);
    expect(await f.store.read(id)).toMatchObject({ remoteSessionId: `agent-${id}-1`, active: { id: admission.messageId } });
    first.fail(new ExternalAgentError("Sign in first", "not_started"));
    await vi.waitFor(async () => {
      const record = await f.store.read(id);
      expect(record.paused).toBe(true);
      expect(record.remoteSessionId).toBeUndefined();
      expect(record.pending.map(input => input.id)).toEqual([admission.messageId]);
    });
    await f.backend.stop();

    const restored = f.setup();
    await restored.request(id, "session/queue/resume", {});
    const retry = await f.waitForSend(1);
    expect(f.connection(id).remoteSessionId).toBeUndefined();
    retry.finish();
    await vi.waitFor(async () => {
      const record = await f.store.read(id);
      expect(record.phase).toBe("completed");
      expect(record.remoteSessionId).toBe(`agent-${id}-2`);
    });

    await f.start(id, "new rejected prompt", restored);
    (await f.waitForSend(2)).fail(new ExternalAgentError("Rejected", "not_started"));
    await vi.waitFor(async () => {
      const record = await f.store.read(id);
      expect(record.phase).toBe("failed");
      expect(record.remoteSessionId).toBe(`agent-${id}-2`);
    });
  });

  it("keeps the provisional ID off disk when attachment verification fails before dispatch", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    const clips = new ClipStore(f.home);
    const clip = await clips.save({ kind: "image", mimeType: "image/png", base64: png });
    await writeFile(join(clips.directory, "assets", `${clip.image!.assetId}.bin`), "invalid image bytes");
    const writes = vi.spyOn(ExternalSessionStore.prototype, "write");
    try {
      await f.backend.request(id, "turn/start", { message: "Use this image", contextClipIds: [clip.id] });
      await vi.waitFor(async () => {
        const record = await f.store.read(id);
        expect(record.phase).toBe("failed");
        expect(record.remoteSessionId).toBeUndefined();
        expect(record.pending).toHaveLength(1);
      });
      expect(writes.mock.calls.every(([record]) => record.remoteSessionId === undefined)).toBe(true);
      expect(f.sent).toEqual([]);
    } finally {
      writes.mockRestore();
    }
  });

  it("keeps a handled prompt completed when Pi has no native session file and never replays it on reopen", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    await f.start(id, "/local-extension-command");
    (await f.waitForSend(0)).finish("completed_without_session");
    await vi.waitFor(async () => {
      const record = await f.store.read(id);
      expect(record.phase).toBe("completed");
      expect(record.remoteSessionId).toBeUndefined();
      expect(record.pending).toEqual([]);
      expect(record.transcript).toMatchObject([{ kind: "user", text: "/local-extension-command" }]);
    });
    expect(f.closed).toEqual([]);
    await f.backend.stop();

    const restored = f.setup();
    await f.start(id, "first model prompt", restored);
    const next = await f.waitForSend(1);
    expect(f.connection(id).remoteSessionId).toBeUndefined();
    expect(f.sent.map(call => call.input.text)).toEqual(["/local-extension-command", "first model prompt"]);
    next.finish();
    await vi.waitFor(async () => expect((await f.store.read(id)).remoteSessionId).toBe(`agent-${id}-2`));
  });

  it("releases a provisional ID when Stop lands during the durable binding, before sending", async () => {
    const f = await fixture({ provisionalIdentity: true });
    const id = await f.create();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const write = ExternalSessionStore.prototype.write;
    const spy = vi.spyOn(ExternalSessionStore.prototype, "write").mockImplementation(async function (record) {
      await write.call(this, record);
      if (record.id === id && record.remoteSessionId && record.active) await wait;
    });
    try {
      const admission = await f.start(id, "stop before send");
      await vi.waitFor(async () => expect((await f.store.read(id)).remoteSessionId).toBe(`agent-${id}-1`));
      expect(await f.backend.request(id, "turn/cancel", { runId: admission.messageId })).toMatchObject({ cancelled: true });
      release();
      await vi.waitFor(async () => {
        const record = await f.store.read(id);
        expect(record.phase).toBe("aborted");
        expect(record.remoteSessionId).toBeUndefined();
      });
      expect(f.sent).toEqual([]);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("targets Stop at its bound turn and awaits the external driver's result before settling", async () => {
    const f = await fixture();
    const id = await f.create();
    const admission = await f.start(id, "stop this turn");
    const active = await f.waitForSend(0);
    await f.backend.request(id, "turn/queue", { message: "keep after stop" });
    expect(await f.backend.request(id, "turn/cancel", { runId: "stale-turn-id" })).toEqual({ cancelled: false });
    expect(f.cancelled).toEqual([]);
    expect(await f.backend.request(id, "turn/cancel", { runId: admission.messageId })).toMatchObject({ cancelled: true });
    expect(f.cancelled).toEqual([id]);
    expect((await f.open(id)).state.activeRunId).toBe(admission.messageId);
    await expect(f.backend.request(id, "session/queue/resume", {})).rejects.toThrow("active turn");
    active.finish("cancelled");
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "aborted", activeRunId: null, queuePaused: true }));
    expect((await f.store.read(id)).pending.map(input => input.text)).toEqual(["keep after stop"]);
    expect(f.sent).toHaveLength(1);
  });

  it("cancels an in-progress connection without sending an unfinished turn to the agent", async () => {
    const f = await fixture({ async beforeConnect({ signal }) {
      signal.throwIfAborted();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    } });
    const id = await f.create();
    const admission = await f.start(id, "still connecting");
    await vi.waitFor(() => expect(f.connections).toHaveLength(1));
    await f.backend.request(id, "turn/queue", { message: "keep queued" });
    expect(await f.backend.request(id, "turn/cancel", { runId: admission.messageId })).toEqual({ cancelled: true, runId: admission.messageId });
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "aborted", queuePaused: true }));
    expect(f.connection(id).signal.aborted).toBe(true);
    expect(f.sent).toEqual([]);
    expect((await f.store.read(id)).pending.map(input => input.text)).toEqual(["keep queued"]);
  });

  it("rejects approval during Stop and preserves the paused queue if the active turn finishes naturally", async () => {
    const f = await fixture();
    const id = await f.create();
    const admission = await f.start(id, "stop racing completion");
    const active = await f.waitForSend(0);
    await f.backend.request(id, "turn/queue", { message: "leave for later" });
    f.connection(id).emit({ kind: "approval", id: "waiting-approval", title: "Fixture approval", options: [
      { id: "once", label: "Allow once", kind: "allow_once" },
    ] });
    const approval = (await f.open(id)).pendingApprovals?.[0];
    expect(approval).toBeDefined();
    await f.backend.request(id, "turn/cancel", { runId: admission.messageId });
    await expect(f.backend.request(id, "approval/respond", { approvalId: approval!.approvalId, optionId: "once" })).rejects.toThrow("no longer pending");
    expect(f.responses).toEqual([]);
    active.finish("completed");
    await vi.waitFor(async () => expect((await f.open(id)).state).toMatchObject({ phase: "completed", activeRunId: null, queuePaused: true }));
    const saved = await f.store.read(id);
    expect(saved.paused).toBe(true);
    expect(saved.pending.map(input => input.text)).toEqual(["leave for later"]);
    expect((await f.open(id)).pendingApprovals).toEqual([]);
    expect(f.sent).toHaveLength(1);
  });

  it("binds approval choices to the correct session even when both agents use the same request ID", async () => {
    const f = await fixture();
    const left = await f.create(), right = await f.create();
    await f.start(left, "left prompt");
    await f.start(right, "right prompt");
    await f.waitForSend(1);
    for (const id of [left, right]) f.connection(id).emit({ kind: "approval", id: "agent-approval", title: "Workspace approval", options: [
      { id: "once", label: "Allow once", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "reject_once" },
    ] });
    const first = (await f.open(left)).pendingApprovals?.[0];
    const second = (await f.open(right)).pendingApprovals?.[0];
    expect(first?.approvalId).toBeDefined();
    expect(second?.approvalId).toBeDefined();
    expect(first!.approvalId).not.toBe(second!.approvalId);
    await expect(f.backend.request(right, "approval/respond", { approvalId: first!.approvalId, optionId: "once" })).rejects.toThrow("no longer pending");
    await expect(f.backend.request(left, "approval/respond", { approvalId: first!.approvalId, optionId: "always" })).rejects.toThrow("option is unavailable");
    expect(f.responses).toEqual([]);

    await f.backend.request(right, "approval/respond", { approvalId: second!.approvalId, optionId: "deny" });
    expect((await f.open(right)).pendingApprovals).toEqual([]);
    expect((await f.open(left)).pendingApprovals).toHaveLength(1);
    expect(f.responses).toEqual([{ localId: right, id: "agent-approval", optionId: "deny" }]);
    for (const send of f.sent) send.finish();
  });

  it("captures an opt-in workspace snapshot only on the explicit backup action", async () => {
    const f = await fixture();
    const id = await f.create();
    await writeFile(join(f.cwd, "notes.txt"), "Synthetic workspace content\n");
    await f.backend.request(id, "backup/configure", { mode: "off" });
    expect(await f.backend.request(id, "workbench/backup/capture", {})).toBeUndefined();
    await f.backend.request(id, "backup/configure", { mode: "on" });
    await f.start(id, "regular turn");
    (await f.waitForSend(0)).finish();
    await vi.waitFor(async () => expect((await f.open(id)).state.phase).toBe("completed"));
    expect(await f.backend.request(id, "backup/list", {})).toEqual([]);
    const backup = await f.backend.request(id, "workbench/backup/capture", {});
    expect(backup).toMatchObject({ id: expect.any(String), workspace: f.cwd, sessionId: id, tool: "workbench_snapshot" });
    const inspect = await f.backend.request(id, "backup/inspect", { id: (backup as { id: string }).id });
    expect(inspect).toMatchObject({ paths: ["notes.txt"] });
  });
});
