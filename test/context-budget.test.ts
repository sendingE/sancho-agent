import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAiSignInChangedError, type OpenAiSignInCredentialsOptions } from "../src/auth/openai-sign-in.js";
import { SettingsStore } from "../src/config/settings-store.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { JsonObject, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";
import { AgentStepper } from "../src/runtime/agent-stepper.js";
import { ContextManager, contextHash, summaryMessage } from "../src/runtime/context-manager.js";
import { COMPACTION_PROMPT_VERSION } from "../src/runtime/compaction-prompt.js";
import { budgetSignature, ContextBudgetError, estimateRequestTokens, estimateTextTokens, resolveContextBudget, type ContextBudget, type ModelContextLimits } from "../src/runtime/context-budget.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { summarizeContext } from "../src/runtime/model-compactor.js";
import { SessionController } from "../src/runtime/session-controller.js";

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function temporary() { const path = await mkdtemp(join(tmpdir(), "sancho-budget-")); directories.push(path); return path; }
const base = { instructions: "Continue the task.", tools: [], sessionId: "budget-test" };
const msg = (text: string): JsonObject => ({ role: "user", content: [{ type: "input_text", text }] });
const summary = "## Goal\nFix app.\n## Constraints & Preferences\nNo deploy.\n## Progress\n### Done\nRead files.\n### In Progress\nTest.\n### Blocked\nNone\n## Key Decisions\nKeep API.\n## Next Steps\nRun tests.\n## Critical Context\nsrc/app.ts";
const answer = (text: string, input = 100, output = 30): ProviderTurn => ({ status: "completed", text, toolCalls: [],
  outputItems: [{ role: "assistant", type: "message", content: [{ type: "output_text", text }] }],
  usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } });
const data = (request: ProviderRequest) => JSON.parse((request.input[0]!.content as Array<{ text: string }>)[0]!.text) as { previous_summary: string | null; messages: JsonObject[] };
const isSummary = (request: ProviderRequest) => request.instructions.startsWith("You summarize task history");
class Provider implements ModelProvider {
  model = "model-a";
  limits: ModelContextLimits = { source: "account_live", contextWindow: 8192, identity: "account-a" };
  requests: ProviderRequest[] = [];
  getContextLimits = async () => this.limits;
  handler = (request: ProviderRequest): ProviderTurn | Promise<ProviderTurn> => answer(isSummary(request) ? summary : "OK");
  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push({ ...request, input: structuredClone(request.input) });
    return this.handler(request);
  }
}

