import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { JsonObject, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { AgentStepper } from "../src/runtime/agent-stepper.js";
import { COMPACTION_PROMPT_VERSION } from "../src/runtime/compaction-prompt.js";
import { ContextManager, contextHash, estimateCharacters, summaryMessage, type CompactionPlan } from "../src/runtime/context-manager.js";
import { estimateRequestTokens, resolveContextBudget } from "../src/runtime/context-budget.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { summarizeContext } from "../src/runtime/model-compactor.js";
import { SessionController } from "../src/runtime/session-controller.js";

const base = { sessionId: "c05-policy", instructions: "Continue the requested task.", tools: [] };
const limits = { source: "configured" as const, contextWindow: 200_000, identity: "offline-fixture" };
const msg = (text: string): JsonObject => ({ role: "user", content: [{ type: "input_text", text }] });
const summaryFor = (constraint = "None", status = "Tests have not been run.", steps = "None") =>
  `## Goal\nRecord the task state.\n## Constraints & Preferences\n${constraint}\n## Progress\n### Done\nNone\n### In Progress\n${status}\n### Blocked\nNone\n## Key Decisions\nNone\n## Next Steps\n${steps}\n## Critical Context\nNo confirmed test result.`;
const summary = summaryFor();
const answer = (text: string): ProviderTurn => ({ status: "completed", text, toolCalls: [],
  outputItems: [{ role: "assistant", type: "message", content: [{ type: "output_text", text }] }],
  usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } });
class Provider implements ModelProvider {
  model = "fixture";
  requests: ProviderRequest[] = [];
  text = summary;
  getContextLimits = async () => limits;
  async respond(request: ProviderRequest) {
    this.requests.push({ ...request, input: structuredClone(request.input) });
    return answer(this.text);
  }
}
function makePlan(input: JsonObject[], manager = new ContextManager(), path: "budget" | "legacy" = "budget", previousSummary?: string) {
  const budget = resolveContextBudget("fixture", limits, { keepRecentTokens: 1 });
  return path === "legacy" ? manager.plan(input, true, previousSummary)!
    : manager.planWithBudget(input, budget, base, estimateRequestTokens({ ...base, input }), true, previousSummary)!;
}
function historyOfSize(size: number) {
  const overhead = estimateCharacters([msg(""), msg("tail")]);
  const input = [msg("x".repeat(size - overhead)), msg("tail")];
  expect(estimateCharacters(input)).toBe(size);
  return input;
}
function resultOfSize(plan: CompactionPlan, size: number) {
  const overhead = estimateCharacters([summaryMessage(summary), ...plan.recent]);
  const text = summary + "x".repeat(size - overhead);
  expect(estimateCharacters([summaryMessage(text), ...plan.recent])).toBe(size);
  return text;
}

