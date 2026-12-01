import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { SettingsStore } from "../src/config/settings-store.js";
import { subscriptionNetwork } from "../src/network/subscription-fetch.js";
import { OpenAiSignIn } from "../src/auth/openai-sign-in.js";
import { ProviderKeyStore } from "../src/providers/provider-key-store.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "sancho-model-switch-")); roots.push(home);
  const settings = new SettingsStore(home); await settings.setModel("model-a"); await settings.setReasoningForModel("model-a", "high"); await settings.setReasoningForModel("model-b", "low");
  const requests: any[] = [], events: { method: string; params: any }[] = [];
  const terminalListeners = new Set<(event: { method: string; params: any }) => void>();
  const factory = (options: any) => ({ model: options.model, reasoningEffort: options.reasoningEffort,
    setModel(value: string) { this.model = value; }, setReasoningEffort(value: string | undefined) { this.reasoningEffort = value; },
    async listModels() { return { models: [], authority: "account_live" as const, stale: false, fetchedAt: Date.now() }; },
    async getContextLimits() { return { source: "configured" as const, contextWindow: 100000, identity: this.model, inputModalities: ["text", "image"] }; },
    async respond(request: any) { requests.push({ model: this.model, reasoning: this.reasoningEffort, input: structuredClone(request.input) });
      return { text: "记住了", toolCalls: [], outputItems: [{ type: "reasoning", id: `r-${requests.length}`, summary: [], encrypted_content: "opaque-fixture-content" }, { role: "assistant", type: "message", content: [{ type: "output_text", text: "记住了" }] }] }; },
  });
  const makeHost = () => new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, settingsStore: settings, emit(method, params) { const event = { method, params }; events.push(event); for (const listener of terminalListeners) listener(event); }, providerFactory: factory });
  const host = makeHost(), a = await host.request("session/create", {}) as any, b = await host.request("session/create", {}) as any;
  const open = (owner = host, id = a.session.id) => owner.request("session/open", { sessionId: id }) as Promise<any>;
  const complete = async (admission: unknown) => {
    expect(admission).toMatchObject({ accepted: true, sessionId: a.session.id, runId: expect.any(String) });
    const runId = (admission as { runId: string }).runId;
    const matches = (e: { method: string; params: any }) => ["turn/completed", "turn/failed", "turn/aborted"].includes(e.method) && e.params.runId === runId && e.params.sessionId === a.session.id;
    const terminal = events.findLast(matches) ?? await new Promise<{ method: string; params: any }>(resolve => {
      const listener = (event: { method: string; params: any }) => { if (matches(event)) { terminalListeners.delete(listener); resolve(event); } };
      terminalListeners.add(listener);
    });
    expect(terminal.method).toBe("turn/completed");
    expect((await open()).state.phase).toBe("completed");
  };
  return { home, settings, requests, host, makeHost, a, b, open, complete };
}

it("retains exact text/image/opaque history and per-session model/effort through switching and restart", async () => {
  const f = await setup(); let restored: RuntimeHost | undefined;
  try {
    const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWMwyL/2HwAEvQJ14R2QyAAAAABJRU5ErkJggg==";
    const clip = await f.host.request("context/save", { kind: "image", title: "original.png", base64 }) as any;
    const first = await f.host.request("turn/start", { sessionId: f.a.session.id, message: "保留代号 ALPHA", contextClipIds: [clip.id] });
    await f.complete(first);
    const before = (await f.open()).state.conversation;
    expect(await f.host.request("config/set_model", { sessionId: f.a.session.id, model: "model-b" })).toMatchObject({ model: "model-b", historyReset: false });
    expect((await f.open()).state.conversation).toEqual(before); expect((await f.open()).config.reasoningEffort).toBe("low");
    const followup = await f.host.request("turn/start", { sessionId: f.a.session.id, message: "刚才的代号？" });
    await f.complete(followup); expect(f.requests).toHaveLength(2);
    expect(f.requests[1].model).toBe("model-b"); expect(JSON.stringify(f.requests[1].input)).toContain("ALPHA");
    expect(JSON.stringify(f.requests[1].input)).toContain("opaque-fixture-content"); expect(JSON.stringify(f.requests[1].input)).toContain("data:image/png;base64,");
    await f.host.request("config/set_effort", { sessionId: f.a.session.id, effort: null });
    await f.settings.setReasoningForModel("model-b", "high"); // A's explicit Auto still wins on resume.
    await f.host.shutdown(); restored = f.makeHost();
    expect((await f.open(restored)).config).toMatchObject({ model: "model-b", reasoningEffort: null });
    expect((await f.open(restored, f.b.session.id)).config).toMatchObject({ model: "model-a", reasoningEffort: "high" });
    expect((await f.open(restored)).transcript.filter((item: any) => item.kind === "user")).toHaveLength(2);
  } finally { await f.host.shutdown(); await restored?.shutdown(); }
});

