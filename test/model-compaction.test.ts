import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { JsonObject, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { AgentStepper } from "../src/runtime/agent-stepper.js";
import { ContextManager, contextHash, summaryMessage } from "../src/runtime/context-manager.js";
import { COMPACTION_PROMPT_VERSION, SUMMARY_HEADINGS } from "../src/runtime/compaction-prompt.js";
import { summarizeContext } from "../src/runtime/model-compactor.js";
import { FileEventJournal, MemoryEventJournal, type EventJournal } from "../src/runtime/event-journal.js";
import { JournalWriteError } from "../src/runtime/journal-error.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { OpenAiSignInProvider } from "../src/providers/openai-sign-in-provider.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const summary = [
  "## Goal\n修复项目。", "## Constraints & Preferences\n仅改工作区，不发布。",
  "## Progress\n### Done\n已读取 src/app.ts。\n### In Progress\n检查错误。\n### Blocked\n部署结果未知。",
  "## Key Decisions\n保留原接口。", "## Next Steps\n先核对结果，未经批准不部署。",
  "## Critical Context\nsrc/app.ts，loadConfig，EIO。",
].join("\n");
const request = { instructions: "Main agent instructions", tools: [], sessionId: "compact-test" };
const manager = () => new ContextManager({ maxInputCharacters: 3_000, minimumRecentItems: 2, summaryCharacters: 1_500 });
const message = (text: string): JsonObject => ({ role: "user", content: [{ type: "input_text", text }] });
const history = () => [message(`early requirement ${"x".repeat(10_000)}`), message("old detail"), message("recent 1"), message("recent 2")];
const answer = (text = summary): ProviderTurn => ({ status: "completed", text, toolCalls: [],
  outputItems: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] }],
  responseId: "summary-response", usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 } });

class Provider implements ModelProvider {
  model = "fixture-model";
  readonly requests: ProviderRequest[] = [];
  readonly streams: Array<((text: string) => void) | undefined> = [];
  constructor(private handler: (request: ProviderRequest, index: number) => ProviderTurn | Promise<ProviderTurn> = () => answer()) {}
  async respond(input: ProviderRequest, onTextDelta?: (text: string) => void): Promise<ProviderTurn> {
    this.requests.push({ ...input, input: structuredClone(input.input) });
    this.streams.push(onTextDelta);
    return this.handler(input, this.requests.length - 1);
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function seed(journal: EventJournal) {
  const controller = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
  await controller.appendUserMessage(`initial requirement ${"x".repeat(20_000)}`);
  for (let index = 0; index < 10; index++) await controller.appendUserMessage(`recent-${index}`);
  return controller;
}
function loop(provider: ModelProvider, journal: EventJournal, maxTotalTokens?: number) {
  return new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace",
    approve: async () => false, maxContextCharacters: 3_000,
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }) });
}