describe("C02 window resolution and whole-request estimates", () => {
  it("reserves output and safety, clamps configuration to advertised limits and exposes fallback", () => {
    const budget = resolveContextBudget("a", { source: "account_live", contextWindow: 100_000,
      maxOutputTokens: 8000, autoCompactTokenLimit: 95_000, effectiveContextWindowPercent: 90 },
    { contextWindow: 200_000, outputReserveTokens: 16_000 });
    expect(budget).toMatchObject({ contextWindow: 100_000, source: "configured", outputReserveTokens: 8000,
      safetyMarginTokens: 10_000, inputLimit: 82_000, compactThreshold: 82_000 });
    expect(resolveContextBudget("unknown")).toMatchObject({ source: "fallback", contextWindow: 32768, warning: expect.stringContaining("could not be verified") });
  });

  it("uses an input-only ceiling without subtracting the output reserve from it", () => {
    const budget = resolveContextBudget("input-only", {
      source: "account_live", maxInputTokens: 100_000, maxOutputTokens: 8_192,
    });
    expect(budget).toMatchObject({ source: "account_live", contextWindow: 100_000, maxInputTokens: 100_000,
      outputReserveTokens: 8_192, safetyMarginTokens: 5_000, inputLimit: 95_000, compactThreshold: 95_000 });
    expect(budget.warning).toBeUndefined();
  });

  it("applies the explicit input ceiling alongside the total window and safety margin", () => {
    const budget = resolveContextBudget("two-limits", {
      source: "bundled", contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000,
    });
    expect(budget).toMatchObject({ source: "bundled", contextWindow: 1_050_000, maxInputTokens: 922_000,
      outputReserveTokens: 16_384, safetyMarginTokens: 52_500, inputLimit: 869_500, compactThreshold: 869_500 });
    expect(budget.warning).toBeUndefined();
    const outputOnly = resolveContextBudget("output-only", { source: "bundled", maxOutputTokens: 4_096 });
    expect(outputOnly).toMatchObject({ source: "fallback", contextWindow: 32_768, outputReserveTokens: 4_096 });
  });

  it("uses the price-tier input budget for the summary request and the subsequent normal response", async () => {
    const provider = new Provider();
    provider.limits = {
      source: "bundled", contextWindow: 128_000, maxInputTokens: 110_000, standardPriceInputLimit: 12_000,
    };
    const request = { ...base, input: ["a", "b", "c", "d"].map(letter => msg(letter.repeat(18_000))) };
    const budget = resolveContextBudget(provider.model, provider.limits);
    expect(budget).toMatchObject({ inputLimit: 11_400, compactThreshold: 11_400, standardPriceInputLimit: 12_000 });
    expect(estimateRequestTokens(request)).toBeGreaterThan(budget.inputLimit);
    await new AgentStepper({ provider, contextManager: new ContextManager() }).step(request);
    expect(provider.requests.map(isSummary)).toEqual([true, false]);
    for (const sent of provider.requests) expect(estimateRequestTokens(sent)).toBeLessThanOrEqual(budget.inputLimit);
    const { standardPriceInputLimit: _tier, ...fullLimits } = provider.limits;
    provider.limits = fullLimits;
    provider.requests.length = 0;
    await new AgentStepper({ provider, contextManager: new ContextManager() }).step(request);
    expect(provider.requests.map(isSummary)).toEqual([false]);
    expect(estimateRequestTokens(provider.requests[0]!)).toBeGreaterThan(budget.inputLimit);
  });

  it.each([{ contextWindow: 0 }, { contextWindow: 2048 }, { outputReserveTokens: 32000 },
    { safetyMarginTokens: NaN }, { keepRecentTokens: -1 }, { maxSummaryCalls: 257 }])("rejects invalid/unsatisfiable budget %j", (options) => {
    expect(() => resolveContextBudget("a", undefined, options)).toThrow(ContextBudgetError);
  });

  it.each([
    ["", 0], ["a", 1], ["abcd", 1], ["abcde", 2], ["你好世界", 3],
    ["中".repeat(100), 75], ["中文😀", 3], ["😀", 1], ["𠮷", 1], ["a中", 1], ["{\"字\":1}", 3],
  ])("estimates UTF-8 bytes divided by four for %j", (text, expected) => {
    expect(estimateTextTokens(text as string)).toBe(expected);
  });

  it("includes the estimator version in budget events and measurement signatures", () => {
    const budget = resolveContextBudget("a");
    expect(budget.estimator).toBe("utf8-bytes4-vision-v3");
    const legacy = { ...budget, estimator: "ascii3-unicode-bytes-v1" } as unknown as ContextBudget;
    expect(budgetSignature(base, budget)).not.toBe(budgetSignature(base, legacy));
  });

  it("invalidates a persisted old-estimator no-op baseline and reuses the new installed one", async () => {
    const provider = new Provider(), manager = new ContextManager();
    const stepper = new AgentStepper({ provider, contextManager: manager });
    const input = [msg("x".repeat(9000))];
    const { warning: _warning, source: _source, ...budget } = resolveContextBudget(provider.model, provider.limits);
    // Reconstruct the prior persisted signature format with its old estimator.
    const oldSignature = createHash("sha256").update(JSON.stringify([
      { ...budget, estimator: "ascii3-unicode-bytes-v1" }, manager.configuration(),
      COMPACTION_PROMPT_VERSION, base.instructions, base.tools, "", null,
    ])).digest("hex");
    const candidate = await stepper.compact({ ...base, input }, "", { historyHash: contextHash(input), signature: oldSignature });
    expect(candidate?.compacted).toBe(true);
    expect(provider.requests).toHaveLength(1);
    const metadata = candidate!.summary!;
    expect(await stepper.compact({ ...base, input: candidate!.input, previousSummary: metadata.text }, "",
      { historyHash: metadata.installedHistoryHash!, signature: metadata.compactionSignature! })).toBeUndefined();
    expect(provider.requests).toHaveLength(1);
  });

  it("counts instructions, tool schema and new input using the same estimator", () => {
    const simple = estimateRequestTokens({ ...base, input: [msg("hello")] });
    expect(estimateRequestTokens({ ...base, instructions: "中".repeat(200), input: [msg("hello")] }) - simple)
      .toBe(150 - estimateTextTokens(base.instructions));
    expect(estimateRequestTokens({ ...base, input: [msg("hello"), msg("new message".repeat(200))] })).toBeGreaterThan(simple + 500);
    expect(estimateRequestTokens({ ...base, input: [msg("hello")], tools: [{ type: "function", name: "big", strict: false,
      description: "x".repeat(6000), parameters: { type: "object" } }] })).toBeGreaterThan(simple + 1500);
  });

  it("fails before any model call when fixed instructions/tools exhaust the window", async () => {
    const provider = new Provider();
    const instructions = "中".repeat(8000);
    expect(estimateRequestTokens({ ...base, instructions, input: [] })).toBeGreaterThan(resolveContextBudget(provider.model, provider.limits).compactThreshold);
    await expect(new AgentStepper({ provider }).step({ ...base, instructions, input: [msg("hi")] })).rejects.toThrow("instructions and tool schemas");
    expect(provider.requests).toHaveLength(0);
  });

  it("converts the Unicode summary character allowance with the new byte heuristic", () => {
    const budget = resolveContextBudget("a", { source: "account_live", contextWindow: 4096 });
    const input = [msg("x".repeat(12000))];
    const plan = new ContextManager().planWithBudget(input, budget, base, estimateRequestTokens({ ...base, input }), true)!;
    const textAllowance = Math.floor(Math.min(budget.outputReserveTokens,
      (budget.compactThreshold - estimateRequestTokens({ ...base, input: [] })) * 0.35));
    expect(plan.maximumSummaryCharacters).toBe(Math.floor(textAllowance * 4 / 3));
    expect(estimateTextTokens("中".repeat(plan.maximumSummaryCharacters))).toBeLessThanOrEqual(textAllowance);
    expect(estimateTextTokens("中".repeat(plan.maximumSummaryCharacters + 1))).toBeGreaterThan(textAllowance);
  });

  it("uses a token-sized tail and keeps interleaved tool pairs together", () => {
    const budget = resolveContextBudget("a", { source: "account_live", contextWindow: 8192 });
    const input = [msg("x".repeat(30000)), { type: "function_call", call_id: "a" }, { type: "function_call", call_id: "b" },
      { type: "function_call_output", call_id: "a", output: "中".repeat(5000) },
      { type: "function_call_output", call_id: "b", output: "done" }, msg("latest instruction")];
    const plan = new ContextManager().planWithBudget(input, budget, base, estimateRequestTokens({ ...base, input }))!;
    expect(plan.older).toEqual(input.slice(0, 5));
    expect(plan.recent).toEqual(input.slice(5));
    expect(() => new ContextManager().planWithBudget([msg("x".repeat(30000)), { type: "function_call", call_id: "open" }], budget, base, 20_000)).toThrow("no safe");
  });

  it("budgets a huge new message even when old history is short", async () => {
    const provider = new Provider();
    const input = [msg("hello"), msg("中".repeat(10_000))];
    await expect(new AgentStepper({ provider }).step({ ...base, input })).rejects.toThrow("no older complete group");
    expect(provider.requests).toHaveLength(0); // Do not split or silently clip the last oversized user input.
    expect(input[1]).toEqual(msg("中".repeat(10_000)));
  });
});

