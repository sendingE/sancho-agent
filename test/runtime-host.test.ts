import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subscriptionNetwork } from "../src/network/subscription-fetch.js";
import * as egress from "../src/network/egress-proxy.js";
import type { AgentJournalEventType } from "../src/runtime/types.js";
import { networkTarget } from "../src/security/permission-rules.js";
import type { ProviderRequest, ProviderTurn, ToolCall } from "../src/core/types.js";
import type { ModelCatalog } from "../src/providers/model-catalog-store.js";
import { RuntimeHost, type RuntimeHostProvider } from "../src/runtime-host/host.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { ProviderError } from "../src/runtime/provider-error.js";
import { MxcExecutor } from "../src/sandbox/mxc-executor.js";
import { JsonRpcError, errorResponse, parseJsonRpcLine } from "../src/runtime-host/protocol.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("stdio JSON-RPC protocol", () => {
  it("parses requests and returns standard errors", () => {
    expect(parseJsonRpcLine('{"jsonrpc":"2.0","id":1,"method":"initialize"}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });
    expect(() => parseJsonRpcLine("not json")).toThrow(JsonRpcError);
    expect(errorResponse("request-1", new JsonRpcError(-32601, "missing"))).toEqual({
      jsonrpc: "2.0",
      id: "request-1",
      error: { code: -32601, message: "missing" },
    });
  });
});