describe("C05 F01 absolute candidate acceptance", () => {
  it.each(["equal", "larger"] as const)("accepts %s characters and tokens when within the full request budget", async mode => {
    const input = mode === "equal" ? [summaryMessage(summary)] : [msg("short")];
    const plan = makePlan(input), provider = new Provider(), original = structuredClone(input);
    const result = await summarizeContext(provider, plan, base.sessionId, "manual");
    const before = plan.estimatedTokensBefore!, after = result.summary!.estimatedTokensAfter!;
    if (mode === "equal") {
      expect(result.finalCharacters).toBe(result.originalCharacters); expect(after).toBe(before);
    } else {
      expect(result.finalCharacters).toBeGreaterThan(result.originalCharacters); expect(after).toBeGreaterThan(before);
    }
    expect(after).toBeLessThan(plan.budget!.compactThreshold);
    expect(provider.requests).toHaveLength(1); expect(input).toEqual(original);
  });

  it("does not compare a measured before count to the candidate's rough estimate", async () => {
    const plan = makePlan([msg("old ".repeat(1000))]); plan.estimatedTokensBefore = 1;
    const result = await summarizeContext(new Provider(), plan, base.sessionId, "overflow");
    expect(result.summary!.estimatedTokensAfter).toBeGreaterThan(1);
    expect(result.summary!.estimatedTokensBefore).toBe(1);
  });

  it.each([-1, 0, 1])("enforces the absolute final token threshold at boundary offset %s", async delta => {
    const plan = makePlan([msg("old ".repeat(1000))]), provider = new Provider();
    const candidateTokens = estimateRequestTokens({ ...base, input: [summaryMessage(summary), ...plan.recent] });
    // Isolate the final validator with an exact boundary, leaving the summary
    // request inputLimit unchanged. This is a synthetic plan, not live metadata.
    plan.budget!.compactThreshold = candidateTokens + delta;
    const pending = summarizeContext(provider, plan, base.sessionId, "manual");
    if (delta < 0) await expect(pending).rejects.toThrow("do not fit the task request budget");
    else expect((await pending).summary!.estimatedTokensAfter).toBe(candidateTokens);
    expect(provider.requests).toHaveLength(1);
  });

  it.each(["budget", "legacy"] as const)("activates the explicit character limit only for an exceeded source (%s)", async path => {
    for (const size of [999, 1000, 1001]) {
      const manager = new ContextManager({ maxInputCharacters: 1000, minimumRecentItems: 1 });
      const plan = makePlan(historyOfSize(size), manager, path);
      expect(plan.maximumFinalCharacters).toBe(size > 1000 ? 1000 : undefined);
      const provider = new Provider(); provider.text = resultOfSize(plan, 1100);
      const pending = summarizeContext(provider, plan, base.sessionId, "manual");
      if (size > 1000) await expect(pending).rejects.toThrow("configured character limit (1000)");
      else expect((await pending).finalCharacters).toBe(1100); // Do not silently add a stricter unapproved rule.
    }
    const implicit = makePlan(historyOfSize(300_001), new ContextManager({ minimumRecentItems: 1 }), path);
    expect(implicit.maximumFinalCharacters).toBeUndefined();
  });

  for (const path of ["budget", "legacy"] as const) {
    it.each([999, 1000, 1001])(`checks the full candidate character boundary at %s (${path})`, async size => {
      const input = historyOfSize(2000), original = structuredClone(input);
      const plan = makePlan(input, new ContextManager({ maxInputCharacters: 1000, minimumRecentItems: 1 }), path);
      const provider = new Provider(); provider.text = resultOfSize(plan, size);
      const pending = summarizeContext(provider, plan, base.sessionId, "manual");
      if (size > 1000) await expect(pending).rejects.toThrow("configured character limit (1000)");
      else expect(await pending).toMatchObject({ finalCharacters: size, summary: { maximumFinalCharacters: 1000 } });
      expect(input).toEqual(original); expect(provider.requests).toHaveLength(1);
    });
  }

  it("saves increased metrics honestly and makes identical subsequent manual compaction a no-op", async () => {
    const journal = new MemoryEventJournal("growing-summary");
    const controller = new SessionController({ journal, cwd: "/workspace", sessionId: journal.sessionId });
    await controller.appendUserMessage("Tests have not been run.");
    const prefix = await journal.read(), provider = new Provider();
    const loop = new AgentLoop({ provider, journal, cwd: "/workspace", sessionId: journal.sessionId, instructions: base.instructions, approve: async () => false });
    await loop.initialize(); await loop.compact(); await loop.waitForIdle();
    const records = await journal.read(); expect(records.slice(0, prefix.length)).toEqual(prefix);
    const compacted = records.find(record => record.type === "context_compacted")!;
    expect(compacted.details.finalCharacters).toBeGreaterThan(Number(compacted.details.originalCharacters));
    const measured = compacted.details.summary as JsonObject;
    expect(measured.estimatedTokensAfter).toBeGreaterThan(Number(measured.estimatedTokensBefore));
    expect(loop.state().contextSummary).toBe(summary);
    await loop.compact(); await loop.waitForIdle(); expect(provider.requests).toHaveLength(1);
    const reopened = new AgentLoop({ provider, journal, cwd: "/workspace", sessionId: journal.sessionId, instructions: base.instructions, approve: async () => false });
    await reopened.initialize(); await reopened.compact(); await reopened.waitForIdle();
    expect(provider.requests).toHaveLength(1); expect(reopened.history()).toEqual(loop.history());
  });

  it.each(["manual", "automatic"] as const)("retains source and spent usage when the candidate is shorter but still over the explicit limit (%s)", async entry => {
    const journal = new MemoryEventJournal(`char-limit-${entry}`);
    const controller = new SessionController({ journal, cwd: "/workspace", sessionId: journal.sessionId });
    await controller.appendUserMessage("x".repeat(4000));
    const original = controller.history(), prefix = await journal.read(), provider = new Provider();
    provider.text = summary + "x".repeat(1000); // Body fits its own limit, but wrapped candidate >1000 and <source.
    const loop = new AgentLoop({ provider, journal, cwd: "/workspace", sessionId: journal.sessionId,
      maxContextCharacters: 1000, contextBudget: { keepRecentTokens: 1 }, approve: async () => false });
    await loop.initialize();
    if (entry === "manual") { await loop.compact(); await expect(loop.waitForIdle()).rejects.toThrow("configured character limit"); }
    else await expect(loop.run("continue")).rejects.toThrow("configured character limit");
    expect(provider.requests).toHaveLength(1);
    expect(loop.history()).toEqual(entry === "manual" ? original : [...original, msg("continue")]);
    expect(loop.state().usage.totalTokens).toBe(150);
    const events = await journal.read(); expect(events.slice(0, prefix.length)).toEqual(prefix);
    expect(events.filter(event => event.type === "context_compacted")).toHaveLength(0);
  });
});

