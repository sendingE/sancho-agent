import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { firstInputTitle } from "../src/runtime/session-title.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import type { AgentJournalRecord } from "../src/runtime/types.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile) };
});
const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const roots: string[] = [];
beforeEach(() => {
  vi.mocked(open).mockImplementation(fs.open);
  vi.mocked(readFile).mockImplementation(fs.readFile);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function record(id: string): AgentJournalRecord {
  return { version: 1, id, sessionId: "session", timestamp: "2026-11-14T00:00:00.000Z", type: "user_message", details: { message: id } };
}

it.each([
  ["valid prefix and incomplete tail", JSON.stringify(record("old")) + '\n{"incomplete"'],
  ["wholly malformed JSON", "not-json"],
  ["valid JSON with invalid record shape", '{"unrelated":true}\n'],
])("title metadata preserves existing append recovery for %s", async (_label, original) => {
  const journal = await fixture(original);
  const next = record("next"); next.details.sessionTitle = { source: "first_user_message", title: "next" };
  await journal.append(next);
  const contents = await fs.readFile(journal.filePath, "utf8");
  expect(contents.startsWith(original)).toBe(true);
  const last = JSON.parse(contents.trimEnd().split("\n").at(-1)!);
  expect(last.details.message).toBe("next");
  if (_label === "valid prefix and incomplete tail") expect(last.details).not.toHaveProperty("sessionTitle");
  else expect(last.details.sessionTitle).toEqual(next.details.sessionTitle);
  expect(journal.writeFailure).toBeUndefined();
});

it("a title-history read failure does not create a new append refusal", async () => {
  const journal = await fixture();
  vi.mocked(readFile).mockImplementation(async (...args) => {
    if (String(args[0]) === journal.filePath) throw Object.assign(new Error("Synthetic transient read failure"), { code: "EACCES" });
    return fs.readFile(...args);
  });
  const next = record("next"); next.details.sessionTitle = { source: "first_user_message", title: "next" };
  await journal.append(next);
  expect(JSON.parse(await fs.readFile(journal.filePath, "utf8")).details).toEqual(next.details);
  expect(journal.writeFailure).toBeUndefined();
});

it.each(["", "Typed topic"])("preserves first-input title semantics through a transient history read failure: %j", async typed => {
  const directory = await mkdtemp(join(tmpdir(), "sancho-title-read-")); roots.push(directory);
  const journal = new FileEventJournal({ sessionId: "session", directory: join(directory, "sessions") });
  const input = record("first");
  input.details = { message: `${typed}\n[引用资料：Fixture note] Saved fixture text`, presentation: { text: typed, contextClipIds: ["fixture-clip"] } };
  input.details.sessionTitle = firstInputTitle(input.type, input.details);
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("Synthetic history read failure"), { code: "EACCES" }));
  await journal.append(input);
  vi.mocked(readFile).mockImplementation(fs.readFile);
  const host = new RuntimeHost({ homeDirectory: directory, defaultWorkspace: directory, providerFactory: ({ model }) => ({ model, async respond() { throw new Error("No model request expected"); } }), emit() {} });
  try {
    const opened = await host.request("session/open", { sessionId: "session" }) as any;
    expect(opened.session.title).toBe(typed || "New session");
    expect(opened.session.titleIsDefault).toBe(typed ? undefined : true);
    expect((await journal.read())[0]?.details.sessionTitle).toEqual(input.details.sessionTitle);
    expect(journal.writeFailure).toBeUndefined();
  } finally { await host.shutdown(); }
});

it.each(["legacy", "attachment"])("ignores a later candidate retained after a read failure when the true first input is %s", async source => {
  const directory = await mkdtemp(join(tmpdir(), "sancho-title-later-")); roots.push(directory);
  const journal = new FileEventJournal({ sessionId: "session", directory: join(directory, "sessions") });
  const first = record("first"); first.type = "run_started";
  first.details = { message: "Original legacy topic", ...(source === "attachment" ? { sessionTitle: { source: "first_user_message", title: null } } : {}) };
  await journal.append(first);
  await journal.append({ ...record("done"), type: "run_completed", details: {} });
  const later = record("later"); later.details.sessionTitle = firstInputTitle(later.type, later.details);
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error("Synthetic history read failure"), { code: "EACCES" }));
  await journal.append(later);
  vi.mocked(readFile).mockImplementation(fs.readFile);
  const host = new RuntimeHost({ homeDirectory: directory, defaultWorkspace: directory, providerFactory: ({ model }) => ({ model, async respond() { throw new Error("No model request expected"); } }), emit() {} });
  try {
    const opened = await host.request("session/open", { sessionId: "session" }) as any;
    expect(opened.session.title).toBe(source === "legacy" ? "Original legacy topic" : "New session");
    expect((await journal.read()).find(item => item.id === "later")?.details.sessionTitle).toEqual(later.details.sessionTitle);
    expect(await host.request("session/title/generate", { sessionId: "session" })).toEqual({ scheduled: false });
  } finally { await host.shutdown(); }
});
async function fixture(contents?: string) {
  const directory = await mkdtemp(join(tmpdir(), "sancho-a04-"));
  roots.push(directory);
  const journal = new FileEventJournal({ sessionId: "session", directory });
  if (contents !== undefined) await writeFile(journal.filePath, contents);
  return journal;
}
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
function storageError(code = "EIO") { return Object.assign(new Error("synthetic storage failure"), { code }); }

