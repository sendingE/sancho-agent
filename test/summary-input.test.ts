import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";
import type { JsonObject, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { ContextManager, summaryMessage } from "../src/runtime/context-manager.js";
import { estimateRequestTokens, resolveContextBudget } from "../src/runtime/context-budget.js";
import { SUMMARY_HEADINGS } from "../src/runtime/compaction-prompt.js";
import { summarizeContext } from "../src/runtime/model-compactor.js";
import { prepareSummaryInput, dropOldestSummaryGroup } from "../src/runtime/summary-input.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const msg = (text: string): JsonObject => ({ role: "user", content: [{ type: "input_text", text }] });
const summary = SUMMARY_HEADINGS.map(heading => `${heading}\nNone`).join("\n");
const result = (): ProviderTurn => ({ status: "completed", text: summary, toolCalls: [], outputItems: [],
  usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 } });
const base = { instructions: "Continue", tools: [], sessionId: "summary-preparation" };
const payload = (request: ProviderRequest): { previous_summary: string | null; messages: JsonObject[]; omitted_history?: JsonObject } =>
  JSON.parse((request.input[0]!.content as { text: string }[])[0]!.text);
class Provider implements ModelProvider {
  model = "fixture";
  requests: ProviderRequest[] = [];
  handler = (_request: ProviderRequest): ProviderTurn => result();
  getContextLimits = async () => ({ source: "configured" as const, contextWindow: 8192 });
  async respond(request: ProviderRequest) { this.requests.push(structuredClone({ ...request, signal: undefined })); return this.handler(request); }
}
function plan(source: JsonObject[], previousSummary?: string) {
  const budget = resolveContextBudget("fixture", { source: "configured", contextWindow: 8192 }, { keepRecentTokens: 1 });
  return new ContextManager().planWithBudget(source, budget, base, estimateRequestTokens({ ...base, input: source }), true, previousSummary)!;
}
const batch = (): JsonObject[] => [
  { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
  { type: "function_call", call_id: "b", name: "read", arguments: "{}" },
  { type: "function_call_output", call_id: "a", output: "A".repeat(1500) },
  { type: "function_call_output", call_id: "b", output: "B".repeat(1500) },
];

describe("C02 rule-based summary preparation", () => {
  it.each(["image", "input_image", "image_url", "document", "input_file", "file"])("replaces %s blocks, never the original history or tool arguments", (type) => {
    const source = [{ role: "user", content: [{ type, data: "MEDIA".repeat(1000), url: "file:///private/asset" }, { type: "input_text", text: "caption" }] },
      { type: "function_call", call_id: "a", arguments: JSON.stringify({ type: "image", data: "argument remains" }) },
      { type: "function_call_output", call_id: "a", output: "OK" }];
    const before = structuredClone(source);
    const { groups, preparation } = prepareSummaryInput(source);
    const prepared = groups.flatMap(group => group.messages);
    expect(JSON.stringify(prepared)).not.toContain("MEDIA");
    expect(JSON.stringify(prepared)).not.toContain("file:///private/asset");
    expect(JSON.stringify(prepared)).toContain("caption");
    expect(prepared[1]!.arguments).toEqual(source[1]!.arguments);
    expect(preparation.replacedMediaBlocks).toBe(1);
    expect(source).toEqual(before);
  });

  it("truncates aggregate tool output at 2000 UTF-16 units without splitting an emoji", () => {
    const source = [{ type: "function_call", call_id: "a", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "x".repeat(1999) + "😀" + "END".repeat(1000) }];
    const { groups, preparation } = prepareSummaryInput(source);
    const output = String(groups[0]!.messages[1]!.output);
    expect(output.split("\n")[0]).toBe("x".repeat(1999));
    expect(output).toContain("tool-result characters");
    expect(output).not.toContain("END");
    expect(preparation.truncatedToolResults).toBe(1);
    expect(String(source[1]!.output)).toContain("😀");
  });

  it("replaces media nested in output arrays and tool_result blocks before truncating text", () => {
    const source = [{ type: "function_call", call_id: "a" },
      { type: "function_call_output", call_id: "a", output: [{ type: "input_image", image_url: "SECRET_IMAGE" },
        { type: "input_text", text: "LOG".repeat(5000) }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "historical", content: [
        { type: "document", source: { data: "SECRET_DOCUMENT" } }, { type: "text", text: "TEXT".repeat(1000) }] }] }];
    const prepared = prepareSummaryInput(source);
    expect(JSON.stringify(prepared.groups)).not.toContain("SECRET_");
    expect(prepared.preparation).toMatchObject({ replacedMediaBlocks: 2, truncatedToolResults: 2 });
  });

  it("omits reasoning payloads while retaining visible text and records the loss", () => {
    const source = [{ type: "reasoning", encrypted_content: "OPAQUE" },
      { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN" }, { type: "output_text", text: "visible" }] }];
    const prepared = prepareSummaryInput(source);
    expect(JSON.stringify(prepared.groups)).not.toMatch(/OPAQUE|HIDDEN/);
    expect(JSON.stringify(prepared.groups)).toContain("visible");
    expect(prepared.preparation.omittedReasoningItems).toBe(2);
  });

  it.each(["function_call", "custom_tool_call"])("groups interleaved %s/results atomically and stops at the last complete group", type => {
    const items = batch().map(item => ({ ...item, type: item.type === "function_call" ? type : `${type}_output` }));
    const prepared = prepareSummaryInput([...items, msg("last")]);
    expect(prepared.groups.map(group => group.messages.length)).toEqual([4, 1]);
    expect(dropOldestSummaryGroup(prepared.groups, prepared.preparation)).toBe(true);
    expect(prepared.preparation).toMatchObject({ droppedGroups: 1, droppedItems: 4 });
    expect(prepared.groups[0]!.messages).toEqual([msg("last")]);
    expect(dropOldestSummaryGroup(prepared.groups, prepared.preparation)).toBe(false);
  });

  it.each([
    [{ type: "function_call", call_id: "a" }],
    [{ type: "function_call_output", call_id: "a", output: "orphan" }],
    [{ type: "function_call_output", call_id: "a" }, { type: "function_call", call_id: "a" }],
  ])("refuses incomplete live tool history instead of manufacturing successful results: %j", (...source) => {
    expect(() => prepareSummaryInput(source)).toThrow("unmatched tool");
  });
});

describe("C02 single summary and bounded recovery", () => {
  it("sends media placeholders and short results in one call, keeping the recorded tail unchanged", async () => {
    const provider = new Provider();
    const source = [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + "X".repeat(50000) }] },
      { type: "function_call", call_id: "a", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "result".repeat(10000) }];
    const p = plan(source); p.recent = [msg("recent remains")];
    const compacted = await summarizeContext(provider, p, base.sessionId, "threshold");
    expect(provider.requests).toHaveLength(1);
    expect(compacted.input.at(-1)).toEqual(p.recent[0]);
    expect(compacted.summary!.inputPreparation).toMatchObject({ replacedMediaBlocks: 1, truncatedToolResults: 1, droppedGroups: 0 });
    expect(JSON.stringify(provider.requests)).not.toContain("data:image");
  });

  it("on server overflow removes the entire oldest tool batch, not one side of a pair", async () => {
    const provider = new Provider();
    provider.handler = () => { if (provider.requests.length === 1) throw new Error("context_length_exceeded"); return result(); };
    const source = [...batch(), msg("last ".repeat(100))];
    const compacted = await summarizeContext(provider, plan(source), base.sessionId, "threshold");
    expect(provider.requests).toHaveLength(2);
    expect(payload(provider.requests[1]!).messages).toEqual(source.slice(4));
    expect(payload(provider.requests[1]!).omitted_history).toMatchObject({ oldest_groups: 1, items: 4 });
    expect(compacted.summary).toMatchObject({ overflowRetries: 1, inputPreparation: { droppedItems: 4 } });
  });

  it.each(["503 service unavailable", "ECONNRESET", "401 unauthorized", "max_output_tokens reached"])("with transient retry disabled, does not delete/retry for %s", async error => {
    const provider = new Provider(); provider.handler = () => { throw new Error(error); };
    await expect(summarizeContext(provider, plan([msg("old ".repeat(500)), msg("new ".repeat(500))]), base.sessionId, "threshold", undefined, { retry: { maxRetries: 0 } })).rejects.toThrow(error);
    expect(provider.requests).toHaveLength(1);
    expect(payload(provider.requests[0]!).omitted_history).toBeUndefined();
  });

  it("does not turn cancellation into an overflow retry", async () => {
    const provider = new Provider(); const abort = new AbortController();
    provider.handler = () => { abort.abort(new Error("stopped")); throw new Error("prompt too long"); };
    await expect(summarizeContext(provider, plan([msg("x".repeat(1000)), msg("y".repeat(1000))]), base.sessionId, "threshold", abort.signal)).rejects.toThrow("stopped");
    expect(provider.requests).toHaveLength(1);
  });

  it("can omit the previous handoff from a retry without rewriting its saved original or generating an intermediate summary", async () => {
    const provider = new Provider();
    const prior = summary.repeat(3);
    const source = [summaryMessage(prior), msg("older ".repeat(300)), msg("newer ".repeat(300))];
    provider.handler = () => { if (provider.requests.length === 1) throw new Error("prompt too long"); return result(); };
    const compacted = await summarizeContext(provider, plan(source, prior), base.sessionId, "threshold");
    expect(payload(provider.requests[0]!).previous_summary).toBe(prior);
    expect(payload(provider.requests[1]!).previous_summary).toBeNull(); // Oldest group is the prior handoff itself.
    expect(payload(provider.requests[1]!).messages).toEqual(source.slice(1));
    expect(compacted.summary!.inputPreparation!.previousSummaryDropped).toBe(true);
    expect(compacted.summary!.mode).toBe("initial");
    expect(provider.requests[1]!.instructions).toContain("Create the first handoff summary");
    expect(source[0]).toEqual(summaryMessage(prior));
  });

  it("clamps legacy call limits to four and stops when no group can be removed", async () => {
    expect(resolveContextBudget("fixture", undefined, { maxSummaryCalls: 64 }).maxSummaryCalls).toBe(4);
    const provider = new Provider(); provider.handler = () => { throw new Error("maximum context length"); };
    await expect(summarizeContext(provider, plan([msg("x".repeat(1500))]), base.sessionId, "threshold")).rejects.toThrow("no older complete group");
    expect(provider.requests).toHaveLength(1);
  });

  it("does not split or clip an oversized tool argument to make the last pair fit", async () => {
    const provider = new Provider();
    const source = [{ type: "function_call", call_id: "big", arguments: JSON.stringify({ text: "x".repeat(60000) }) },
      { type: "function_call_output", call_id: "big", output: "x".repeat(60000) }];
    await expect(summarizeContext(provider, plan(source), base.sessionId, "threshold")).rejects.toThrow("no older complete group");
    expect(provider.requests).toHaveLength(0);
    expect(String(source[0]!.arguments)).toContain("x".repeat(60000));
  });

  it("retries an HTTP input-overflow through the official ChatGPT adapter with a smaller body", async () => {
    const bodies: ProviderRequest[] = [];
    const auth = { getValidCredentials: async () => ({ accessToken: "fixture-only", accountId: "fixture-account", expiresAt: 1, generation: 0 }) };
    const provider = new OpenAiSignInProvider({ auth, model: "fixture", fetchImplementation: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as ProviderRequest);
      if (bodies.length === 1) return Response.json({ error: { code: "context_length_exceeded", message: "maximum context length exceeded" } }, { status: 400 });
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", id: "fixture-response",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] }], usage: { input_tokens: 100, output_tokens: 30 } } })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } });
    } });
    const source = [msg("old ".repeat(500)), msg("new ".repeat(500))];
    const compacted = await summarizeContext(provider, plan(source), base.sessionId, "threshold");
    expect(bodies).toHaveLength(2);
    expect(payload(bodies[0]!).messages).toEqual(source);
    expect(payload(bodies[1]!).messages).toEqual(source.slice(1));
    expect(bodies[1]).not.toHaveProperty("tools");
    expect(compacted.summary).toMatchObject({ summaryCalls: 2, overflowRetries: 1, responseId: "fixture-response" });
  });

  it.each([false, true])("keeps disk JSONL intact after pruning; successful=%s", async success => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-prune-journal-")); directories.push(directory);
    const journal = new FileEventJournal({ directory, sessionId: "prune-history" });
    const controller = new SessionController({ journal, cwd: "/workspace", sessionId: journal.sessionId });
    for (let i = 0; i < 10; i++) await controller.appendUserMessage(`source-${i} ${"x".repeat(800)}`);
    const original = controller.history(); const prefix = await readFile(journal.filePath, "utf8");
    const provider = new Provider(); let attempts = 0;
    provider.handler = request => {
      if (!request.instructions.startsWith("You summarize task history")) return { ...result(), text: "finished" };
      if (!success || attempts++ === 0) throw new Error("prompt too long");
      return result();
    };
    const agent = new AgentLoop({ provider, journal, cwd: "/workspace", sessionId: journal.sessionId,
      // Put enough groups in the summary input to test all four overflow attempts,
      // independently of how much fits in the default recent-tail budget.
      instructions: base.instructions, maxContextCharacters: 3000, contextBudget: { keepRecentTokens: 128 }, approve: async () => false });
    if (success) await agent.run("latest user input");
    else await expect(agent.run("latest user input")).rejects.toThrow("after 4 attempts");
    expect((await readFile(journal.filePath, "utf8")).startsWith(prefix)).toBe(true);
    const events = await journal.read();
    const commits = events.filter(event => event.type === "context_compacted");
    expect(commits).toHaveLength(success ? 1 : 0);
    const restored = new SessionController({ journal, cwd: "/workspace", sessionId: journal.sessionId }); await restored.initialize();
    if (success) {
      expect(commits[0]!.details.summary).toMatchObject({ summaryCalls: 2, inputPreparation: { droppedGroups: 1 } });
      expect(restored.snapshot().contextSummary).toBe(summary);
      expect(restored.snapshot().usage.totalTokens).toBe(260);
    } else {
      expect(restored.history()).toEqual([...original, msg("latest user input")]);
      expect(restored.snapshot().contextSummary).toBeNull();
    }
  });
});
