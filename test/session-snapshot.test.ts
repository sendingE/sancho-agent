import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it.each(["file", "memory"])("A07 captures %s records and state before a queued mutation", async kind => {
  const root = await mkdtemp(join(tmpdir(), "sancho-capture-")); roots.push(root);
  const journal = kind === "file" ? new FileEventJournal({ sessionId: "fixture", directory: root }) : new MemoryEventJournal("fixture");
  const controller = new SessionController({ sessionId: "fixture", cwd: root, journal }); await controller.initialize();
  const capture = journal.capture.bind(journal);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(done => { release = done; }), started = new Promise<void>(done => { entered = done; });
  journal.capture = async project => { entered(); await gate; return capture(project); };
  const before = controller.capture((records, state) => ({ records, state })); await started;
  const writing = controller.beginRun("run", "new message");
  release(); const saved = await before; await writing;
  expect(saved.records.some(record => record.type === "run_started")).toBe(false); expect(saved.state.activeRunId).toBeNull();
  const after = await controller.capture((records, state) => ({ records, state }));
  expect(after.records.at(-1)?.type).toBe("run_started"); expect(after.state.activeRunId).toBe("run");
  expect(saved.state.activeRunId).toBeNull();
});

it("A07 journals serialize a snapshot callback before a later direct append", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-capture-journal-")); roots.push(root);
  const journal = new FileEventJournal({ sessionId: "fixture", directory: root });
  const record = { version: 1 as const, id: "one", sessionId: "fixture", timestamp: new Date().toISOString(), type: "user_message" as const, details: { message: "one" } };
  await journal.append(record);
  const capture = journal.capture(records => records.map(record => record.id));
  const append = journal.append({ ...record, id: "two" });
  expect(await capture).toEqual(["one"]); await append;
  expect((await journal.read()).map(record => record.id)).toEqual(["one", "two"]);
});