it("preserves queued input and the current model when saving a new selection fails", async () => {
  const f = await setup();
  try {
    await f.host.request("turn/queue", { sessionId: f.a.session.id, message: "不能删除的队列输入" });
    const before = (await f.open()).state.userInputs;
    const failure = vi.spyOn(f.settings, "setSessionModel").mockRejectedValueOnce(new Error("fixture settings disk failure"));
    await expect(f.host.request("config/set_model", { sessionId: f.a.session.id, model: "model-b" })).rejects.toThrow("disk failure");
    expect((await f.open()).config.model).toBe("model-a"); expect((await f.open()).state.userInputs).toEqual(before);
    failure.mockRestore(); await f.host.request("config/set_model", { sessionId: f.a.session.id, model: "model-b" });
    expect((await f.open()).state.userInputs).toEqual(before); expect(f.requests).toHaveLength(0);
  } finally { await f.host.shutdown(); }
});

it("saves a new-session default separately from current configuration and never changes provider silently", async () => {
  const home = await mkdtemp(join(tmpdir(), "sancho-new-session-default-")); roots.push(home);
  const settings = new SettingsStore(home);
  const keys = new ProviderKeyStore(home, { get: async () => Buffer.alloc(32, 42) });
  const apiFetch = vi.fn(async () => { throw new Error("No network request expected"); });
  const notifications = vi.fn();
  const makeHost = () => new RuntimeHost({
    homeDirectory: home, defaultWorkspace: home, settingsStore: settings, providerKeys: keys, apiFetch, emit: notifications,
  });
  const initial = { provider: "openai", model: "gpt-6.2-sol", reasoningEffort: null } as const;
  const next = { provider: "qwen", model: "custom-model", reasoningEffort: "medium" } as const;
  await settings.setModel(initial.model, initial.provider);
  await keys.save(initial.provider, "fixture-only");
  let host = makeHost();
  try {
    expect(await host.request("config/get_default_model", {})).toEqual(initial);
    const { session: { id: sessionId } } = await host.request("session/create", {}) as { session: { id: string } };
    const current = { ...initial, reasoningEffort: "high", longContext: true };
    expect(await host.request("config/set_model", { sessionId, ...current })).toMatchObject(current);
    expect(await host.request("config/get_default_model", {})).toEqual(initial);
    expect(await host.request("config/get_model_effort", { provider: initial.provider, model: initial.model })).toEqual({ reasoningEffort: "high" });
    expect(await host.request("config/get_model_effort", { provider: next.provider, model: initial.model })).toEqual({ reasoningEffort: null });
    await expect(host.request("config/set_model", { sessionId, model: initial.model, reasoningEffort: 3 })).rejects.toMatchObject({ code: -32602 });
    await expect(host.request("config/set_default_model", { provider: "unknown", model: next.model, reasoningEffort: null })).rejects.toMatchObject({ code: -32602 });
    await expect(host.request("config/set_default_model", next)).rejects.toThrow("Configure an API key");
    await keys.save(next.provider, "fixture-only");
    const failure = vi.spyOn(settings, "setNewSessionDefault").mockRejectedValueOnce(new Error("fixture settings disk failure"));
    await expect(host.request("config/set_default_model", next)).rejects.toThrow("disk failure");
    expect(await host.request("config/get_default_model", {})).toEqual(initial);
    expect(notifications).not.toHaveBeenCalledWith("config/default_model_changed", expect.anything());
    failure.mockRestore();

    expect(await host.request("config/set_default_model", { ...next, model: ` ${next.model} ` })).toEqual(next);
    expect(notifications).toHaveBeenCalledWith("config/default_model_changed", next);
    expect(await host.request("session/open", { sessionId })).toMatchObject({ config: current });
    expect(await host.request("session/create", {})).toMatchObject({ config: next });

    await host.shutdown();
    await keys.remove(next.provider);
    host = makeHost();
    expect(await host.request("config/get_default_model", {})).toEqual(next);
    expect(await host.request("session/open", { sessionId })).toMatchObject({ config: current });
    expect(await host.request("session/create", {})).toMatchObject({ config: next });
    expect(apiFetch).not.toHaveBeenCalled();
  } finally { await host.shutdown(); }
});

