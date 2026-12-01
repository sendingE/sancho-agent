import { describe, it, expect, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn, JsonObject } from "../src/core/types.js";
import { AgentStepper } from "../src/runtime/agent-stepper.js";
import { ContextManager, contextHash } from "../src/runtime/context-manager.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { JournalWriteError } from "../src/runtime/journal-error.js";
import { ProviderError, classifyProviderError, parseRetryAfter } from "../src/runtime/provider-error.js";
import { retryDelay, retryOptions, waitForRetry } from "../src/runtime/provider-retry.js";

const summary = "## Goal\n修复测试\n## Constraints & Preferences\n不发布\n## Progress\n### Done\n已读取\n### In Progress\n验证\n### Blocked\n无\n## Key Decisions\n保留接口\n## Next Steps\n测试\n## Critical Context\nsrc/app.ts";
const msg = (text: string): JsonObject => ({ role: "user", content: [{ type: "input_text", text }] });
const turn = (text = summary): ProviderTurn => ({ status: "completed", text, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], usage: { total_tokens: 5 } });
const base = { sessionId: "c03", instructions: "main", tools: [] };
const history = () => [msg("old " .repeat(2000)), msg("other ".repeat(1000)), msg("tail-a"), msg("tail-b")];
const manager = () => new ContextManager({ maxInputCharacters: 3000, minimumRecentItems: 2, summaryCharacters: 1500 });
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
class Provider implements ModelProvider {
  model = "fixture"; identity = "account-a"; reasoningEffort = "medium";
  requests: ProviderRequest[] = [];
  handler: (request: ProviderRequest, n: number, delta?: (text: string) => void) => ProviderTurn | Promise<ProviderTurn> = () => turn();
  async getContextLimits() { return { contextWindow: 200_000, maxOutputTokens: 128_000, identity: this.identity, source: "account_live" as const }; }
  async respond(request: ProviderRequest, delta?: (text: string) => void) { this.requests.push(structuredClone({ ...request, signal: undefined })); return this.handler(request, this.requests.length, delta); }
}
async function seeded(id = crypto.randomUUID()) {
  const journal = new MemoryEventJournal(id), controller = new SessionController({ sessionId: id, cwd: "/workspace", journal });
  for (const message of ["old ".repeat(2000), ...Array.from({ length: 10 }, (_, i) => `recent-${i}`)]) await controller.appendUserMessage(message);
  const provider = new Provider();
  const loop = new AgentLoop({ provider, journal, sessionId: id, cwd: "/workspace", approve: async () => false, retry: { initialDelayMs: 0 } });
  await loop.initialize();
  return { journal, controller, provider, loop };
}

