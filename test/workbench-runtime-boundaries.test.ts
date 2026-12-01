import { afterEach, expect, it, vi } from "vitest";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { SettingsStore } from "../src/config/settings-store.js";
import { ClipStore } from "../src/context/clip-store.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWMwyL/2HwAEvQJ14R2QyAAAAABJRU5ErkJggg==";
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function generated(callId: string) { return { callId, name: "generate_image", arguments: { prompt: "一朵花" }, rawArguments: '{"prompt":"一朵花"}' }; }
function answer(calls: ReturnType<typeof generated>[] = []) { return { text: calls.length ? "" : "完成", toolCalls: calls, outputItems: calls.length ? calls.map(c => ({ type: "function_call", call_id: c.callId, name: c.name, arguments: c.rawArguments })) : [{ role: "assistant", content: [{ type: "output_text", text: "完成" }] }] }; }
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "sancho-workbench-boundary-")); roots.push(home);
  const settings = new SettingsStore(home); await settings.setModel("model-a");
  const events: { method: string; params: any }[] = [], requests: string[] = [], efforts: Array<string | undefined> = [];
  const terminalListeners = new Set<(event: { method: string; params: any }) => void>();
  let response = async () => answer(), generations = 0;
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, settingsStore: settings, emit: (method, params) => { const event = { method, params }; events.push(event); for (const listener of terminalListeners) listener(event); }, providerFactory: options => ({
    model: options.model ?? "model-a", reasoningEffort: options.reasoningEffort,
    setModel(v: string) { this.model = v; }, setReasoningEffort(v: string | undefined) { this.reasoningEffort = v; },
    async listModels() { return { models: [] } as any; },
    async getContextLimits() { return { source: "configured" as const, contextWindow: 1_000_000, identity: this.model }; },
    async respond() { requests.push(this.model); efforts.push(this.reasoningEffort); return response(); },
    async generateImage() { generations++; return { base64: png, mimeType: "image/png" }; },
  }) });
  const opened = await host.request("session/create", {}) as any, sessionId = opened.session.id;
  const open = () => host.request("session/open", { sessionId }) as Promise<any>;
  const complete = async (admission: unknown) => {
    expect(admission).toMatchObject({ accepted: true, sessionId: sessionId, runId: expect.any(String) });
    const runId = (admission as { runId: string }).runId;
    const matches = (e: { method: string; params: any }) => ["turn/completed", "turn/failed", "turn/aborted"].includes(e.method) && e.params.runId === runId && e.params.sessionId === sessionId;
    const terminal = events.findLast(matches) ?? await new Promise<{ method: string; params: any }>(resolve => {
      const listener = (event: { method: string; params: any }) => { if (matches(event)) { terminalListeners.delete(listener); resolve(event); } };
      terminalListeners.add(listener);
    });
    expect(terminal.method).toBe("turn/completed");
    expect((await open()).state.phase).toBe("completed");
  };
  return { home, settings, events, requests, efforts, host, sessionId, open, complete, setResponse(fn: typeof response) { response = fn; }, generations: () => generations };
}

it("rejects initial send before clearing its draft if durable journal admission fails", async () => {
  const f = await fixture(), path = join(f.home, "sessions", f.sessionId + ".jsonl");
  try {
    await chmod(path, 0o400);
    await expect(f.host.request("turn/start", { sessionId: f.sessionId, message: "不能丢失的首次原稿" })).rejects.toThrow();
    await vi.waitFor(async () => expect((await f.open()).state.persistenceError).toBeTruthy());
    expect(f.requests).toHaveLength(0);
    expect((await f.open()).transcript.filter((item: any) => item.kind === "user")).toHaveLength(0);
  } finally { await chmod(path, 0o600); await f.host.shutdown(); }
});

it("spends at most one image request per Run across a batch and later sampling, and permits a new Turn", async () => {
  const f = await fixture(); let stage = 0, id = 0;
  f.setResponse(async () => ++stage === 1 ? answer([generated(`g-${++id}`), generated(`g-${++id}`)]) : stage === 2 ? answer([generated(`g-${++id}`)]) : answer());
  try {
    await f.host.request("session/permissions/set_preset", { sessionId: f.sessionId, preset: "auto-edit" });
    const first = await f.host.request("turn/start", { sessionId: f.sessionId, message: "生成一张花的图片" }); await f.complete(first);
    expect(f.generations()).toBe(1);
    expect((await f.open()).transcript.filter((item: any) => item.images?.length)).toHaveLength(1);
    stage = 0;
    const second = await f.host.request("turn/start", { sessionId: f.sessionId, message: "再生成一张" }); await f.complete(second);
    expect(f.generations()).toBe(2);
    expect((await f.open()).transcript.filter((item: any) => item.images?.length)).toHaveLength(2);
  } finally { await f.host.shutdown(); }
});

