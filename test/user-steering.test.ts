import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type {
  FunctionToolDefinition,
  ModelProvider,
  ProviderRequest,
  ProviderTurn,
  ToolCall,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../src/core/types.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { RunMismatchError } from "../src/runtime/input-inbox.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { fingerprintToolCall } from "../src/security/tool-call-fingerprint.js";
import type {
  NormalizedToolCall,
  PermissionDecision,
  PermissionPolicy,
  ToolCallNormalizationContext,
} from "../src/security/types.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("user steering", () => {
  it("durably admits input during sampling and injects it into the next sampling", async () => {
    const cwd = await temporaryDirectory();
    const journal = new MemoryEventJournal("sampling-steer");
    const firstGate = deferred<void>();
    const provider = new GatedProvider([finalTurn("old direction"), finalTurn("corrected")], firstGate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: journal.sessionId, journal });

    const running = loop.run("start the task");
    await provider.firstRequestStarted.promise;
    const runId = loop.activeRunId;
    expect(runId).toBeTruthy();

    const admission = await loop.steer("change direction", runId!, { messageId: "steer-sampling" });
    const duplicate = await loop.steer("change direction", runId!, { messageId: "steer-sampling" });
    await loop.steer("keep the existing files", runId!, { messageId: "steer-sampling-2" });
    expect(admission).toEqual(duplicate);
    expect(admission.status).toBe("admitted");
    expect(provider.requests).toHaveLength(1);

    firstGate.resolve();
    const result = await running;

    expect(result).toEqual({ text: "corrected", iterations: 2 });
    expect(userTexts(provider.requests[0]!)).toEqual(["start the task"]);
    expect(userTexts(provider.requests[1]!)).toEqual([
      "start the task",
      "change direction",
      "keep the existing files",
    ]);
    expect(loop.pendingInputs()).toEqual([]);
    expect(loop.state().userInputs).toContainEqual(expect.objectContaining({ id: "steer-sampling", status: "promoted" }));
    const eventTypes = (await journal.read()).map((record) => record.type);
    expect(eventTypes.indexOf("input_admitted")).toBeLessThan(eventTypes.indexOf("input_promoted"));
    expect(eventTypes.at(-1)).toBe("run_completed");
  });

  it("waits for a complete tool result before injecting a steer", async () => {
    const cwd = await temporaryDirectory();
    const toolGate = deferred<void>();
    const tools = new GatedTools(toolGate.promise);
    const provider = new GatedProvider([
      toolTurn("slow_tool"),
      finalTurn("used the correction"),
    ]);
    const loop = new AgentLoop({
      provider,
      cwd,
      tools,
      permissionPolicy: new TestPermissionPolicy(),
      approve: async () => true,
      sessionId: "tool-steer",
    });

    const running = loop.run("begin");
    await tools.started.promise;
    await loop.steer("do not repeat the tool", loop.activeRunId!);
    expect(provider.requests).toHaveLength(1);

    toolGate.resolve();
    await running;

    const nextInput = provider.requests[1]!.input;
    const toolResultIndex = nextInput.findIndex((item) => item.type === "function_call_output");
    const steerIndex = nextInput.findIndex((item) => userText(item) === "do not repeat the tool");
    expect(toolResultIndex).toBeGreaterThan(-1);
    expect(steerIndex).toBeGreaterThan(toolResultIndex);
  });

  it("uses expectedRunId to reject a stale steer", async () => {
    const cwd = await temporaryDirectory();
    const gate = deferred<void>();
    const provider = new GatedProvider([finalTurn("done")], gate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false });
    const running = loop.run("start");
    await provider.firstRequestStarted.promise;

    await expect(loop.steer("wrong target", "stale-run-id")).rejects.toBeInstanceOf(RunMismatchError);
    expect(loop.pendingInputs()).toEqual([]);
    gate.resolve();
    await running;
  });

  it("runs follow-ups one at a time in FIFO order after the active run", async () => {
    const cwd = await temporaryDirectory();
    const gate = deferred<void>();
    const provider = new GatedProvider(
      [finalTurn("first"), finalTurn("second"), finalTurn("third")],
      gate.promise,
    );
    const loop = new AgentLoop({ provider, cwd, approve: async () => false });
    const running = loop.run("initial");
    await provider.firstRequestStarted.promise;

    await loop.enqueue("follow one", { messageId: "follow-1" });
    await loop.enqueue("follow two", { messageId: "follow-2" });
    gate.resolve();
    const result = await running;

    expect(result).toEqual({ text: "third", iterations: 3 });
    expect(provider.requests).toHaveLength(3);
    expect(userTexts(provider.requests[0]!)).toEqual(["initial"]);
    expect(userTexts(provider.requests[1]!)).toEqual(["initial", "follow one"]);
    expect(userTexts(provider.requests[2]!)).toEqual(["initial", "follow one", "follow two"]);
    expect(loop.pendingInputs()).toEqual([]);
  });

  it("recovers an admitted steer after a crash as a follow-up", async () => {
    const cwd = await temporaryDirectory();
    const journalDirectory = await temporaryDirectory();
    const journal = new FileEventJournal({ sessionId: "recover-steer", directory: journalDirectory });
    const first = new SessionController({ sessionId: journal.sessionId, cwd, journal });
    await first.initialize();
    await first.beginRun("run-before-crash", "initial");
    await first.admitInput({
      text: "preserve this correction",
      delivery: "steer",
      expectedRunId: "run-before-crash",
      messageId: "recover-me",
    });

    const resumedJournal = new FileEventJournal({ sessionId: journal.sessionId, directory: journalDirectory });
    const resumed = new SessionController({ sessionId: journal.sessionId, cwd, journal: resumedJournal });
    await resumed.initialize();
    expect(resumed.pendingInputs()).toEqual([
      expect.objectContaining({
        id: "recover-me",
        delivery: "follow_up",
        targetRunId: null,
        status: "admitted",
      }),
    ]);

    const provider = new GatedProvider([finalTurn("recovered")]);
    const loop = new AgentLoop({
      provider,
      cwd,
      approve: async () => false,
      sessionId: journal.sessionId,
      journal: new FileEventJournal({ sessionId: journal.sessionId, directory: journalDirectory }),
    });
    await loop.initialize();
    await loop.runQueued();
    expect(userTexts(provider.requests[0]!)).toContain("preserve this correction");
    expect(loop.pendingInputs()).toEqual([]);
  });

  it("preserves a steer as a follow-up when the active run is cancelled", async () => {
    const cwd = await temporaryDirectory();
    const provider = new AbortableProvider();
    const loop = new AgentLoop({ provider, cwd, approve: async () => false });
    const running = loop.run("start");
    await provider.started.promise;
    await loop.steer("continue with this later", loop.activeRunId!, { messageId: "after-cancel" });

    expect(loop.cancel()).toBe(true);
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(loop.pendingInputs()).toEqual([
      expect.objectContaining({ id: "after-cancel", delivery: "follow_up", targetRunId: null }),
    ]);
  });

  it("can cancel a pending follow-up before it starts", async () => {
    const cwd = await temporaryDirectory();
    const gate = deferred<void>();
    const provider = new GatedProvider([finalTurn("only")], gate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false });
    const running = loop.run("initial");
    await provider.firstRequestStarted.promise;
    const admission = await loop.enqueue("remove me");
    await loop.cancelPendingInput(admission.messageId);
    gate.resolve();
    await running;

    expect(provider.requests).toHaveLength(1);
    expect(loop.pendingInputs()).toEqual([]);
    expect(loop.state().userInputs).toContainEqual(
      expect.objectContaining({ id: admission.messageId, status: "cancelled" }),
    );
  });
});