describe("RuntimeHost", { timeout: 15_000 }, () => {
  it("reopens legacy and current input with intact tool results and shows unresolved recovery once", async () => {
    const root = await mkdtemp(join(tmpdir(), "sancho-host-recovery-"));
    temporaryDirectories.push(root);
    const cwd = await realpath(root);
    const home = join(cwd, "state"), workspace = join(cwd, "workspace");
    await mkdir(workspace);
    const sessionId = "restart-projection";
    const journalDirectory = join(home, "sessions");
    const journal = new FileEventJournal({ sessionId, directory: journalDirectory });
    const write = (type: AgentJournalEventType, id: string, details: Record<string, unknown>) => journal.append({
      version: 1, id, sessionId, type, timestamp: new Date().toISOString(), details,
    });
    const done = toolTurn("read_file", { path: "complete.txt" });
    const interrupted = writeTurn("unknown.txt");
    await write("session_started", "session", { cwd: workspace });
    await write("user_message", "legacy", { message: "legacy prompt" });
    await write("assistant_turn", "previous-assistant", { ...done });
    await write("tool_batch_planned", "previous-plan", { calls: done.toolCalls });
    await write("tool_execution_completed", "result", { callId: done.toolCalls[0]!.callId, ok: true, result: { ok: true, output: "persisted output" } });
    const priorBackground = toolTurn("run_command", { command: "record only, never run", background: true });
    await write("assistant_turn", "background-assistant", { ...priorBackground });
    await write("tool_execution_completed", "prior-background", { callId: priorBackground.toolCalls[0]!.callId,
      ok: true, result: { ok: true, output: "prior background launch", processId: "old-handle", pid: process.pid } });
    await write("context_compacted", "compaction", { input: [{ role: "developer", content: [{ type: "input_text", text: "fixture summary" }] }],
      summary: { text: "fixture summary" }, removedItems: 3 });
    const admitted = { version: 1, id: "new-input", sessionId, targetRunId: null, delivery: "follow_up", text: "current prompt",
      admittedSeq: 1, status: "admitted", createdAt: new Date().toISOString() };
    await write("input_admitted", "input", { input: admitted });
    await write("run_started", "run", { runId: "active-run", inputId: admitted.id, message: admitted.text });
    await write("assistant_turn", "current-assistant", { ...interrupted });
    await write("tool_batch_planned", "current-plan", { calls: interrupted.toolCalls });
    await write("tool_execution_started", "started", { callId: interrupted.toolCalls[0]!.callId });
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond");
    for (let boot = 0; boot < 3; boot++) {
      const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: workspace, emit: () => {},
        providerFactory: () => new ScriptedRuntimeProvider([]) });
      try {
        const open = asObject(await host.request("session/open", { sessionId }));
        const items = (open.transcript as Array<Record<string, unknown>>);
        expect(items.filter(item => item.kind === "user").map(item => item.text)).toEqual(["legacy prompt", "current prompt"]);
        expect(items).toContainEqual(expect.objectContaining({ kind: "tool", ok: true, text: "persisted output" }));
        expect(asObject(open.state).contextSummary).toBe("fixture summary");
        expect(items.filter(item => item.kind === "notice" && String(item.englishText).includes("not fully recorded"))).toHaveLength(1);
        // The old journal intentionally names the living runner's PID. No
        // operating-system operation on that PID may follow from this evidence.
        expect(await host.request("session/processes", { sessionId })).toEqual({ processes: [] });
        expect(respond).not.toHaveBeenCalled();
      } finally { await host.shutdown(); }
    }
    expect((await journal.read()).filter(record => record.type === "session_recovered")).toHaveLength(1);
    await expect(readFile(join(workspace, "unknown.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform !== "darwin")("switches a session preset without granting workspace trust or carrying it across restart", async () => {
    const fixture = await createFixture([
      writeTurn("first.txt"), toolTurn("run_command", { command: "printf switched > switched.txt" }), finalTurn("First"),
      writeTurn("second.txt"), finalTurn("Second"), writeTurn("blocked.txt"), finalTurn("Blocked"),
    ]);
    try {
      const opened = asObject(await fixture.host.request("session/create", {}));
      const sessionId = asObject(opened.session).id;
      const otherId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      expect(opened.permissions).toMatchObject({ preset: "manual", workspaceWrite: false });
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "full-access" })).rejects.toThrow("Unknown permission preset");
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "auto-edit" })).resolves.toMatchObject({ preset: "auto-edit", workspaceWrite: false });
      expect(await fixture.host.request("session/permissions/get", { sessionId: otherId })).toMatchObject({ preset: "manual" });
      expect(fixture.events.find(event => event.method === "session/permissions")?.params).toMatchObject({ sessionId, preset: "auto-edit" });
      const records = await readFile(join(fixture.workspace, "..", "home", "sessions", `${sessionId}.jsonl`), "utf8");
      expect(records).toContain('"previousPreset":"manual","requestedPreset":"auto-edit"');

      fixture.events.length = 0;
      await fixture.host.request("turn/start", { sessionId, message: "Write the first file" });
      const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
      expect(approval.presentation).toMatchObject({ workspaceTrustRequired: true, sessionWriteAllowed: false });
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "full-allow" })).resolves.toMatchObject({ preset: "full-allow" });
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "read-only" })).rejects.toThrow("current turn");
      await expect(readFile(join(fixture.workspace, "first.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "once" });
      await waitForEvent(fixture.events, "session/updated");
      expect(await readFile(join(fixture.workspace, "first.txt"), "utf8")).toBe("new\n");
      expect(await readFile(join(fixture.workspace, "switched.txt"), "utf8")).toBe("switched");
      expect(fixture.events.filter(event => event.method === "approval/requested")).toHaveLength(1);

      fixture.events.length = 0;
      await fixture.host.request("turn/start", { sessionId, message: "Write the second file" });
      await waitForEvent(fixture.events, "session/updated");
      expect(await readFile(join(fixture.workspace, "second.txt"), "utf8")).toBe("new\n");
      expect(fixture.events.some(event => event.method === "approval/requested")).toBe(false);

      await fixture.host.request("session/permissions/set_preset", { sessionId, preset: "read-only" });
      fixture.events.length = 0;
      await fixture.host.request("turn/start", { sessionId, message: "Try writing again" });
      await waitForEvent(fixture.events, "session/updated");
      await expect(readFile(join(fixture.workspace, "blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(fixture.events.some(event => event.method === "approval/requested")).toBe(false);
      await fixture.host.shutdown();

      const restarted = new RuntimeHost({ homeDirectory: join(fixture.workspace, "..", "home"), emit() {}, providerFactory: () => new ScriptedRuntimeProvider([]) });
      try {
        const reopened = asObject(await restarted.request("session/open", { sessionId }));
        expect(reopened.permissions).toMatchObject({ preset: "manual", workspaceWrite: false });
      } finally { await restarted.shutdown(); }
    } finally { await fixture.host.shutdown(); }
  });

  it("switches modern modes with a retained process and keeps the current mode when audit fails", async () => {
    const fixture = await createFixture([]);
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const processes = vi.spyOn(MxcExecutor.prototype, "processes").mockReturnValue([{ id: "test", command: "test", running: true, output: "" }]);
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "full-allow" })).resolves.toMatchObject({ preset: "full-allow" });
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "read-only" })).rejects.toThrow("background processes");
      processes.mockRestore();
      fixture.events.length = 0;

      const append = FileEventJournal.prototype.append;
      vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
        if (record.type === "session_permissions_changed" && record.details.requestedPreset) throw new Error("audit unavailable");
        return append.call(this, record);
      });
      await expect(fixture.host.request("session/permissions/set_preset", { sessionId, preset: "auto-edit" })).rejects.toThrow("audit unavailable");
      expect(await fixture.host.request("session/permissions/get", { sessionId })).toMatchObject({ preset: "full-allow" });
      expect(fixture.events.some(event => event.method === "session/permissions")).toBe(false);
    } finally { await fixture.host.shutdown(); }
  });

  it.each(["revocation", "another mode change"])("does not activate a pending mode switch after %s", async (change) => {
    const fixture = await createFixture([]);
    let releaseAudit!: () => void, auditStarted!: () => void;
    const gate = new Promise<void>(resolve => { releaseAudit = resolve; });
    const started = new Promise<void>(resolve => { auditStarted = resolve; });
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const append = FileEventJournal.prototype.append;
      vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
        await append.call(this, record);
        if (record.type === "session_permissions_changed" && record.details.requestedPreset === "auto") {
          auditStarted(); await gate;
        }
      });
      const selection = fixture.host.request("session/permissions/set_preset", { sessionId, preset: "auto" });
      const rejected = expect(selection).rejects.toThrow("Session permissions or activity changed");
      await started;
      if (change === "revocation") await fixture.host.request("session/permissions/revoke", { sessionId });
      else await fixture.host.request("session/permissions/set_preset", { sessionId, preset: "full-allow" });
      releaseAudit();
      await rejected;
      expect(await fixture.host.request("session/permissions/get", { sessionId }))
        .toMatchObject({ preset: change === "revocation" ? "manual" : "full-allow" });
    } finally { releaseAudit(); await fixture.host.shutdown(); }
  });

  it("A07 captures detached running text, queue and monotonically stamped updates without replaying work", async () => {
    const fixture = await createFixture([]);
    let delta!: (text: string) => void, finish!: (turn: ProviderTurn) => void;
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond").mockImplementation(async (_request, onDelta) => {
      delta = onDelta!; delta("A"); return new Promise(resolve => { finish = resolve; });
    });
    try {
      const initial = asObject(await fixture.host.request("initialize", {}));
      const opened = asObject(await fixture.host.request("session/create", {})), sessionId = asObject(opened.session).id;
      expect(asObject(opened.sync).runtimeId).toBe(asObject(initial.server).runtimeId);
      await fixture.host.request("turn/start", { sessionId, message: "fixture user" });
      await waitForEvent(fixture.events, "turn/text_delta");
      const a = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(a.streamingText).toBe("A"); expect(asObject(a.state).activeRunId).toBeTruthy();
      delta("B");
      const b = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(b.streamingText).toBe("AB"); expect(a.streamingText).toBe("A");
      expect(asObject(b.sync).sequence).toBe(Number(asObject(a.sync).sequence) + 1);
      expect(asObject(b.sync).snapshot).toBeGreaterThan(Number(asObject(a.sync).snapshot));
      await fixture.host.request("turn/queue", { sessionId, message: "queued fixture" });
      const queued = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(JSON.stringify(asObject(queued.state).userInputs)).toContain("queued fixture");
      // Pausing keeps the queued item from making another scripted provider call.
      await fixture.host.request("turn/cancel", { sessionId });
      finish(finalTurn("AB")); await waitForEvent(fixture.events, "turn/aborted");
      const ended = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(ended.streamingText).toBe(""); expect(asObject(ended.state).activeRunId).toBeNull();
      expect(respond).toHaveBeenCalledTimes(1);
      const stamps = fixture.events.filter(e => asObject(e.params).sessionId === sessionId).map(e => Number(asObject(asObject(e.params).sync).sequence));
      expect(stamps).toEqual(stamps.map((_, i) => i + 1));
      const other = await createFixture([]);
      try { expect(asObject(asObject(await other.host.request("initialize", {})).server).runtimeId).not.toBe(asObject(initial.server).runtimeId); }
      finally { await other.host.shutdown(); }
    } finally { finish?.(finalTurn("AB")); await fixture.host.shutdown(); }
  });

  it("reattaches a failed preview only during its retry, without persisting or forwarding it", async () => {
    const fixture = await createFixture([]);
    let finish!: (turn: ProviderTurn) => void;
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond").mockImplementationOnce(async (_request, onDelta) => {
      onDelta?.('failed-draft password="synthetic-marker"');
      throw new ProviderError("Synthetic model failure", { status: 503 });
    }).mockImplementationOnce(async (_request, onDelta) => {
      onDelta?.("replacement");
      return new Promise(resolve => { finish = resolve; });
    });
    try {
      const created = asObject(await fixture.host.request("session/create", {})), sessionId = String(asObject(created.session).id);
      await fixture.host.request("turn/start", { sessionId, message: "fixture user" });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"), { timeout: 2000 });
      const recovered = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(recovered.streamingText).toBe("replacement");
      expect(recovered.failedAttempt).toMatchObject({ runId: asObject(recovered.state).activeRunId, text: 'failed-draft password="[REDACTED]"' });
      const live = fixture.events.filter(event => event.method === "turn/model_attempt")
        .map(event => asObject(event.params)).find(event => event.phase === "failed");
      expect(live?.failedAttempt).toEqual(recovered.failedAttempt);
      expect(respond).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(respond.mock.calls[1]?.[0]?.input)).not.toContain("failed-draft");
      const other = asObject(await fixture.host.request("session/create", {}));
      expect(other).not.toHaveProperty("failedAttempt");
      finish(finalTurn("replacement"));
      await waitForEvent(fixture.events, "turn/completed");
      const ended = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(ended).not.toHaveProperty("failedAttempt");
      expect(JSON.stringify(ended.transcript)).not.toContain("failed-draft");
      expect(await readFile(join(fixture.workspace, "..", "home", "sessions", `${sessionId}.jsonl`), "utf8"))
        .not.toContain("failed-draft");
    } finally { finish?.(finalTurn("replacement")); await fixture.host.shutdown(); }
  });

  it("A07 restores only still-pending approval IDs and never approves through session/open", async () => {
    const fixture = await createFixture([toolTurn("write_file", { path: "fixture.txt", content: "test" }), finalTurn("denied")]);
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      await fixture.host.request("turn/start", { sessionId, message: "approval fixture" });
      const request = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
      const before = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(before.pendingApprovals).toEqual([expect.objectContaining({ approvalId: request.approvalId })]);
      await expect(readFile(join(fixture.workspace, "fixture.txt"))).rejects.toThrow();
      await fixture.host.request("approval/respond", { approvalId: request.approvalId, choice: "deny" });
      const after = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(after.pendingApprovals).toEqual([]);
      expect(before.pendingApprovals).toHaveLength(1);
      await waitForEvent(fixture.events, "turn/completed");
      const complete = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(complete.streamingText).toBe("");
      expect((complete.transcript as { kind: string; text: string }[]).filter(item => item.kind === "assistant" && item.text === "denied")).toHaveLength(1);
    } finally { await fixture.host.shutdown(); }
  });

  it("ignores a stale stop without consuming the current turn's approval", async () => {
    const fixture = await createFixture([finalTurn("first"), writeTurn("stop-fixture.txt"), finalTurn("denied")]);
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const first = asObject(await fixture.host.request("turn/start", { sessionId, message: "first" }));
      await waitForEvent(fixture.events, "turn/completed");
      const second = asObject(await fixture.host.request("turn/start", { sessionId, message: "second" }));
      const pending = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
      expect(second.runId).not.toBe(first.runId);
      await expect(fixture.host.request("turn/cancel", { sessionId, runId: first.runId })).rejects.toThrow("Cannot cancel run");
      await expect(fixture.host.request("approval/respond", { approvalId: pending.approvalId, choice: "deny" })).resolves.toMatchObject({ resolved: true });
      expect(fixture.events.some(event => event.method === "turn/stop_result")).toBe(false);
    } finally { await fixture.host.shutdown(); }
  });

  it.each(["turn/start", "turn/queue"])("does not admit an old %s request after Stop during preparation", async method => {
    const fixture = await createFixture([finalTurn("new input")]);
    let entered!: () => void, release!: () => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const host = fixture.host as unknown as { contextInput: (...args: unknown[]) => Promise<unknown> };
      const contextInput = host.contextInput.bind(host);
      vi.spyOn(host, "contextInput").mockImplementationOnce(async (...args) => {
        entered(); await blocked;
        return contextInput(...args);
      });
      const response = fixture.host.request(method, { sessionId, message: "old" });
      const rejected = expect(response).rejects.toMatchObject({ name: "AbortError" });
      await preparing;
      await expect(fixture.host.request("turn/cancel", { sessionId })).resolves.toMatchObject({ status: "no_active_work" });
      release(); await rejected;
      await expect(fixture.host.request("turn/start", { sessionId, message: "new" })).resolves.toMatchObject({ accepted: true });
      await waitForEvent(fixture.events, "turn/completed");
      expect(fixture.events.filter(event => event.method === "turn/started")).toHaveLength(1);
      expect(fixture.events.some(event => event.method === "input/admitted")).toBe(false);
    } finally { release(); await fixture.host.shutdown(); }
  });

  it("does not activate an already claimed session approval after Stop during its audit write", async () => {
    const fixture = await createFixture([writeTurn("stop-fixture.txt")]);
    let entered!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      await fixture.host.request("session/permissions/set_preset", { sessionId, preset: "review" });
      await fixture.host.request("turn/start", { sessionId, message: "fixture" });
      const pending = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
      const append = FileEventJournal.prototype.append;
      vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
        if (record.type === "session_permissions_changed" && record.details.workspaceWrite === true) {
          entered(); await blocked;
        }
        return append.call(this, record);
      });
      const claimed = fixture.host.request("approval/respond", { approvalId: pending.approvalId, choice: "session_workspace_write" });
      await writing;
      await expect(fixture.host.request("turn/cancel", { sessionId })).resolves.toMatchObject({ cancelled: true, status: "stopping" });
      release(); await claimed;
      const stop = asObject((await waitForEvent(fixture.events, "turn/stop_result")).params);
      expect(stop).toMatchObject({ sessionId, outcome: "settled", pendingProcessIds: [] });
      await expect(fixture.host.request("session/permissions/get", { sessionId })).resolves.toMatchObject({ workspaceWrite: false });
      await expect(readFile(join(fixture.workspace, "stop-fixture.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { release(); await fixture.host.shutdown(); }
  });
  it("retains explicit title changes without model calls or rewriting existing history",async()=>{
    const fixture=await createFixture([finalTurn("done")]);const respond=vi.spyOn(ScriptedRuntimeProvider.prototype,"respond");
    try{
      const opened=asObject(await fixture.host.request("session/create",{})),id=asObject(opened.session).id;
      const path=join(fixture.workspace,"..","home","sessions",`${id}.jsonl`),before=await readFile(path,"utf8");
      const renamed=asObject(await fixture.host.request("session/rename",{sessionId:id,title:"  我的工作台  "}));expect(renamed.title).toBe("我的工作台");
      expect((await readFile(path,"utf8")).startsWith(before)).toBe(true);expect(respond).not.toHaveBeenCalled();
      await fixture.host.request("session/rename",{sessionId:id,title:"第二个名称"});
      expect(asObject(asObject(await fixture.host.request("session/open",{sessionId:id})).session).title).toBe("第二个名称");
      expect(fixture.events.filter(event=>event.method==="session/title_updated")).toHaveLength(2);
      expect(await fixture.host.request("session/title/generate",{sessionId:id})).toEqual({scheduled:false});
      await new Promise(resolve=>setTimeout(resolve,20));expect(respond).not.toHaveBeenCalled();
    }finally{await fixture.host.shutdown();}
  });
  it("uses a localized empty title for live and persisted sessions without rewriting their history", async () => {
    const fixture = await createFixture([finalTurn("done")]);
    try {
      const opened = asObject(await fixture.host.request("session/create", {}));
      expect(asObject(opened.session).title).toBe("New session");
      const directory = join(fixture.workspace, "..", "home", "sessions");
      const sessionId = "empty-old-session";
      const original = JSON.stringify({ version: 1, id: "start", sessionId, timestamp: "2026-11-14T00:00:00.000Z", type: "session_started", details: { cwd: await realpath(fixture.workspace) } }) + "\n";
      const path = join(directory, `${sessionId}.jsonl`);
      await writeFile(path, original);
      expect(asObject(await fixture.host.request("session/list", {})).sessions).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: sessionId, title: "New session" }),
      ]));
      expect(await readFile(path, "utf8")).toBe(original);
      // A real user message that happens to resemble the old default is not renamed.
      const id = asObject(opened.session).id;
      await fixture.host.request("turn/start", { sessionId: id, message: "New task · workspace" });
      await waitForEvent(fixture.events, "turn/completed");
      expect(asObject(asObject(await fixture.host.request("session/open", { sessionId: id })).session).title).toBe("New task · workspace");
    } finally { await fixture.host.shutdown(); }
  });

  it("A04 lists and opens a persisted session across malformed JSON lines", async () => {
    const fixture = await createFixture([finalTurn("new answer")]);
    const sessionId = "a04-unopened";
    const directory = join(fixture.workspace, "..", "home", "sessions");
    await mkdir(directory, { recursive: true });
    const timestamp = "2026-11-14T00:00:00.000Z";
    const header = { version: 1, id: "start", sessionId, timestamp, type: "session_started", details: { cwd: await realpath(fixture.workspace) } };
    const user = { ...header, id: "message", runId: "saved-run", type: "run_started", details: { message: "kept history" } };
    const completed = { ...header, id: "completed", runId: "saved-run", type: "run_completed", details: {} };
    const original = [JSON.stringify(header), "BROKEN MIDDLE", JSON.stringify(user), JSON.stringify(completed), '{"partial":"tail'].join("\n");
    const file = join(directory, `${sessionId}.jsonl`);
    await writeFile(file, original);
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond");
    try {
      const listed = asObject(await fixture.host.request("session/list", {}));
      expect(listed.sessions).toContainEqual(expect.objectContaining({ id: sessionId }));
      const opened = asObject(await fixture.host.request("session/open", { sessionId }));
      expect(JSON.stringify(opened.transcript)).toContain("kept history");
      expect(JSON.stringify(opened.transcript)).not.toContain("BROKEN MIDDLE");
      expect(respond).not.toHaveBeenCalled();
      expect(await readFile(file, "utf8")).toBe(original);
      await fixture.host.request("turn/start", { sessionId, message: "continue" });
      await waitForEvent(fixture.events, "turn/completed");
      expect(respond).toHaveBeenCalledTimes(1);
      expect((await readFile(file, "utf8")).startsWith(original + "\n")).toBe(true);
      const journal = new FileEventJournal({ sessionId, directory });
      expect((await journal.read()).at(-1)?.type).toBe("run_completed");
    } finally { await fixture.host.shutdown(); }
  });

  it("A03 filters newly persisted transcript copies but preserves live model input", async () => {
    const fixture = await createFixture([finalTurn("password=fake-result")]);
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond");
    try {
      const opened = asObject(await fixture.host.request("session/create", {}));
      const sessionId = asObject(opened.session).id as string;
      await fixture.host.request("turn/start", { sessionId, message: "api_key=fake-input" });
      await waitForEvent(fixture.events, "turn/completed");
      expect(JSON.stringify(respond.mock.calls[0]![0].input)).toContain("fake-input");
      const raw = await readFile(join(fixture.workspace, "..", "home", "sessions", `${sessionId}.jsonl`), "utf8");
      expect(raw).not.toContain("fake-input"); expect(raw).not.toContain("fake-result");
      expect(JSON.stringify(asObject(await fixture.host.request("session/open", { sessionId })).transcript)).toContain("[REDACTED]");
    } finally { await fixture.host.shutdown(); }
  });
  it("A03 projects a runtime provider failure without altering its original message", async () => {
    const fixture = await createFixture([]);
    const error = new Error("synthetic failure password=fake-diagnostic");
    vi.spyOn(ScriptedRuntimeProvider.prototype, "respond").mockRejectedValue(error);
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      await fixture.host.request("turn/start", { sessionId, message: "test" });
      const failed = await waitForEvent(fixture.events, "turn/failed");
      expect(asObject(failed.params).message).toBe("The model request failed for an unknown reason. Check the connection and service status before trying again.");
      expect(asObject(failed.params).message).not.toContain("synthetic failure");
      expect(error.message).toContain("fake-diagnostic");
    } finally { await fixture.host.shutdown(); }
  });
  it("rejects a session opened across a permission-rule update instead of attaching stale rules", async () => {
    const fixture = await createFixture([]);
    const first = asObject(await fixture.host.request("session/create", {})), sessionId = asObject(first.session).id;
    const originalRead = FileEventJournal.prototype.read;
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((done) => { release = done; }), started = new Promise<void>((done) => { entered = done; });
    vi.spyOn(FileEventJournal.prototype, "read").mockImplementationOnce(async function (this: FileEventJournal) { entered(); await gate; return originalRead.call(this); });
    const nextId = crypto.randomUUID(), opening = fixture.host.request("session/open", { sessionId: nextId });
    const rejected = expect(opening).rejects.toThrow("Permissions were updated. Reopen the session");
    try {
      await started;
      await fixture.host.request("session/permissions/set_rules", { sessionId, rules: { version: 1, rules: [{ id: "deny", resource: "shell_network", target: "https://example.com", action: "deny" }] } });
      release(); await rejected;
      const reopened = asObject(await fixture.host.request("session/open", { sessionId: nextId }));
      expect(reopened.permissions).toMatchObject({ rules: { rules: [{ action: "deny" }] } });
    } finally { release(); await fixture.host.shutdown(); }
  });
  it("shares durable rules across workspace sessions without restoring session grants", async () => {
    const fixture = await createFixture([]);
    const first = asObject(await fixture.host.request("session/create", { cwd: fixture.workspace })), second = asObject(await fixture.host.request("session/create", { cwd: fixture.workspace }));
    const a = asObject(first.session).id, b = asObject(second.session).id;
    const rules = { version: 1, rules: [{ id: "blocked", resource: "shell_network", target: "https://example.com", action: "deny" }] };
    await fixture.host.request("session/permissions/set_rules", { sessionId: a, rules });
    expect(await fixture.host.request("session/permissions/get", { sessionId: b })).toMatchObject({ rules: { rules: [{ target: "https://example.com:443", action: "deny" }] }, network: [] });
    await expect(fixture.host.request("session/permissions/set_rules", { sessionId: a, rules: { version: 1, rules: [{ id: "escape", resource: "file_write", target: "../", action: "allow" }] } })).rejects.toThrow();
    await fixture.host.shutdown();
  });
  it.skipIf(process.platform !== "darwin")("separates command approval from network session approval, and supports revocation", async () => {
    const fixture = await createFixture([toolTurn("run_command", { command: "/usr/bin/curl --fail --max-time 5 -sS http://198.51.100.1", network: "outbound" }), finalTurn("done")]);
    const opened = asObject(await fixture.host.request("session/create", { cwd: fixture.workspace })), sessionId = asObject(opened.session).id;
    try {
      await fixture.host.request("turn/start", { sessionId, message: "test synthetic destination" });
      const first = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
      await fixture.host.request("approval/respond", { approvalId: first.approvalId, choice: "once" });
      await expect.poll(() => fixture.events.filter((event) => event.method === "approval/requested").length).toBe(2);
      const network = asObject(fixture.events.filter((event) => event.method === "approval/requested")[1]!.params);
      expect(asObject(network.presentation).network).toMatchObject({ scope: "shell_network", origin: "http://198.51.100.1:80" });
      await expect(fixture.host.request("approval/respond", { approvalId: network.approvalId, choice: "session_command" })).rejects.toThrow();
      await fixture.host.request("approval/respond", { approvalId: network.approvalId, choice: "session_network" });
      await waitForEvent(fixture.events, "turn/completed");
      const state = asObject(await fixture.host.request("session/permissions/get", { sessionId }));
      expect(state.network).toHaveLength(1); expect(state.commands).toEqual([]);
      const grant = (state.network as { id: string }[])[0]!;
      await fixture.host.request("session/permissions/revoke", { sessionId, commandId: grant.id });
      expect(await fixture.host.request("session/permissions/get", { sessionId })).toMatchObject({ network: [] });
    } finally { await fixture.host.shutdown(); }
  }, 10_000);
  it("uses the same destination approval for system proxy routing and keeps its duration and scope", async () => {
    const command = () => toolTurn("run_command", { command: "curl https://fixture.example", network: "outbound" });
    const fixture = await createFixture([command(), finalTurn("First"), command(), finalTurn("Second"), command(), finalTurn("Third")]);
    const target = networkTarget("https://fixture.example", "shell_network");
    const decisions: egress.NetworkAuthorization[] = [];
    const signal = new AbortController().signal;
    const mockProxy = vi.spyOn(egress, "startEgressProxy").mockResolvedValue({ port: 7777, environment: {}, signal,
      waitingForApproval: () => false, diagnostics: () => [], close: async () => {} });
    vi.spyOn(MxcExecutor.prototype, "execute").mockImplementation(async () => {
      const options = mockProxy.mock.lastCall![0];
      decisions.push(await options.authorize(target, signal, { viaSystemProxy: true }));
      decisions.push(await options.authorize(target, signal, { viaSystemProxy: true }));
      return { ok: true, output: "Fixture result" };
    });
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const choose = (approvalId: unknown, choice: string, supplied: Record<string, unknown> = {}) => fixture.host.request("approval/respond", { approvalId, choice, ...supplied });
      const requests = () => fixture.events.filter(event => event.method === "approval/requested");
      const start = async (networkApproval = true) => {
        fixture.events.length = 0;
        await fixture.host.request("turn/start", { sessionId, message: "Access the fixture" });
        const commandApproval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
        await expect(choose(commandApproval.approvalId, "session_network")).rejects.toThrow("not a network approval");
        await choose(commandApproval.approvalId, "once");
        if (networkApproval) {
          await expect.poll(() => requests().length).toBe(2);
          return asObject(requests()[1]!.params);
        }
        return {};
      };
      const once = await start();
      expect(once.presentation).toMatchObject({ network: target, networkViaSystemProxy: true });
      expect(asObject(once.presentation)).not.toHaveProperty("proxyDns");
      await choose(once.approvalId, "once");
      await waitForEvent(fixture.events, "turn/completed");
      expect(requests()).toHaveLength(2);
      expect(decisions).toEqual(Array(2).fill({ allowed: true, allowPrivate: false }));
      expect(await fixture.host.request("session/permissions/get", { sessionId })).toMatchObject({ network: [] });

      const session = await start();
      expect(session.presentation).toMatchObject({ network: target, networkViaSystemProxy: true });
      await choose(session.approvalId, "session_network", { origin: "https://wrong.example" });
      await waitForEvent(fixture.events, "turn/completed");
      const after = asObject(await fixture.host.request("session/permissions/get", { sessionId }));
      expect(after.network).toEqual([expect.objectContaining({ origin: target.origin, scope: target.scope })]);
      expect(after.commands).toEqual([]);

      await start(false);
      await waitForEvent(fixture.events, "turn/completed");
      expect(requests()).toHaveLength(1);
      expect(decisions).toEqual(Array(6).fill({ allowed: true, allowPrivate: false }));
      const journal = await readFile(join(fixture.workspace, "..", "home", "sessions", `${sessionId}.jsonl`), "utf8");
      expect(journal).toContain('"outcome":"grant_session"');
      expect(journal).not.toContain("wrong.example");
    } finally { await fixture.host.shutdown(); }
  });
  it("connection check requires a live catalog; cached models are not proof of connectivity", async () => {
    vi.spyOn(subscriptionNetwork, "routeLabels").mockResolvedValue({ route: "测试路由", englishRoute: "test route" });
    const fixture = await createFixture([]);
    expect(await fixture.host.request("connection/check", {})).toMatchObject({ ok: true, route: "测试路由", englishRoute: "test route" });
    vi.spyOn(ScriptedRuntimeProvider.prototype, "listModels").mockResolvedValue({ models: [], authority: "account_cache", stale: true, fetchedAt: 0, warning: "offline" });
    expect(await fixture.host.request("connection/check", {})).toMatchObject({ ok: false, message: "offline" });
    await fixture.host.shutdown();
  });
  it("coalesces concurrent attachment to the same session", async () => {
    const fixture = await createFixture([finalTurn("Finished.")]);
    const sessionId = crypto.randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => fixture.host.request("session/open", { sessionId, cwd: fixture.workspace })));
    expect(results.map((item) => asObject(asObject(item).session).id)).toEqual(Array(5).fill(sessionId));
    const journal = await readFile(join(fixture.workspace, "..", "home", "sessions", `${sessionId}.jsonl`), "utf8");
    const records = journal.trim().split("\n").map((line) => JSON.parse(line));
    expect(records.filter((item) => item.type === "session_started")).toHaveLength(1);
  });
  it("streams a turn and persists a durable session", async () => {
    const fixture = await createFixture([finalTurn("Finished.")]);
    const opened = asObject(await fixture.host.request("session/create", { cwd: fixture.workspace }));
    const sessionId = asObject(opened.session).id as string;

    const started = asObject(await fixture.host.request("turn/start", { sessionId, message: "Do the work." }));
    expect(started.accepted).toBe(true);
    await waitForEvent(fixture.events, "turn/completed");

    expect(fixture.events.some((event) => event.method === "turn/text_delta")).toBe(true);
    const listed = asObject(await fixture.host.request("session/list", {}));
    expect(listed.sessions).toEqual([
      expect.objectContaining({ id: sessionId, title: "Do the work.", phase: "completed" }),
    ]);
    const reopened = asObject(await fixture.host.request("session/open", { sessionId }));
    expect(reopened.transcript).toEqual([
      expect.objectContaining({ kind: "user", text: "Do the work." }),
      expect.objectContaining({ kind: "notice", text: expect.stringContaining("32768") }),
      expect.objectContaining({ kind: "assistant", text: "Finished." }),
    ]);
  });

  it.skipIf(process.platform !== "darwin")("keeps approval on the bidirectional protocol before executing a write", async () => {
    const writeCall: ToolCall = {
      callId: "write-1",
      itemId: "item-1",
      name: "write_file",
      arguments: { path: "approved.txt", content: "written after approval\n" },
      rawArguments: '{"path":"approved.txt","content":"written after approval\\n"}',
    };
    const fixture = await createFixture([
      {
        outputItems: [
          {
            type: "function_call",
            id: "item-1",
            call_id: "write-1",
            name: "write_file",
            arguments: writeCall.rawArguments,
          },
        ],
        toolCalls: [writeCall],
        text: "",
      },
      finalTurn("Saved."),
    ]);
    const opened = asObject(await fixture.host.request("session/create", { cwd: fixture.workspace }));
    const sessionId = asObject(opened.session).id as string;

    await fixture.host.request("turn/start", { sessionId, message: "Write the file." });
    const approval = await waitForEvent(fixture.events, "approval/requested");
    const approvalId = asObject(approval.params).approvalId;
    const reconnected = asObject(await fixture.host.request("initialize", {}));
    expect(reconnected.pendingApprovals).toEqual([expect.objectContaining({ approvalId, sessionId, description: expect.any(String) })]);
    await fixture.host.request("approval/respond", { approvalId, approved: true });
    await waitForEvent(fixture.events, "turn/completed");

    expect(await readFile(join(fixture.workspace, "approved.txt"), "utf8")).toBe("written after approval\n");
    expect(fixture.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "tool/call" }),
        expect.objectContaining({ method: "approval/resolved" }),
        expect.objectContaining({ method: "tool/result" }),
      ]),
    );
  });
});