describe("C02 usage anchors", () => {
  it.each([0, 30])("uses valid measured usage even when the whole-history estimate is larger (output %s)", async output => {
    const provider = new Provider();
    provider.handler = request => answer(isSummary(request) ? summary : "OK", 100, output);
    const stepper = new AgentStepper({ provider });
    const input = [msg("中".repeat(4000))];
    const first = await stepper.step({ ...base, input });
    const next = [...input, ...first.turn.outputItems, msg("文".repeat(4000))];
    expect(estimateRequestTokens({ ...base, input: next })).toBeGreaterThan(resolveContextBudget(provider.model, provider.limits).compactThreshold);
    await stepper.step({ ...base, input: next });
    expect(provider.requests.filter(isSummary)).toHaveLength(0);
    const fresh = new Provider();
    await new AgentStepper({ provider: fresh }).step({ ...base, input: next });
    expect(fresh.requests.filter(isSummary)).toHaveLength(1);
  });

  it.each([
    { usage: undefined }, { usage: {} }, { usage: { input_tokens: 0, output_tokens: 0 } },
    { usage: { input_tokens: 0, output_tokens: 30 } }, { usage: { input_tokens: 100 } },
    { usage: { output_tokens: 30 } }, { usage: { input_tokens: -1, output_tokens: 30 } },
    { usage: { input_tokens: 100, output_tokens: -1 } }, { usage: { input_tokens: 1.5, output_tokens: 30 } },
    { usage: { input_tokens: 100, output_tokens: NaN } },
    { status: "incomplete" as const }, { status: "failed" as const }, { status: "cancelled" as const }, { status: undefined },
  ])("falls back to whole-request estimation for invalid or unconfirmed usage %j", async override => {
    const provider = new Provider(); let calls = 0;
    provider.handler = request => ++calls === 1 ? { ...answer("OK", 100, 30), ...override } : answer(isSummary(request) ? summary : "OK");
    const stepper = new AgentStepper({ provider }); const input = [msg("中".repeat(4000))];
    const first = await stepper.step({ ...base, input });
    await stepper.step({ ...base, input: [...input, ...first.turn.outputItems, msg("文".repeat(4000))] });
    expect(provider.requests.filter(isSummary)).toHaveLength(1);
  });

  it("clears usage anchors and re-announces the window on session reset", async () => {
    const provider = new Provider(); provider.handler = () => ({ ...answer("OK", 6000), outputItems: [] });
    const budgetEvent = vi.fn(); const stepper = new AgentStepper({ provider });
    await stepper.step({ ...base, input: [msg("identical user input")], onContextBudget: budgetEvent });
    stepper.reset();
    await stepper.step({ ...base, input: [msg("identical user input")], onContextBudget: budgetEvent });
    expect(provider.requests.filter(isSummary)).toHaveLength(0);
    expect(budgetEvent).toHaveBeenCalledTimes(2);
  });

  it("uses latest response usage plus appended input, not the lifetime cumulative total", async () => {
    const provider = new Provider();
    provider.handler = (request) => isSummary(request) ? answer(summary) : answer("OK", 5400, 300);
    const stepper = new AgentStepper({ provider });
    const input = [msg("x".repeat(9000))];
    const first = await stepper.step({ ...base, input });
    await stepper.step({ ...base, input: [...input, ...first.turn.outputItems, msg("continue")] });
    expect(provider.requests.filter(isSummary)).toHaveLength(1);
    // A fresh Stepper/restart has no measured anchor, so it estimates the rebuilt request.
    const fresh = new Provider();
    await new AgentStepper({ provider: fresh }).step({ ...base, input: [...input, ...first.turn.outputItems, msg("continue")] });
    expect(fresh.requests.filter(isSummary)).toHaveLength(0);
  });

  it.each(["model", "account", "instructions", "tools", "history", "session", "window"])("invalidates usage after a %s change", async (change) => {
    const provider = new Provider();
    provider.handler = (request) => isSummary(request) ? answer(summary) : answer("OK", 5400, 300);
    const stepper = new AgentStepper({ provider });
    const input = [msg("x".repeat(9000))];
    const first = await stepper.step({ ...base, input });
    const next: ProviderRequest = { ...base, input: [...input, ...first.turn.outputItems, msg("continue")] };
    if (change === "model") provider.model = "model-b";
    if (change === "account") provider.limits = { ...provider.limits, identity: "account-b" };
    if (change === "instructions") next.instructions = "new system";
    if (change === "tools") next.tools = [{ type: "function", name: "read", description: "read", strict: false, parameters: {} }];
    if (change === "history") next.input[0] = msg("replacement history");
    if (change === "session") next.sessionId = "other";
    if (change === "window") provider.limits = { ...provider.limits, contextWindow: 16384 };
    await stepper.step(next);
    expect(provider.requests.filter(isSummary)).toHaveLength(0);
  });

  it("does not reuse the pre-compaction usage against the new summary", async () => {
    const provider = new Provider();
    let business = 0;
    provider.handler = (request) => isSummary(request) ? answer(summary, 99999) : answer("OK", ++business === 1 ? 5400 : 200, 300);
    const stepper = new AgentStepper({ provider }); const input = [msg("x".repeat(9000))];
    const first = await stepper.step({ ...base, input });
    const second = await stepper.step({ ...base, input: [...input, ...first.turn.outputItems, msg("continue")] });
    await stepper.step({ ...base, input: [...second.context.input, ...second.turn.outputItems, msg("again")], previousSummary: summary });
    expect(provider.requests.filter(isSummary)).toHaveLength(1);
  });
});