it("does not start sampling or acknowledge a new send until the pending model selection commits", async () => {
  const f = await fixture(), entered = gate(), release = gate(); let acknowledged = false;
  const save = f.settings.setSessionModel.bind(f.settings);
  vi.spyOn(f.settings, "setSessionModel").mockImplementation(async (...args) => { entered.resolve(); await release.promise; return save(...args); });
  try {
    const selection = f.host.request("config/set_model", { sessionId: f.sessionId, model: "model-b" }); await entered.promise;
    const send = f.host.request("turn/start", { sessionId: f.sessionId, message: "使用刚选择的新模型" }).then(v => { acknowledged = true; return v; });
    await new Promise(r => setTimeout(r, 100));
    const beforeCommit = { requests: [...f.requests], acknowledged };
    release.resolve(); await selection; const accepted = await send; await f.complete(accepted);
    expect(beforeCommit).toEqual({ requests: [], acknowledged: false });
    expect(f.requests).toEqual(["model-b"]);
    expect((await f.open()).config.model).toBe("model-b");
  } finally { release.resolve(); await f.host.shutdown(); }
});

it("keeps a generated original discoverable after cancellation without claiming the Run succeeded", async () => {
  const f = await fixture(), stored = gate(), release = gate();
  f.setResponse(async () => answer([generated("cancel-after-save")]));
  const save = ClipStore.prototype.storeImage;
  vi.spyOn(ClipStore.prototype, "storeImage").mockImplementation(async function(input) { const image = await save.call(this, input); stored.resolve(); await release.promise; return image; });
  try {
    await f.host.request("session/permissions/set_preset", { sessionId: f.sessionId, preset: "auto-edit" });
    await f.host.request("turn/start", { sessionId: f.sessionId, message: "生成一张花" }); await stored.promise;
    await f.host.request("turn/cancel", { sessionId: f.sessionId }); release.resolve();
    await vi.waitFor(async () => expect((await f.open()).state.phase).toBe("aborted"));
    const opened = await f.open();
    expect(f.generations()).toBe(1);
    expect(opened.transcript.filter((item: any) => item.images?.length)).toHaveLength(1);
    const saved = opened.transcript.find((item: any) => item.images?.length).images[0];
    expect(JSON.stringify(opened.state.conversation)).not.toContain(saved.assetId);
    expect(await f.host.request("context/list")).toEqual([]);
    await f.host.shutdown();
    const restored = new RuntimeHost({ homeDirectory: f.home, defaultWorkspace: f.home, emit() {} });
    try { const replay = await restored.request("session/open", { sessionId: f.sessionId }) as any; expect(replay.transcript.filter((item: any) => item.images?.length)).toHaveLength(1); }
    finally { await restored.shutdown(); }
  } finally { release.resolve(); await f.host.shutdown(); }
});

it("applies a queued effort selection to the newly selected model before admitting the next input", async () => {
  const f = await fixture(), entered = gate(), release = gate();
  const save = f.settings.setSessionModel.bind(f.settings);
  vi.spyOn(f.settings, "setSessionModel").mockImplementation(async (...args) => { entered.resolve(); await release.promise; return save(...args); });
  try {
    const model = f.host.request("config/set_model", { sessionId: f.sessionId, model: "model-b" }); await entered.promise;
    const effort = f.host.request("config/set_effort", { sessionId: f.sessionId, effort: "high" });
    const send = f.host.request("turn/start", { sessionId: f.sessionId, message: "使用刚选择的模型和思考级别" });
    release.resolve(); const [, , accepted] = await Promise.all([model, effort, send]); await f.complete(accepted);
    expect(f.requests).toEqual(["model-b"]); expect(f.efforts).toEqual(["high"]);
    expect((await f.open()).config).toMatchObject({ model: "model-b", reasoningEffort: "high" });
  } finally { release.resolve(); await f.host.shutdown(); }
});

it("rejects inputs awaiting a failed selection instead of silently sending with the old model", async () => {
  const f = await fixture(), entered = gate(), release = gate();
  const write = vi.spyOn(f.settings, "setSessionModel").mockImplementationOnce(async () => { entered.resolve(); await release.promise; throw new Error("fixture selection disk failure"); });
  try {
    const selection = f.host.request("config/set_model", { sessionId: f.sessionId, model: "model-b" });
    const rejectedSelection = expect(selection).rejects.toThrow("selection disk failure"); await entered.promise;
    const rejectedSend = expect(f.host.request("turn/start", { sessionId: f.sessionId, message: "只想用刚选择的模型" })).rejects.toThrow("selection disk failure");
    release.resolve(); await Promise.all([rejectedSelection, rejectedSend]);
    expect(f.requests).toHaveLength(0); expect((await f.open()).config.model).toBe("model-a");
    write.mockRestore();
    const confirmed = await f.host.request("turn/start", { sessionId: f.sessionId, message: "确认后主动使用原模型发送" }); await f.complete(confirmed);
    expect(f.requests).toEqual(["model-a"]);
  } finally { release.resolve(); await f.host.shutdown(); }
});
