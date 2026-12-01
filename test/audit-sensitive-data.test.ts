import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { contextHash, summaryMessage } from "../src/runtime/context-manager.js";
import * as projection from "../src/runtime/journal-redaction.js";
import * as redaction from "../src/security/log-redaction.js";
import { DesktopLayoutStore } from "../src/desktop/layout-store.js";
import { createInitialDesktopState, listPanes } from "../src/desktop/layout-state.js";
import type { AgentJournalEventType, AgentJournalRecord } from "../src/runtime/types.js";
import type { JsonObject, ModelProvider, ProviderTurn } from "../src/core/types.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function directory() { const root = await mkdtemp(join(tmpdir(), "sancho-a03-")); roots.push(root); return root; }
function record(type: AgentJournalEventType, details: JsonObject): AgentJournalRecord {
  return { version: 1, id: crypto.randomUUID(), sessionId: "a03", timestamp: new Date().toISOString(), type, details };
}
const fake = "password=fake-secret";

describe("A03 actual persistence boundaries", () => {
  it("keeps approved execution arguments and fingerprint intact through the actual loop", async () => {
    const cwd = await realpath(await directory());
    const journal = new FileEventJournal({ sessionId: "a03", directory: join(cwd, "sessions") });
    const call = { callId: "write-1", name: "write_file", arguments: { path: "note.txt", content: fake }, rawArguments: JSON.stringify({ path: "note.txt", content: fake }) };
    const turns: ProviderTurn[] = [
      { text: "", outputItems: [{ type: "function_call", name: call.name, call_id: call.callId, arguments: call.rawArguments }], toolCalls: [call] },
      { text: "done", outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }], toolCalls: [] },
    ];
    const provider: ModelProvider = { model: "synthetic", respond: vi.fn(async () => turns.shift()!) };
    const tools = new BuiltinTools({ homeDirectory: join(cwd, "control") });
    const execute = vi.spyOn(tools, "execute").mockResolvedValue({ ok: true, output: fake });
    let approvedFingerprint: string | undefined;
    const loop = new AgentLoop({ provider, cwd, journal, sessionId: "a03", tools, approve: async (requested, _description, context) => {
      expect(requested.arguments.content).toBe(fake);
      approvedFingerprint = context?.normalizedCall.fingerprint;
      return true;
    } });
    try {
      expect((await loop.run("write the supplied test value")).text).toBe("done");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]![0].arguments.content).toBe(fake);
      const records = await journal.read();
      const permission = records.find((item) => item.type === "permission_decision_recorded")!;
      expect(approvedFingerprint).toBeTruthy();
      expect(permission.details.toolCallFingerprint).toBe(approvedFingerprint);
      expect(await readFile(journal.filePath, "utf8")).not.toContain("fake-secret");
    } finally { await loop.dispose(); }
  });
  it("covers duplicated content fields, leaving structural metadata and usage unchanged", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    const call = { callId: "call-1", name: "example", arguments: { password: "fake-secret" }, rawArguments: '{"password":"fake-secret"}', parseError: "Invalid argument password=fake-secret" };
    const events = [
      record("run_started", { runId: "run-1", message: fake }), record("user_message", { message: fake }),
      record("input_admitted", { input: { id: "input-1", text: fake } }),
      record("compaction_queued", { request: { id: "compact-1", focus: fake } }),
      record("assistant_turn", { text: fake, outputItems: [{ type: "message", id: "message-1", content: [{ type: "output_text", text: fake }] },
        { type: "function_call", id: "fc-1", call_id: "call-1", name: call.name, arguments: call.rawArguments }], toolCalls: [call], usage: { input_tokens: 20, output_tokens: 10 } }),
      record("tool_batch_planned", { calls: [call], parallel: false }),
      record("tool_call_normalized", { normalizedCall: { toolCallId: "call-1", normalizedArgs: call.arguments, shell: { commands: [["echo", fake]], reasons: [fake] },
        effects: { processes: [fake] }, executable: { argv: [fake] }, validationErrors: [fake], fingerprint: "original-fingerprint" } }),
      record("permission_decision_recorded", { decision: { toolCallId: "call-1", toolCallFingerprint: "original-fingerprint", reason: fake, approvalPrompt: fake, constraints: { filesystem: { reads: [fake] } } } }),
      record("approval_requested", { callId: "call-1", description: fake }),
      record("tool_execution_completed", { callId: "call-1", result: { ok: true, output: fake } }),
      record("run_failed", { error: fake }), record("run_aborted", { reason: fake }), record("provider_retry", { reason: fake }),
      record("completion_feedback", { feedback: fake }), record("context_compaction", { message: fake }),
      record("session_recovered", { outputs: [{ callId: "call-1", output: fake }] }),
      record("network_permission", { origin: "https://user:fake-secret@example.com?token=fake-secret" }),
      record("session_permissions_changed", { commands: [{ id: "original-grant-hash", command: "echo password=fake-secret", timeoutMs: 1000 }], rulesHash: "original-rules-hash" }),
    ];
    const original = structuredClone(events);
    for (const event of events) await journal.append(event);
    const raw = await readFile(journal.filePath, "utf8");
    expect(raw).not.toContain("fake-secret"); expect(raw).toContain("[REDACTED]");
    expect(events).toEqual(original);
    const saved = await journal.read();
    expect(saved.map((item) => [item.id, item.type, item.sessionId])).toEqual(events.map((item) => [item.id, item.type, item.sessionId]));
    expect(saved[4]!.details.usage).toEqual({ input_tokens: 20, output_tokens: 10 });
    expect(raw).toContain("original-fingerprint");
  });

  it("keeps live input and tool objects intact; restart reconstructs filtered paired history and real usage", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    const controller = new SessionController({ sessionId: "a03", cwd: "/workspace", journal });
    await controller.initialize(); const run = "run-1"; await controller.beginRun(run, fake);
    const call = { callId: "call-1", name: "read_file", arguments: { password: "fake-secret" }, rawArguments: '{"password":"fake-secret"}' };
    await controller.recordAssistantTurn({ text: "", outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }], toolCalls: [call], usage: { input_tokens: 50, output_tokens: 10 } });
    await controller.recordToolResult(call, { ok: true, output: fake });
    await controller.checkpointOrComplete(run);
    expect(JSON.stringify(controller.snapshot().conversation)).toContain("fake-secret");
    const restored = new SessionController({ sessionId: "a03", cwd: "/workspace", journal }); await restored.initialize();
    const state = restored.snapshot();
    expect(JSON.stringify(state.conversation)).not.toContain("fake-secret");
    expect(state.conversation.filter((item) => item.call_id === "call-1").map((item) => item.type)).toEqual(["function_call", "function_call_output"]);
    expect(state.usage).toEqual({ inputTokens: 50, outputTokens: 10, totalTokens: 60 });
    expect(call.arguments.password).toBe("fake-secret");
  });

  it("keeps summary copies consistent and rebinds only the installed history hash", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    const input = [summaryMessage(fake), { type: "function_call_output", call_id: "kept-call", output: fake }];
    const event = record("context_compacted", { input, finalCharacters: JSON.stringify(input).length, summary: { text: fake, sourceHash: "original-source", installedHistoryHash: contextHash(input), compactionSignature: "config-hash", usage: { input_tokens: 200 }, estimatedTokensAfter: 99 } });
    await journal.append(event); const saved = (await journal.read())[0]!;
    const summary = saved.details.summary as JsonObject;
    expect((saved.details.input as JsonObject[])[0]).toEqual(summaryMessage(summary.text as string));
    expect(summary.installedHistoryHash).toBe(contextHash(saved.details.input as JsonObject[]));
    expect(summary.installedHistoryHash).not.toBe(contextHash(input));
    expect(summary.sourceHash).toBe("original-source"); expect(summary.usage).toEqual({ input_tokens: 200 });
    expect(summary.estimatedTokensAfter).toBe(99);
    const restored = new SessionController({ sessionId: "a03", cwd: "/workspace", journal }); await restored.initialize();
    expect(restored.snapshot().compactionBaseline?.historyHash).toBe(contextHash(restored.snapshot().conversation));
  });

  it("does not filter IDs or opaque provider payloads or add secret-match rejection", () => {
    const event = record("assistant_turn", { responseId: fake, outputItems: [{ type: "reasoning", id: fake, encrypted_content: fake, summary: [{ type: "summary_text", text: fake }] }], usage: { input_tokens: 42 } });
    const saved = projection.redactJournalRecord(event);
    expect(saved.details.responseId).toBe(fake);
    const item = (saved.details.outputItems as JsonObject[])[0]!;
    expect(item.id).toBe(fake); expect(item.encrypted_content).toBe(fake);
    expect(item.summary).toEqual([{ type: "summary_text", text: "password=[REDACTED]" }]);
  });

  it("filters standard citation contents in both assistant and compacted copies, preserves reference identities", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    const annotation = { type: "url_citation", url: "https://user:fake-secret@example.com/path?token=fake-secret&q=keep", title: fake, start_index: 0, end_index: 12 };
    const item = { type: "message", id: "message-id", role: "assistant", content: [{ type: "output_text", text: "see link", annotations: [annotation,
      { type: "file_citation", file_id: "file-id", filename: "password=fake-secret", index: 3 },
      { type: "file_path", file_id: "path-id", filename: "password=fake-secret", index: 4 }] }] };
    await journal.append(record("assistant_turn", { outputItems: [item], toolCalls: [], text: "see link" }));
    await journal.append(record("context_compacted", { input: [item] }));
    const raw = await readFile(journal.filePath, "utf8");
    expect(raw).not.toContain("fake-secret"); expect(raw).toContain("q=keep");
    expect(raw).toContain('"file_id":"file-id"'); expect(raw).toContain('"end_index":12'); expect(raw).toContain('"index":3');
    expect(annotation.url).toContain("fake-secret");
    const saved = await journal.read();
    expect(saved[0]!.details.outputItems).toEqual(saved[1]!.details.input);
  });

  it("reads legacy logs unchanged, filters newly saved copies, never rewrites old bytes", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    const old = JSON.stringify(record("user_message", { message: fake })) + "\n";
    await writeFile(journal.filePath, old);
    expect((await journal.read())[0]!.details.message).toBe(fake);
    await journal.append(record("user_message", { message: fake }));
    const text = await readFile(journal.filePath, "utf8");
    expect(text.startsWith(old)).toBe(true); expect(text.slice(old.length)).not.toContain("fake-secret");
  });

  it("does not expose malformed journal snippets when no valid records can be loaded", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    await writeFile(journal.filePath, 'broken "password":"fake-secret"');
    await expect(journal.read()).rejects.toThrow("malformed JSON");
    await expect(journal.read()).rejects.not.toThrow("fake-secret");
  });

  it("routes filter failure through A02, blocks new writes and preserves successful-tool wording", async () => {
    const journal = new FileEventJournal({ sessionId: "a03", directory: await directory() });
    await journal.append(record("user_message", { message: "kept" }));
    const before = await readFile(journal.filePath, "utf8");
    vi.spyOn(projection, "redactJournalRecord").mockImplementationOnce(() => { throw new Error(fake); });
    const failure = await journal.append(record("tool_execution_completed", { result: { ok: true, output: fake } })).catch((error: unknown) => error);
    expect(failure).toMatchObject({ info: { writeState: "not_committed", eventType: "tool_execution_completed" } });
    expect(String(failure)).toContain("The tool reported success"); expect(String(failure)).not.toContain("fake-secret");
    await expect(journal.append(record("user_message", { message: "later" }))).rejects.toBe(failure);
    expect(await readFile(journal.filePath, "utf8")).toBe(before);
  });

  it("filters layout/snapshot copies, keeps live draft and IDs, rejects filter failure without overwriting", async () => {
    const store = new DesktopLayoutStore(await directory()); const state = createInitialDesktopState("/workspace");
    const window = state.nativeWindows[0]!.windows[0]!; const pane = listPanes(window.root)[0]!;
    pane.draft = fake; window.name = "api_key=fake-title";
    await store.save(state, { snapshot: true });
    expect(pane.draft).toBe(fake); expect(window.name).toBe("api_key=fake-title");
    const disk = await readFile(store.filePath, "utf8");
    expect(disk).not.toContain("fake-secret"); expect(disk).not.toContain("fake-title"); expect(disk).toContain(pane.id);
    for (const file of await readdir(store.snapshotsDirectory)) expect(await readFile(join(store.snapshotsDirectory, file), "utf8")).not.toContain("fake-secret");
    const loaded = await store.read("/other"); expect(listPanes(loaded.nativeWindows[0]!.windows[0]!.root)[0]!.draft).toBe("password=[REDACTED]");
    vi.spyOn(redaction, "redactLogText").mockImplementationOnce(() => { throw new Error("synthetic filter failure"); });
    await expect(store.save(state)).rejects.toThrow("synthetic filter failure");
    expect(await readFile(store.filePath, "utf8")).toBe(disk); expect(pane.draft).toBe(fake);
  });
});
