import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { AgentRunOptions } from "../src/core/types.js";
import type { InteractiveModelProvider } from "../src/providers/connected-provider.js";
import { TerminalUi } from "../src/ui/terminal-ui.js";
import type { PermissionPreset } from "../src/security/approval.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("terminal UI", () => {
  it("A03 filters compaction diagnostic text but preserves normal live answers", async () => {
    const capture = outputCapture(); const ui = new TerminalUi({ output: capture.stream });
    const loop = { run: async (_prompt: string, events: AgentRunOptions) => {
      events.onCompaction?.({ operationId: "a03", status: "failed", message: "password=fake-error" });
      return { text: "api_key=fake-live-answer", iterations: 1 };
    } } as unknown as AgentLoop;
    try { await ui.runOnce(loop, "test"); } finally { ui.close(); }
    expect(capture.read()).not.toContain("fake-error");
    expect(capture.read()).toContain("password=[REDACTED]");
    expect(capture.read()).toContain("api_key=fake-live-answer");
  });
  it("does not let the legacy UI approval shortcut skip explicit risk or workspace trust", async () => {
    const ui = new TerminalUi({ alwaysApprove: true, input: new PassThrough(), output: outputCapture().stream });
    const call = { callId: "risk", name: "run_command", arguments: { command: "rm build" }, rawArguments: "" };
    const normalizedCall = await new BuiltinTools().normalizeToolCall(call, { cwd: await temporaryDirectory(), sessionId: "test", runId: "test" });
    expect(await ui.approve(call, "ordinary")).toBe(true);
    expect(await ui.approve(call, "explicit", { normalizedCall, requireExplicit: true })).toBe(false);
    ui.close();
  });
  it("shows the approval mode and keeps chat open after a rejected mode change", async () => {
    const cwd = await temporaryDirectory(), input = new PassThrough(), capture = outputCapture();
    const provider = new InteractiveProvider([], Promise.resolve());
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-permission-mode" });
    await loop.initialize();
    let preset: PermissionPreset = "manual";
    const onPermissions = vi.fn(async (action: string) => {
      if (action === "mode invalid") throw new Error("Invalid mode");
      if (action === "mode auto") preset = "auto";
      return `Permission mode: ${preset}`;
    });
    const ui = new TerminalUi({ input, output: capture.stream, getPermissionMode: () => preset, onPermissions });
    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    try {
      expect(capture.read()).toContain("permissions manual");
      input.write("/permissions mode invalid\n");
      await waitFor(() => capture.read().includes("Invalid mode"));
      input.write("/permissions mode auto\n");
      await waitFor(() => capture.read().includes("Permission mode: auto"));
      expect(onPermissions.mock.calls).toEqual([["mode invalid"], ["mode auto"]]);
      expect(provider.requests).toEqual([]);
    } finally {
      input.write("/exit\n");
      await chat;
      await loop.dispose();
      ui.close();
    }
  });
  it("streams answers and tools without you/sancho role prefixes", async () => {
    let output = "";
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        output += chunk.toString();
        callback();
      },
    });
    const loop = {
      run: async (_prompt: string, options: AgentRunOptions) => {
        options.onTextDelta?.("I will inspect.");
        options.onToolCall?.({
          callId: "call-1",
          name: "read_file",
          arguments: { path: "README.md" },
          rawArguments: '{"path":"README.md"}',
        });
        options.onToolResult?.(
          { callId: "call-1", name: "read_file", arguments: {}, rawArguments: "{}" },
          { ok: true, output: "file contents" },
        );
        return { text: "I will inspect.", iterations: 1 };
      },
    } as unknown as AgentLoop;
    const ui = new TerminalUi({ output: writable });

    await ui.runOnce(loop, "inspect");

    expect(output).toContain("I will inspect.");
    expect(output).toContain("● read_file");
    expect(output).toContain("└ ✓ file contents");
    expect(output).not.toMatch(/(?:^|\n)(?:you|sancho)[: ›]/i);
  });

  it("accepts a steer from the interactive input while the model is still running", async () => {
    const cwd = await temporaryDirectory();
    const input = new PassThrough();
    const capture = outputCapture();
    const firstGate = deferred<void>();
    const provider = new InteractiveProvider([finalTurn("old"), finalTurn("corrected")], firstGate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-steer" });
    await loop.initialize();
    const ui = new TerminalUi({ input, output: capture.stream });

    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    input.write("start\n");
    await provider.firstStarted.promise;
    input.write("change direction\n");
    await waitFor(() => loop.pendingInputs().some((item) => item.delivery === "steer"));
    firstGate.resolve();
    await provider.secondStarted.promise;
    await waitFor(() => !loop.isRunning);
    input.write("/exit\n");
    await chat;

    expect(userTexts(provider.requests[0]!)).toEqual(["start"]);
    expect(userTexts(provider.requests[1]!)).toEqual(["start", "change direction"]);
    expect(capture.read()).toContain("Steering accepted");
  });

  it("queues a follow-up in the TUI and runs it after the active run", async () => {
    const cwd = await temporaryDirectory();
    const input = new PassThrough();
    const capture = outputCapture();
    const firstGate = deferred<void>();
    const provider = new InteractiveProvider([finalTurn("first"), finalTurn("second")], firstGate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-queue" });
    await loop.initialize();
    const ui = new TerminalUi({ input, output: capture.stream });

    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    input.write("start\n");
    await provider.firstStarted.promise;
    input.write("/queue do this next\n");
    await waitFor(() => loop.pendingInputs().some((item) => item.delivery === "follow_up"));
    firstGate.resolve();
    await provider.secondStarted.promise;
    await waitFor(() => !loop.isRunning);
    input.write("/exit\n");
    await chat;

    expect(userTexts(provider.requests[0]!)).toEqual(["start"]);
    expect(userTexts(provider.requests[1]!)).toEqual(["start", "do this next"]);
    expect(capture.read()).toContain("Queued for the next run");
  });

  it("keeps the TUI open when Ctrl+C rejects an in-flight queue admission", async () => {
    const cwd = await temporaryDirectory(), input = new PassThrough(), capture = outputCapture();
    const firstGate = deferred<void>(), entered = deferred<void>(), release = deferred<void>();
    const provider = new InteractiveProvider([finalTurn("aborted")], firstGate.promise);
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-stale-queue" });
    await loop.initialize();
    const ui = new TerminalUi({ input, output: capture.stream });
    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    try {
      input.write("start\n");
      await provider.firstStarted.promise;
      const owner = loop as unknown as { serializeAdmission(operation: () => Promise<unknown>): Promise<unknown> };
      const serial = owner.serializeAdmission.bind(owner);
      vi.spyOn(owner, "serializeAdmission").mockImplementationOnce(async operation => {
        entered.resolve(); await release.promise;
        return serial(operation);
      });
      input.write("/queue old\n");
      await entered.promise;
      process.emit("SIGINT", "SIGINT");
      release.resolve();
      firstGate.resolve();
      await waitFor(() => capture.read().includes("Session changed or stopped"));
      input.write("/pending\n");
      await waitFor(() => capture.read().includes("No pending input."));
      expect(loop.pendingInputs()).toEqual([]);
      expect(provider.requests).toHaveLength(1);
    } finally {
      release.resolve(); firstGate.resolve(); input.write("/exit\n"); await chat; ui.close();
    }
  });

  it("S01 handles /stop locally during a Turn without cancelling or queueing model input", async () => {
    const cwd = await temporaryDirectory(), input = new PassThrough(), capture = outputCapture();
    const firstGate = deferred<void>();
    const provider = new InteractiveProvider([finalTurn("answer continues")], firstGate.promise);
    const stopBackground = vi.fn().mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("one process not confirmed")).mockResolvedValue(0);
    const tools = new BuiltinTools({ homeDirectory: cwd, sandbox: { execute: vi.fn(), processes: () => [], stop: vi.fn(), stopBackground } });
    const loop = new AgentLoop({ provider, tools, cwd, approve: async () => false, sessionId: "s01-tui" });
    await loop.initialize();
    const ui = new TerminalUi({ input, output: capture.stream });
    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    try {
      input.write("start\n");
      await provider.firstStarted.promise;
      input.write("/stop extra\n");
      await waitFor(() => capture.read().includes("Usage: /stop"));
      expect(stopBackground).not.toHaveBeenCalled();
      input.write("/stop\n");
      await waitFor(() => capture.read().includes("Stopped 1 background processes"));
      expect(loop.isRunning).toBe(true);
      expect(provider.requests[0]?.signal?.aborted).toBe(false);
      expect(loop.pendingInputs()).toEqual([]);
      input.write("/stop\n");
      await waitFor(() => capture.read().includes("one process not confirmed"));
      input.write("/stop\n");
      await waitFor(() => capture.read().includes("There are no registered background processes to stop in this session"));
      firstGate.resolve();
      await waitFor(() => !loop.isRunning);
      expect(provider.requests.map(userTexts)).toEqual([["start"]]);
      expect(capture.read()).toContain("answer continues");
    } finally {
      firstGate.resolve(); input.write("/exit\n"); await chat; ui.close();
    }
  });

  it("S01 lets /stop close background programs without answering a pending TUI tool approval", async () => {
    const cwd = await temporaryDirectory(), input = Object.assign(new PassThrough(), { isTTY: true }), capture = outputCapture();
    Object.assign(capture.stream, { isTTY: true });
    const provider = new InteractiveProvider([{
      text: "", outputItems: [], toolCalls: [{ callId: "approval-fixture", name: "run_command", arguments: { command: "echo fixture" }, rawArguments: "" }],
    }, finalTurn("done after approval")], Promise.resolve());
    const stopBackground = vi.fn(async () => 1);
    const execute = vi.fn();
    const tools = new BuiltinTools({ homeDirectory: cwd, sandbox: { execute, processes: () => [], stop: vi.fn(), stopBackground } });
    const ui = new TerminalUi({ input, output: capture.stream });
    const loop = new AgentLoop({ provider, tools, cwd, approve: (...args) => ui.approve(...args), sessionId: "s01-tui-approval" });
    await loop.initialize();
    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    try {
      input.write("start\n");
      await vi.waitFor(() => expect(capture.read()).toContain("Allow this tool?"));
      input.write("/stop\n");
      await waitFor(() => capture.read().includes("Stopped 1 background processes"));
      expect(execute).not.toHaveBeenCalled();
      expect(provider.requests).toHaveLength(1);
      expect(loop.isRunning).toBe(true);
      expect(loop.pendingInputs()).toEqual([]);
      input.write("n\n");
      await waitFor(() => capture.read().includes("done after approval"));
      expect(execute).not.toHaveBeenCalled();
    } finally { input.write("/exit\n"); await chat; ui.close(); }
  });

  it("chooses a model and one of that model's live reasoning efforts as a linked flow", async () => {
    const cwd = await temporaryDirectory();
    const input = new PassThrough();
    const capture = outputCapture();
    const provider = new SelectableProvider();
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-model-effort" });
    await loop.initialize();
    const modelChanges: string[] = [];
    const reasoningChanges: Array<{ model: string; effort: string | undefined }> = [];
    const ui = new TerminalUi({
      input,
      output: capture.stream,
      onModelChange: (model) => modelChanges.push(model),
      onReasoningEffortChange: (model, effort) => reasoningChanges.push({ model, effort }),
    });

    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    input.write("/model\n");
    await waitFor(() => capture.read().includes("Enter a number or model ID"));
    input.write("2\n");
    await waitFor(() => capture.read().includes("Reasoning effort · Model B"));
    input.write("3\n");
    await waitFor(() => capture.read().includes("Model changed to gpt-b"));
    input.write("/exit\n");
    await chat;

    expect(provider.model).toBe("gpt-b");
    expect(provider.reasoningEffort).toBe("high");
    expect(modelChanges).toEqual(["gpt-b"]);
    expect(reasoningChanges).toEqual([{ model: "gpt-b", effort: "high" }]);
    expect(capture.read()).toContain("effort high");
  });

  it("supports /effort auto and clears the explicit per-model preference", async () => {
    const cwd = await temporaryDirectory();
    const input = new PassThrough();
    const capture = outputCapture();
    const provider = new SelectableProvider();
    const reasoningChanges: Array<{ model: string; effort: string | undefined }> = [];
    const loop = new AgentLoop({ provider, cwd, approve: async () => false, sessionId: "tui-effort-auto" });
    await loop.initialize();
    const ui = new TerminalUi({
      input,
      output: capture.stream,
      reasoningByModel: { "gpt-a": "medium" },
      onReasoningEffortChange: (model, effort) => reasoningChanges.push({ model, effort }),
    });

    const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
    input.write("/effort auto\n");
    await waitFor(() => capture.read().includes("Reasoning effort changed to auto"));
    input.write("/exit\n");
    await chat;

    expect(provider.reasoningEffort).toBeUndefined();
    expect(reasoningChanges).toEqual([{ model: "gpt-a", effort: undefined }]);
    expect(capture.read()).toContain("model default: medium");
  });
});

