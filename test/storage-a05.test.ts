import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolOutputStore, OUTPUT_PREVIEW_CHARACTERS } from "../src/storage/tool-output.js";
import { StorageMaintenance } from "../src/storage/maintenance.js";
import { StorageControl } from "../src/storage/control.js";
import { storageCli } from "../src/storage/cli.js";
import { cleanJournal, strictJournal } from "../src/storage/journal-cleanup.js";
import { leaseSession, withFileLock, atomicWrite, alive } from "../src/storage/files.js";
import { DEFAULT_STORAGE_POLICY, saveStoragePolicy } from "../src/storage/policy.js";
import { ModelCatalogStore, type ModelCatalogIdentity } from "../src/providers/model-catalog-store.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import type { AgentJournalRecord } from "../src/runtime/types.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { temporaryOwnerPath, recordTemporaryOwner } from "../src/storage/temporary-owner.js";
import { AuthStore } from "../src/auth/store.js";

const roots: string[] = [], DAY = 86400_000, now = Date.now(), old = new Date(now - 40 * DAY).toISOString();
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-a05-"))); roots.push(root);
  const home = join(root, "home"), temp = join(root, "tmp"), workspace = join(root, "project");
  for (const path of [home, temp, workspace]) await mkdir(path);
  const manager = new StorageMaintenance(home, { now: () => now, temporaryRoot: temp });
  return { root, home, temp, workspace, manager };
}
const rec = (id: string, type: AgentJournalRecord["type"] = "user_message", details: AgentJournalRecord["details"] = {}): AgentJournalRecord => ({ version: 1, id, sessionId: "session", timestamp: old, type, details });
const jsonl = (records: AgentJournalRecord[]) => records.map(r => JSON.stringify(r) + "\n").join("");
const audit = (id: string, outcome = "succeeded") => [
  rec(id + "-request", "tool_audit", { schemaVersion: 1, executionId: id, callId: id, runId: "run", sequence: 1, stage: "requested", occurredAt: old }),
  rec(id + "-settled", "tool_audit", { schemaVersion: 1, executionId: id, callId: id, runId: "run", sequence: 2, stage: "settled", occurredAt: old, details: { outcome } }),
];
async function journal(home: string, records = [rec("message")]) { const dir = join(home, "sessions"); await mkdir(dir, { recursive: true }); const path = join(dir, "session.jsonl"); await writeFile(path, jsonl(records)); return path; }
async function output(home: string, referenced = false, running = false) {
  const store = new ToolOutputStore(home, "session"), ref = await store.write(randomUUID(), "saved long output\n", 18, false, running);
  const path = ref.path.replace(/\.txt$/, ".json"), meta = JSON.parse(await readFile(path, "utf8")); meta.createdAt = old; await writeFile(path, JSON.stringify(meta));
  if (referenced) await journal(home, [rec("result", "tool_execution_completed", { result: { outputRef: { id: ref.id } } })]);
  return ref;
}