class GatedProvider implements ModelProvider {
  readonly model = "test-model";
  readonly requests: ProviderRequest[] = [];
  readonly firstRequestStarted = deferred<void>();
  private calls = 0;

  constructor(
    private readonly turns: ProviderTurn[],
    private readonly firstGate?: Promise<void>,
  ) {}

  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push({ ...request, input: structuredClone(request.input), tools: structuredClone(request.tools) });
    this.calls += 1;
    if (this.calls === 1) {
      this.firstRequestStarted.resolve();
      await this.firstGate;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("No scripted turn remains.");
    return turn;
  }
}

class AbortableProvider implements ModelProvider {
  readonly model = "test-model";
  readonly started = deferred<void>();

  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.started.resolve();
    await new Promise<void>((_resolve, reject) => {
      const onAbort = () => reject(request.signal?.reason ?? abortError());
      if (request.signal?.aborted) onAbort();
      else request.signal?.addEventListener("abort", onAbort, { once: true });
    });
    return finalTurn("unreachable");
  }
}

class GatedTools extends BuiltinTools {
  readonly started = deferred<void>();

  constructor(private readonly gate: Promise<void>) {
    super();
  }

  override definitions(): FunctionToolDefinition[] {
    return [
      {
        type: "function",
        name: "slow_tool",
        description: "A controlled test tool.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        strict: false,
      },
    ];
  }

