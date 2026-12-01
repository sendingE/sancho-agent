import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderTurn, ToolCall, ToolExecutionResult } from "../src/core/types.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { ToolExecutor, type ToolExecutionObserver } from "../src/runtime/tool-executor.js";
import type { ToolAuditEvent } from "../src/runtime/tool-audit.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function setup() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "sancho-audit-")));
  directories.push(cwd);
  const tools = new BuiltinTools({ homeDirectory: join(cwd, "control") });
  const execute = vi.spyOn(tools, "execute").mockResolvedValue({ ok: true, output: "tool output" });
  const policy = new SessionPermissionPolicy("session", cwd);
  const approve = vi.fn(async () => true);
  const abort = new AbortController();
  const events: ToolAuditEvent[] = [];
  const observer: ToolExecutionObserver = { onAudit: (event) => { events.push(structuredClone(event)); } };
  const executor = new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "session", runId: "turn", context: { cwd, approve, signal: abort.signal } });
  return { cwd, tools, execute, policy, approve, abort, events, observer, executor };
}

function call(name = "list_files", args: Record<string, unknown> = {}, callId = "call"): ToolCall {
  return { callId, name, arguments: args, rawArguments: JSON.stringify(args) };
}
function finish(events: ToolAuditEvent[], callId = "call") {
  const terminal = events.filter((event) => event.callId === callId && event.stage === "settled");
  expect(terminal).toHaveLength(1);
  return terminal[0]!;
}