describe("C03 classification and waiting", () => {
  it.each([
    [new ProviderError("503 diagnostic", { status: 401 }), "authentication"],
    [new Error("401 unauthorized, diagnostic 503"), "authentication"],
    [new ProviderError("try later", { status: 429, code: "insufficient_quota", retryAfterMs: 0 }), "quota"],
    [new Error("429 usage_limit_reached"), "quota"],
    [new ProviderError("too many tokens", { status: 429, code: "rate_limit_exceeded" }), "rate_limit"],
    [new ProviderError("bad", { status: 400, code: "context_length_exceeded" }), "overflow"],
    [new ProviderError("context window diagnostic", { status: 400, type: "invalid_request_error" }), "invalid"],
    [new ProviderError("context limit", { incompleteReason: "max_output_tokens" }), "incomplete"],
    [new Error("request failed", { cause: Object.assign(new Error("wrapped"), { code: "ECONNRESET" }) }), "transient"],
    [new ProviderError("context window diagnostic", { status: 503, code: "server_error" }), "transient"],
    [new ProviderError("rate limit exceeded diagnostic", { status: 400, code: "invalid_request_error" }), "invalid"],
    [new ProviderError("network diagnostic", { status: 501, code: "not_implemented" }), "unknown"],
    [new ProviderError("retry", { status: 429, code: "invalid_request_error", retryAfterMs: 0 }), "invalid"],
  ])("classifies %s as %s", (error, category) => { expect(classifyProviderError(error).category).toBe(category); });

  it("does not retry unknown 429, quotas, or an excessive server wait", () => {
    const options = retryOptions({ initialDelayMs: 0 });
    for (const error of [new ProviderError("unknown", { status: 429 }), new ProviderError("usage_limit_reached", { status: 429 }), new ProviderError("busy", { status: 503, retryAfterMs: 60_001 })]) expect(retryDelay(error, 0, options)).toBeUndefined();
    expect(retryDelay(new ProviderError("short", { status: 429, code: "rate_limit_exceeded" }), 0, options)).toBe(0);
    expect(retryDelay(new ProviderError("busy", { status: 503, retryAfterMs: 1300 }), 0, options)).toBe(1300);
    expect(retryDelay(new Error("503 busy"), 2, options)).toBeUndefined();
  });
  it("parses Retry-After seconds/date and rejects invalid numbers", () => {
    expect(parseRetryAfter("2.5")).toBe(2500);
    expect(parseRetryAfter("Thu, 01 Jan 1970 00:00:04 GMT", 1000)).toBe(3000);
    expect(parseRetryAfter("-1")).toBeUndefined();
    expect(parseRetryAfter("+1")).toBeUndefined();
    expect(parseRetryAfter("Jan 1")).toBeUndefined();
    expect(parseRetryAfter("Sun Nov  8 10:00:00 2026", Date.parse("2026-11-08T09:00:00Z"))).toBe(3_600_000);
    expect(parseRetryAfter("nonsense")).toBeUndefined();
  });
  it.each([NaN, Infinity, -1, 1.5])("rejects invalid retry configuration %s", value => {
    expect(() => retryOptions({ maxRetries: value })).toThrow();
    expect(() => new AgentStepper({ provider: new Provider(), maxProviderAttempts: value })).toThrow();
  });
  it("cancels while waiting without waiting for the delay", async () => {
    const controller = new AbortController();
    const waiting = waitForRetry(60_000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("C03 bounded retries and isolation", () => {
  it("caps a default business step at 12 respond calls including both summary triggers", async () => {
    let business = 0, summaries = 0;
    const provider: ModelProvider = { model: "fake", async respond(request) {
      if (request.instructions === "task") {
        business++; if (business === 1 || business === 3) throw new ProviderError("busy", { status: 503 });
        if (business === 2) throw new ProviderError("overflow", { code: "context_length_exceeded" });
        return turn("done");
      }
      summaries++; const n = (summaries - 1) % 4 + 1;
      if (n === 1 || n === 3) throw new ProviderError("busy", { status: 503 });
      if (n === 2) throw new ProviderError("overflow", { code: "context_length_exceeded" });
      return turn(summaries === 4 ? summary.replace("修复测试", `修复测试${"x".repeat(500)}`) : summary);
    } };
    // The source exceeds 10k characters; the deliberately large retained tail
    // fits below that cap. Keep the retry-composition test separate from rejection.
    const result = await new AgentStepper({ provider, contextManager: new ContextManager({ maxInputCharacters: 10_000 }), contextBudget: { keepRecentTokens: 2000 }, retry: { initialDelayMs: 0 } }).step({ ...base, instructions: "task", input: Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `${i} ${"x".repeat(1000)}` })) });
    expect([summaries, business]).toEqual([8, 4]);
    expect(result.context.finalCharacters).toBeLessThanOrEqual(10_000);
  });
  it("retries a summary with identical prepared input, and never streams it", async () => {
    const provider = new Provider(), notices: unknown[] = [], streams: unknown[] = [];
    provider.handler = (request, n, stream) => { streams.push(stream); if (n < 3) throw new ProviderError("busy", { status: 503 }); return turn(request.instructions === base.instructions ? "answer" : summary); };
    const stepper = new AgentStepper({ provider, contextManager: manager(), contextBudget: { keepRecentTokens: 128 }, retry: { initialDelayMs: 0 } });
    await stepper.step({ ...base, input: history(), onRetry: (_n, _reason, _wait, notice) => { notices.push(notice); } });
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests[0]!.input).toEqual(provider.requests[1]!.input);
    expect(provider.requests[1]!.input).toEqual(provider.requests[2]!.input);
    expect(streams.slice(0, 3)).toEqual([undefined, undefined, undefined]);
    expect(notices).toHaveLength(2);
  });
  it("shares a four-call summary ceiling across overflow and temporary failures", async () => {
    const provider = new Provider();
    provider.handler = (_request, n) => { throw n % 2 ? new ProviderError("overflow", { code: "context_length_exceeded" }) : new Error("503 temporary"); };
    const long = Array.from({ length: 20 }, (_, i) => msg(`group-${i} ${"old ".repeat(400)}`));
    await expect(new AgentStepper({ provider, contextManager: manager(), contextBudget: { keepRecentTokens: 1 }, retry: { initialDelayMs: 0 } }).step({ ...base, input: long })).rejects.toThrow();
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests[1]!.input).toEqual(provider.requests[2]!.input);
    expect(JSON.stringify(provider.requests[3]!.input).length).toBeLessThan(JSON.stringify(provider.requests[2]!.input).length);
  });
  it("allows two temporary retries plus a separate single overflow recovery", async () => {
    const provider = new Provider(); let business = 0, summaries = 0;
    provider.handler = request => {
      if (request.instructions !== base.instructions) { summaries++; return turn(); }
      business++;
      if (business <= 2) throw new Error("503 temporary");
      if (business === 3) throw new ProviderError("overflow", { code: "context_length_exceeded" });
      return turn("done");
    };
    await new AgentStepper({ provider, retry: { initialDelayMs: 0 } }).step({ ...base, input: history() });
    expect(business).toBe(4); expect(summaries).toBe(1);
  });
  it("does not treat callback/journal failures as temporary API errors", async () => {
    const provider = new Provider();
    const stepper = new AgentStepper({ provider, contextManager: manager(), retry: { initialDelayMs: 0 } });
    await expect(stepper.step({ ...base, input: history(), recordSummaryUsage: () => { throw new Error("503 disk error"); } })).rejects.toThrow("disk");
    expect(provider.requests).toHaveLength(1);
    provider.requests.length = 0;
    await expect(stepper.step({ ...base, input: [msg("short")], onAttempt: attempt => { if (attempt.phase === "completed") throw new Error("503 callback"); } })).rejects.toThrow("callback");
    expect(provider.requests).toHaveLength(1);
  });
  it("separates failed streaming attempts and only returns the completed answer", async () => {
    const provider = new Provider(), events: string[] = [];
    provider.handler = (_r, n, delta) => { delta?.(n === 1 ? "partial" : "answer"); if (n === 1) throw new Error("ECONNRESET"); return turn("answer"); };
    const result = await new AgentStepper({ provider, retry: { initialDelayMs: 0 } }).step({ ...base, input: [msg("short")], onTextDelta: text => events.push(text), onAttempt: item => events.push(`${item.attempt}:${item.phase}`) });
    expect(events).toEqual(["1:started", "partial", "1:failed", "2:started", "answer", "2:completed"]);
    expect(result.turn.text).toBe("answer");
  });
  it("does not retry a local streaming callback error that resembles a network failure", async () => {
    const provider = new Provider(); provider.handler = (_r, _n, delta) => { delta?.("partial"); return turn("answer"); };
    await expect(new AgentStepper({ provider, retry: { initialDelayMs: 0 } }).step({ ...base, input: [msg("short")], onTextDelta: () => { throw new Error("ECONNRESET writing UI"); } })).rejects.toMatchObject({ name: "LocalCallbackError" });
    expect(provider.requests).toHaveLength(1);
  });
  it("checks time/token policy before sleeping and before installing", async () => {
    const provider = new Provider(); provider.handler = () => { throw new ProviderError("busy", { status: 503, retryAfterMs: 1000 }); };
    await expect(new AgentStepper({ provider }).step({ ...base, input: [msg("short")], beforeProviderCall: wait => { if (wait) throw new Error("remaining time insufficient"); } })).rejects.toThrow("remaining time");
    expect(provider.requests).toHaveLength(1);
  });
});