describe("C05 F02 prompt contract, not a model-quality test", () => {
  const cases = [
    { name: "status alone", input: [msg("测试尚未执行。")], previous: undefined,
      expected: summaryFor("None", "截至整理时，测试尚未执行。") },
    { name: "explicit current prohibition", input: [msg("当前阶段只分析，禁止运行测试。")], previous: undefined,
      expected: summaryFor("用户明确要求：当前阶段只分析，禁止运行测试。", "没有已确认的测试结果。") },
    { name: "later explicit scope change", input: [msg("现在允许运行测试，请先提交计划。")],
      previous: summaryFor("用户要求：当前阶段禁止运行测试。", "测试尚未执行。"),
      expected: summaryFor("用户现在允许测试，要求先提交计划；实际执行仍需权限检查。", "截至整理时，测试尚未执行。", "先提交用户要求的计划。") },
  ];
  it.each(cases)("sends source and scope rules and preserves a supplied expected response: $name", async fixture => {
    // These are authored expectations returned by a fake provider. They test
    // request/persistence wiring, not whether a real model follows the prompt.
    const input = [...(fixture.previous ? [summaryMessage(fixture.previous)] : []), ...fixture.input];
    const plan = makePlan(input, new ContextManager(), "budget", fixture.previous), provider = new Provider();
    provider.text = fixture.expected;
    const result = await summarizeContext(provider, plan, base.sessionId, "manual");
    const request = provider.requests[0]!;
    for (const rule of ["Separate facts at the time", "Only explicit, still-active user requirements",
      "A later explicit user correction", "Permission or plans to perform an action do not mean it was performed or succeeded",
      "Missing prohibitions do not imply authorization", "Next steps must stay within"]) {
      expect(request.instructions).toContain(rule);
    }
    const data = JSON.parse((request.input[0]!.content as { text: string }[])[0]!.text);
    expect(data.messages).toEqual(fixture.input); expect(data.previous_summary).toBe(fixture.previous ?? null);
    expect(request.tools).toEqual([]); expect(provider.requests).toHaveLength(1);
    expect(result.summary).toMatchObject({ text: fixture.expected, promptVersion: COMPACTION_PROMPT_VERSION, mode: fixture.previous ? "update" : "initial" });
    expect(result.input[0]).toEqual(summaryMessage(fixture.expected));
    expect(result.input[0]!.role).toBe("user");
  });

  it("does not disguise structural validation as a semantic detector or secretly rewrite a prohibition", async () => {
    const provider = new Provider(); provider.text = summaryFor("永远禁止运行测试。", "测试尚未执行。");
    const result = await summarizeContext(provider, makePlan([msg("测试尚未执行。")]), base.sessionId, "manual");
    // Deliberate counterexample: prompt instructions cannot make this fake
    // (or a noncompliant real) response semantically correct. Live review remains required.
    expect(result.summary!.text).toBe(provider.text); expect(provider.requests).toHaveLength(1);
  });

  it.each(["sancho-compaction-v3", "sancho-compaction-v4"])("invalidates %s no-op baseline without changing the estimator", async previousVersion => {
    const provider = new Provider(), manager = new ContextManager(), stepper = new AgentStepper({ provider, contextManager: manager });
    const input = [msg("short")];
    const { warning: _warning, source: _source, ...budget } = resolveContextBudget(provider.model, limits);
    const signature = createHash("sha256").update(JSON.stringify([
      budget, manager.configuration(), previousVersion, base.instructions, base.tools, "", null,
    ])).digest("hex");
    const result = await stepper.compact({ ...base, input }, "", { historyHash: contextHash(input), signature });
    expect(result!.summary!.promptVersion).toBe(COMPACTION_PROMPT_VERSION);
    expect(provider.requests).toHaveLength(1);
    expect(await stepper.compact({ ...base, input: result!.input, previousSummary: summary }, "",
      { historyHash: result!.summary!.installedHistoryHash!, signature: result!.summary!.compactionSignature! })).toBeUndefined();
    expect(provider.requests).toHaveLength(1);
  });
});