describe("tool operation audit", () => {
  it("links an allowed operation from request to result without recording raw payloads", async () => {
    const test = await setup();
    test.policy.setPreset("auto-edit");
    test.execute.mockResolvedValue({ ok: true, output: "secret-output-marker" });
    await test.executor.execute([call("list_files", { path: ".", unused: "secret-argument-marker" })], test.observer);
    expect(test.events.map((event) => event.stage)).toEqual([
      "requested", "normalized", "permission_decided", "execution_dispatching", "settled",
    ]);
    expect(new Set(test.events.map((event) => event.executionId)).size).toBe(1);
    expect(test.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(test.events.every((event) => event.sessionId === "session" && event.runId === "turn" && event.elapsedMs >= 0)).toBe(true);
    expect(finish(test.events).details).toMatchObject({ outcome: "succeeded", dispatched: true, resultOk: true });
    expect(JSON.stringify(test.events)).not.toContain("secret-output-marker");
    expect(JSON.stringify(test.events)).not.toContain("secret-argument-marker");
    expect(test.approve).not.toHaveBeenCalled();
  });

  it("records approval before dispatch, and does not claim an identified human actor", async () => {
    const test = await setup();
    await test.executor.execute([call("write_file", { path: "result.txt", content: "secret-content-marker" })], test.observer);
    expect(test.events.map((event) => event.stage)).toEqual([
      "requested", "normalized", "permission_decided", "approval_requested", "approval_resolved", "execution_dispatching", "settled",
    ]);
    expect(test.events.find((event) => event.stage === "approval_resolved")?.details).toEqual({ approved: true, source: "approval_callback" });
    expect(finish(test.events).details.outcome).toBe("succeeded");
    expect(JSON.stringify(test.events)).not.toContain("secret-content-marker");
  });

  it.each([
    ["run_command", { command: "rm -rf /" }],
    ["read_file", {}],
    ["unknown_tool", {}],
  ])("records policy denial without dispatch for %s", async (name, args) => {
    const test = await setup();
    await test.executor.execute([call(name, args)], test.observer);
    expect(finish(test.events).details).toMatchObject({ outcome: "policy_denied", dispatched: false });
    expect(test.events.some((event) => event.stage === "execution_dispatching")).toBe(false);
    expect(test.approve).not.toHaveBeenCalled();
    expect(test.execute).not.toHaveBeenCalled();
  });

  it("separates approval rejection from execution failure", async () => {
    const test = await setup();
    test.approve.mockResolvedValue(false);
    await test.executor.execute([call("run_command", { command: "pwd" })], test.observer);
    expect(finish(test.events).details).toMatchObject({ outcome: "approval_denied", dispatched: false });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it.each(["approval", "start_observer", "dispatch_audit"])("records a permission change at %s as not dispatched", async (at) => {
    const test = await setup();
    if (at === "approval") test.approve.mockImplementation(async () => { test.policy.revoke(); return true; });
    if (at === "start_observer") test.observer.onToolStarted = () => test.policy.revoke();
    if (at === "dispatch_audit") test.observer.onAudit = (event) => {
      test.events.push(event);
      if (event.stage === "execution_dispatching") test.policy.revoke();
    };
    await test.executor.execute([call("run_command", { command: "pwd" })], test.observer);
    expect(finish(test.events).details).toMatchObject({ outcome: "policy_changed", dispatched: false });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it("records a normalization exception and unattempted siblings", async () => {
    const test = await setup();
    vi.spyOn(test.tools, "normalizeToolCall").mockRejectedValue(new Error("secret-error-marker"));
    await expect(test.executor.execute([
      call("write_file", {}, "first"), call("write_file", {}, "second"),
    ], test.observer)).rejects.toThrow("secret-error-marker");
    expect(finish(test.events, "first").details).toMatchObject({ outcome: "failed", dispatched: false });
    expect(finish(test.events, "second").details).toMatchObject({ outcome: "skipped", dispatched: false });
    expect(JSON.stringify(test.events)).not.toContain("secret-error-marker");
  });

  it.each(["before", "approval", "dispatch_audit"])("records cancellation at %s without execution", async (at) => {
    const test = await setup();
    if (at === "before") test.abort.abort(new Error("stop"));
    if (at === "approval") test.approve.mockImplementation(async () => { test.abort.abort(new Error("stop")); return false; });
    if (at === "dispatch_audit") test.observer.onAudit = (event) => {
      test.events.push(event);
      if (event.stage === "execution_dispatching") test.abort.abort(new Error("stop"));
    };
    await expect(test.executor.execute([
      call("run_command", { command: "pwd" }, "first"), call("run_command", { command: "pwd" }, "second"),
    ], test.observer)).rejects.toThrow("stop");
    for (const id of ["first", "second"]) expect(finish(test.events, id).details).toMatchObject({ outcome: "cancelled", dispatched: false });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps thrown results unknown after dispatch (aborted=%s)", async (aborted) => {
    const test = await setup();
    test.execute.mockImplementation(async () => {
      if (aborted) test.abort.abort(new Error("stop"));
      throw new Error("result not available");
    });
    await expect(test.executor.execute([call()], test.observer)).rejects.toThrow("result not available");
    expect(finish(test.events).details).toMatchObject({ outcome: "result_unknown", dispatched: true });
  });

  it("records a returned tool error without claiming effects were rolled back", async () => {
    const test = await setup();
    test.execute.mockResolvedValue({ ok: false, output: "command failed after partial write" });
    await test.executor.execute([call()], test.observer);
    expect(finish(test.events).details).toEqual({ outcome: "failed", dispatched: true, resultOk: false });
  });

  it("records background launch with process identity, not process completion", async () => {
    const test = await setup();
    test.execute.mockResolvedValue({ ok: true, output: "started", processId: "process-1" });
    await test.executor.execute([call("run_command", { command: "npm run dev", background: true })], test.observer);
    expect(finish(test.events).details).toEqual({ outcome: "background_started", dispatched: true, resultOk: true, processId: "process-1" });
  });

  it("assigns separate identities even when parallel calls reuse a model call id", async () => {
    const test = await setup();
    await test.executor.execute([call(), call()], test.observer);
    const terminal = test.events.filter((event) => event.stage === "settled");
    expect(terminal).toHaveLength(2);
    expect(new Set(terminal.map((event) => event.executionId)).size).toBe(2);
    expect(terminal.every((event) => event.details.outcome === "succeeded")).toBe(true);
  });

  it("records session trust as a policy allow and keeps attribution across turns", async () => {
    const test = await setup();
    test.policy.setPreset("review");
    const input = call("write_file", { path: "file.txt", content: "value" });
    await test.executor.execute([input], test.observer);
    test.policy.grant();
    test.approve.mockClear();
    const next = new ToolExecutor({ tools: test.tools, permissionPolicy: test.policy, sessionId: "session", runId: "next-turn", context: { cwd: test.cwd, approve: test.approve } });
    await next.execute([input], test.observer);
    const decisions = test.events.filter((event) => event.stage === "permission_decided");
    expect(decisions.map((event) => event.runId)).toEqual(["turn", "next-turn"]);
    expect(decisions[1]?.details).toMatchObject({ outcome: "allow", reasonCode: "session_workspace_write" });
    expect(test.approve).not.toHaveBeenCalled();
    expect(new Set(decisions.map((event) => event.executionId)).size).toBe(2);
  });

  it("awaits a parallel sibling's own result before reporting batch failure", async () => {
    const test = await setup();
    let release!: (result: ToolExecutionResult) => void;
    const deferred = new Promise<ToolExecutionResult>((resolve) => { release = resolve; });
    let secondStarted!: () => void;
    const started = new Promise<void>((resolve) => { secondStarted = resolve; });
    test.execute.mockImplementation(async (input) => {
      if (input.callId === "first") throw new Error("first failure");
      secondStarted();
      return deferred;
    });
    let completed = false;
    const execution = test.executor.execute([call("list_files", {}, "first"), call("list_files", {}, "second")], test.observer)
      .then(() => { completed = true; }, (error: unknown) => { completed = true; return error; });
    await started;
    expect(completed).toBe(false);
    release({ ok: true, output: "second returned" });
    expect(await execution).toMatchObject({ message: "first failure" });
    expect(finish(test.events, "first").details.outcome).toBe("result_unknown");
    expect(finish(test.events, "second").details.outcome).toBe("succeeded");
  });

  it("records an early terminal tool's remaining calls as skipped", async () => {
    const test = await setup();
    test.execute.mockResolvedValue({ ok: true, output: "done", terminal: true });
    await test.executor.execute([
      call("run_command", { command: "pwd" }, "first"), call("run_command", { command: "pwd" }, "second"),
    ], test.observer);
    expect(finish(test.events, "first").details.outcome).toBe("succeeded");
    expect(finish(test.events, "second").details).toMatchObject({ outcome: "skipped", dispatched: false });
    expect(test.execute).toHaveBeenCalledTimes(1);
  });

  it("does not turn a failed audit write into a successful or recursively logged result", async () => {
    const test = await setup();
    test.observer.onAudit = (event) => {
      test.events.push(event);
      if (event.stage === "execution_dispatching") throw new Error("audit unavailable");
    };
    await expect(test.executor.execute([call()], test.observer)).rejects.toThrow("audit unavailable");
    expect(test.execute).not.toHaveBeenCalled();
    expect(test.events.some((event) => event.stage === "settled")).toBe(false);
  });
});

describe("durable tool audit integration", () => {
  it.skipIf(process.platform !== "darwin")("records actual MXC file execution and background registration", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-audit-native-")));
    directories.push(root);
    const cwd = join(root, "workspace");
    const control = join(root, "control");
    await mkdir(cwd);
    await mkdir(control);
    const tools = new BuiltinTools({ homeDirectory: control });
    const events: ToolAuditEvent[] = [];
    const executor = new ToolExecutor({ tools, sessionId: "native-session", runId: "native-turn", context: { cwd, approve: async () => true } });
    const observer = { onAudit: (event: ToolAuditEvent) => { events.push(event); } };
    try {
      const file = await executor.execute([call("write_file", { path: "result.txt", content: "audit verified" }, "write")], observer);
      expect(file.results[0]?.ok).toBe(true);
      expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("audit verified");
      expect(finish(events, "write").details.outcome).toBe("succeeded");
      const background = await executor.execute([call("run_command", { command: "printf audit-background", background: true }, "background")], observer);
      expect(background.results[0]?.processId).toBeTruthy();
      expect(finish(events, "background").details).toMatchObject({ outcome: "background_started", processId: background.results[0]?.processId });
    } finally {
      await tools.sandbox.stop();
      tools.credentials.close();
    }
  });

  it("persists audit records through AgentLoop without adding them to model history", async () => {
    const test = await setup();
    test.policy.setPreset("auto-edit");
    const journal = new FileEventJournal({ sessionId: "session", directory: join(test.cwd, "journal") });
    const toolCall = call();
    const turns: ProviderTurn[] = [
      { outputItems: [{ type: "function_call", call_id: toolCall.callId, name: toolCall.name, arguments: "{}" }], toolCalls: [toolCall], text: "" },
      { outputItems: [{ role: "assistant", content: [{ type: "output_text", text: "done" }] }], toolCalls: [], text: "done" },
    ];
    const provider: ModelProvider = { model: "test", respond: async () => turns.shift()! };
    const loop = new AgentLoop({ provider, cwd: test.cwd, tools: test.tools, sessionId: "session", journal, permissionPolicy: test.policy, approve: test.approve });
    await loop.run("list workspace");
    const records = await journal.read();
    const runId = records.find((record) => record.type === "run_started")?.details.runId;
    const audit = records.filter((record) => record.type === "tool_audit");
    expect(audit).toHaveLength(5);
    expect(audit.every((record) => record.details.runId === runId)).toBe(true);
    expect(audit.at(-1)?.details.details).toMatchObject({ outcome: "succeeded" });
    expect(await readFile(journal.filePath, "utf8")).toContain('"type":"tool_audit"');

    const resumed = new SessionController({ sessionId: "session", cwd: test.cwd, journal });
    await resumed.initialize();
    const legacyJournal = new MemoryEventJournal("session");
    for (const record of records.filter((entry) => entry.type !== "tool_audit")) await legacyJournal.append(record);
    const legacy = new SessionController({ sessionId: "session", cwd: test.cwd, journal: legacyJournal });
    await legacy.initialize();
    expect(resumed.history()).toEqual(legacy.history());
    expect(resumed.snapshot().phase).toBe("completed");
    expect(JSON.stringify(resumed.history())).not.toContain("executionId");
    await loop.dispose();
  });
});
