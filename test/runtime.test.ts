import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn, ToolCall } from "../src/core/types.js";
import { AgentStepper } from "../src/runtime/agent-stepper.js";
import { ContextManager } from "../src/runtime/context-manager.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("durable runtime", () => {
  it("A04 does not initialize an unreadable existing journal as a new session", async () => {
    const cwd = await temporaryDirectory("sancho-a04-all-bad-");
    const journal = new FileEventJournal({ sessionId: "a04-all-bad", directory: cwd });
    const original = '{"partial":\nBROKEN';
    await writeFile(journal.filePath, original);
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    await expect(controller.initialize()).rejects.toThrow("malformed JSON");
    expect(await readFile(journal.filePath, "utf8")).toBe(original);
  });

  it("A04 resumes past malformed lines, preserves the damaged bytes, and continues a normal turn", async () => {
    const cwd = await temporaryDirectory("sancho-a04-workspace-");
    const journalDirectory = await temporaryDirectory("sancho-a04-journal-");
    const sessionId = "a04-resume";
    const journal = new FileEventJournal({ sessionId, directory: journalDirectory });
    const first = new AgentLoop({ sessionId, cwd, journal, provider: new ScriptedProvider([finalTurn("kept answer")]), approve: async () => false });
    await first.run("kept question");
    await first.dispose();
    const lines = (await readFile(journal.filePath, "utf8")).trimEnd().split("\n");
    lines.splice(1, 0, "BROKEN MIDDLE");
    const original = lines.join("\n") + '\n{"partial":"tail';
    await writeFile(journal.filePath, original);
    const provider = new ScriptedProvider([finalTurn("new answer")]);
    const resumed = new AgentLoop({ sessionId, cwd, journal: new FileEventJournal({ sessionId, directory: journalDirectory }), provider, approve: async () => false });
    try {
      await resumed.initialize();
      expect(provider.requests).toHaveLength(0);
      expect(await readFile(journal.filePath, "utf8")).toBe(original);
      await resumed.run("new question");
      expect(provider.requests).toHaveLength(1);
      const input = JSON.stringify(provider.requests[0]!.input);
      expect(input).toContain("kept question"); expect(input).toContain("kept answer");
      expect(input).not.toContain("BROKEN MIDDLE"); expect(input).not.toContain('"partial"');
      expect((await readFile(journal.filePath, "utf8")).startsWith(original + "\n")).toBe(true);
      expect((await journal.read()).at(-1)?.type).toBe("run_completed");
    } finally { await resumed.dispose(); }
  });

  it("A04 separates an interrupted tail before existing recovery writes and does not replay tools", async () => {
    const cwd = await temporaryDirectory("sancho-a04-interrupted-");
    const journal = new FileEventJournal({ sessionId: "a04-interrupted", directory: cwd });
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    const call = toolCall("write_file", { path: "result.txt", content: "must not replay" });
    await controller.initialize();
    await controller.appendUserMessage("write");
    await controller.recordAssistantTurn({ text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] });
    await controller.planToolBatch([call], false);
    await controller.recordToolStarted(call);
    const original = (await readFile(journal.filePath, "utf8")) + '{"unfinished":';
    await writeFile(journal.filePath, original);
    const provider = new ScriptedProvider([]);
    const resumed = new AgentLoop({ sessionId: journal.sessionId, cwd, journal, provider, approve: async () => false });
    try {
      await resumed.initialize();
      expect(provider.requests).toHaveLength(0);
      await expect(readFile(join(cwd, "result.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(resumed.state().pendingToolCalls).toHaveLength(0);
      expect(JSON.stringify(resumed.history())).toContain("side-effect status is unknown");
      expect((await readFile(journal.filePath, "utf8")).startsWith(original + "\n")).toBe(true);
      expect((await journal.read()).at(-1)?.type).toBe("session_recovered");
      const again = new SessionController({ sessionId: journal.sessionId, cwd, journal });
      await again.initialize();
      expect((await journal.read()).filter((item) => item.type === "session_recovered")).toHaveLength(1);
    } finally { await resumed.dispose(); }
  });

  it("replays a file journal when the same session is resumed", async () => {
    const cwd = await temporaryDirectory("sancho-runtime-workspace-");
    const journalDirectory = await temporaryDirectory("sancho-runtime-journal-");
    const sessionId = "resume-test";
    const journal = new FileEventJournal({ sessionId, directory: journalDirectory });
    const firstProvider = new ScriptedProvider([finalTurn("first answer")]);
    const firstLoop = new AgentLoop({
      provider: firstProvider,
      cwd,
      approve: async () => false,
      sessionId,
      journal,
    });
    await firstLoop.run("first question");

    const secondProvider = new ScriptedProvider([finalTurn("second answer")]);
    const secondLoop = new AgentLoop({
      provider: secondProvider,
      cwd,
      approve: async () => false,
      sessionId,
      journal: new FileEventJournal({ sessionId, directory: journalDirectory }),
    });
    await secondLoop.run("second question");

    expect(secondProvider.requests[0]?.input).toContainEqual(
      expect.objectContaining({ role: "user", content: expect.arrayContaining([expect.objectContaining({ text: "first question" })]) }),
    );
    expect(secondProvider.requests[0]?.input).toContainEqual(
      expect.objectContaining({ role: "assistant", content: expect.arrayContaining([expect.objectContaining({ text: "first answer" })]) }),
    );
    const records = await journal.read();
    expect(records.map((record) => record.type)).toEqual(
      expect.arrayContaining(["session_started", "run_started", "assistant_turn", "run_completed"]),
    );
    expect((await stat(journalDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(journal.filePath)).mode & 0o777).toBe(0o600);
  });

  it("marks an unrecorded tool result as uncertain instead of replaying it", async () => {
    const cwd = await temporaryDirectory("sancho-runtime-recovery-");
    const sessionId = "interrupted-tool";
    const journal = new MemoryEventJournal(sessionId);
    const call = toolCall("write_file", { path: "result.txt", content: "changed" });
    const first = new SessionController({ sessionId, cwd, journal });
    await first.initialize();
    await first.appendUserMessage("write the result");
    await first.recordAssistantTurn({
      outputItems: [
        {
          type: "function_call",
          call_id: call.callId,
          name: call.name,
          arguments: call.rawArguments,
        },
      ],
      toolCalls: [call],
      text: "",
    });
    await first.planToolBatch([call], false);
    await first.recordToolStarted(call);

    const resumed = new SessionController({ sessionId, cwd, journal });
    await resumed.initialize();

    expect(resumed.snapshot().phase).toBe("idle");
    const output = resumed.history().find((item) => item.type === "function_call_output");
    expect(String(output?.output)).toContain("side-effect status is unknown");
    expect((await journal.read()).at(-1)?.type).toBe("session_recovered");
  });

  it("records a planned but not started tool as not executed during recovery", async () => {
    const cwd = await temporaryDirectory("sancho-runtime-not-started-");
    const sessionId = "not-started-tool";
    const journal = new MemoryEventJournal(sessionId);
    const call = toolCall("write_file", { path: "result.txt", content: "changed" });
    const first = new SessionController({ sessionId, cwd, journal });
    await first.initialize();
    await first.appendUserMessage("write the result");
    await first.recordAssistantTurn({
      outputItems: [
        {
          type: "function_call",
          call_id: call.callId,
          name: call.name,
          arguments: call.rawArguments,
        },
      ],
      toolCalls: [call],
      text: "",
    });
    await first.planToolBatch([call], false);

    const resumed = new SessionController({ sessionId, cwd, journal });
    await resumed.initialize();

    const output = resumed.history().find((item) => item.type === "function_call_output");
    expect(String(output?.output)).toContain("was not executed");
    expect(String(output?.output)).not.toContain("side-effect status is unknown");
  });

  it("recovers parallel tool outcomes independently of the most recent approval phase", async () => {
    const cwd = await temporaryDirectory("sancho-recovery-parallel-");
    const journal = new MemoryEventJournal("recovery-parallel");
    const call = (id: string): ToolCall => ({ ...toolCall("write_file", { path: `${id}.txt`, content: "fixture" }), callId: id });
    const [running, waiting, completed] = [call("running"), call("waiting"), call("completed")] as const;
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    await controller.initialize();
    await controller.planToolBatch([running, waiting, completed], true);
    await controller.recordToolStarted(running);
    await journal.append({ version: 1, id: "approval", sessionId: journal.sessionId, timestamp: new Date().toISOString(),
      type: "approval_requested", details: { callId: waiting.callId } });
    await journal.append({ version: 1, id: "settled", sessionId: journal.sessionId, timestamp: new Date().toISOString(),
      type: "tool_audit", details: { callId: completed.callId, stage: "settled", details: { outcome: "succeeded", dispatched: true, resultOk: true } } });
    const resumed = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    await resumed.initialize();
    expect((await journal.read()).at(-1)?.details.outputs).toMatchObject([
      { callId: "running", outcome: "unknown" }, { callId: "waiting", outcome: "not_executed" }, { callId: "completed", outcome: "reported_success" },
    ]);
  });

  it("treats a journal gap after planning as lost evidence, not proof of a non-start", async () => {
    const cwd = await temporaryDirectory("sancho-recovery-gap-");
    const journal = new FileEventJournal({ sessionId: "recovery-gap", directory: cwd });
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    const call = toolCall("write_file", { path: "fixture.txt", content: "example" });
    await controller.initialize();
    await controller.planToolBatch([call], false);
    const intact = await readFile(journal.filePath, "utf8");
    const damaged = intact + '{"type":"tool_execution_sta';
    await writeFile(journal.filePath, damaged);
    const resumed = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    await resumed.initialize();
    expect((await journal.read()).at(-1)?.details.outputs).toMatchObject([{ callId: call.callId, outcome: "unknown" }]);
    expect((await readFile(journal.filePath, "utf8")).startsWith(damaged + "\n")).toBe(true);
    await new SessionController({ sessionId: journal.sessionId, cwd, journal }).initialize();
    expect((await journal.read()).filter(record => record.type === "session_recovered")).toHaveLength(1);
  });

  it("does not assign a previous run's late audit to a reused call id", async () => {
    const cwd = await temporaryDirectory("sancho-recovery-audit-run-");
    const journal = new MemoryEventJournal("recovery-audit-run");
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    const command = toolCall("run_command", { command: "unused fixture" });
    const background = { ...command, callId: "background-fixture" };
    await controller.beginRun("current", "fixture");
    await controller.planToolBatch([command, background], true);
    const event = { version: 1 as const, sessionId: journal.sessionId, timestamp: new Date().toISOString(), type: "tool_audit" as const };
    await journal.append({ ...event, id: "late", details: { runId: "previous", callId: command.callId, stage: "settled",
      details: { outcome: "succeeded", dispatched: true, resultOk: true } } });
    await journal.append({ ...event, id: "launch", details: { runId: "current", callId: background.callId, stage: "settled",
      details: { outcome: "background_started", dispatched: true } } });

    await new SessionController({ sessionId: journal.sessionId, cwd, journal }).initialize();
    expect((await journal.read()).at(-1)?.details.outputs).toMatchObject([
      { callId: command.callId, outcome: "not_executed" }, { callId: background.callId, outcome: "background_started" },
    ]);
  });

  it("does not mark a later, intact plan uncertain because of an earlier gap", async () => {
    const cwd = await temporaryDirectory("sancho-recovery-old-gap-");
    const journal = new FileEventJournal({ sessionId: "recovery-old-gap", directory: cwd });
    const controller = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    const call = toolCall("write_file", { path: "fixture.txt", content: "example" });
    await controller.beginRun("current", "fixture");
    const beforePlan = await readFile(journal.filePath, "utf8");
    await controller.planToolBatch([call], false);
    const plan = (await readFile(journal.filePath, "utf8")).slice(beforePlan.length);
    await writeFile(journal.filePath, beforePlan + '{"unreadable":\n' + plan);

    await new SessionController({ sessionId: journal.sessionId, cwd, journal }).initialize();
    expect((await journal.read()).at(-1)?.details.outputs).toMatchObject([{ callId: call.callId, outcome: "not_executed" }]);
  });

  // Real file effects use the macOS-only sandbox; Linux exercises policy and
  // recovery unit tests without substituting unsandboxed host execution.
  it.skipIf(process.platform !== "darwin")("persists the authorization request and decision before a mutating tool result", async () => {
    const cwd = await temporaryDirectory("sancho-runtime-tool-");
    const sessionId = "tool-order";
    const journal = new MemoryEventJournal(sessionId);
    const call = toolCall("write_file", { path: "result.txt", content: "created" });
    const provider = new ScriptedProvider([
      {
        outputItems: [
          { type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments },
        ],
        toolCalls: [call],
        text: "",
      },
      finalTurn("done"),
    ]);
    const loop = new AgentLoop({ provider, cwd, approve: async () => true, sessionId, journal });

    await loop.run("create result.txt");

    expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("created");
    const eventTypes = (await journal.read()).map((record) => record.type);
    expect(eventTypes.indexOf("tool_call_normalized"))
      .toBeLessThan(eventTypes.indexOf("permission_decision_recorded"));
    expect(eventTypes.indexOf("permission_decision_recorded"))
      .toBeLessThan(eventTypes.indexOf("approval_requested"));
    expect(eventTypes.indexOf("approval_resolved")).toBeLessThan(eventTypes.indexOf("tool_execution_started"));
    expect(eventTypes.indexOf("tool_execution_started")).toBeLessThan(eventTypes.indexOf("tool_execution_completed"));
  });
});

describe("runtime components", () => {
  it("compacts only at a boundary that preserves function call/result pairs", () => {
    const manager = new ContextManager({
      maxInputCharacters: 1_000,
      targetRatio: 0.5,
      minimumRecentItems: 2,
      summaryCharacters: 100,
    });
    const input = [
      { role: "user", content: [{ type: "input_text", text: "x".repeat(2_000) }] },
      { type: "function_call", call_id: "paired", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "paired", output: "old result" },
      { role: "user", content: [{ type: "input_text", text: "recent" }] },
      { role: "assistant", content: [{ type: "output_text", text: "current" }] },
    ];

    const result = manager.prepare(input, true);
    const hasCall = result.input.some((item) => item.type === "function_call" && item.call_id === "paired");
    const hasOutput = result.input.some((item) => item.type === "function_call_output" && item.call_id === "paired");

    expect(result.compacted).toBe(true);
    expect(hasCall).toBe(hasOutput);
  });

  it.skipIf(process.platform !== "darwin")("runs a batch in parallel only when every tool is marked safe", async () => {
    const cwd = await temporaryDirectory("sancho-runtime-parallel-");
    await Promise.all([
      writeFile(join(cwd, "a.txt"), "a", "utf8"),
      writeFile(join(cwd, "b.txt"), "b", "utf8"),
    ]);
    const executor = new ToolExecutor({
      tools: new BuiltinTools(),
      context: { cwd, approve: async () => false },
    });
    let plannedParallel = false;
    const batch = await executor.execute(
      [toolCall("read_file", { path: "a.txt" }, "a"), toolCall("read_file", { path: "b.txt" }, "b")],
      { onPlan: (_calls, parallel) => void (plannedParallel = parallel) },
    );

    expect(plannedParallel).toBe(true);
    expect(batch.parallel).toBe(true);
    expect(batch.results.every((result) => result.ok)).toBe(true);
  });

  it("retries a transient provider failure without consuming an agent turn", async () => {
    const provider = new FlakyProvider();
    const retries: number[] = [];
    const stepper = new AgentStepper({ provider, maxProviderAttempts: 2, initialRetryDelayMs: 1 });
    const result = await stepper.step({
      instructions: "test",
      input: [],
      tools: [],
      sessionId: "retry-test",
      onRetry: (attempt) => void retries.push(attempt),
    });

    expect(result.turn.text).toBe("recovered");
    expect(provider.attempts).toBe(2);
    expect(retries).toEqual([2]);
  });
});

class ScriptedProvider implements ModelProvider {
  readonly model = "test-model";
  readonly requests: ProviderRequest[] = [];

  constructor(private readonly turns: ProviderTurn[]) {}

  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push(structuredClone(request));
    const turn = this.turns.shift();
    if (!turn) throw new Error("No scripted turn remains.");
    return turn;
  }
}

class FlakyProvider implements ModelProvider {
  readonly model = "test-model";
  attempts = 0;

  async respond(): Promise<ProviderTurn> {
    this.attempts += 1;
    if (this.attempts === 1) throw new Error("Provider failed with HTTP 503.");
    return finalTurn("recovered");
  }
}

function finalTurn(text: string): ProviderTurn {
  return {
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    toolCalls: [],
    text,
  };
}

function toolCall(name: string, arguments_: Record<string, unknown>, suffix = "1"): ToolCall {
  return {
    callId: `call-${suffix}`,
    name,
    arguments: arguments_,
    rawArguments: JSON.stringify(arguments_),
  };
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