describe("A05 tool output persistence", () => {
  it("saves overflow before the old 64K tail cutoff, with UTF-8 and segment/search readback", async () => {
    const { home } = await fixture(), store = new ToolOutputStore(home, "session"), capture = store.capture();
    const text = "START-MARKER\n" + "中间一行\n".repeat(22000) + "END-MARKER\n", data = Buffer.from(text);
    for (let offset = 0; offset < data.length; offset += 1001) capture.append(data.subarray(offset, offset + 1001));
    const result = await capture.snapshot(true);
    expect(result.outputRef?.truncated).toBe(false);
    expect(result.output.length).toBeLessThan(OUTPUT_PREVIEW_CHARACTERS + 1000);
    expect(await readFile(result.outputRef!.path, "utf8")).toBe(text);
    expect(await store.read(capture.id, 1, 3)).toContain("1: START-MARKER");
    expect(await store.read(capture.id, 1, 2, "END-MARKER")).toContain("END-MARKER");
    expect(await store.read(capture.id, 22001, 5)).not.toContain("�");
    expect((await lstat(result.outputRef!.path)).mode & 0o777).toBe(0o600);
  });
  it("does not create another file for short output", async () => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session").capture(); capture.append("short");
    expect(await capture.snapshot(true)).toEqual({ output: "short" });
    await expect(lstat(join(home, "tool-results"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("redacts split JSON and known credentials before any output file appears", async () => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session").capture(text => text.replaceAll("known-secret", "[REDACTED]"));
    const text = JSON.stringify({ password: "fake-sensitive", token: "split-token", info: "x".repeat(70000), extra: "known-secret" });
    for (let n = 0; n < text.length; n += 19) capture.append(text.slice(n, n + 19));
    const result = await capture.snapshot(true), saved = await readFile(result.outputRef!.path, "utf8");
    for (const secret of ["fake-sensitive", "split-token", "known-secret"]) expect(saved).not.toContain(secret);
    expect(JSON.parse(saved).password).toBe("[REDACTED]");
  });
  it("updates a stable background snapshot and withholds incomplete structured output", async () => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session").capture();
    capture.append('{"password":"partial');
    const first = await capture.snapshot(false, true);
    expect(await readFile(first.outputRef!.path, "utf8")).not.toContain("partial");
    capture.append('-value","message":"done"}');
    const finished = await capture.snapshot(true);
    expect(finished.outputRef?.id).toBe(first.outputRef?.id);
    expect(finished.outputRef?.running).toBe(false);
    expect(await readFile(finished.outputRef!.path, "utf8")).not.toContain("partial-value");
  });
  it("bounds the actual saved bytes and explicitly labels incomplete output without stopping the producer", async () => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session", 128).capture();
    for (let i = 0; i < 100; i++) capture.append("一行abcdefghij\n");
    const result = await capture.snapshot(true);
    expect(result.outputRef?.bytes).toBeLessThanOrEqual(128);
    expect(result.outputRef?.receivedBytes).toBeGreaterThan(128);
    expect(result.outputRef?.truncated).toBe(true);
    expect(result.output).toContain("Incomplete file");
    expect(await readFile(result.outputRef!.path, "utf8")).not.toContain("�");
  });
  it("handles a capped JSON secret conservatively", async () => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session", 30).capture(); capture.append('{"password":"' + "secret".repeat(100) + '"}');
    const result = await capture.snapshot(true); expect(result.output).not.toContain("secret"); expect(await readFile(result.outputRef!.path, "utf8")).not.toContain("secret");
  });
  it.each([false, true])("withholds incomplete multiline quoted secrets (capped=%s)", async capped => {
    const { home } = await fixture(), capture = new ToolOutputStore(home, "session", capped ? 36 : undefined).capture();
    capture.append('header\npassword="SYNTHETIC_PRIVATE\ncontinued');
    const result = await capture.snapshot(capped, true); expect(result.output).not.toContain("SYNTHETIC_PRIVATE");
    expect(await readFile(result.outputRef!.path, "utf8")).not.toContain("SYNTHETIC_PRIVATE");
  });
  it.each([false, true])("unrelated prose quotes cannot close an incomplete credential (capped=%s)", async capped => {
    const { home } = await fixture(), text = `can't\npassword="SYNTHETIC'PRIVATE\ncontinued"\n`;
    const capture = new ToolOutputStore(home, "session", capped ? text.indexOf("continued") + 2 : undefined).capture();
    capture.append(capped ? text : text.slice(0, text.indexOf("continued") + 3));
    const result = await capture.snapshot(capped, true); expect(result.output).not.toContain("SYNTHETIC"); expect(await readFile(result.outputRef!.path, "utf8")).not.toContain("SYNTHETIC");
  });
  it("provides an intra-line continuation cursor and a visible search match", async () => {
    const f = await fixture(), store = new ToolOutputStore(f.home, "session"), ref = await store.write(randomUUID(), "x".repeat(80000) + "NEEDLE", 80006, false, false);
    const first = await store.read(ref.id); const match = /start_line=(\d+) start_column=(\d+)/.exec(first)!;
    expect(match).toBeTruthy(); expect(await store.read(ref.id, Number(match[1]), 1, undefined, Number(match[2]))).toContain("NEEDLE");
    expect(await store.read(ref.id, 1, 1, "NEEDLE")).toContain("NEEDLE");
  });
  it("keeps a sanitized preview when storage fails and never invokes a producer again", async () => {
    const { home } = await fixture(), store = new ToolOutputStore(home, "session"), capture = store.capture();
    const write = vi.spyOn(store, "write").mockRejectedValue(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    capture.append("line\n".repeat(15000)); const result = await capture.snapshot(true);
    expect(result.output).toContain("Could not save the full output"); expect(result.outputRef).toBeUndefined(); expect(write).toHaveBeenCalledTimes(1);
  });
  it("denies cross-session/traversal/link reads and reports a deleted file without rerunning", async () => {
    const { home } = await fixture(), ref = await output(home);
    expect(await new ToolOutputStore(home, "other").read(ref.id)).toContain("was removed or is missing");
    await expect(new ToolOutputStore(home, "session").read("../escape")).rejects.toThrow();
    await rm(ref.path); await symlink(join(home, "secret"), ref.path);
    await expect(new ToolOutputStore(home, "session").read(ref.id)).rejects.toThrow("links");
    await rm(ref.path); expect(await new ToolOutputStore(home, "session").read(ref.id)).toContain("Do not automatically rerun the command");
  });
  it("persists structured output references across a controller reload", async () => {
    const { home, workspace } = await fixture(), ref = await output(home);
    const log = new FileEventJournal({ sessionId: "session", directory: join(home, "sessions") });
    const controller = new SessionController({ sessionId: "session", cwd: workspace, journal: log }); await controller.initialize();
    await controller.recordToolResult({ callId: "call", name: "run_command", arguments: {}, rawArguments: "{}" }, { ok: true, output: "preview", outputRef: ref });
    const loaded = await new FileEventJournal({ sessionId: "session", directory: join(home, "sessions") }).read();
    expect(JSON.stringify(loaded)).toContain(ref.id); expect(loaded.find(r => r.type === "tool_execution_completed")?.details.result).toMatchObject({ outputRef: { id: ref.id } });
  });
  it("routes the read tool through session permission checks without opening sandbox access", async () => {
    const { home, workspace } = await fixture(), ref = await output(home), tools = new BuiltinTools({ homeDirectory: home });
    const execute = vi.spyOn(tools.sandbox, "execute"), approve = vi.fn(async () => true);
    const policy = new SessionPermissionPolicy("session", workspace);
    policy.setPreset("auto-edit");
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "session", runId: "run", context: { cwd: workspace, approve } });
    const result = await executor.execute([{ callId: "read", name: "read_tool_output", arguments: { output_id: ref.id }, rawArguments: "" }]);
    expect(JSON.stringify(result)).toContain("saved long output"); expect(approve).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
  });
});