it("forwards configured model windows through the real default Provider factory into the live budget", async () => {
  const home = await mkdtemp(join(tmpdir(), "sancho-model-window-")); roots.push(home);
  const settings = new SettingsStore(home); await settings.setModel("configured-model");
  await writeFile(settings.filePath, JSON.stringify({ ...await settings.read(), contextWindowByModel: { "configured-model": 20000 } }));
  const auth = new OpenAiSignIn({ homeDirectory: home });
  vi.spyOn(auth, "getValidCredentials").mockResolvedValue({
    accessToken: "fixture-only", accountId: "fixture-account", expiresAt: Date.now() + 60_000, generation: 1,
  });
  const requestFetch = vi.spyOn(subscriptionNetwork, "fetch").mockImplementation(async (url) => {
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({ models: [{ slug: "configured-model", visibility: "list", context_window: 100000 }] });
    }
    expect(url).toBe("https://api.openai.com/v1/responses");
    const event = { type: "response.completed", response: { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, settingsStore: settings, officialAuth: auth, emit() {} });
  try {
    const session = await host.request("session/create", {}) as any;
    expect(await host.request("connection/check", { sessionId: session.session.id })).toMatchObject({
      ok: true, catalog: { provider: "chatgpt", currentModel: "configured-model", models: [{ id: "configured-model" }] },
    });
    expect(requestFetch).toHaveBeenCalledTimes(1);
    await host.request("turn/start", { sessionId: session.session.id, message: "test actual budget wiring" });
    await vi.waitFor(async () => {
      const opened = await host.request("session/open", { sessionId: session.session.id }) as any;
      expect(opened.state.phase).toBe("completed"); expect(opened.state.contextBudget).toMatchObject({ model: "configured-model", contextWindow: 20000, source: "configured" });
    });
  } finally { await host.shutdown(); }
});

it("opts a single idle session into long context while preserving its journal and restart behavior", async () => {
  const home = await mkdtemp(join(tmpdir(), "sancho-long-context-"));
  roots.push(home);
  const model = "gpt-6.2-sol";
  const settings = new SettingsStore(home);
  const keys = new ProviderKeyStore(home, { get: async () => Buffer.alloc(32, 42) });
  const auth = new OpenAiSignIn({ homeDirectory: home });
  vi.spyOn(auth, "read").mockResolvedValue({ accountId: "fixture-chatgpt", signedIn: true, planAccess: true, active: true });
  const completed = new Set<string>();
  const apiFetch: typeof fetch = vi.fn(async (input, init) => {
    if (init?.method !== "POST") {
      expect(String(input)).toBe("https://api.openai.com/v1/models");
      return Response.json({ data: [{ id: model }] });
    }
    expect(String(input)).toBe("https://api.openai.com/v1/responses");
    const event = { type: "response.completed", response: { status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ] } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const makeHost = () => new RuntimeHost({
    homeDirectory: home, defaultWorkspace: home, settingsStore: settings, providerKeys: keys, officialAuth: auth, apiFetch,
    emit(method, params) {
      if (method === "turn/completed") completed.add((params as { runId: string }).runId);
    },
  });
  let host = makeHost();
  try {
    await keys.save("openai", "fixture-only");
    await settings.setModel(model, "openai");
    const { session: { id: sessionId } } = await host.request("session/create", {}) as { session: { id: string } };
    const open = () => host.request("session/open", { sessionId }) as Promise<{
      config: { model: string; provider: string; longContext?: boolean };
      state: { contextBudget?: { inputLimit: number; compactThreshold: number } };
    }>;
    const turn = async (message: string) => {
      const { runId } = await host.request("turn/start", { sessionId, message }) as { runId: string };
      await vi.waitFor(() => expect(completed.has(runId)).toBe(true));
      return (await open()).state.contextBudget!;
    };

    expect((await open()).config.longContext).toBeUndefined();
    await expect(host.request("config/set_model", { sessionId, model, longContext: "yes" })).rejects.toMatchObject({ code: -32602 });
    const defaultBudget = await turn("Use the standard-price budget.");
    expect(defaultBudget.inputLimit).toBeLessThanOrEqual(272_000);
    expect(defaultBudget.compactThreshold).toBeLessThanOrEqual(defaultBudget.inputLimit);
    const journalPath = join(home, "sessions", `${sessionId}.jsonl`);
    const originalJournal = await readFile(journalPath, "utf8");

    expect(await host.request("config/set_model", { sessionId, model, longContext: true }))
      .toMatchObject({ longContext: true, historyReset: false });
    expect(await host.request("config/set_effort", { sessionId, effort: "high" }))
      .toMatchObject({ longContext: true, reasoningEffort: "high" });
    expect(await host.request("config/set_model", { sessionId, model })).toMatchObject({ longContext: true });
    expect(await readFile(journalPath, "utf8")).toBe(originalJournal);

    await host.shutdown();
    host = makeHost();
    expect((await open()).config).toMatchObject({ provider: "openai", model, longContext: true });
    expect((await turn("Use the full technical budget.")).inputLimit).toBeGreaterThan(272_000);
    await host.request("config/set_model", { sessionId, model: "gpt-6.1-terra" });
    expect((await open()).config.longContext).toBeUndefined();
    await host.request("config/set_model", { sessionId, model, longContext: true });
    await host.request("config/set_model", { sessionId, provider: "chatgpt", model });
    expect((await open()).config).toMatchObject({ provider: "chatgpt", model });
    expect((await open()).config.longContext).toBeUndefined();

    await host.request("config/set_model", { sessionId, provider: "openai", model, longContext: true });
    await host.request("config/set_model", { sessionId, model, longContext: false });
    expect((await open()).config.longContext).toBeUndefined();
  } finally { await host.shutdown(); }
});

it("opens an old ChatGPT session without reading retired credentials or rewriting history", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "sancho-retired-chatgpt-"))); roots.push(home);
  const settings = new SettingsStore(home);
  const retiredAuth = join(home, "auth.json");
  await writeFile(retiredAuth, "undecodable old credential");
  await writeFile(settings.filePath, JSON.stringify({
    version: 2,
    sessionModels: { "existing-session": { provider: "chatgpt-legacy", model: "gpt-5.4" } },
  }));
  const journal = new FileEventJournal({ sessionId: "existing-session", directory: join(home, "sessions") });
  const controller = new SessionController({ sessionId: "existing-session", cwd: home, journal });
  await controller.recordAssistantTurn({
    provider: "chatgpt-legacy", model: "gpt-5.4", text: "Reply from the old route.", toolCalls: [],
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply from the old route." }] }],
  });
  const storedJournal = await readFile(journal.filePath, "utf8");
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, settingsStore: settings, emit() {} });
  try {
    expect(await host.request("auth/status", {})).toEqual({ loggedIn: false });
    const inventory = await host.request("providers/list", {}) as { providers: { id: string; configured: boolean }[] };
    expect(inventory.providers.filter(provider => provider.id.startsWith("chatgpt"))).toEqual([
      { id: "chatgpt", label: "ChatGPT", configured: false },
    ]);
    expect(await host.request("session/open", { sessionId: "existing-session" })).toMatchObject({
      config: { provider: "chatgpt", model: "gpt-6.2-sol" },
      transcript: [{ kind: "assistant", text: "Reply from the old route." }],
    });
    await expect(host.request("models/list", { provider: "chatgpt-legacy" })).rejects.toThrow("Unknown model provider.");
    expect(await readFile(retiredAuth, "utf8")).toBe("undecodable old credential");
    expect(await readFile(journal.filePath, "utf8")).toBe(storedJournal);
  } finally { await host.shutdown(); }
});