interface HostEvent {
  method: string;
  params?: unknown;
}

// These are end-to-end tests executing real MXC workloads. Linux source CI
// runs policy unit tests; the macOS release job runs this entire suite.
describe.skipIf(process.platform !== "darwin")("session-scoped approvals", () => {
  async function createLegacyReviewSession(host: RuntimeHost): Promise<unknown> {
    const sessionId = asObject(asObject(await host.request("session/create", {})).session).id;
    await host.request("session/permissions/set_preset", { sessionId, preset: "review" });
    return sessionId;
  }

  it("tracks sandbox background jobs and stops them on permission revocation", async () => {
    const fixture = await createFixture([toolTurn("run_command", { command: "sleep 60", background: true }), finalTurn("Started")]);
    const opened = asObject(await fixture.host.request("session/create", {}));
    const sessionId = asObject(opened.session).id;
    await fixture.host.request("turn/start", { sessionId, message: "background test" });
    const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(asObject(approval.presentation).sessionCommandAllowed).toBe(false);
    expect(asObject(approval.presentation).workspaceTrustRequired).toBe(true);
    await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "once" });
    await waitForEvent(fixture.events, "session/updated");
    expect(asObject(await fixture.host.request("session/processes", { sessionId })).processes).toEqual([expect.objectContaining({ running: true })]);
    await fixture.host.request("session/permissions/revoke", { sessionId });
    expect(asObject(await fixture.host.request("session/processes", { sessionId })).processes).toEqual([]);
    await fixture.host.shutdown();
  });
  it("S01 stops only the requested Session's background programs through the Host without cancelling a Turn", async () => {
    const fixture = await createFixture([]);
    let finish!: (turn: ProviderTurn) => void;
    const respond = vi.spyOn(ScriptedRuntimeProvider.prototype, "respond").mockImplementation(async (_request, onDelta) => {
      onDelta?.("waiting"); return new Promise(resolve => { finish = resolve; });
    });
    const stopBackground = vi.spyOn(MxcExecutor.prototype, "stopBackground").mockResolvedValue(1);
    try {
      const sessionId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      const otherId = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
      await fixture.host.request("turn/start", { sessionId, message: "fixture" });
      await waitForEvent(fixture.events, "turn/text_delta");
      await expect(fixture.host.request("session/processes/stop_background", { sessionId })).resolves.toEqual({ stopped: 1 });
      const firstExecutor = stopBackground.mock.contexts[0];
      await expect(fixture.host.request("session/processes/stop_background", { sessionId: otherId })).resolves.toEqual({ stopped: 1 });
      expect(stopBackground.mock.contexts[1]).not.toBe(firstExecutor);
      expect(respond.mock.calls[0]?.[0].signal?.aborted).toBe(false);
      expect(asObject(asObject(await fixture.host.request("session/open", { sessionId })).state).queuePaused).toBe(false);
      expect(respond).toHaveBeenCalledTimes(1);
      stopBackground.mockRejectedValueOnce(new Error("process not confirmed"));
      await expect(fixture.host.request("session/processes/stop_background", { sessionId })).rejects.toThrow("process not confirmed");
      expect(respond.mock.calls[0]?.[0].signal?.aborted).toBe(false);
    } finally {
      finish?.(finalTurn("done")); await fixture.host.shutdown();
    }
  });
  it("reuses exact command grants across turns and revokes them independently", async () => {
    const command = () => toolTurn("run_command", { command: "echo safe" });
    const fixture = await createFixture([command(), command(), finalTurn("Done"), command(), finalTurn("Again"),
      toolTurn("run_command", { command: "echo changed" }), finalTurn("Changed"), command(), finalTurn("Revoked")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "test command" });
    const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(asObject(approval.presentation).sessionCommandAllowed).toBe(true);
    await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "session_command" });
    await waitForEvent(fixture.events, "session/updated");
    expect(fixture.events.filter((event) => event.method === "approval/requested")).toHaveLength(1);
    const activity = fixture.events.filter((event) => event.method === "turn/activity").map((event) => asObject(asObject(event.params).activity).phase);
    expect(activity).toContain("waiting_model"); expect(activity).toContain("executing_tool");
    let permissions = asObject(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions);
    const grants = permissions.commands as Array<{ id: string; command: string }>;
    expect(grants).toEqual([expect.objectContaining({ command: "echo safe" })]);
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: id, message: "again" });
    await waitForEvent(fixture.events, "session/updated");
    expect(fixture.events.some((event) => event.method === "approval/requested")).toBe(false);
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: id, message: "changed" });
    const changed = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    await fixture.host.request("approval/respond", { approvalId: changed.approvalId, choice: "deny" });
    await waitForEvent(fixture.events, "session/updated");
    await fixture.host.request("session/permissions/revoke", { sessionId: id, commandId: grants[0]!.id });
    permissions = asObject(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions);
    expect(permissions.commands).toEqual([]);
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: id, message: "after revoke" });
    await waitForEvent(fixture.events, "approval/requested");
    await fixture.host.shutdown();
  });

  it("command approval cannot win over concurrent revocation", async () => {
    const fixture = await createFixture([toolTurn("run_command", { command: "echo safe" }), finalTurn("Done")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "command" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    const append = FileEventJournal.prototype.append;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let waiting = false;
    vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
      if (record.type === "session_permissions_changed" && (record.details.commands as unknown[])?.length) { waiting = true; await gate; }
      return append.call(this, record);
    });
    const response = fixture.host.request("approval/respond", { approvalId, choice: "session_command" });
    await vi.waitFor(() => expect(waiting).toBe(true));
    await fixture.host.request("session/permissions/revoke", { sessionId: id });
    release(); await response;
    await waitForEvent(fixture.events, "session/updated");
    expect(asObject(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).commands).toEqual([]);
    expect(fixture.events.filter((event) => event.method === "turn/activity").some((event) => asObject(asObject(event.params).activity).phase === "executing_tool")).toBe(false);
    await fixture.host.shutdown();
  });

  it("does not restore command grants from the journal or share them across sessions", async () => {
    const command = () => toolTurn("run_command", { command: "echo safe" });
    const fixture = await createFixture([command(), finalTurn("A"), command(), finalTurn("B")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "command" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    await fixture.host.request("approval/respond", { approvalId, choice: "session_command" });
    await waitForEvent(fixture.events, "session/updated");
    const other = await createLegacyReviewSession(fixture.host);
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: other, message: "other" });
    const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(approval.sessionId).toBe(other);
    await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "deny" });
    await waitForEvent(fixture.events, "session/updated");
    await fixture.host.shutdown();
    const events: HostEvent[] = [];
    const restarted = new RuntimeHost({ homeDirectory: join(fixture.workspace, "..", "home"), emit: (method, params) => events.push({ method, params }), providerFactory: () => new ScriptedRuntimeProvider([command(), finalTurn("Restarted")]) });
    expect(asObject(await restarted.request("session/open", { sessionId: id })).permissions).toMatchObject({ preset: "manual", commands: [] });
    await restarted.request("session/permissions/set_preset", { sessionId: id, preset: "review" });
    await restarted.request("turn/start", { sessionId: id, message: "after restart" });
    await waitForEvent(events, "approval/requested");
    await restarted.shutdown();
  });

  it("never grants a command if recording its approval fails", async () => {
    const fixture = await createFixture([toolTurn("run_command", { command: "echo safe" }), finalTurn("Done")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "command" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    const append = FileEventJournal.prototype.append;
    vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
      if (record.type === "session_permissions_changed") throw new Error("audit unavailable");
      return append.call(this, record);
    });
    await expect(fixture.host.request("approval/respond", { approvalId, choice: "session_command" })).rejects.toThrow("audit unavailable");
    await waitForEvent(fixture.events, "session/updated");
    expect(asObject(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).commands).toEqual([]);
    expect(fixture.events.filter((event) => event.method === "turn/activity").some((event) => asObject(asObject(event.params).activity).phase === "executing_tool")).toBe(false);
    await fixture.host.shutdown();
  });
  it("revocation wins over an approval whose audit write is still pending", async () => {
    const fixture = await createFixture([writeTurn("a.txt"), finalTurn("Done")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    const append = FileEventJournal.prototype.append;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let waiting = false;
    vi.spyOn(FileEventJournal.prototype, "append").mockImplementation(async function(record) {
      if (record.type === "session_permissions_changed" && record.details.workspaceWrite === true) { waiting = true; await gate; }
      return append.call(this, record);
    });
    const response = fixture.host.request("approval/respond", { approvalId, choice: "session_workspace_write" });
    await vi.waitFor(() => expect(waiting).toBe(true));
    await fixture.host.request("session/permissions/revoke", { sessionId: id });
    release();
    await response;
    await waitForEvent(fixture.events, "session/updated");
    expect(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).toMatchObject({ workspaceWrite: false });
    await expect(readFile(join(fixture.workspace, "a.txt"))).rejects.toThrow();
    await fixture.host.shutdown();
  });
  it("allows subsequent writes and turns, never shell commands or protected paths", async () => {
    const shell = toolTurn("run_command", { command: "echo safe" });
    const fixture = await createFixture([writeTurn("a.txt"), writeTurn("b.txt"), finalTurn("Saved"), writeTurn("c.txt"), shell, writeTurn(".git/config"), finalTurn("Done")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(asObject(approval.presentation)).toMatchObject({ sessionWriteAllowed: true, file: { operation: "create", relativePath: "a.txt" } });
    await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "session_workspace_write" });
    await waitForEvent(fixture.events, "session/updated");
    expect(fixture.events.filter((event) => event.method === "approval/requested")).toHaveLength(1);
    expect(await readFile(join(fixture.workspace, "b.txt"), "utf8")).toBe("new\n");
    expect(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).toMatchObject({ workspaceWrite: true });
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: id, message: "continue" });
    const command = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(asObject(command.presentation)).toMatchObject({ sessionWriteAllowed: false, command: "echo safe" });
    await expect(fixture.host.request("approval/respond", { approvalId: command.approvalId, choice: "session_workspace_write" })).rejects.toThrow("cannot receive");
    await fixture.host.request("approval/respond", { approvalId: command.approvalId, choice: "deny" });
    await waitForEvent(fixture.events, "session/updated");
    expect(fixture.events.filter((event) => event.method === "approval/requested")).toHaveLength(1);
    await expect(readFile(join(fixture.workspace, ".git/config"))).rejects.toThrow();
    await fixture.host.shutdown();
  });

  it("once does not grant a session and two clients cannot resolve one approval twice", async () => {
    const fixture = await createFixture([writeTurn("a.txt"), writeTurn("b.txt"), finalTurn("Done")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const first = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    const replies = await Promise.allSettled([
      fixture.host.request("approval/respond", { approvalId: first.approvalId, choice: "once" }),
      fixture.host.request("approval/respond", { approvalId: first.approvalId, choice: "session_workspace_write" }),
    ]);
    expect(replies.map((reply) => reply.status)).toEqual(["fulfilled", "rejected"]);
    await vi.waitFor(() => expect(fixture.events.filter((event) => event.method === "approval/requested")).toHaveLength(2));
    const second = asObject(fixture.events.filter((event) => event.method === "approval/requested")[1]!.params);
    expect(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).toMatchObject({ workspaceWrite: false });
    await fixture.host.request("approval/respond", { approvalId: second.approvalId, choice: "deny" });
    await waitForEvent(fixture.events, "session/updated");
    await expect(readFile(join(fixture.workspace, "b.txt"))).rejects.toThrow();
    await fixture.host.shutdown();
  });

  it("isolates sessions and revocation and restart restore prompting", async () => {
    const fixture = await createFixture([writeTurn("a.txt"), finalTurn("A"), writeTurn("b.txt"), finalTurn("B"), writeTurn("c.txt"), finalTurn("C")]);
    const id = await createLegacyReviewSession(fixture.host);
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    await fixture.host.request("approval/respond", { approvalId, choice: "session_workspace_write" });
    await waitForEvent(fixture.events, "session/updated");
    const other = await createLegacyReviewSession(fixture.host);
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: other, message: "other" });
    const request = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(request.sessionId).toBe(other);
    await fixture.host.request("approval/respond", { approvalId: request.approvalId, choice: "deny" });
    await waitForEvent(fixture.events, "session/updated");
    await fixture.host.request("session/permissions/revoke", { sessionId: id });
    expect(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).toMatchObject({ workspaceWrite: false });
    fixture.events.length = 0;
    await fixture.host.request("turn/start", { sessionId: id, message: "edit again" });
    const again = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    await fixture.host.request("approval/respond", { approvalId: again.approvalId, choice: "session_workspace_write" });
    await waitForEvent(fixture.events, "session/updated");
    await fixture.host.shutdown();
    const events: HostEvent[] = [];
    const restarted = new RuntimeHost({ homeDirectory: join(fixture.workspace, "..", "home"), emit: (method, params) => events.push({ method, params }), providerFactory: () => new ScriptedRuntimeProvider([writeTurn("d.txt"), finalTurn("D")]) });
    expect(asObject(await restarted.request("session/open", { sessionId: id })).permissions).toMatchObject({ preset: "manual", workspaceWrite: false });
    await restarted.request("session/permissions/set_preset", { sessionId: id, preset: "review" });
    await restarted.request("turn/start", { sessionId: id, message: "after restart" });
    await waitForEvent(events, "approval/requested");
    await restarted.shutdown();
    expect(events.some((event) => event.method === "session/updated")).toBe(true);
  });

  it("shows an actual diff and refuses to overwrite contents changed after preview", async () => {
    const fixture = await createFixture([writeTurn("a.txt"), finalTurn("Done")]);
    await writeFile(join(fixture.workspace, "a.txt"), "old\n");
    const id = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const approval = asObject((await waitForEvent(fixture.events, "approval/requested")).params);
    expect(asObject(asObject(approval.presentation).file)).toMatchObject({ operation: "modify", added: 1, removed: 1, lines: expect.arrayContaining([expect.objectContaining({ kind: "remove", text: "old" })]) });
    await writeFile(join(fixture.workspace, "a.txt"), "edited elsewhere\n");
    await fixture.host.request("approval/respond", { approvalId: approval.approvalId, choice: "once" });
    await waitForEvent(fixture.events, "session/updated");
    expect(await readFile(join(fixture.workspace, "a.txt"), "utf8")).toBe("edited elsewhere\n");
    expect(asObject(fixture.events.find((event) => event.method === "tool/result")?.params).result).toMatchObject({ ok: false });
    await fixture.host.shutdown();
  });

  it("clears cancelled requests and rejects stale/invalid approval choices", async () => {
    const fixture = await createFixture([writeTurn("a.txt"), finalTurn("Done")]);
    const id = asObject(asObject(await fixture.host.request("session/create", {})).session).id;
    await fixture.host.request("turn/start", { sessionId: id, message: "edit" });
    const approvalId = asObject((await waitForEvent(fixture.events, "approval/requested")).params).approvalId;
    await expect(fixture.host.request("approval/respond", { approvalId, choice: "always" })).rejects.toThrow("Invalid approval");
    await fixture.host.request("turn/cancel", { sessionId: id });
    await waitForEvent(fixture.events, "session/updated");
    expect(asObject(await fixture.host.request("initialize", {})).pendingApprovals).toEqual([]);
    await expect(fixture.host.request("approval/respond", { approvalId, choice: "session_workspace_write" })).rejects.toThrow("no longer pending");
    expect(asObject(await fixture.host.request("session/open", { sessionId: id })).permissions).toMatchObject({ workspaceWrite: false });
    await fixture.host.shutdown();
  });
});