describe("A05 journal selection", () => {
  it("only removes complete terminated auxiliary groups and linked network records", () => {
    const pair = audit("ok");
    const records = [rec("history"), pair[0]!, rec("network", "network_permission", { callId: "ok" }), pair[1]!, rec("recovery", "session_recovered"), rec("cancel", "cancellation_unconfirmed"), rec("tail", "run_completed")];
    const result = cleanJournal(jsonl(records), "session", now - 30 * DAY);
    expect(result.removed).toBe(3);
    expect(result.text).toBe(jsonl([records[0]!, ...records.slice(4)]));
  });
  it.each(["background_started", "result_unknown", "future_outcome"])("retains %s and its associated network events", outcome => {
    const text = jsonl([...audit("call", outcome), rec("net", "network_permission", { callId: "call" }), rec("tail")]); expect(cleanJournal(text, "session", now).text).toBe(text);
  });
  it("preserves the last update timestamp and incomplete groups", () => {
    const text = jsonl([...audit("partial").slice(0, 1), ...audit("last")]); expect(cleanJournal(text, "session", now).text).toBe(text);
  });
  it("preserves durable team links while removing eligible audit records", () => {
    const link = rec("team", "team_session", { relation: "parent", phase: "started", childSessionId: "worker", childRunId: "turn" });
    const tail = rec("tail", "run_completed");
    const result = cleanJournal(jsonl([link, ...audit("call"), tail]), "session", now - 30 * DAY);
    expect(result.removed).toBe(2);
    expect(result.text).toBe(jsonl([link, tail]));
  });
  it("retains unknown intermediate audit stages and ambiguous reused call IDs", () => {
    const pair = audit("ok"), unknown = structuredClone(pair[0]!); unknown.id = "unknown"; unknown.details.stage = "future_stage"; unknown.details.sequence = 2; pair[1]!.details.sequence = 3;
    const text = jsonl([pair[0]!, unknown, pair[1]!, rec("tail")]); expect(cleanJournal(text, "session", now).text).toBe(text);
    const second = audit("second")[0]!; second.details.callId = "reused"; second.details.runId = "second";
    const reused = audit("reused"); const result = cleanJournal(jsonl([...reused, second, rec("network", "network_permission", { callId: "reused" }), rec("tail")]), "session", now);
    expect(result.text).toContain('"id":"network"'); expect(result.text).toContain('"id":"second-request"');
  });
  it("rejects damaged/unknown/duplicated records instead of rewriting them", () => {
    for (const text of [jsonl([rec("x")]) + "BROKEN", jsonl([rec("x"), rec("x")]), jsonl([rec("x")]).replace("user_message", "unknown")]) expect(() => cleanJournal(text, "session", now)).toThrow();
  });
});