describe("A04 malformed JSON line tolerance", () => {
  it.each(["head", "middle", "tail"])("skips a malformed %s line and leaves original bytes unchanged", async (position) => {
    const lines = [JSON.stringify(record("one")), JSON.stringify(record("two"))];
    lines.splice(position === "head" ? 0 : position === "middle" ? 1 : 2, 0, 'broken "password":"fake-secret"');
    const contents = lines.join("\n");
    const journal = await fixture(contents);
    expect((await journal.read()).map((item) => item.id)).toEqual(["one", "two"]);
    expect(await readFile(journal.filePath, "utf8")).toBe(contents);
    expect((await journal.read()).map((item) => item.id)).toEqual(["one", "two"]);
  });

  it("skips several bad lines and blank lines without dropping good later records", async () => {
    const contents = ['{"partial":', " ", JSON.stringify(record("one")), "BROKEN", "", JSON.stringify(record("two")), "["].join("\r\n");
    const journal = await fixture(contents);
    expect((await journal.read()).map((item) => item.id)).toEqual(["one", "two"]);
    expect(await readFile(journal.filePath, "utf8")).toBe(contents);
  });

  it.each([null, {}, [], { ...record("bad"), version: 2 }])("still rejects valid JSON with an invalid journal envelope: %j", async (value) => {
    const journal = await fixture(JSON.stringify(record("kept")) + "\nBROKEN\n" + JSON.stringify(value));
    await expect(journal.read()).rejects.toThrow("Invalid Sancho session journal record");
  });

  it("does not swallow a session identity mismatch after a malformed line", async () => {
    const journal = await fixture('BROKEN\n' + JSON.stringify({ ...record("wrong"), sessionId: "other" }));
    await expect(journal.read()).rejects.toThrow("does not belong to session");
  });

  it("keeps existing unknown-type and details-array handling unchanged", async () => {
    const value = { ...record("future"), type: "future_event", details: [] };
    const journal = await fixture(JSON.stringify(value));
    expect(await journal.read()).toEqual([value]);
  });

  it.each([undefined, "", " \n\t\r\n"])("preserves missing or empty-file reads: %j", async (contents) => {
    expect(await (await fixture(contents)).read()).toEqual([]);
  });

  it.each(['broken "password":"fake-secret"', ' \n{"partial":\nBROKEN'])("keeps the approved error when no valid record remains: %j", async (contents) => {
    const journal = await fixture(contents);
    await expect(journal.read()).rejects.toThrow("malformed JSON");
    await expect(journal.read()).rejects.not.toThrow("fake-secret");
    expect(await readFile(journal.filePath, "utf8")).toBe(contents);
  });

  it.each(["EACCES", "EIO"])("does not swallow a read error: %s", async (code) => {
    const journal = await fixture(JSON.stringify(record("kept")));
    const error = storageError(code);
    vi.mocked(readFile).mockRejectedValueOnce(error);
    await expect(journal.read()).rejects.toBe(error);
  });

  it("separates a broken tail, preserves it verbatim, and reads the new record on reopening", async () => {
    const prefix = JSON.stringify(record("one")) + '\n{"id":"broken","text":"half';
    const journal = await fixture(prefix);
    expect((await journal.read()).map((item) => item.id)).toEqual(["one"]);
    await journal.append(record("two"));
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix + "\n" + JSON.stringify(record("two")) + "\n");
    const reopened = new FileEventJournal({ sessionId: "session", directory: journal.directory });
    expect((await reopened.read()).map((item) => item.id)).toEqual(["one", "two"]);
  });

  it("continues filtering newly appended records through A03 without rewriting old bytes", async () => {
    const old = { ...record("old"), details: { message: "password=fake-old" } };
    const prefix = JSON.stringify(old) + '\n{"password":"fake-broken';
    const journal = await fixture(prefix);
    await journal.append({ ...record("new"), details: { message: "password=fake-new" } });
    const contents = await readFile(journal.filePath, "utf8");
    expect(contents.startsWith(prefix + "\n")).toBe(true);
    expect(contents.slice(prefix.length)).not.toContain("fake-new");
    expect((await journal.read()).map((item) => item.details.message)).toEqual(["password=fake-old", "password=[REDACTED]"]);
  });
});