describe("model compaction planning and prompts", () => {
  it("does not call a summary model below the threshold", async () => {
    const provider = new Provider(() => answer("normal answer"));
    const compacted = vi.fn();
    await new AgentStepper({ provider, contextManager: manager() }).step({ ...request,
      input: [message("short")], onContextCompacted: compacted });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.instructions).toBe(request.instructions);
    expect(compacted).not.toHaveBeenCalled();
  });

  it("summarizes the original older data with no tools and keeps the tail byte-for-byte", async () => {
    const input = history();
    const before = structuredClone(input);
    const plan = manager().plan(input)!;
    const provider = new Provider();
    const result = await summarizeContext(provider, plan, request.sessionId, "threshold");
    const call = provider.requests[0]!;
    const data = JSON.parse((call.input[0]!.content as Array<{ text: string }>)[0]!.text);
    expect(data).toEqual({ previous_summary: null, messages: plan.older });
    expect(JSON.stringify(data)).toContain("x".repeat(10_000));
    expect(call.tools).toEqual([]);
    expect(provider.streams).toEqual([undefined]);
    expect(call.instructions).toContain("Create the first handoff summary");
    for (const heading of SUMMARY_HEADINGS) expect(call.instructions).toContain(heading);
    for (const phrase of ["historical data", "Never invent success", "unknown", "secret credential values"]) expect(call.instructions).toContain(phrase);
    expect(result.input).toEqual([summaryMessage(summary), ...plan.recent]);
    expect(result.input[0]?.role).toBe("user");
    expect(result.summary).toMatchObject({ promptVersion: COMPACTION_PROMPT_VERSION, model: provider.model,
      mode: "initial", reason: "threshold", sourceHash: contextHash(input), usage: answer().usage });
    expect(input).toEqual(before);
  });

  it("updates the committed old summary with new older history", async () => {
    const input = [summaryMessage(summary), ...history()];
    const plan = manager().plan(input, false, summary)!;
    const provider = new Provider();
    const result = await summarizeContext(provider, plan, request.sessionId, "threshold");
    const call = provider.requests[0]!;
    const data = JSON.parse((call.input[0]!.content as Array<{ text: string }>)[0]!.text);
    expect(data.previous_summary).toBe(summary);
    expect(data.messages).toEqual(plan.older);
    expect(data.messages).not.toContainEqual(summaryMessage(summary));
    expect(call.instructions).toContain("Retain every still-relevant earlier goal");
    expect(call.instructions).toContain("explicitly corrected by the user");
    expect(result.summary?.mode).toBe("update");
    expect(() => manager().plan(history(), true, summary)).toThrow("does not match");
  });

  it("does not infer a prior summary from user-supplied marker text", () => {
    const plan = manager().plan([summaryMessage(summary), ...history()])!;
    expect(plan.previousSummary).toBeUndefined();
    expect(plan.older[0]).toEqual(summaryMessage(summary));
  });

  it("keeps tool pairs together and retains original planner data for a separate summary-preparation copy", () => {
    const input = [message("x".repeat(10_000)),
      { type: "function_call", call_id: "a", name: "read_file", arguments: "{}" },
      { type: "function_call", call_id: "b", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "y".repeat(30_000) },
      { type: "function_call_output", call_id: "b", output: "done" }, message("tail"), message("last")];
    const plan = manager().plan(input)!;
    expect(plan.removedItems).toBe(5);
    expect(plan.older[3]?.output).toBe("y".repeat(30_000));
    expect(plan.recent).toEqual(input.slice(5));
  });

  it("refuses an oversized single message and unmatched tool calls without deleting data", () => {
    expect(() => manager().plan([message("x".repeat(10_000))])).toThrow("no safe");
    const input = [history()[0]!, { type: "function_call", call_id: "open", name: "read_file" }, ...history().slice(1)];
    expect(() => manager().plan(input)).toThrow("no safe");
  });
});

