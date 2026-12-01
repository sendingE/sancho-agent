import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderTurn, ToolCall } from "../src/core/types.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { JournalWriteError } from "../src/runtime/journal-error.js";
import { SessionController } from "../src/runtime/session-controller.js";
import type { AgentJournalRecord } from "../src/runtime/types.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { RuntimeHost } from "../src/runtime-host/host.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});
const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const roots: string[] = [];
beforeEach(() => { vi.mocked(open).mockImplementation(fs.open); });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "sancho-journal-failure-"));
  roots.push(root); return root;
}
function record(id: string): AgentJournalRecord {
  return { version: 1, id, sessionId: "session", timestamp: new Date().toISOString(), type: "user_message", details: { message: id } };
}
function storageError(code = "ENOSPC") { return Object.assign(new Error("synthetic storage failure"), { code }); }
function interceptNext(overrides: (handle: FileHandle) => Partial<FileHandle>) {
  let intercepted = false;
  vi.mocked(open).mockImplementation(async (...args) => {
    if (intercepted || args[1] !== "a+") return fs.open(...args);
    intercepted = true;
    const handle = await fs.open(...args);
    const methods = overrides(handle);
    return new Proxy(handle, { get(target, key) {
      if (key in methods) return Reflect.get(methods, key);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
}

describe("JSONL append failure handling", () => {
  it("rolls back a partial append, blocks queued writes and keeps the original prefix", async () => {
    const dir = await directory();
    const notification = vi.fn();
    const journal = new FileEventJournal({ sessionId: "session", directory: dir, onWriteFailure: notification });
    const other = new FileEventJournal({ sessionId: "session", directory: dir });
    await journal.append(record("kept"));
    const prefix = await readFile(journal.filePath, "utf8");
    interceptNext((handle) => ({ writeFile: async () => { await handle.writeFile('{"partial":'); throw storageError(); } }));
    const attempts = await Promise.allSettled([journal.append(record("bad")), other.append(record("queued"))]);
    expect(attempts.every((item) => item.status === "rejected")).toBe(true);
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
    expect((await journal.read()).map((item) => item.id)).toEqual(["kept"]);
    expect(journal.writeFailure?.info).toMatchObject({ writeState: "not_committed", storageCode: "ENOSPC" });
    expect(other.writeFailure).toBe(journal.writeFailure);
    expect(notification).toHaveBeenCalledTimes(1);
    await expect(other.clear()).rejects.toBe(journal.writeFailure);
  });

  it("does permission checks before writing any event bytes", async () => {
    const journal = new FileEventJournal({ sessionId: "session", directory: await directory() });
    await journal.append(record("kept"));
    const prefix = await readFile(journal.filePath, "utf8");
    const writer = vi.fn();
    interceptNext(() => ({ chmod: async () => { throw storageError("EACCES"); }, writeFile: writer }));
    await expect(journal.append(record("bad"))).rejects.toMatchObject({ info: { writeState: "not_committed", storageCode: "EACCES" } });
    expect(writer).not.toHaveBeenCalled();
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
  });

  it("rolls back a full append if its sync fails", async () => {
    const journal = new FileEventJournal({ sessionId: "session", directory: await directory() });
    await journal.append(record("kept"));
    interceptNext((handle) => ({ sync: vi.fn().mockRejectedValueOnce(storageError("EIO")).mockImplementation(() => handle.sync()) }));
    await expect(journal.append(record("bad"))).rejects.toMatchObject({ info: { writeState: "not_committed" } });
    expect((await journal.read()).map((item) => item.id)).toEqual(["kept"]);
  });

  it("reports unknown when rollback fails, allows tolerant reads, and still blocks writes", async () => {
    const journal = new FileEventJournal({ sessionId: "session", directory: await directory() });
    await journal.append(record("kept"));
    interceptNext((handle) => ({
      writeFile: async () => { await handle.writeFile('{"partial":'); throw storageError(); },
      truncate: async () => { throw storageError("EIO"); },
    }));
    await expect(journal.append(record("bad"))).rejects.toMatchObject({ info: { writeState: "unknown" } });
    const damaged = await readFile(journal.filePath, "utf8");
    expect(damaged).toContain('{"partial":');
    // A04 now permits reading good records around a malformed line. This does
    // not clear A02's failed-writer latch or modify the damaged original bytes.
    expect((await journal.read()).map((item) => item.id)).toEqual(["kept"]);
    expect(journal.writeFailure?.info.writeState).toBe("unknown");
    await expect(journal.append(record("later"))).rejects.toBe(journal.writeFailure);
    expect(await readFile(journal.filePath, "utf8")).toBe(damaged);
  });

  it("recognizes a committed record when only closing the handle fails", async () => {
    const journal = new FileEventJournal({ sessionId: "session", directory: await directory() });
    const controller = new SessionController({ journal, sessionId: "session", cwd: "/workspace" });
    await controller.initialize();
    interceptNext((handle) => ({ close: async () => { await handle.close(); throw storageError("EIO"); } }));
    await expect(controller.appendUserMessage("saved")).rejects.toMatchObject({ info: { writeState: "committed" } });
    expect((await journal.read()).at(-1)?.details.message).toBe("saved");
    expect(JSON.stringify(controller.history())).toContain("saved");
    expect(controller.snapshot()).toMatchObject({ phase: "failed", activeRunId: null, persistenceError: { writeState: "committed" } });
    await expect(controller.appendUserMessage("later")).rejects.toBe(journal.writeFailure);
    expect(JSON.stringify(controller.history())).not.toContain("later");
  });

  it("serializes successful appends from multiple instances and reads complete lines", async () => {
    const dir = await directory();
    const a = new FileEventJournal({ sessionId: "session", directory: dir });
    const b = new FileEventJournal({ sessionId: "session", directory: dir });
    await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? a : b).append(record(String(index)))));
    expect((await a.read()).map((item) => item.id)).toEqual(Array.from({ length: 12 }, (_, index) => String(index)));
  });
});

describe("RuntimeHost storage failure delivery", () => {
  it.each([false, true])("delivers storage failures while allowing tolerant history reads (partial=%s)", async (partial) => {
    const root = await directory();
    const workspace = join(root, "workspace"); await fs.mkdir(workspace);
    const events: { method: string; params: any }[] = [];
    const respond = vi.fn(async () => ({ text: "answer", toolCalls: [], outputItems: [{ role: "assistant", content: [{ type: "output_text", text: "answer" }] }] }));
    const host = new RuntimeHost({ homeDirectory: join(root, "home"), defaultWorkspace: workspace,
      emit: (method, params) => { events.push({ method, params }); },
      providerFactory: () => ({ model: "test", reasoningEffort: undefined, respond, setModel() {}, setReasoningEffort() {}, listModels: async () => ({ models: [] }) as any }),
    });
    try {
      const opened = await host.request("session/create", {}) as any;
      const sessionId = opened.session.id;
      vi.mocked(open).mockImplementation(async (...args) => {
        const handle = await fs.open(...args);
        return new Proxy(handle, { get(target, key) {
          if (key === "writeFile") return async (data: string, options: any) => {
            if (data.includes(partial ? '"type":"run_started"' : '"type":"run_completed"')) {
              if (partial) await handle.writeFile('{"partial":');
              throw storageError();
            }
            await handle.writeFile(data, options);
          };
          if (key === "truncate" && partial) return async () => { throw storageError("EIO"); };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        } });
      });
      // Initial admission must be durable before ACK; a later completion write
      // failure still arrives asynchronously after a successful admission.
      const admission = host.request("turn/start", { sessionId, message: "hello" });
      if (partial) await expect(admission).rejects.toThrow("journal_write_failed");
      else await expect(admission).resolves.toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(events.some((event) => event.method === "session/updated")).toBe(true));
      expect(events.some((event) => event.method === "turn/completed")).toBe(false);
      expect(events.find((event) => event.method === "turn/failed")?.params.message).toContain("journal_write_failed");
      expect(events.find((event) => event.method === "session/persistence_error")?.params.state.persistenceError).toBeDefined();
      if (partial) {
        expect(events.some((event) => event.method === "runtime/error")).toBe(false);
        const listed = await host.request("session/list", {}) as any;
        expect(listed.sessions).toContainEqual(expect.objectContaining({ id: sessionId, phase: "failed", active: false }));
        const reopened = await host.request("session/open", { sessionId }) as any;
        expect(reopened.state).toMatchObject({ phase: "failed", persistenceError: { writeState: "unknown" } });
        expect(reopened.transcript.at(-1).text).toContain("journal_write_failed");
      } else {
        const updated = events.find((event) => event.method === "session/updated")!.params;
        expect(updated.state).toMatchObject({ phase: "failed", activeRunId: null });
        expect(updated.transcript.some((item: any) => item.kind === "assistant" && item.text === "answer")).toBe(true);
        expect(updated.transcript.at(-1).text).toContain("journal_write_failed");
      }
      await expect(host.request("turn/start", { sessionId, message: "again" })).rejects.toThrow("journal_write_failed");
      expect(respond).toHaveBeenCalledTimes(partial ? 0 : 1);
    } finally { await host.shutdown(); }
  });
});

class FailingJournal extends MemoryEventJournal {
  failWhen: (record: AgentJournalRecord) => boolean = () => false;
  override async append(record: AgentJournalRecord): Promise<void> {
    if (this.failWhen(record)) throw new JournalWriteError(record, storageError(), "not_committed");
    await super.append(record);
  }
}

function toolTurn(): ProviderTurn {
  const call: ToolCall = { callId: "write", name: "write_file", arguments: { path: "result.txt", content: "changed" }, rawArguments: '{"path":"result.txt","content":"changed"}' };
  return { text: "", toolCalls: [call], outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }] };
}
async function loopFixture() {
  const cwd = await directory();
  const journal = new FailingJournal("session");
  const tools = new BuiltinTools();
  const execute = vi.spyOn(tools, "execute").mockImplementation(async () => {
    await writeFile(join(cwd, "result.txt"), "changed");
    return { ok: true, output: "changed" };
  });
  const respond = vi.fn<ModelProvider["respond"]>().mockResolvedValueOnce(toolTurn()).mockResolvedValue({ text: "done", toolCalls: [], outputItems: [{ role: "assistant", content: [{ type: "output_text", text: "done" }] }] });
  const provider: ModelProvider = { model: "test", respond };
  const loop = new AgentLoop({ cwd, journal, sessionId: "session", tools, provider, approve: async () => true });
  await loop.initialize();
  return { loop, journal, cwd, respond, execute };
}