describe("A04 newline-safe appends", () => {
  it.each([undefined, ""])("writes the first record without a leading newline: %j", async (contents) => {
    const journal = await fixture(contents);
    await journal.append(record("first"));
    expect(await readFile(journal.filePath, "utf8")).toBe(JSON.stringify(record("first")) + "\n");
  });

  it.each(["\n", "\r\n", "\n\n"])("does not add a separator when the file already ends in LF: %j", async (ending) => {
    const prefix = JSON.stringify(record("kept")) + ending;
    const journal = await fixture(prefix);
    await journal.append(record("new"));
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix + JSON.stringify(record("new")) + "\n");
    expect((await journal.read()).map((item) => item.id)).toEqual(["kept", "new"]);
  });

  it.each(["", "\r", "   "])("separates a complete record lacking LF without rewriting it: %j", async (ending) => {
    const prefix = JSON.stringify(record("中文 kept")) + ending;
    const journal = await fixture(prefix);
    expect((await journal.read()).map((item) => item.id)).toEqual(["中文 kept"]);
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
    await journal.append(record("new"));
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix + "\n" + JSON.stringify(record("new")) + "\n");
    expect((await journal.read()).map((item) => item.id)).toEqual(["中文 kept", "new"]);
  });

  it("serializes multiple instances so only the first append inserts the missing LF", async () => {
    const prefix = JSON.stringify(record("kept"));
    const a = await fixture(prefix);
    const b = new FileEventJournal({ sessionId: "session", directory: a.directory });
    await Promise.all([a.append(record("one")), b.append(record("two"))]);
    expect(await readFile(a.filePath, "utf8")).toBe([prefix, JSON.stringify(record("one")), JSON.stringify(record("two")), ""].join("\n"));
  });

  it("leaves bytes unchanged and follows A02 if reading the last byte fails", async () => {
    const prefix = JSON.stringify(record("kept"));
    const journal = await fixture(prefix);
    const writer = vi.fn();
    interceptNext(() => ({ read: vi.fn().mockRejectedValue(storageError()), writeFile: writer }));
    await expect(journal.append(record("new"))).rejects.toMatchObject({ info: { writeState: "not_committed", storageCode: "EIO" } });
    expect(writer).not.toHaveBeenCalled();
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
    await expect(journal.append(record("later"))).rejects.toBe(journal.writeFailure);
  });

  it("rolls back both separator and partially written record to the original byte length", async () => {
    const prefix = JSON.stringify(record("kept"));
    const journal = await fixture(prefix);
    interceptNext((handle) => ({ writeFile: async (data) => {
      expect(String(data).startsWith("\n")).toBe(true);
      await handle.writeFile('\n{"partial":');
      throw storageError("ENOSPC");
    } }));
    await expect(journal.append(record("new"))).rejects.toMatchObject({ info: { writeState: "not_committed", storageCode: "ENOSPC" } });
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
  });

  it("rolls back the separator too when sync fails", async () => {
    const prefix = JSON.stringify(record("kept"));
    const journal = await fixture(prefix);
    interceptNext((handle) => ({ sync: vi.fn().mockRejectedValueOnce(storageError()).mockImplementation(() => handle.sync()) }));
    await expect(journal.append(record("new"))).rejects.toMatchObject({ info: { writeState: "not_committed" } });
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix);
  });

  it("keeps the appended separator and record when only close fails after sync", async () => {
    const prefix = JSON.stringify(record("kept"));
    const journal = await fixture(prefix);
    interceptNext((handle) => ({ close: async () => { await handle.close(); throw storageError(); } }));
    await expect(journal.append(record("new"))).rejects.toMatchObject({ info: { writeState: "committed" } });
    expect(await readFile(journal.filePath, "utf8")).toBe(prefix + "\n" + JSON.stringify(record("new")) + "\n");
  });
});