describe("C02 summary requests also have a window", () => {
  function planFor(provider: Provider, source: JsonObject[], prior?: string) {
    const budget = resolveContextBudget(provider.model, provider.limits, { keepRecentTokens: 1 });
    return new ContextManager().planWithBudget(source, budget, base,
      estimateRequestTokens({ ...base, input: source }), true, prior)!;
  }

  it("can compact with a 4096-token model and modest fixed instructions", async () => {
    const provider = new Provider(); provider.limits = { ...provider.limits, contextWindow: 4096 };
    const result = await summarizeContext(provider, planFor(provider, [msg("x".repeat(12000)), msg("y".repeat(1000))]), base.sessionId, "threshold");
    expect(result.compacted).toBe(true);
    expect(provider.requests).toHaveLength(1);
    for (const request of provider.requests) expect(estimateRequestTokens(request)).toBeLessThanOrEqual(2560);
  });

  it("prunes oldest groups before sending a locally oversized request, with only one successful summary", async () => {
    const provider = new Provider();
    const source = [msg("中😀line\n".repeat(5000)), msg("newer ".repeat(1000))];
    const before = structuredClone(source);
    const result = await summarizeContext(provider, planFor(provider, source), base.sessionId, "threshold");
    expect(provider.requests).toHaveLength(1);
    expect(data(provider.requests[0]!).messages).toEqual(source.slice(1));
    expect(provider.requests[0]!.tools).toEqual([]);
    expect(JSON.stringify(provider.requests)).not.toContain("history_fragment");
    expect(estimateRequestTokens(provider.requests[0]!)).toBeLessThanOrEqual(result.summary!.budget!.inputLimit);
    expect(result.summary).toMatchObject({ summaryCalls: 1, overflowRetries: 0,
      inputPreparation: { droppedGroups: 1, droppedItems: 1 }, usage: { total_tokens: 130 } });
    expect(source).toEqual(before);
  });

  it("deletes the oldest messages on provider input overflow, without passing an intermediate generated summary", async () => {
    const provider = new Provider(); let failures = 0;
    provider.handler = () => { if (failures++ < 2) throw new Error("prompt is too long"); return answer(summary); };
    const source = Array.from({ length: 6 }, (_, index) => msg(`old-${index} ${"x".repeat(700)}`));
    const result = await summarizeContext(provider, planFor(provider, source), base.sessionId, "threshold");
    expect(provider.requests).toHaveLength(3);
    provider.requests.forEach((request, index) => {
      expect(data(request).messages).toEqual(source.slice(index));
      expect(data(request).previous_summary).toBeNull();
      if (index) expect(estimateRequestTokens(request)).toBeLessThan(estimateRequestTokens(provider.requests[index - 1]!));
    });
    expect(result.summary).toMatchObject({ summaryCalls: 3, overflowRetries: 2,
      inputPreparation: { droppedGroups: 2 }, usage: { total_tokens: 130 } });
  });

  it("bounds repeated provider overflow to an initial call plus three retries", async () => {
    const provider = new Provider();
    provider.handler = () => { throw new Error("context window exceeded"); };
    const source = Array.from({ length: 8 }, (_, i) => msg(`${i} ${"x".repeat(500)}`));
    await expect(summarizeContext(provider, planFor(provider, source), base.sessionId, "threshold")).rejects.toThrow("after 4 attempts");
    expect(provider.requests).toHaveLength(4);
  });

  it("can drop an oversized previous summary as the oldest group, without summarizing it in chunks", async () => {
    const provider = new Provider(); const old = "previous rule ".repeat(5000);
    const source = [summaryMessage(old), msg("new instruction ".repeat(100))];
    const result = await summarizeContext(provider, planFor(provider, source, old), base.sessionId, "threshold");
    const first = data(provider.requests[0]!);
    expect(first.previous_summary).toBeNull();
    expect(first.messages).toEqual(source.slice(1));
    expect(provider.requests).toHaveLength(1);
    expect(result.summary).toMatchObject({ mode: "initial", inputPreparation: { previousSummaryDropped: true } });
    await expect(summarizeContext(provider, planFor(provider, [summaryMessage(old)], old), base.sessionId, "threshold")).rejects.toThrow("no older complete group");
    expect(provider.requests).toHaveLength(1);
  });

  it("retains original history and records spent usage when the sole returned summary is invalid", async () => {
    const journal = new MemoryEventJournal("invalid-summary");
    const provider = new Provider(); provider.limits = { ...provider.limits, autoCompactTokenLimit: 4000 };
    provider.handler = () => ({ ...answer(summary), status: "incomplete" });
    const agent = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", instructions: base.instructions, approve: async () => false });
    const text = "x".repeat(12000);
    await expect(agent.run(text)).rejects.toThrow("completion was not confirmed");
    expect(provider.requests).toHaveLength(1);
    expect(agent.history()).toEqual([msg(text)]);
    expect(agent.state().usage.totalTokens).toBe(130);
    expect((await journal.read()).filter((record) => record.type === "context_compacted")).toHaveLength(0);
    const restored = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal }); await restored.initialize();
    expect(restored.snapshot().usage.totalTokens).toBe(130);
  });

  it("checks cancellation/run budgets before a retry, without issuing another request", async () => {
    const provider = new Provider();
    provider.handler = () => { throw new Error("context window exceeded"); };
    let checks = 0;
    await expect(summarizeContext(provider, planFor(provider, [msg("x".repeat(2000)), msg("y".repeat(2000))]), base.sessionId, "threshold", undefined,
      { beforeCall: () => { if (++checks > 1) throw new Error("run budget exceeded"); } })).rejects.toThrow("run budget exceeded");
    expect(provider.requests).toHaveLength(1);
  });

  it("allows a lower attempt cap and rejects final task contexts that still do not fit", async () => {
    const provider = new Provider();
    const limited = planFor(provider, [msg("x".repeat(2000)), msg("y".repeat(2000))]);
    limited.budget!.maxSummaryCalls = 1;
    provider.handler = () => { throw new Error("prompt is too long"); };
    await expect(summarizeContext(provider, limited, base.sessionId, "threshold")).rejects.toThrow("after 1 attempts");
    expect(provider.requests).toHaveLength(1);
    provider.handler = () => answer(summary);
    const budget = resolveContextBudget(provider.model, provider.limits);
    const source = [msg("x".repeat(10000))];
    const plan = new ContextManager().planWithBudget(source, budget, base, 9999, true)!;
    plan.recent = [msg("中".repeat(8000))]; // Simulate a bad plan: final validation must still defend persistence.
    expect(estimateRequestTokens({ ...base, input: [summaryMessage(summary), ...plan.recent] })).toBeGreaterThan(budget.compactThreshold);
    await expect(summarizeContext(provider, plan, base.sessionId, "threshold")).rejects.toThrow("final summary");
  });

  it("does not install a summary if account/model-window identity changes in flight", async () => {
    const provider = new Provider(); const commit = vi.fn();
    provider.handler = () => { provider.limits = { ...provider.limits, identity: "changed-account" }; return answer(summary); };
    await expect(new AgentStepper({ provider, contextManager: new ContextManager({ maxInputCharacters: 3000 }) })
      .step({ ...base, input: [msg("x".repeat(9000))], onContextCompacted: commit })).rejects.toThrow("configuration changed");
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("C02 official ChatGPT model metadata and settings", () => {
  function fixture(models: JsonObject[]) {
    const credentials = { accountId: "a", accessToken: "fixture-only", expiresAt: 1, generation: 0 };
    const auth = { getValidCredentials: async ({ expectedAccountId, expectedGeneration }: OpenAiSignInCredentialsOptions = {}) => {
      if ((expectedAccountId !== undefined && expectedAccountId !== credentials.accountId)
          || (expectedGeneration !== undefined && expectedGeneration !== credentials.generation)) {
        throw new OpenAiSignInChangedError();
      }
      return { ...credentials };
    } };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      models: models.map(model => ({ visibility: "list", ...model })),
    }));
    const provider = new OpenAiSignInProvider({ model: "a", auth, fetchImplementation: fetcher, fallbackModels: [] });
    return { provider, credentials, auth, fetcher };
  }

  it("reads known numeric limits from the live catalog without guessing model capabilities", async () => {
    const { provider, fetcher } = fixture([
      { slug: "a", context_window: 128000, max_input_tokens: 96000, max_output_tokens: 8000 },
      { slug: "b", context_window: 32768 },
    ]);
    const originalLimits = await provider.getContextLimits();
    expect(originalLimits).toMatchObject({
      source: "account_live", contextWindow: 128000, maxInputTokens: 96000, maxOutputTokens: 8000,
    });
    provider.setModel("b");
    const other = await provider.getContextLimits();
    expect(other).toMatchObject({ contextWindow: 32768 });
    expect(other.identity).not.toBe(originalLimits.identity);
    provider.setModel("unknown");
    expect(await provider.getContextLimits()).toMatchObject({ source: "fallback" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not reuse model metadata for another ChatGPT account during a catalog outage", async () => {
    const { provider, credentials, fetcher } = fixture([{ slug: "a", context_window: 64000 }]);
    const before = await provider.getContextLimits();
    expect(before).toMatchObject({ source: "account_live", contextWindow: 64000 });
    fetcher.mockRejectedValue(new Error("offline"));
    credentials.accountId = "b";
    credentials.generation++;
    const after = await provider.getContextLimits();
    expect(after).toMatchObject({ source: "fallback", warning: expect.any(String) });
    expect(after.contextWindow).toBeUndefined();
    expect(after.identity).not.toBe(before.identity);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("refreshes metadata after five minutes and clamps an explicit setting to known capacity", async () => {
    vi.useFakeTimers();
    const { auth, fetcher } = fixture([{ slug: "a", context_window: 64000 }]);
    const provider = new OpenAiSignInProvider({ auth, model: "a", fetchImplementation: fetcher, contextWindowByModel: { a: 128000 } });
    expect(await provider.getContextLimits()).toMatchObject({ source: "configured", contextWindow: 64000 });
    vi.setSystemTime(Date.now() + 300001);
    fetcher.mockImplementation(async () => Response.json({ models: [{ slug: "a", visibility: "list", context_window: 16384 }] }));
    expect(await provider.getContextLimits()).toMatchObject({ contextWindow: 16384 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("ignores malformed advertised metadata and refuses an account race", async () => {
    const { provider, credentials, fetcher } = fixture([{ slug: "a", context_window: -1, max_output_tokens: "8000" }]);
    expect(await provider.getContextLimits()).toMatchObject({ source: "fallback" });
    credentials.accountId = "b";
    credentials.generation++;
    fetcher.mockImplementation(async () => {
      credentials.accountId = "c";
      credentials.generation++;
      return Response.json({ models: [{ slug: "a", visibility: "list", context_window: 64000 }] });
    });
    await expect(provider.getContextLimits()).rejects.toThrow("account changed");
  });

  it("persists model-specific window configuration when model/effort changes and rejects invalid settings", async () => {
    const store = new SettingsStore(await temporary());
    await writeFile(store.filePath, JSON.stringify({ version: 2, contextWindowByModel: { a: 64000 } }));
    await store.setModel("b"); await store.setReasoningForModel("b", "high");
    expect(await store.read()).toMatchObject({ contextWindowByModel: { a: 64000 }, model: "b" });
    await writeFile(store.filePath, JSON.stringify({ version: 2, contextWindowByModel: { a: 0 } }));
    await expect(store.read()).rejects.toThrow("Invalid Sancho settings");
  });
});