describe("persistence failures stop the turn without replaying effects", () => {
  it.each(["normalized", "permission_decided", "approval_requested", "approval_resolved", "execution_dispatching"])("blocks execution on failure at %s", async (stage) => {
    const test = await loopFixture();
    test.journal.failWhen = (record) => record.type === "tool_audit" && record.details.stage === stage;
    await expect(test.loop.run("write")).rejects.toBeInstanceOf(JournalWriteError);
    expect(test.execute).not.toHaveBeenCalled();
    expect(test.respond).toHaveBeenCalledTimes(1);
    expect(test.loop.state()).toMatchObject({ phase: "failed", activeRunId: null, persistenceError: { writeState: "not_committed" } });
    const records = await test.journal.read();
    expect(records.some((record) => record.type === "run_completed")).toBe(false);
    test.journal.failWhen = () => false;
    await expect(test.loop.run("try again")).rejects.toBeInstanceOf(JournalWriteError);
    expect(test.respond).toHaveBeenCalledTimes(1);
    expect(await test.journal.read()).toEqual(records);
    await expect(test.loop.reset()).rejects.toBeInstanceOf(JournalWriteError);
  });

  it.each(["settled", "tool_execution_completed"])("preserves actual changes and warns when the result cannot be saved at %s", async (point) => {
    const test = await loopFixture();
    test.journal.failWhen = (record) => point === "settled" ? record.type === "tool_audit" && record.details.stage === "settled" : record.type === point;
    await expect(test.loop.run("write")).rejects.toThrow("The tool reported success");
    expect(await readFile(join(test.cwd, "result.txt"), "utf8")).toBe("changed");
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(test.respond).toHaveBeenCalledTimes(1);
    expect(test.loop.history().some((item) => item.type === "function_call_output")).toBe(false);
    const saved = await test.journal.read();
    expect(saved.some((record) => record.type === "tool_execution_completed")).toBe(false);
    expect(test.loop.state().persistenceError?.message).toContain("will not be rolled back automatically");
  });

  it("does not report turn completion if the completion record fails", async () => {
    const test = await loopFixture();
    test.journal.failWhen = (record) => record.type === "run_completed";
    await expect(test.loop.run("write")).rejects.toBeInstanceOf(JournalWriteError);
    expect(test.execute).toHaveBeenCalledTimes(1);
    expect(test.respond).toHaveBeenCalledTimes(2);
    expect(test.loop.state().phase).toBe("failed");
    expect((await test.journal.read()).some((record) => record.type === "run_completed")).toBe(false);
  });

  it("does not swallow a storage error while recording a separate provider failure", async () => {
    const test = await loopFixture();
    test.respond.mockReset().mockRejectedValue(new Error("synthetic provider failure"));
    test.journal.failWhen = (record) => record.type === "run_failed";
    await expect(test.loop.run("write")).rejects.toMatchObject({ info: { eventType: "run_failed" } });
    expect(test.loop.state().lastError).toContain("Could not save the session journal");
  });

  it("keeps the confirmed memory projection unchanged on a failed user-message write", async () => {
    const journal = new FailingJournal("session");
    const controller = new SessionController({ sessionId: "session", cwd: "/workspace", journal });
    await controller.initialize();
    await controller.appendUserMessage("kept");
    const before = structuredClone(controller.history());
    const saved = await journal.read();
    journal.failWhen = (record) => record.type === "user_message";
    await expect(controller.appendUserMessage("not saved")).rejects.toBeInstanceOf(JournalWriteError);
    expect(controller.history()).toEqual(before);
    expect(await journal.read()).toEqual(saved);
    expect(controller.snapshot().persistenceError).toBeDefined();
  });
});