describe("summary validation and failure boundaries", () => {
  const invalid: Array<[string, () => ProviderTurn]> = [
    ["empty", () => answer("")], ["over budget", () => answer("x".repeat(1_501))],
    ["missing completion status", () => { const value = answer(); delete value.status; return value; }],
    ["incomplete", () => ({ ...answer(), status: "incomplete" })],
    ["failed", () => ({ ...answer(), status: "failed" })],
    ["cancelled", () => ({ ...answer(), status: "cancelled" })],
    ["wrong format", () => answer("Here is your summary")],
    ["missing section", () => answer(summary.replace("## Key Decisions", "Key Decisions"))],
    ["empty section", () => answer(summary.replace("保留原接口。", ""))],
    ["tool call", () => ({ ...answer(), toolCalls: [{ callId: "bad", name: "run_command", arguments: {}, rawArguments: "{}" }] })],
    ["unparsed tool call", () => ({ ...answer(), outputItems: [{ type: "function_call", name: "run_command" }] })],
    ["refusal", () => ({ ...answer(), outputItems: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] })],
    ["incomplete output item", () => ({ ...answer(), outputItems: [{ type: "message", status: "incomplete" }] })],
  ];
  it.each(invalid)("rejects %s without committing, falling back or making a business request", async (_label, value) => {
    const provider = new Provider(value);
    const input = history();
    const original = structuredClone(input);
    const saved = vi.fn();
    await expect(new AgentStepper({ provider, contextManager: manager() }).step({ ...request, input,
      onContextCompacted: saved })).rejects.toThrow(/Context summary/);
    expect(provider.requests).toHaveLength(1);
    expect(saved).not.toHaveBeenCalled();
    expect(input).toEqual(original);
  });

  it("accepts a validly formatted larger summary when no exceeded absolute character limit applies", async () => {
    const plan = manager().plan([message("a"), message("b"), message("c")], true)!;
    expect(plan.maximumFinalCharacters).toBeUndefined();
    const result = await summarizeContext(new Provider(), plan, request.sessionId, "overflow");
    expect(result.finalCharacters).toBeGreaterThan(result.originalCharacters);
    expect(result.input).toEqual([summaryMessage(summary), ...plan.recent]);
  });

  it("supports explicitly disabling transient summary retries without substituting lossy excerpts", async () => {
    const provider = new Provider(() => { throw new Error("503 summary service failed"); });
    await expect(new AgentStepper({ provider, contextManager: manager(), retry: { maxRetries: 0 } }).step({ ...request, input: history() })).rejects.toThrow("503");
    expect(provider.requests).toHaveLength(1);
  });

  it("honors cancellation both before the request and after an uncooperative provider returns", async () => {
    const signal = new AbortController();
    const provider = new Provider(() => { signal.abort(new Error("stop-summary")); return answer(); });
    const saved = vi.fn();
    const stepper = new AgentStepper({ provider, contextManager: manager() });
    await expect(stepper.step({ ...request, input: history(), signal: signal.signal, onContextCompacted: saved })).rejects.toThrow("stop-summary");
    await expect(stepper.step({ ...request, input: history(), signal: signal.signal })).rejects.toThrow("stop-summary");
    expect(provider.requests).toHaveLength(1);
    expect(saved).not.toHaveBeenCalled();
  });

  it("rejects results when the selected model changes", async () => {
    const provider = new Provider(() => { provider.model = "different"; return answer(); });
    await expect(summarizeContext(provider, manager().plan(history())!, request.sessionId, "threshold")).rejects.toThrow("Model changed");
  });

  it("waits for persistence before using a summary and never streams the summary as chat", async () => {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const provider = new Provider((_input, index) => answer(index === 0 ? summary : "normal answer"));
    const stream = vi.fn();
    const running = new AgentStepper({ provider, contextManager: manager() }).step({ ...request,
      input: history(), onTextDelta: stream, onContextCompacted: async () => { entered.resolve(); await gate.promise; } });
    await entered.promise;
    expect(provider.requests).toHaveLength(1);
    expect(stream).not.toHaveBeenCalled();
    gate.resolve();
    const result = await running;
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.input[0]).toEqual(summaryMessage(summary));
    expect(provider.streams[0]).toBeUndefined();
    expect(provider.streams[1]).toBeTypeOf("function"); // C03 wraps UI callbacks to distinguish local failures.
    expect(result.turn.text).toBe("normal answer");
  });

  it("recovers overflow once even with only one ordinary provider attempt", async () => {
    const provider = new Provider((_input, index) => {
      if (index === 0) throw new Error("maximum context length");
      return answer(index === 1 ? summary : "continued");
    });
    const contextManager = new ContextManager({ maxInputCharacters: 100_000, minimumRecentItems: 2 });
    const result = await new AgentStepper({ provider, contextManager, maxProviderAttempts: 1 }).step({ ...request, input: history() });
    expect(provider.requests).toHaveLength(3);
    expect(result.context.summary?.reason).toBe("overflow");
    expect(result.turn.text).toBe("continued");
  });

  it("does not loop on repeated context overflow", async () => {
    const provider = new Provider((_input, index) => {
      if (index === 1) return answer();
      throw new Error("maximum context length");
    });
    await expect(new AgentStepper({ provider, contextManager: new ContextManager({ maxInputCharacters: 100_000, minimumRecentItems: 2 }) })
      .step({ ...request, input: history() })).rejects.toThrow("maximum context");
    expect(provider.requests).toHaveLength(3);
  });
});