function toolTurn(name: string, arguments_: Record<string, unknown>): ProviderTurn {
  const callId = crypto.randomUUID();
  return { text: "", toolCalls: [{ callId, name, arguments: arguments_, rawArguments: JSON.stringify(arguments_) }],
    outputItems: [{ type: "function_call", id: callId, call_id: callId, name, arguments: JSON.stringify(arguments_) }] };
}
function writeTurn(path: string): ProviderTurn { return toolTurn("write_file", { path, content: "new\n" }); }

async function createFixture(turns: ProviderTurn[]): Promise<{
  host: RuntimeHost;
  workspace: string;
  events: HostEvent[];
}> {
  const root = await mkdtemp(join(tmpdir(), "sancho-host-test-"));
  temporaryDirectories.push(root);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const events: HostEvent[] = [];
  const provider = new ScriptedRuntimeProvider(turns);
  const host = new RuntimeHost({
    homeDirectory: join(root, "home"),
    defaultWorkspace: workspace,
    emit: (method, params) => events.push({ method, ...(params === undefined ? {} : { params }) }),
    providerFactory: () => provider,
  });
  return { host, workspace, events };
}

class ScriptedRuntimeProvider implements RuntimeHostProvider {
  model = "test-model";
  reasoningEffort: string | undefined;
  private readonly turns: ProviderTurn[];

  constructor(turns: ProviderTurn[]) {
    this.turns = [...turns];
  }

  setModel(model: string): void {
    this.model = model;
  }

  setReasoningEffort(reasoningEffort: string | undefined): void {
    this.reasoningEffort = reasoningEffort;
  }

  async listModels(): Promise<ModelCatalog> {
    return {
      models: [
        {
          id: this.model,
          displayName: "Test model",
          supportedReasoningEfforts: ["low", "high"],
          priority: 0,
        },
      ],
      authority: "account_live",
      fetchedAt: Date.now(),
      stale: false,
    };
  }

  async respond(request: ProviderRequest, onTextDelta?: (delta: string) => void): Promise<ProviderTurn> {
    void request;
    const turn = this.turns.shift();
    if (!turn) throw new Error("No scripted turn remains.");
    if (turn.text) onTextDelta?.(turn.text);
    return turn;
  }
}

function finalTurn(text: string): ProviderTurn {
  return {
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    toolCalls: [],
    text,
  };
}

async function waitForEvent(events: HostEvent[], method: string, timeoutMs = 10_000): Promise<HostEvent> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const event = events.find((candidate) => candidate.method === method);
    if (event) return event;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${method}.`);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