describe("C03 manual operation queue", () => {
  it("empty history is a no-op with no model call", async () => {
    const provider = new Provider(), events: string[] = [];
    const loop = new AgentLoop({ provider, cwd: "/workspace", approve: async () => false });
    await loop.compact("", { onCompaction: event => events.push(event.status) }); await loop.waitForIdle();
    expect(events).toEqual(["queued", "running", "noop"]); expect(provider.requests).toHaveLength(0);
  });
  it.each(["not_committed", "committed", "unknown"] as const)("manual compaction preserves %s save facts without retrying", async writeState => {
    const { loop, journal, provider } = await seeded(); const append = journal.append.bind(journal);
    vi.spyOn(journal, "append").mockImplementation(async record => {
      if (record.type !== "context_compacted") return append(record);
      if (writeState === "committed") await append(record);
      throw new JournalWriteError(record, new Error("503 local disk"), writeState);
    });
    await loop.compact(); await expect(loop.waitForIdle()).rejects.toBeInstanceOf(JournalWriteError);
    expect(provider.requests).toHaveLength(1);
    expect(loop.state().contextSummary).toBe(writeState === "committed" ? summary : null);
    expect(loop.state().persistenceError?.writeState).toBe(writeState);
  });
  it("manual compaction records returned usage but does not install after exhausting its own budget", async () => {
    const { journal, provider } = await seeded();
    const loop = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false, maxTotalTokens: 4 });
    await loop.compact(); await expect(loop.waitForIdle()).rejects.toThrow("exceeded");
    expect(loop.state().usage.totalTokens).toBe(5); expect(loop.state().contextSummary).toBeNull(); expect(provider.requests).toHaveLength(1);
  });
  it("does not reuse a finished driver's aborted signal for a later independently queued task", async () => {
    const { loop, provider } = await seeded(), signal = new AbortController(); provider.handler = async request => { request.signal?.throwIfAborted(); return turn("done"); };
    await loop.run("first", { signal: signal.signal }); signal.abort();
    await loop.enqueue("second"); await loop.waitForIdle();
    expect(provider.requests).toHaveLength(2); expect(loop.state().queuePaused).toBe(false);
  });
  it("keeps task/compact/task FIFO, uses completed history and does not fake a chat message", async () => {
    const { loop, provider, journal } = await seeded(), started = gate(), release = gate();
    const order: string[] = [];
    provider.handler = async request => {
      const kind = request.tools.length ? "task" : "summary"; order.push(kind);
      if (order.length === 1) { started.resolve(); await release.promise; }
      return turn(kind === "summary" ? summary : `task-${order.length}`);
    };
    const running = loop.run("first"); await started.promise;
    await loop.enqueue("second");
    const admitted = await loop.compact("keep file names");
    await loop.enqueue("third");
    expect(admitted.status).toBe("queued"); expect(order).toEqual(["task"]);
    release.resolve(); await running;
    expect(order).toEqual(["task", "task", "summary", "task"]);
    expect(JSON.stringify(provider.requests[2]!.input)).toContain("keep file names");
    expect(JSON.stringify(loop.history())).not.toContain("/compact");
    expect((await journal.read()).filter(item => item.type === "run_started")).toHaveLength(3);
    expect((await journal.read()).find(item => item.type === "context_compacted")?.details).toMatchObject({ runId: null, operationId: admitted.id });
    expect(loop.state().compactions[0]!.status).toBe("completed");
  });
  it("uses installed history plus full configuration for no-op, including after reload", async () => {
    const { loop, provider, journal } = await seeded();
    await loop.compact(); await loop.waitForIdle(); expect(provider.requests).toHaveLength(1);
    await loop.compact(); await loop.waitForIdle(); expect(provider.requests).toHaveLength(1);
    const reopened = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false });
    await reopened.initialize(); await reopened.compact(); await reopened.waitForIdle(); expect(provider.requests).toHaveLength(1);
    // A changed focus invalidates the no-op even when the resulting summary cannot shrink further.
    await reopened.compact("different focus"); await reopened.waitForIdle().catch(() => undefined);
    expect(provider.requests).toHaveLength(2);
  });
  it("cancels one queued operation without cancelling the running business turn", async () => {
    const { loop, provider } = await seeded(), started = gate(), release = gate();
    provider.handler = async () => { started.resolve(); await release.promise; return turn("done"); };
    const running = loop.run("first"); await started.promise;
    const pending = await loop.compact(); await loop.cancelCompaction(pending.id);
    release.resolve(); await running;
    expect(provider.requests).toHaveLength(1); expect(loop.state().queuePaused).toBe(false);
  });
  it("stops the active summary and pauses later tasks until explicit resume", async () => {
    const { loop, provider } = await seeded(), started = gate();
    provider.handler = request => new Promise((_resolve, reject) => { started.resolve(); request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true }); });
    await loop.compact(); await started.promise;
    await loop.enqueue("later task"); loop.cancel();
    await expect(loop.waitForIdle()).rejects.toMatchObject({ name: "AbortError" });
    expect(loop.state().queuePaused).toBe(true); expect(provider.requests).toHaveLength(1);
    await expect(loop.run("cannot jump queue")).rejects.toThrow("queue is paused");
    provider.handler = () => turn("later done"); await loop.resumeQueue();
    expect(provider.requests).toHaveLength(2); expect(loop.pendingInputs()).toEqual([]);
  });
  it("does not execute restored maintenance until the user explicitly resumes", async () => {
    const { journal, controller, provider } = await seeded();
    const binding = await new AgentStepper({ provider }).identity();
    await controller.queueCompaction("", binding);
    const resumed = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false });
    await resumed.initialize(); await resumed.runQueued();
    expect(resumed.state().queuePaused).toBe(true); expect(provider.requests).toHaveLength(0);
    await resumed.resumeQueue(); expect(provider.requests).toHaveLength(1);
  });
  it("pauses follow-ups after an interrupted running compaction even without another queued compact", async () => {
    const { journal, controller, provider } = await seeded();
    await controller.queueCompaction("", await new AgentStepper({ provider }).identity());
    await controller.beginNextOperation("unused");
    await controller.admitInput({ text: "later", delivery: "follow_up" });
    const resumed = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false });
    await resumed.initialize(); await resumed.runQueued();
    expect(resumed.state().queuePaused).toBe(true); expect(provider.requests).toHaveLength(0);
    expect(resumed.state().compactions[0]!.status).toBe("failed");
  });
  it("rejects account/effort changes at the queue head and retains history", async () => {
    const { journal, controller, provider } = await seeded(), before = contextHash(controller.history());
    await controller.queueCompaction("", await new AgentStepper({ provider }).identity());
    provider.identity = "account-b";
    const resumed = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false });
    await resumed.initialize();
    await expect(resumed.resumeQueue()).rejects.toThrow("different account");
    expect(provider.requests).toHaveLength(0); expect(contextHash(resumed.history())).toBe(before);
  });
  it("cancels during compaction_started persistence without sending a summary", async () => {
    const { loop, provider, journal } = await seeded(), started = gate(), release = gate();
    const append = journal.append.bind(journal);
    vi.spyOn(journal, "append").mockImplementation(async record => { if (record.type === "compaction_started") { started.resolve(); await release.promise; } return append(record); });
    const item = await loop.compact(); await started.promise;
    const cancelling = loop.cancelCompaction(item.id); release.resolve(); await cancelling;
    await expect(loop.waitForIdle()).rejects.toMatchObject({ name: "AbortError" });
    expect(provider.requests).toHaveLength(0); expect(loop.state().compactions[0]!.status).toBe("cancelled");
  });
  it("does not admit an old in-flight compact request across reset", async () => {
    const { loop, provider } = await seeded(), entered = gate(), release = gate();
    const original = provider.getContextLimits.bind(provider);
    vi.spyOn(provider, "getContextLimits").mockImplementationOnce(async () => { entered.resolve(); await release.promise; return original(); });
    const pending = loop.compact(); const rejected = expect(pending).rejects.toThrow("Session changed");
    await entered.promise; const reset = loop.reset(); release.resolve(); await reset; await rejected;
    expect(loop.pendingCompactions()).toEqual([]); expect(provider.requests).toHaveLength(0);
  });
  it("reserves the driver synchronously against simultaneous run calls", async () => {
    const { loop, provider } = await seeded(); provider.handler = () => turn("done");
    const running = loop.run("one"); await expect(loop.run("two")).rejects.toThrow("already running"); await running;
    expect(provider.requests).toHaveLength(1);
  });
  it("does not let a new run overtake a compaction waiting for identity resolution", async () => {
    const { loop, provider } = await seeded(), entered = gate(), release = gate(), order: string[] = [];
    const original = provider.getContextLimits.bind(provider);
    vi.spyOn(provider, "getContextLimits").mockImplementationOnce(async () => { entered.resolve(); await release.promise; return original(); });
    provider.handler = request => { order.push(request.tools.length ? "task" : "summary"); return turn(request.tools.length ? "done" : summary); };
    const pending = loop.compact(); await entered.promise; const running = loop.run("new task");
    release.resolve(); await pending; await running;
    expect(order).toEqual(["summary", "task"]);
  });
  it("rejects both in-flight maintenance and a delayed follow-up admission after disposal", async () => {
    const { loop, provider } = await seeded(), entered = gate(), release = gate();
    const original = provider.getContextLimits.bind(provider);
    vi.spyOn(provider, "getContextLimits").mockImplementationOnce(async () => { entered.resolve(); await release.promise; return original(); });
    const compact = loop.compact(), failedCompact = expect(compact).rejects.toThrow("Session changed");
    await entered.promise;
    const input = loop.enqueue("do not admit after close"), failedInput = expect(input).rejects.toThrow("Session changed");
    const disposing = loop.dispose(); release.resolve(); await disposing; await failedCompact; await failedInput;
    expect(loop.pendingInputs()).toEqual([]); expect(provider.requests).toHaveLength(0);
  });
});