describe("committed model compaction in the Agent Loop", () => {
  it("preserves original JSONL, restores the summary and usage, and resumes without re-summarizing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-compaction-")); directories.push(directory);
    const journal = new FileEventJournal({ sessionId: "durable-summary", directory });
    await seed(journal);
    const prefix = await readFile(journal.filePath, "utf8");
    const first = loop(new Provider((_input, index) => answer(index === 0 ? summary : "finished")), journal);
    await first.run("continue");
    expect((await readFile(journal.filePath, "utf8")).startsWith(prefix)).toBe(true);
    const saved = (await journal.read()).find((record) => record.type === "context_compacted")!;
    expect(saved.details.summary).toMatchObject({ text: summary, promptVersion: COMPACTION_PROMPT_VERSION, mode: "initial" });
    expect(first.state().contextSummary).toBe(summary);
    expect(first.state().usage.totalTokens).toBe(260);
    const provider = new Provider(() => answer("resumed"));
    const second = loop(provider, new FileEventJournal({ sessionId: journal.sessionId, directory }));
    await second.run("next question");
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.input[0]).toEqual(summaryMessage(summary));
    expect(second.state().usage.totalTokens).toBe(390);
  });

  it.each(["not_committed", "committed", "unknown"] as const)("handles %s storage failures without continuing", async (writeState) => {
    const journal = new MemoryEventJournal(`failure-${writeState}`);
    await seed(journal);
    const append = journal.append.bind(journal);
    journal.append = async (record) => {
      if (record.type !== "context_compacted") return append(record);
      if (writeState === "committed") await append(record);
      throw new JournalWriteError(record, Object.assign(new Error("test disk failure"), { code: "ENOSPC" }), writeState);
    };
    const provider = new Provider();
    const agent = loop(provider, journal);
    await expect(agent.run("continue")).rejects.toBeInstanceOf(JournalWriteError);
    expect(provider.requests).toHaveLength(1);
    expect(agent.state().persistenceError?.writeState).toBe(writeState);
    expect(agent.state().contextSummary).toBe(writeState === "committed" ? summary : null);
    expect(agent.state().conversation[0]).toEqual(writeState === "committed"
      ? summaryMessage(summary) : message(`initial requirement ${"x".repeat(20_000)}`));
  });

  it("rejects a stale source snapshot without overwriting new history", async () => {
    const journal = new MemoryEventJournal("stale-summary");
    const controller = await seed(journal);
    await controller.beginRun("active", "continue");
    const plan = new ContextManager({ maxInputCharacters: 3_000 }).plan(controller.history())!;
    const candidate = await summarizeContext(new Provider(), plan, journal.sessionId, "threshold");
    await controller.appendUserMessage("newer correction");
    const before = controller.history();
    await expect(controller.replaceModelContext(candidate, "active")).rejects.toThrow("stale summary");
    expect(controller.history()).toEqual(before);
    expect((await journal.read()).some((record) => record.type === "context_compacted")).toBe(false);
  });

  it("rejects a no-longer-active run and cancellation before committing", async () => {
    const journal = new MemoryEventJournal("cancelled-commit");
    const controller = await seed(journal);
    await controller.beginRun("active", "continue");
    const candidate = await summarizeContext(new Provider(), new ContextManager({ maxInputCharacters: 3_000 }).plan(controller.history())!, journal.sessionId, "threshold");
    const signal = new AbortController(); signal.abort(new Error("cancelled"));
    await expect(controller.replaceModelContext(candidate, "active", signal.signal)).rejects.toThrow("cancelled");
    await controller.abort("active", "stopped");
    await expect(controller.replaceModelContext(candidate, "active")).rejects.toThrow("no longer active");
    expect(controller.snapshot().contextSummary).toBeNull();
  });

  it("C04 applies a steer admitted during the summary before the first normal request (user-approved boundary change)", async () => {
    const journal = new MemoryEventJournal("steer-summary"); await seed(journal);
    const entered = deferred<void>(); const gate = deferred<ProviderTurn>();
    const provider = new Provider((_input, index) => {
      if (index === 0) { entered.resolve(); return gate.promise; }
      return answer("business answer");
    });
    const agent = loop(provider, journal);
    const running = agent.run("continue"); await entered.promise;
    await agent.steer("不要部署，只检查", agent.activeRunId!);
    gate.resolve(answer()); await running;
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.input).toContainEqual(message("不要部署，只检查"));
    expect(agent.pendingInputs()).toHaveLength(0);
  });

  it("does not start another business request after compaction consumes the run token budget", async () => {
    const journal = new MemoryEventJournal("budget-summary"); await seed(journal);
    const provider = new Provider(); const agent = loop(provider, journal, 100);
    await expect(agent.run("continue")).rejects.toThrow("exceeded 100 total tokens");
    expect(provider.requests).toHaveLength(1);
    expect(agent.state().contextSummary).toBe(null); // C03 rejects installation after the summary exhausts the run budget.
    expect(agent.state().usage.totalTokens).toBe(130);
  });

  it("keeps an already-started successful commit when cancellation arrives during the write, but never continues", async () => {
    const journal = new MemoryEventJournal("cancel-during-commit"); await seed(journal);
    const entered = deferred<void>(); const gate = deferred<void>();
    const append = journal.append.bind(journal);
    journal.append = async (record) => {
      if (record.type === "context_compacted") { entered.resolve(); await gate.promise; }
      await append(record);
    };
    const provider = new Provider(); const agent = loop(provider, journal);
    const running = agent.run("continue");
    await entered.promise; agent.cancel(); gate.resolve();
    await expect(running).rejects.toThrow("Cancelled by user");
    expect(provider.requests).toHaveLength(1);
    expect(agent.state().phase).toBe("aborted");
    expect(agent.state().contextSummary).toBe(summary);
    expect((await journal.read()).filter((record) => record.type === "context_compacted")).toHaveLength(1);
  });

  it("keeps legacy character compaction journals readable without inventing a model summary", async () => {
    const journal = new MemoryEventJournal("legacy-summary");
    const controller = await seed(journal);
    await controller.replaceContext([message("legacy excerpt")], 3, 5000, 100);
    const resumed = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
    await resumed.initialize();
    expect(resumed.snapshot().contextSummary).toBeNull();
    expect(resumed.history()).toEqual([message("legacy excerpt")]);
  });

  it("updates the summary again after resuming and clears summary metadata on reset", async () => {
    const journal = new MemoryEventJournal("incremental-resume"); await seed(journal);
    await loop(new Provider((_input, index) => answer(index === 0 ? summary : "finished")), journal).run("continue");
    const controller = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
    await controller.appendUserMessage(`new detail ${"y".repeat(20_000)}`);
    for (let index = 0; index < 10; index++) await controller.appendUserMessage(`new recent-${index}`);
    const updated = summary.replace("保留原接口。", "根据用户更正改为新接口。");
    const provider = new Provider((_input, index) => answer(index === 0 ? updated : "continued"));
    // Explicitly put the new detail in the summary input; the byte estimator
    // legitimately fits more text in the default uncompressed tail now.
    const resumed = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace",
      approve: async () => false, maxContextCharacters: 3000, contextBudget: { keepRecentTokens: 128 } });
    await resumed.run("next");
    const data = JSON.parse((provider.requests[0]!.input[0]!.content as Array<{ text: string }>)[0]!.text);
    expect(data.previous_summary).toBe(summary);
    expect(JSON.stringify(data.messages)).toContain("y".repeat(20_000));
    expect(resumed.state().contextSummary).toBe(updated);
    const records = (await journal.read()).filter((record) => record.type === "context_compacted");
    expect(records.map((record) => (record.details.summary as JsonObject).mode)).toEqual(["initial", "update"]);
    await resumed.reset();
    expect(resumed.state().contextSummary).toBeNull();
    expect(resumed.history()).toEqual([]);
  });
});