class InteractiveProvider implements ModelProvider {
  readonly model = "test-model";
  readonly requests: ProviderRequest[] = [];
  readonly firstStarted = deferred<void>();
  readonly secondStarted = deferred<void>();

  constructor(
    private readonly turns: ProviderTurn[],
    private readonly firstGate: Promise<void>,
  ) {}

  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push({ ...request, input: structuredClone(request.input), tools: structuredClone(request.tools) });
    if (this.requests.length === 1) {
      this.firstStarted.resolve();
      await this.firstGate;
    } else if (this.requests.length === 2) {
      this.secondStarted.resolve();
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("No scripted turn remains.");
    return turn;
  }
}

class SelectableProvider implements ModelProvider {
  model = "gpt-a";
  reasoningEffort: string | undefined = "medium";

  setModel(model: string): void {
    this.model = model;
  }

  setReasoningEffort(effort: string | undefined): void {
    this.reasoningEffort = effort;
  }

  async listModels() {
    return {
      authority: "account_live" as const,
      fetchedAt: Date.now(),
      stale: false,
      models: [
        {
          id: "gpt-a",
          displayName: "Model A",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high"],
          priority: 1,
        },
        {
          id: "gpt-b",
          displayName: "Model B",
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: ["low", "high"],
          priority: 2,
        },
      ],
    };
  }

  async respond(): Promise<ProviderTurn> {
    return finalTurn("unused");
  }
}

function finalTurn(text: string): ProviderTurn {
  return {
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    toolCalls: [],
    text,
  };
}

function userTexts(request: ProviderRequest): string[] {
  return request.input.flatMap((item) => {
    if (item.role !== "user" || !Array.isArray(item.content)) return [];
    const text = item.content.find(
      (part): part is Record<string, unknown> => Boolean(part && typeof part === "object" && "text" in part),
    )?.text;
    return typeof text === "string" ? [text] : [];
  });
}

function outputCapture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, read: () => value };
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

async function waitFor(predicate: () => boolean): Promise<void> {
  // Backup eligibility may involve filesystem and Git work before admission.
  // Event loop iteration counts do not bound that I/O.
  await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 3_000, interval: 5 });
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sancho-tui-steer-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
