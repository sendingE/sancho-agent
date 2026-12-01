import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn, ToolCall } from "../src/core/types.js";
import { FileEventJournal, MemoryEventJournal, type EventJournal } from "../src/runtime/event-journal.js";
import { JournalWriteError } from "../src/runtime/journal-error.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { ProviderError } from "../src/runtime/provider-error.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { MxcExecutor } from "../src/sandbox/mxc-executor.js";

const summary = "## Goal\nCheck project.\n## Constraints & Preferences\nNo deploy.\n## Progress\n### Done\nRead.\n### In Progress\nCheck.\n### Blocked\nNone.\n## Key Decisions\nKeep API.\n## Next Steps\nTest.\n## Critical Context\nsrc/app.ts";
const answer = (text = "done"): ProviderTurn => ({ status: "completed", text, toolCalls: [],
  outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
function gate<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { resolve, promise }; }
class Provider implements ModelProvider {
  model = "fixture";
  handler: (r: ProviderRequest) => Promise<ProviderTurn> = async r => answer(r.tools.length ? "done" : summary);
  async getContextLimits() { return { contextWindow: 32768, source: "configured" as const, identity: "account" }; }
  respond(r: ProviderRequest) { return this.handler(r); }
}
async function setup(compaction = false, journal: EventJournal = new MemoryEventJournal("cancel-log")) {
  const controller = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
  if (compaction) {
    await controller.appendUserMessage("old " + "x".repeat(20000));
    for (let i = 0; i < 10; i++) await controller.appendUserMessage(`recent-${i}`);
  }
  const provider = new Provider();
  const loop = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false,
    ...(compaction ? { maxContextCharacters: 3000 } : {}), retry: { initialDelayMs: 0 } });
  await loop.initialize(); return { loop, journal, provider };
}
const logs = async (journal: EventJournal) => (await journal.read()).filter(r => r.type.startsWith("cancellation_"));
const directories: string[] = [];
async function directory() { const path = await realpath(await mkdtemp(join(tmpdir(), "sancho-cancel-log-"))); directories.push(path); return path; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe("cancellation receipts", () => {
  it("records a request while blocked, then actual driver exit, never claiming remote/background termination", async () => {
    const { loop, journal, provider } = await setup(); const entered = gate<ProviderRequest>(), release = gate();
    provider.handler = async r => { entered.resolve(r); await release.promise; return answer("LATE_RESULT_SECRET"); };
    const running = loop.run("hello").catch(e => e), request = await entered.promise;
    const runId = loop.activeRunId;
    expect(loop.cancel(undefined, "PRIVATE_CANCEL_REASON")).toBe(true);
    loop.cancel(); // repeated Stop does not create another execution receipt
    await vi.waitFor(async () => expect(await logs(journal)).toHaveLength(1));
    const pending = (await logs(journal))[0]!;
    expect(pending.details).toMatchObject({ source: "user", scope: "execution", runId,
      phase: "waiting_model", executionStatus: "unconfirmed", modelAttempt: { purpose: "response", phase: "started" } });
    expect(request.signal?.aborted).toBe(true); expect(loop.isRunning).toBe(true);
    release.resolve(); await running;
    const finished = (await logs(journal))[1]!;
    expect(finished.details).toMatchObject({ cancellationId: pending.details.cancellationId, runId,
      outcome: "execution_exited", completion: "cancelled", backgroundProcesses: "not_covered", remoteExecution: "unconfirmed",
      finalContext: { phase: "aborted", contextSave: "not_started" } });
    expect(finished.details.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(await logs(journal))).not.toMatch(/PRIVATE_CANCEL_REASON|LATE_RESULT_SECRET/);
    expect(JSON.stringify(loop.history())).not.toContain("LATE_RESULT_SECRET");
    expect(loop.isRunning).toBe(false); await loop.dispose();
  });

  it("adds no cancellation events to a successful run or an idle Stop", async () => {
    const { loop, journal } = await setup(); await loop.run("hello"); expect(loop.cancel()).toBe(false);
    await loop.dispose(); expect(await logs(journal)).toEqual([]);
  });

  it("records an external signal once, without serializing its reason", async () => {
    const { loop, journal, provider } = await setup(); const entered = gate(), release = gate(), abort = new AbortController();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("hello", { signal: abort.signal }).catch(e => e);
    await entered.promise; abort.abort(new Error("PRIVATE_ABORT")); release.resolve(); await running;
    expect((await logs(journal)).map(r => r.type)).toEqual(["cancellation_requested", "cancellation_settled"]);
    expect((await logs(journal))[0]!.details.source).toBe("external_signal");
    expect(JSON.stringify(await logs(journal))).not.toContain("PRIVATE_ABORT"); await loop.dispose();
  });

  it("records disposal source and does not finish disposal ahead of the active operation", async () => {
    const { loop, journal, provider } = await setup(); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("hello").catch(e => e); await entered.promise;
    const revokeLeases = vi.spyOn(MxcExecutor.prototype, "revokeProcessLeases");
    let disposed = false; const disposing = loop.dispose().then(() => { disposed = true; });
    try {
      await vi.waitFor(async () => expect((await logs(journal))[0]?.details.source).toBe("session_disposed"));
      expect(revokeLeases).toHaveBeenCalledTimes(1);
      expect(disposed).toBe(false);
    } finally { release.resolve(); await running; await disposing; }
    expect((await logs(journal))[1]!.details.outcome).toBe("execution_exited");
  });

  it.each(["identity_changed", "host_shutdown", "permissions_revoked"] as const)("keeps %s distinct from a user Stop", async source => {
    const { loop, journal, provider } = await setup(); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("hello").catch(e => e); await entered.promise;
    loop.cancel(undefined, "PRIVATE_REASON", source); release.resolve(); await running;
    expect((await logs(journal))[0]!.details.source).toBe(source); await loop.dispose();
  });

  it("records a retry wait as its own stage and stops without another model attempt", async () => {
    const { loop, journal, provider } = await setup(); let calls = 0;
    provider.handler = async () => { calls++; throw new ProviderError("PRIVATE_HTTP_ERROR", { status: 503, retryAfterMs: 1000 }); };
    await loop.run("hello", { onActivity: activity => { if (activity.phase === "retrying") loop.cancel(); } }).catch(e => e);
    const events = await logs(journal);
    expect(events[0]!.details).toMatchObject({ phase: "retrying", modelAttempt: { attempt: 1, phase: "failed" } });
    expect(events[1]!.details.errorCategory).toBe("cancelled"); expect(calls).toBe(1);
    expect(JSON.stringify(events)).not.toContain("PRIVATE_HTTP_ERROR"); await loop.dispose();
  });

  it("resets diagnostics before cancelling admission of a later run", async () => {
    const { loop, journal } = await setup(); await loop.run("first");
    const running = loop.run("second").catch(e => e); loop.cancel(); await running;
    const request = (await logs(journal))[0]!;
    expect(request.details).toMatchObject({ runId: null, operationId: null, phase: "preparing", tools: [] });
    expect(request.details.modelAttempt).toBeUndefined(); await loop.dispose();
  });

  it("records queue-only pause and targeted removal without claiming an execution exited", async () => {
    const { loop, journal } = await setup();
    const admission = await loop.enqueue("queued"); expect(loop.cancel()).toBe(true);
    await vi.waitFor(async () => expect(await logs(journal)).toHaveLength(2));
    await loop.cancelPendingInput(admission.messageId);
    expect((await logs(journal)).map(r => [r.type, r.details.scope ?? r.details.outcome])).toEqual([
      ["cancellation_requested", "queue"], ["cancellation_settled", "queue_paused"],
      ["cancellation_requested", "queued_input"], ["cancellation_settled", "queued_item_cancelled"],
    ]);
    expect(loop.pendingInputs()).toEqual([]); await loop.dispose();
  });

  it("a queue resume already writing its intent cannot start queued work after a later stop", async () => {
    const { loop, journal, provider } = await setup();
    const queued = await loop.enqueue("old callback");
    expect(loop.cancel()).toBe(true);
    await loop.observeRequestedStop();
    const entered = gate(), release = gate();
    const append = journal.append.bind(journal);
    journal.append = async record => {
      if (record.type === "queue_resumed") { entered.resolve(); await release.promise; }
      return append(record);
    };
    const calls = vi.spyOn(provider, "respond");
    const resuming = loop.resumeQueue();
    const rejected = expect(resuming).rejects.toMatchObject({ name: "AbortError" });
    await entered.promise;
    expect(loop.cancel()).toBe(true);
    release.resolve(); await rejected;
    await expect(loop.observeRequestedStop()).resolves.toMatchObject({ outcome: "settled" });
    expect(loop.state().queuePaused).toBe(true);
    expect(loop.pendingInputs().map(input => input.id)).toEqual([queued.messageId]);
    expect(calls).not.toHaveBeenCalled();
    await loop.cancelPendingInput(queued.messageId);
    await expect(loop.run("new user action")).resolves.toMatchObject({ text: "done" });
    expect(calls).toHaveBeenCalledTimes(1);
    await loop.dispose();
  });

  it("a stop observation times out without replacing or escalating the captured execution", async () => {
    const { loop, journal, provider } = await setup(); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("fixture").catch(error => error);
    await entered.promise;
    expect(loop.cancel()).toBe(true);
    await expect(loop.observeRequestedStop(2)).resolves.toEqual({ outcome: "unconfirmed", pendingProcessIds: [] });
    expect(loop.isRunning).toBe(true);
    expect((await logs(journal)).map(record => record.type)).toEqual(["cancellation_requested"]);
    const settlement = loop.observeRequestedStop();
    release.resolve(); await running;
    await expect(settlement).resolves.toEqual({ outcome: "settled", pendingProcessIds: [] });
    expect((await logs(journal)).map(record => record.type)).toEqual(["cancellation_requested", "cancellation_settled"]);
    await loop.dispose();
  });

  it("rejects cancellation of nonexistent input without a false receipt", async () => {
    const { loop, journal } = await setup(); await expect(loop.cancelPendingInput("missing")).rejects.toThrow("pending");
    expect(await logs(journal)).toEqual([]); await loop.dispose();
  });

  it("cancels a queued summary without labelling the active model request stopped", async () => {
    const { loop, journal, provider } = await setup(); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("hello"); await entered.promise;
    const operation = await loop.compact(); await loop.cancelCompaction(operation.id);
    expect((await logs(journal))[0]!.details).toMatchObject({ scope: "queued_compaction", operationId: operation.id, runId: null });
    expect((await logs(journal))[1]!.details.outcome).toBe("queued_item_cancelled");
    expect(loop.isRunning).toBe(true); release.resolve(); await running; await loop.dispose();
  });

  it.each(["automatic", "manual"] as const)("%s summary cancellation before installation records not_started", async kind => {
    const { loop, journal, provider } = await setup(true); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(summary); };
    let operationId: string | undefined;
    const running = (kind === "manual" ? loop.compact().then(op => { operationId = op.id; return loop.waitForIdle(); }) : loop.run("hello")).catch(e => e);
    await entered.promise;
    if (kind === "manual") await loop.cancelCompaction(operationId!); else loop.cancel();
    release.resolve(); await running;
    const events = await logs(journal);
    expect(events[0]!.details).toMatchObject({ source: "user", modelAttempt: { purpose: "summary" }, contextSave: "not_started" });
    expect(events[0]!.details.operationId).toEqual(expect.any(String));
    expect(events[1]!.details).toMatchObject({ outcome: "execution_exited", finalContext: { contextSave: "not_started" } });
    expect(loop.state().contextSummary).toBe(null); await loop.dispose();
  });

  it.each(["automatic", "manual"] as const)("%s save in progress is recorded as writing, then saved after successful commit", async kind => {
    const { loop, journal } = await setup(true); const entered = gate(), release = gate();
    const append = journal.append.bind(journal);
    journal.append = async record => { if (record.type === "context_compacted") { entered.resolve(); await release.promise; } await append(record); };
    const running = (kind === "manual" ? loop.compact().then(() => loop.waitForIdle()) : loop.run("hello")).catch(e => e);
    await entered.promise; loop.cancel(); release.resolve(); await running;
    const events = await logs(journal);
    expect(events[0]!.details).toMatchObject({ phase: "saving_context", contextSave: "writing" });
    expect(events[1]!.details).toMatchObject({ finalContext: { contextSave: "saved" }, outcome: "execution_exited" });
    expect(loop.state().contextSummary).toBe(summary); await loop.dispose();
  });

  it.each(["automatic", "manual"] as const)("%s restart retains a committed summary but does not invent execution exit", async kind => {
    const { loop, journal } = await setup(true); const entered = gate(), release = gate();
    const append = journal.append.bind(journal);
    journal.append = async record => { if (record.type === "context_compacted") { entered.resolve(); await release.promise; } await append(record); };
    const running = (kind === "manual" ? loop.compact().then(() => loop.waitForIdle()) : loop.run("hello")).catch(e => e);
    await entered.promise; loop.cancel(); release.resolve(); await running;
    const records = await journal.read(), prefix = new MemoryEventJournal(journal.sessionId);
    for (const record of records.slice(0, records.findIndex(r => r.type === "cancellation_requested") + 1)) await prefix.append(record);
    const restarted = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal: prefix });
    await restarted.initialize();
    expect((await logs(prefix)).at(-1)!.details).toMatchObject({ executionStatus: "unconfirmed", contextSave: "saved" });
    expect(restarted.snapshot().contextSummary).toBe(summary); await loop.dispose();
  });

  it.each(["request", "settlement"] as const)("%s journal failure never prevents delivery of the abort signal or pretends logging succeeded", async stage => {
    const { loop, journal, provider } = await setup(); const entered = gate<ProviderRequest>(), release = gate();
    provider.handler = async r => { entered.resolve(r); await release.promise; return answer(); };
    const append = journal.append.bind(journal);
    journal.append = async record => {
      if (record.type === (stage === "request" ? "cancellation_requested" : "cancellation_settled")) {
        throw new JournalWriteError(record, Object.assign(new Error("PRIVATE_DISK_ERROR"), { code: "ENOSPC" }), "not_committed");
      }
      await append(record);
    };
    const running = loop.run("hello").catch(e => e), request = await entered.promise;
    loop.cancel(); expect(request.signal?.aborted).toBe(true); release.resolve();
    expect(await running).toBeInstanceOf(JournalWriteError);
    expect(loop.state().persistenceError).toMatchObject({ storageCode: "ENOSPC", writeState: "not_committed" });
    expect((await logs(journal)).filter(r => r.type === "cancellation_settled")).toEqual([]);
    expect(loop.isRunning).toBe(false); await loop.dispose();
  });

  it.each(["not_committed", "committed", "unknown"] as const)("does not fabricate a saved cancellation receipt when context journal state is %s", async writeState => {
    const { loop, journal } = await setup(true); const entered = gate(), release = gate();
    const append = journal.append.bind(journal);
    journal.append = async record => {
      if (record.type === "context_compacted") {
        entered.resolve(); await release.promise;
        if (writeState === "committed") await append(record);
        throw new JournalWriteError(record, new Error("PRIVATE_SAVE_ERROR"), writeState);
      }
      await append(record);
    };
    const running = loop.run("hello").catch(e => e); await entered.promise; loop.cancel(); release.resolve();
    expect(await running).toBeInstanceOf(JournalWriteError);
    expect(loop.state().persistenceError?.writeState).toBe(writeState);
    expect((await logs(journal)).filter(r => r.type === "cancellation_settled")).toEqual([]);
    expect(loop.state().contextSummary).toBe(writeState === "committed" ? summary : null); await loop.dispose();
  });

  it.each(["approval", "execution"] as const)("records %s tool identifiers without arguments or outputs", async stage => {
    const cwd = await directory(), tools = new BuiltinTools({ homeDirectory: join(cwd, "control") });
    const entered = gate(), release = gate(), journal = new MemoryEventJournal("cancel-tools"), provider = new Provider();
    const call: ToolCall = { callId: "call-1", name: stage === "approval" ? "write_file" : "list_files",
      arguments: stage === "approval" ? { path: "test.txt", content: "PRIVATE_TOOL_INPUT" } : { path: "." }, rawArguments: "PRIVATE_RAW" };
    provider.handler = async () => ({ status: "completed", text: "", toolCalls: [call], outputItems: [] });
    const execute = vi.spyOn(tools, "execute").mockImplementation(async () => { entered.resolve(); await release.promise; return { ok: true, output: "PRIVATE_TOOL_OUTPUT" }; });
    const permissionPolicy = new SessionPermissionPolicy(journal.sessionId, cwd);
    permissionPolicy.setPreset(stage === "execution" ? "auto-edit" : "manual");
    const loop = new AgentLoop({ cwd, tools, journal, provider, sessionId: journal.sessionId,
      permissionPolicy, approve: async () => { entered.resolve(); await release.promise; return true; } });
    const running = loop.run("hello").catch(e => e); await entered.promise; loop.cancel(); release.resolve(); await running;
    const events = await logs(journal), request = events[0]!;
    expect(request.details).toMatchObject({ phase: stage === "approval" ? "awaiting_approval" : "executing_tools",
      tools: [{ callId: "call-1", toolName: call.name, executionId: expect.any(String) }] });
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_TOOL_INPUT|PRIVATE_RAW|PRIVATE_TOOL_OUTPUT/);
    expect(events.at(-1)!.details.outcome).toBe("execution_exited");
    expect(execute).toHaveBeenCalledTimes(stage === "execution" ? 1 : 0); await loop.dispose();
  });

  it("lists both parallel tools and waits for both returns before logging execution exit", async () => {
    const cwd = await directory(), tools = new BuiltinTools({ homeDirectory: join(cwd, "control") });
    const entered = gate(), releaseFirst = gate(), releaseSecond = gate(); let count = 0;
    const journal = new MemoryEventJournal("cancel-parallel"), provider = new Provider();
    const calls: ToolCall[] = ["first", "second"].map(callId => ({ callId, name: "list_files", arguments: { path: "." }, rawArguments: "{}" }));
    provider.handler = async () => ({ status: "completed", text: "", toolCalls: calls, outputItems: [] });
    vi.spyOn(tools, "execute").mockImplementation(async call => {
      if (++count === 2) entered.resolve();
      await (call.callId === "first" ? releaseFirst.promise : releaseSecond.promise);
      return { ok: true, output: "done" };
    });
    const permissionPolicy = new SessionPermissionPolicy(journal.sessionId, cwd);
    permissionPolicy.setPreset("auto-edit");
    const loop = new AgentLoop({ cwd, tools, journal, provider, sessionId: journal.sessionId, permissionPolicy, approve: async () => false });
    const running = loop.run("hello").catch(e => e); await entered.promise; loop.cancel(); releaseFirst.resolve();
    await vi.waitFor(async () => expect((await journal.read()).filter(r => r.type === "tool_audit" && r.details.stage === "settled")).toHaveLength(1));
    expect((await logs(journal))[0]!.details.tools).toHaveLength(2); expect(await logs(journal)).toHaveLength(1);
    expect(loop.isRunning).toBe(true); releaseSecond.resolve(); await running;
    expect((await logs(journal))[1]!.details).toMatchObject({ outcome: "execution_exited", finalContext: { tools: [] } });
    await loop.dispose();
  });

  it("persists JSONL receipts, reconstructs conversation without them, and marks a missing exit once on restart", async () => {
    const journal = new FileEventJournal({ sessionId: "cancel-file", directory: await directory() });
    const { loop, provider } = await setup(false, journal); const entered = gate(), release = gate();
    provider.handler = async () => { entered.resolve(); await release.promise; return answer(); };
    const running = loop.run("hello").catch(e => e); await entered.promise; loop.cancel(); release.resolve(); await running;
    const raw = await readFile(journal.filePath, "utf8"); expect(raw).toContain('"cancellation_settled"');
    const records = await journal.read(), prefix = new MemoryEventJournal(journal.sessionId);
    for (const record of records.slice(0, records.findIndex(r => r.type === "cancellation_requested") + 1)) await prefix.append(record);
    const restarted = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal: prefix });
    await restarted.initialize();
    expect((await logs(prefix)).at(-1)!.details).toMatchObject({ executionStatus: "unconfirmed", contextSave: "unconfirmed", reason: "runtime_restarted_without_settlement" });
    expect((await logs(prefix)).filter(r => r.type === "cancellation_settled")).toEqual([]);
    expect(JSON.stringify(restarted.history())).not.toMatch(/cancellation_|runtime_restarted_without_settlement/);
    await new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal: prefix }).initialize();
    expect((await logs(prefix)).filter(r => r.type === "cancellation_unconfirmed")).toHaveLength(1);
    const fullyRestored = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
    await fullyRestored.initialize(); expect((await logs(journal)).filter(r => r.type === "cancellation_unconfirmed")).toEqual([]);
    await loop.dispose();
  });
});