describe("official ChatGPT compaction transport contract with synthetic credentials", () => {
  const auth = { getValidCredentials: async () => ({ accessToken: "test-token", accountId: "fixture-account", expiresAt: 1, generation: 0 }) };
  const sse = (event: JsonObject) => new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

  it("uses the selected subscription model and effort for both summary and continuation", async () => {
    let posts = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === "GET"
      ? Response.json({ models: [{ slug: "account-model", visibility: "list", context_window: 32768 }] })
      : sse({ type: "response.completed", response: {
        status: "completed", output: answer(++posts === 1 ? summary : "continued").outputItems,
      } }));
    const provider = new OpenAiSignInProvider({ auth, fetchImplementation: fetcher, model: "account-model", reasoningEffort: "high" });
    const result = await new AgentStepper({ provider, contextManager: manager() }).step({ ...request, input: history() });
    expect(result.turn.text).toBe("continued");
    expect(fetcher).toHaveBeenCalledTimes(3);
    const responseCalls = fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
    for (const [url, init] of responseCalls) {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-token");
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "account-model", reasoning: { effort: "high" } });
    }
    expect(JSON.parse(String(responseCalls[0]?.[1]?.body))).not.toHaveProperty("tools");
    expect(result.context.summary?.model).toBe("account-model");
  });

  it.each([
    ["truncated", { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }],
    ["failed", { type: "response.failed", response: { error: { message: "synthetic failure" } } }],
    ["missing terminal event", { type: "response.output_text.delta", delta: summary }],
    ["inconsistent completed event", { type: "response.completed", response: { status: "incomplete", output: answer().outputItems } }],
  ])("does not install a %s subscription summary", async (_label, event) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => init?.method === "GET"
      ? Response.json({ models: [{ slug: "account-model", visibility: "list", context_window: 32768 }] }) : sse(event as JsonObject));
    const provider = new OpenAiSignInProvider({ auth, fetchImplementation: fetcher, model: "account-model" });
    const saved = vi.fn();
    await expect(new AgentStepper({ provider, contextManager: manager() }).step({ ...request, input: history(), onContextCompacted: saved })).rejects.toThrow();
    expect(saved).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(_label === "missing terminal event" ? 4 : 2); // Only a dropped stream is transient.
  });
});
