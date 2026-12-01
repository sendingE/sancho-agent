import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider } from "../src/core/types.js";
import { ProviderError, ProviderOperationError, LocalCallbackError, classifyProviderError } from "../src/runtime/provider-error.js";
import { formatProviderErrorSummary, providerErrorSummary, providerOperation, localCredentialOperation } from "../src/runtime/provider-error-summary.js";
import { summarizeContext } from "../src/runtime/model-compactor.js";
import { retryDelay } from "../src/runtime/provider-retry.js";
import { safeDiagnostic, safeDiagnosticData } from "../src/security/log-redaction.js";
import { withProviderDiagnostics } from "../src/providers/connections.js";
import type { InteractiveModelProvider } from "../src/providers/connected-provider.js";
import { ConnectedApiProvider } from "../src/providers/connected-provider.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { errorResponse } from "../src/runtime-host/protocol.js";
import { TerminalUi } from "../src/ui/terminal-ui.js";

// Arbitrary prose intentionally has no secret-field labels: redaction alone is insufficient.
const privateText = "synthetic-provider-body-must-never-be-public";
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function temporary() { const root = await mkdtemp(join(tmpdir(), "sancho-provider-summary-")); roots.push(root); return root; }
const base = { instructions: "test", input: [], tools: [], sessionId: "summary-fixture" };
const catalog = { models: [], fetchedAt: Date.now(), authority: "configured" };
function provider(error: unknown): InteractiveModelProvider {
  return { model: "fixture-model", reasoningEffort: undefined, setModel(model) { this.model = model; }, setReasoningEffort(value) { this.reasoningEffort = value; },
    async listModels() { return catalog as any; }, async getContextLimits() { return { source: "configured", contextWindow: 1_000_000, identity: "fixture" }; },
    async respond() { throw error; }, async generateImage() { throw error; } };
}
async function caught(operation: () => Promise<unknown>) { try { await operation(); throw new Error("expected failure"); } catch (error) { return error; } }
const known = () => new ProviderError(privateText, { status: 429, code: "insufficient_quota", type: privateText, requestId: "req_fixture123", cause: new Error(privateText) });

describe("safe provider projection", () => {
  it.each([
    [401, undefined, "authenticate"], [403, undefined, "did not allow"], [429, "insufficient_quota", "billing limit"],
    [429, undefined, "limiting requests"], [503, undefined, "temporarily unavailable"], [404, undefined, "unknown reason"],
    [400, "context_length_exceeded", "context limit"], [404, "model_not_found", "model is unavailable"],
    [400, "invalid_argument", "request parameters"], [400, "subscription_sharing_unsupported_capability", "capability"],
    [undefined, "configuration_changed", "connection or account changed"], [undefined, "invalid_model_catalog", "invalid model catalog"],
  ])("uses authored cause and next step for %s / %s", (status, code, expected) => {
    const error = new ProviderError(privateText, { status: status as number | undefined, code: code as string | undefined });
    const text = safeDiagnostic(error); expect(text).toContain(expected); expect(text).not.toContain(privateText);
  });
  it("keeps only valid status, exact recognized code and validated request ID", () => {
    expect(providerErrorSummary(known())?.details).toEqual({ status: 429, code: "insufficient_quota", requestId: "req_fixture123" });
    const error = new ProviderError(privateText, { status: 451, code: privateText, type: privateText, requestId: "req_unsafe\nbody" });
    expect(providerErrorSummary(error)).toEqual({ message: expect.stringContaining("unknown reason"), details: { status: 451 } });
    expect(safeDiagnosticData({ nested: [known()], body: new ProviderError(privateText, { status: NaN, requestId: privateText }) })).toEqual({ nested: [safeDiagnostic(known())], body: expect.stringContaining("unknown reason") });
    for (const status of [0, 200, 399, 600, Infinity, 429.5, "401"] as any[]) expect(providerErrorSummary(new ProviderError(privateText, { status }))?.details).toEqual({});
  });
  it("does not forward param, type, response, cause or enumerable custom properties", () => {
    const error = Object.assign(known(), { param: privateText, response: { body: privateText }, extra: privateText });
    expect(JSON.stringify(safeDiagnosticData({ error }))).not.toContain(privateText);
    expect(safeDiagnostic(error)).toBe(formatProviderErrorSummary(error));
    expect(safeDiagnostic(error)).not.toContain("type");
  });
  it("fails closed for malformed diagnostic getters without leaking the original body", () => {
    const facts = Object.defineProperty({}, "status", { get() { throw new Error(privateText); } });
    expect(safeDiagnostic(new ProviderError(privateText, facts))).toContain("unknown reason");
    expect(safeDiagnostic(new ProviderError(privateText, facts))).not.toContain(privateText);
  });
  it("recognizes transport TLS and incomplete outcomes without printing causes", () => {
    expect(safeDiagnostic(new ProviderError(privateText, { network: true, cause: Object.assign(new Error(privateText), { code: "CERT_HAS_EXPIRED" }) }))).toContain("TLS connection");
    expect(safeDiagnostic(new ProviderError(privateText, { incompleteReason: "max_output_tokens" }))).toContain("incomplete response");
    expect(safeDiagnostic(new ProviderError(privateText, { incompleteReason: privateText }))).toContain("unknown reason");
  });
});