describe("A05 cleanup safety and references", () => {
  it("rewrites eligible auxiliary logs while keeping chat and latest record", async () => {
    const f = await fixture(), path = await journal(f.home, [rec("chat"), ...audit("done"), rec("last")]);
    const result = await f.manager.clean(await f.manager.preview());
    expect(result.reclaimedBytes).toBeGreaterThan(0); expect(await readFile(path, "utf8")).toBe(jsonl([rec("chat"), rec("last")]));
  });
  it("preserves a live CLI/Desktop session; a stale preview is rechecked", async () => {
    const f = await fixture(), path = await journal(f.home, [rec("chat"), ...audit("done"), rec("last")]);
    const preview = await f.manager.preview(), release = await leaseSession(f.home, "session");
    try { const result = await f.manager.clean(preview); expect(result.removed).toHaveLength(0); expect(await readFile(path, "utf8")).toContain("done-request"); } finally { await release(); }
  });
  it("does not overwrite new records appended after preview", async () => {
    const f = await fixture(), path = await journal(f.home, [rec("chat"), ...audit("done"), rec("last")]);
    const preview = await f.manager.preview(); await new FileEventJournal({ sessionId: "session", directory: join(f.home, "sessions") }).append(rec("new"));
    const result = await f.manager.clean(preview); expect(result.removed).toHaveLength(0); expect(await readFile(path, "utf8")).toContain('"id":"new"');
  });
  it("retains referenced output automatically; explicit manual selection deletes it but not the transcript", async () => {
    const f = await fixture(), ref = await output(f.home, true);
    expect((await f.manager.preview()).items.find(i => i.kind === "tool_output")?.eligible).toBe(false);
    const control = new StorageControl(f.manager), preview = await control.preview({ includeReferenced: true });
    await expect(control.clean(preview.token, false)).rejects.toThrow("confirmation");
    const result = await control.clean(preview.token, true); expect(result.failed).toEqual([]);
    await expect(lstat(ref.path)).rejects.toMatchObject({ code: "ENOENT" }); expect(await readFile(join(f.home, "sessions/session.jsonl"), "utf8")).toContain(ref.id);
    await expect(control.clean(preview.token, true)).rejects.toThrow("expired");
  });
  it("deletes expired unreferenced output but conservatively retains it if ANY journal cannot be read", async () => {
    const f = await fixture(), ref = await output(f.home);
    expect((await f.manager.preview()).items.find(i => i.kind === "tool_output")?.eligible).toBe(true);
    await journal(f.home); await appendFile(join(f.home, "sessions/session.jsonl"), "BROKEN");
    const preview = await f.manager.preview(); expect(preview.warnings.length).toBeGreaterThan(0); expect(preview.items.find(i => i.kind === "tool_output")?.eligible).toBe(false);
    await f.manager.clean(preview); expect(await readFile(ref.path, "utf8")).toContain("saved");
  });
  it("keeps running background output even without an open session lease", async () => {
    const f = await fixture(); await output(f.home, false, true);
    expect((await f.manager.preview({ includeReferenced: true })).items.find(i => i.kind === "tool_output")?.eligible).toBe(false);
  });
  it("follows no symlink into an outside directory", async () => {
    const f = await fixture(); await symlink(f.workspace, join(f.home, "tool-results")); await writeFile(join(f.workspace, "keep"), "kept");
    const preview = await f.manager.preview(); expect(preview.warnings.join()).toContain("links"); await f.manager.clean(preview);
    expect(await readFile(join(f.workspace, "keep"), "utf8")).toBe("kept");
  });
  it("rejects a forged cleanup confirmation token", async () => {
    const f = await fixture(); await expect(new StorageControl(f.manager).clean("invented", true)).rejects.toThrow("expired");
  });
  it("serializes startup maintenance across instances and honors the off switch", async () => {
    const f = await fixture(), path = await journal(f.home, [rec("chat"), ...audit("done"), rec("last")]);
    const second = new StorageMaintenance(f.home, { temporaryRoot: f.temp, now: () => now });
    const firstClean = vi.spyOn(f.manager, "clean"), secondClean = vi.spyOn(second, "clean");
    // The approved schedule lock waits at most 100ms. A competing startup may
    // safely report busy; always settle both before fixture teardown begins.
    const results = await Promise.allSettled([f.manager.automatic(), second.automatic()]);
    expect(results.filter(result => result.status === "fulfilled" && result.value)).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason.message).toBe("Storage is busy or its lock owner is unknown; no cleanup was performed.");
      else if (result.value !== undefined) expect(result.value.failed).toEqual([]);
      else expect(result.value).toBeUndefined();
    }
    expect(firstClean.mock.calls.length + secondClean.mock.calls.length).toBe(1);
    const after = strictJournal(await readFile(path, "utf8"), "session");
    expect(after.find(record => record.id === "chat")).toEqual(rec("chat"));
    expect(after.find(record => record.id === "last")).toEqual(rec("last"));
    expect(JSON.parse(await readFile(join(f.home, "storage", "last-maintenance.json"), "utf8")).status).toBe("completed");
    expect(await f.manager.automatic()).toBeUndefined();
    await saveStoragePolicy(f.home, { automatic: false }); expect(await second.automatic()).toBeUndefined();
  });
  it("retains journal and maintenance clock when the schedule lock is busy, then runs after release", async () => {
    const f = await fixture(), path = await journal(f.home, [rec("chat"), ...audit("done"), rec("last")]), before = await readFile(path, "utf8");
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const held = withFileLock(join(f.home, "storage", "schedule"), async () => { entered(); await gate; });
    await ready;
    try {
      await expect(f.manager.automatic()).rejects.toThrow("Storage is busy or its lock owner is unknown");
      expect(await readFile(path, "utf8")).toBe(before);
      await expect(readFile(join(f.home, "storage", "last-maintenance.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { release(); await held; }
    expect(await f.manager.automatic()).toBeDefined();
    expect(JSON.parse(await readFile(join(f.home, "storage", "last-maintenance.json"), "utf8")).status).toBe("completed");
  });
  it("warns about total space without deleting protected conversation", async () => {
    const f = await fixture(); const path = await journal(f.home); await saveStoragePolicy(f.home, { warningBytes: 1 });
    const preview = await f.manager.preview(); expect(preview.warnings.join()).toContain("warning threshold"); await f.manager.clean(preview); expect(await readFile(path, "utf8")).toContain("message");
  });
  it("performs manual project-cache cleanup only at the dedicated path", async () => {
    const f = await fixture(), cache = join(f.workspace, "node_modules/.cache/sancho"); await mkdir(cache, { recursive: true });
    await writeFile(join(cache, "cached"), "cache"); await writeFile(join(f.workspace, "node_modules/dependency"), "keep");
    expect((await f.manager.preview()).items.some(i => i.kind === "dependency_cache")).toBe(false);
    const options = { workspace: f.workspace }; const preview = await f.manager.preview(options); expect(preview.items.find(i => i.kind === "dependency_cache")?.eligible).toBe(true);
    const result = await f.manager.clean(preview, options); expect(result.failed).toEqual([]); expect(await readFile(join(f.workspace, "node_modules/dependency"), "utf8")).toBe("keep");
    await expect(lstat(cache)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("does not clear project cache for an active nested working directory", async () => {
    const f = await fixture(), cache = join(f.workspace, "node_modules/.cache/sancho"); await mkdir(cache, { recursive: true }); await writeFile(join(cache, "cached"), "keep");
    await journal(f.home, [rec("start", "session_started", { cwd: join(f.workspace, "packages/app") })]); const release = await leaseSession(f.home, "session");
    try { expect((await f.manager.preview({ workspace: f.workspace })).items.find(i => i.kind === "dependency_cache")?.eligible).toBe(false); } finally { await release(); }
  });
  it.skipIf(process.platform !== "darwin")("cleans only owned, expired scratch directories with dead parent and child", async () => {
    const f = await fixture(), pid = 2147483647; expect(alive(pid)).toBe(false);
    for (const [suffix, owner] of [["owned", { pid, childPid: pid }], ["live", { pid: process.pid, childPid: pid }], ["unknown", {}]] as const) {
      const path = join(f.temp, "sancho-sandbox-" + suffix); await mkdir(path); await writeFile(join(path, "data"), "scratch");
      if (suffix !== "unknown") {
        await recordTemporaryOwner(f.home, path, "sandbox", pid);
        const metadataPath = temporaryOwnerPath(f.home, path), metadata = JSON.parse(await readFile(metadataPath, "utf8"));
        await writeFile(metadataPath, JSON.stringify({ ...metadata, createdAt: old, ...owner }));
      }
      // A workload can forge its own scratch marker, but that is not trusted.
      await writeFile(join(path, ".sancho-owner.json"), JSON.stringify({ version: 1, home: f.home, pid, childPid: pid, createdAt: old }));
      await utimes(path, new Date(old), new Date(old));
    }
    const result = await f.manager.clean(await f.manager.preview()); expect(result.failed).toEqual([]);
    await expect(lstat(join(f.temp, "sancho-sandbox-owned"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(f.temp, "sancho-sandbox-live"))).isDirectory()).toBe(true); expect((await lstat(join(f.temp, "sancho-sandbox-unknown"))).isDirectory()).toBe(true);
  });
  it.skipIf(process.platform !== "darwin")("retains a scratch directory still held open by another process", async () => {
    const f = await fixture(), path = join(f.temp, "sancho-sandbox-held"); await mkdir(path); await writeFile(join(path, "data"), "keep");
    await recordTemporaryOwner(f.home, path, "sandbox", 2147483647);
    const ownerPath = temporaryOwnerPath(f.home, path), owner = JSON.parse(await readFile(ownerPath, "utf8")); owner.pid = 2147483647; await writeFile(ownerPath, JSON.stringify(owner)); await utimes(path, new Date(old), new Date(old));
    const fd = await open(join(path, "data"));
    try { expect((await f.manager.preview()).items.find(i => i.path === path)?.eligible).toBe(false); } finally { await fd.close(); }
    expect((await f.manager.preview()).items.find(i => i.path === path)?.eligible).toBe(true);
  });
});

describe("A05 model cache and user interfaces", () => {
  it("tracks use separately from fetchedAt and keeps current-account offline cache", async () => {
    const f = await fixture(), store = new ModelCatalogStore(join(f.home, "model-catalogs"));
    const identity: ModelCatalogIdentity = { provider: "chatgpt_subscription", authSource: "chatgpt_oauth", accountId: "old", endpoint: "https://example.test", clientVersion: "1" };
    const model = { id: "model", displayName: "model", supportedReasoningEfforts: [], priority: 0 };
    const oldIdentity = { ...identity }, current = { ...identity, accountId: "current" };
    await store.write(oldIdentity, [model], now - 50 * DAY); await store.write(current, [model], now - 50 * DAY);
    for (const value of [oldIdentity, current]) await writeFile(join(store.directory, ".use-" + basename(store.filePath(value))), JSON.stringify({ lastUsedAt: now - 40 * DAY }));
    const preview = await f.manager.preview(); expect(preview.items.filter(i => i.kind === "cache" && i.eligible)).toHaveLength(1);
    expect((await store.read(oldIdentity))?.fetchedAt).toBe(now - 50 * DAY);
    expect(JSON.parse(await readFile(join(store.directory, ".use-" + basename(store.filePath(oldIdentity))), "utf8")).lastUsedAt).toBeGreaterThan(now - DAY);
    const result = await f.manager.clean(preview); expect(result.removed).toHaveLength(0);
    expect(await store.read(current)).toBeDefined();
  });
  it("validates settings and does not interpret zero as delete everything", async () => {
    const f = await fixture();
    for (const policy of [{ logDays: 0 }, { outputMaxBytes: DEFAULT_STORAGE_POLICY.outputMaxBytes + 1 }, { unknown: true }, { automatic: "yes" }]) await expect(saveStoragePolicy(f.home, policy)).rejects.toThrow();
  });
  it("protects the actual logged-in account even if a late catalog response selects an old account", async () => {
    const f = await fixture(), store = new ModelCatalogStore(join(f.home, "model-catalogs"));
    const identity: ModelCatalogIdentity = { provider: "chatgpt_subscription", authSource: "chatgpt_oauth", accountId: "B", endpoint: "test", clientVersion: "1" };
    await store.write(identity, [], now - 40 * DAY); await store.write({ ...identity, accountId: "A" }, [], now - 40 * DAY);
    for (const accountId of ["A", "B"]) await writeFile(join(store.directory, ".use-" + basename(store.filePath({ ...identity, accountId }))), JSON.stringify({ lastUsedAt: now - 40 * DAY }));
    await new AuthStore(f.home).write({ version: 1, type: "chatgpt_subscription", accountId: "B", accessToken: "synthetic", refreshToken: "synthetic", expiresAt: now + DAY });
    const preview = await f.manager.preview(); expect(preview.items.find(i => i.path === store.filePath(identity))?.eligible).toBe(false);
    expect(preview.items.find(i => i.path === store.filePath({ ...identity, accountId: "A" }))?.eligible).toBe(true);
    expect(JSON.stringify(preview)).not.toContain("synthetic");
    await writeFile(join(f.home, "auth.json"), JSON.stringify({ version: 1, accountId: "" }));
    expect((await f.manager.preview()).items.filter(i => i.kind === "cache" && i.eligible)).toHaveLength(0);
    await rm(join(f.home, "auth.json")); await writeFile(join(store.directory, ".current.json"), JSON.stringify({ accountId: "   " }));
    expect((await f.manager.preview()).items.filter(i => i.kind === "cache" && i.eligible)).toHaveLength(0);
  });
  it("CLI clean without --yes only previews; confirmation uses the same service", async () => {
    const f = await fixture(), ref = await output(f.home); let text = "";
    await storageCli(["clean"], f.home, value => { text += value; }); expect(text).toContain("Preview only"); expect(await readFile(ref.path, "utf8")).toContain("saved");
    await storageCli(["clean", "--yes"], f.home, () => {}); await expect(lstat(ref.path)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("RuntimeHost exposes preview, explicit cleanup and configuration without a model call", async () => {
    const f = await fixture(), ref = await output(f.home), factory = vi.fn();
    const host = new RuntimeHost({ homeDirectory: f.home, emit: () => {}, providerFactory: factory });
    try {
      const preview = await host.request("storage/preview", {}) as { token: string };
      await expect(host.request("storage/clean", { token: preview.token })).rejects.toThrow("confirmation");
      await host.request("storage/clean", { token: preview.token, confirmed: true }); await expect(lstat(ref.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(factory).not.toHaveBeenCalled(); expect(await host.request("storage/configure", { policy: { automatic: false } })).toMatchObject({ automatic: false });
    } finally { await host.shutdown(); }
  });
  it("writers share the same lock and retain both writes", async () => {
    const f = await fixture(), path = join(f.home, "file"), order: number[] = [];
    let started!: () => void; const entered = new Promise<void>(resolve => { started = resolve; });
    const first = withFileLock(path, async () => { order.push(1); started(); await atomicWrite(f.home, path, "first"); order.push(2); });
    await entered;
    await Promise.all([first, withFileLock(path, async () => { order.push(3); expect(await readFile(path, "utf8")).toBe("first"); await atomicWrite(f.home, path, "second"); })]);
    expect(order).toEqual([1, 2, 3]); expect(await readFile(path, "utf8")).toBe("second");
  });
});