  override supportsParallel(): boolean {
    return false;
  }

  override async normalizeToolCall(
    call: ToolCall,
    context: ToolCallNormalizationContext,
  ): Promise<NormalizedToolCall> {
    const withoutFingerprint: Omit<NormalizedToolCall, "fingerprint"> = {
      version: 1,
      toolCallId: call.callId,
      tool: call.name,
      knownTool: true,
      normalizedArgs: {},
      cwd: context.cwd,
      effects: {
        reads: [],
        writes: [],
        deletes: [],
        processes: ["slow_tool"],
        network: [],
        credentials: [],
        unknown: false,
      },
      provenance: { sessionId: context.sessionId, runId: context.runId, toolCallId: call.callId },
      validationErrors: [],
    };
    return { ...withoutFingerprint, fingerprint: fingerprintToolCall(withoutFingerprint) };
  }

  override async execute(_call: ToolCall, _context: ToolExecutionContext): Promise<ToolExecutionResult> {
    this.started.resolve();
    await this.gate;
    return { ok: true, output: "slow result" };
  }
}

class TestPermissionPolicy implements PermissionPolicy {
  readonly version = "test-policy/1";

  check(call: NormalizedToolCall): PermissionDecision {
    return {
      version: 1,
      toolCallId: call.toolCallId,
      toolCallFingerprint: call.fingerprint,
      policyVersion: this.version,
      reasonCode: "test_allow",
      reason: "Allowed by the test policy.",
      outcome: "allow",
      constraints: {
        filesystem: { scope: "workspace", reads: [], writes: [], deletes: [] },
        network: { mode: "deny", targets: [] },
        environment: { mode: "minimal" },
      },
    };
  }
}

function finalTurn(text: string): ProviderTurn {
  return {
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    toolCalls: [],
    text,
  };
}

function toolTurn(name: string): ProviderTurn {
  const call: ToolCall = { callId: "call-slow", name, arguments: {}, rawArguments: "{}" };
  return {
    outputItems: [{ type: "function_call", call_id: call.callId, name, arguments: "{}" }],
    toolCalls: [call],
    text: "",
  };
}

function userTexts(request: ProviderRequest): string[] {
  return request.input.map(userText).filter((text): text is string => text !== undefined);
}

function userText(item: Record<string, unknown>): string | undefined {
  if (item.role !== "user" || !Array.isArray(item.content)) return undefined;
  const content = item.content.find(
    (part): part is Record<string, unknown> => Boolean(part && typeof part === "object" && "text" in part),
  );
  return typeof content?.text === "string" ? content.text : undefined;
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function deferred<T>() {
  let resolvePromise!: (value: T | PromiseLike<T>) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sancho-steer-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