describe("control semantics and provenance", () => {
  it.each([
    new Error("context length exceeded"), new Error("fetch failed"), "fetch failed", "context length exceeded", undefined, null, 42,
    new ProviderError(privateText, { status: 429, code: "rate_limit_exceeded", retryAfterMs: 3000 }), known(),
    Object.assign(new Error("user stopped"), { name: "AbortError" }), new LocalCallbackError(new Error(privateText)),
  ])("preserves the original classification and retry decision: %s", async original => {
    const before = classifyProviderError(original), delay = retryDelay(original, 0, { maxRetries: 2 });
    const error = await caught(() => providerOperation(() => { throw original; }));
    expect(classifyProviderError(error)).toEqual(before); expect(retryDelay(error, 0, { maxRetries: 2 })).toBe(delay);
    if (original && typeof original === "object") expect(error).toBe(original);
    else expect(error).toBeInstanceOf(ProviderOperationError);
    if (error instanceof ProviderOperationError) expect(error.original).toBe(original);
  });
  it("does not mark unrelated equal text and preserves local credentials/callback errors", async () => {
    const error = await caught(() => providerOperation(() => { throw privateText; }));
    expect(safeDiagnostic(error)).toContain("unknown reason"); expect(safeDiagnostic(new Error(privateText))).toBe(privateText);
    const local = new Error("Unable to read model provider keys. Check that your Keychain is unlocked.");
    expect(await caught(() => providerOperation(() => localCredentialOperation(async () => { throw local; })))).toBe(local);
    expect(providerErrorSummary(local)).toBeUndefined(); expect(safeDiagnostic(local)).toContain("Keychain");
    const callback = new LocalCallbackError(new Error(privateText));
    await caught(() => providerOperation(async () => { throw callback; })); expect(providerErrorSummary(callback)).toBeUndefined();
  });
  it("binds real provider receivers, mutable model/effort and caches observed methods", async () => {
    class ReceiverProvider {
      #model = "first"; reasoningEffort: string | undefined;
      get model() { return this.#model; } set model(value: string) { this.#model = value; }
      setModel(value: string) { this.#model = value; } setReasoningEffort(value: string | undefined) { this.reasoningEffort = value; }
      async listModels() { return catalog as any; } async respond() { this.#model; throw known(); }
    }
    const raw = new ReceiverProvider(), observed = withProviderDiagnostics(raw);
    expect(observed.respond).toBe(observed.respond); observed.setModel("second"); observed.model = "third"; observed.setReasoningEffort("high");
    expect(raw.model).toBe("third"); expect(raw.reasoningEffort).toBe("high");
    expect(safeDiagnostic(await caught(() => observed.respond()))).toContain("billing limit");
  });
});

describe("real public boundaries with synthetic providers", () => {
  it.each(["typed", "plain", "string"])("journal, Host event, RPC and interactive CLI share the summary (%s)", async kind => {
    const error = kind === "typed" ? known() : kind === "plain" ? new Error(privateText) : privateText;
    const root = await temporary(), cwd = join(root, "workspace"); await mkdir(cwd);
    const events: Array<{ method: string; params: any }> = [];
    const host = new RuntimeHost({ homeDirectory: join(root, "home"), defaultWorkspace: cwd, emit: (method, params) => events.push({ method, params }), providerFactory: () => provider(error) });
    try {
      const session = await host.request("session/create", {}) as any;
      await host.request("turn/start", { sessionId: session.session.id, message: "test" });
      await vi.waitFor(() => expect(events.some(event => event.method === "turn/failed")).toBe(true));
      const failed = events.find(event => event.method === "turn/failed")!.params;
      const journal = await readFile(join(root, "home", "sessions", `${session.session.id}.jsonl`), "utf8");
      expect(journal).not.toContain(privateText); expect(JSON.stringify(events)).not.toContain(privateText);
      const record = journal.trim().split("\n").map(line => JSON.parse(line)).find(record => record.type === "run_failed");
      expect(record.details.error).toBe(failed.message);
      const normalized = await caught(() => providerOperation(() => { throw error; }));
      expect(errorResponse(1, normalized).error.message).toBe(failed.message);
      const input = new PassThrough(); let output = "";
      const terminal = new TerminalUi({ input, output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }) });
      const loop = new AgentLoop({ provider: provider(error), cwd, sessionId: `cli-${kind}`, approve: async () => false });
      const chat = terminal.chat(loop, provider(error), cwd);
      input.write("test\n"); await vi.waitFor(() => expect(output).toContain(failed.message));
      input.write("/exit\n"); await chat; await loop.dispose(); terminal.close();
      expect(output).not.toContain(privateText);
    } finally { await host.shutdown(); }
  });
  it.each(["listModels", "getContextLimits", "generateImage"])("observes plain failures from %s without exporting provider prose", async method => {
    const raw = provider(new Error(privateText)); (raw as any)[method] = async () => { throw new Error(privateText); };
    const observed = withProviderDiagnostics(raw);
    const error = await caught(() => (observed as any)[method]());
    expect(errorResponse(1, error).error.message).toBe(safeDiagnostic(error)); expect(safeDiagnostic(error)).not.toContain(privateText);
  });
  it("keeps image failure terminal/single-attempt and journals only its safe summary", async () => {
    const root = await temporary(), cwd = join(root, "workspace"); await mkdir(cwd);
    const events: Array<{ method: string; params: any }> = [], raw = provider(known()); let calls = 0;
    raw.generateImage = vi.fn().mockRejectedValue(known());
    raw.respond = async () => { calls++; return { text: "", toolCalls: [{ callId: "image-fixture", name: "generate_image", arguments: { prompt: "flower" }, rawArguments: '{"prompt":"flower"}' }], outputItems: [{ type: "function_call", call_id: "image-fixture", name: "generate_image", arguments: '{"prompt":"flower"}' }] }; };
    const host = new RuntimeHost({ homeDirectory: join(root, "home"), defaultWorkspace: cwd, emit: (method, params) => events.push({ method, params }), providerFactory: () => raw });
    try {
      const session = await host.request("session/create", {}) as any;
      await host.request("session/permissions/set_preset", { sessionId: session.session.id, preset: "auto-edit" });
      await host.request("turn/start", { sessionId: session.session.id, message: "generate flower" });
      await vi.waitFor(() => expect(events.some(e => ["turn/completed", "turn/failed"].includes(e.method))).toBe(true));
      const journal = await readFile(join(root, "home", "sessions", `${session.session.id}.jsonl`), "utf8");
      expect(journal).toContain(safeDiagnostic(known())); expect(journal).not.toContain(privateText); expect(JSON.stringify(events)).not.toContain(privateText);
      expect(raw.generateImage).toHaveBeenCalledTimes(1); expect(calls).toBe(1);
    } finally { await host.shutdown(); }
  });
});

it.each(["api", "signin"])("captures HTTP facts through the actual %s adapter", async kind => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { message: privateText, code: "insufficient_quota", type: privateText, param: privateText } }, { status: 429, headers: { "x-request-id": "req_fixture123", "retry-after": "3" } }));
  let selected: ModelProvider;
  if (kind === "api") selected = new ConnectedApiProvider("openai", "fixture", async () => ({ key: "fixture", identity: "fixture" }), {}, fetcher);
  else selected = new OpenAiSignInProvider({ auth: { getValidCredentials: async () => ({ accessToken: "fixture", accountId: "fixture", generation: 1 }) } as any, model: "fixture", fetchImplementation: fetcher });
  const error = await caught(() => selected.respond(base));
  expect(providerErrorSummary(error)?.details).toEqual({ status: 429, code: "insufficient_quota", requestId: "req_fixture123" });
  expect(safeDiagnostic(error)).not.toContain(privateText); expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([503, 429, 401, 403, 404])("does not infer a network failure from plain HTTP %s", async status => {
  for (const value of [new Error(`HTTP ${status} ${privateText}`), `HTTP ${status} ${privateText}`]) {
    const error = await caught(() => providerOperation(() => { throw value; }));
    const text = safeDiagnostic(error); expect(text).toContain(`HTTP ${status}`); expect(text).not.toContain(privateText); expect(text).not.toContain("network or proxy");
  }
});
it.each(["ContextBudgetError", "LocalCallbackError", "AbortError"])("does not trust a provider-supplied local-looking name: %s", async name => {
  const original = Object.assign(new Error(privateText), { name });
  const error = await caught(() => providerOperation(() => { throw original; }));
  expect(error).toBe(original); expect(classifyProviderError(error)).toEqual(classifyProviderError(original));
  expect(safeDiagnostic(error)).not.toContain(privateText);
});
it("observes direct compactor metadata failure when the caller supplied no budget", async () => {
  const raw = provider(new Error(privateText)); raw.getContextLimits = async () => { throw new Error(privateText); };
  const error = await caught(() => summarizeContext(raw, {} as any, "test"));
  expect(safeDiagnostic(error)).not.toContain(privateText);
});
it.each(["http", "network", "parse"])("sign-in fixed fallback warnings stay safe for resolved discovery failures: %s", async kind => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => {
    if (kind === "network") throw new Error(privateText);
    if (kind === "parse") return new Response(privateText, { status: 200 });
    return Response.json({ error: { message: privateText, code: "server_error" } }, { status: 503, headers: { "x-request-id": "req_fixture123" } });
  });
  const selected = new OpenAiSignInProvider({ auth: { getValidCredentials: async () => ({ accessToken: "fixture", accountId: "fixture", generation: 1 }) } as any, model: "fixture", fetchImplementation: fetcher });
  const result = await selected.listModels();
  expect(result.authority).toBe("bundled_fallback"); expect(result.stale).toBe(true); expect(result.warning).not.toContain(privateText);
  expect(result.warning).toContain("have not been verified for your account");
});

it("in-flight signal cancellation retains aborted phase and has a safe cancellation reason", async () => {
  const root = await temporary(), cwd = join(root, "workspace"); await mkdir(cwd);
  let started!: () => void; const start = new Promise<void>(resolve => { started = resolve; });
  const selected = provider(new Error(privateText));
  selected.respond = request => new Promise((_resolve, reject) => { started(); request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true }); });
  const loop = new AgentLoop({ provider: selected, cwd, sessionId: "cancellation-summary", journal: new FileEventJournal({ sessionId: "cancellation-summary", directory: join(root, "sessions") }), approve: async () => false });
  const controller = new AbortController();
  const running = caught(() => loop.run("test", { signal: controller.signal }));
  await start; controller.abort(new DOMException(privateText, "AbortError"));
  const error = await running;
  expect(classifyProviderError(error).category).toBe("cancelled"); expect(loop.state().phase).toBe("aborted");
  expect(safeDiagnostic(error)).toContain("request was cancelled"); expect(safeDiagnostic(error)).not.toContain(privateText);
  const journal = await readFile(join(root, "sessions", "cancellation-summary.jsonl"), "utf8");
  expect(journal).toContain(safeDiagnostic(error)); expect(journal).not.toContain(privateText);
  await loop.dispose();
});
