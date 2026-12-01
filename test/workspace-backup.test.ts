import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceBackupStore, type WorkspaceSnapshot, type BackupResult } from "../src/backup/store.js";
import { backupCli, backupCommand } from "../src/backup/cli.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { FileEventJournal, MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import type { ModelProvider, ProviderTurn, ToolCall } from "../src/core/types.js";
import { MxcExecutor, shellQuote } from "../src/sandbox/mxc-executor.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { PassThrough, Writable } from "node:stream";
import { TerminalUi } from "../src/ui/terminal-ui.js";
import type { InteractiveModelProvider } from "../src/providers/connected-provider.js";
import { cleanJournal, strictJournal } from "../src/storage/journal-cleanup.js";
import { StorageMaintenance } from "../src/storage/maintenance.js";
import { redactJournalRecord } from "../src/runtime/journal-redaction.js";

const exec = promisify(execFile), roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function g(cwd: string, ...args: string[]) { return (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Backup Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Backup Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } })).stdout.trim(); }
async function fixture(managed = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-backup-test-"))); roots.push(root);
  const cwd = join(root, "work"), home = join(root, "home"); await mkdir(cwd); await mkdir(home);
  if (managed) await g(cwd, "init", "--template=");
  const store = new WorkspaceBackupStore(home);
  const capture = (extra = {}) => store.capture({ workspace: cwd, sessionId: "session", runId: "turn", callId: "call", tool: "write_file", ...extra });
  const repo = async () => join((await store.status(cwd)).directory, "repository.git");
  const blob = async (snapshot: WorkspaceSnapshot, path: string) => (await exec("git", [`--git-dir=${await repo()}`, "show", `${snapshot.tree}:${path}`], { encoding: "buffer" })).stdout;
  return { root, cwd, home, store, capture, repo, blob };
}
const call = (name = "write_file", args: Record<string, unknown> = { path: "file.txt", content: "new" }): ToolCall => ({ callId: crypto.randomUUID(), name, arguments: args, rawArguments: JSON.stringify(args) });
const final: ProviderTurn = { outputItems: [{ role: "assistant", content: "done" }], text: "done", toolCalls: [] };
const turn = (...calls: ToolCall[]): ProviderTurn => ({ text: "", toolCalls: calls, outputItems: calls.map(c => ({ type: "function_call", call_id: c.callId, name: c.name, arguments: c.rawArguments })) });
function provider(turns: ProviderTurn[]): ModelProvider { return { model: "offline-test", async respond() { const value = turns.shift(); if (!value) throw new Error("Unexpected model call"); return value; } }; }

describe("independent workspace Git storage (real Git, synthetic files)", () => {
  it("defaults to auto for Git, off for non-Git; manual overrides survive a new store", async () => {
    const a = await fixture(), b = await fixture(false);
    expect(await a.store.status(a.cwd)).toMatchObject({ mode: "auto", enabled: true, gitManaged: true });
    expect(await b.store.status(b.cwd)).toMatchObject({ mode: "auto", enabled: false, gitManaged: false });
    expect(await b.capture()).toBeUndefined();
    await b.store.configure(b.cwd, "on"); expect((await new WorkspaceBackupStore(b.home).status(b.cwd)).enabled).toBe(true);
    await a.store.configure(a.cwd, "off"); expect(await a.capture()).toBeUndefined();
    await a.store.configure(a.cwd, "auto"); expect((await a.store.status(a.cwd)).enabled).toBe(true);
  });

  it("saves tracked/untracked raw bytes, modes and links, respects ignore and leaves original Git untouched", async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, "file.txt"), "committed\r\n"); await g(f.cwd, "add", "file.txt"); await g(f.cwd, "commit", "-m", "initial");
    await writeFile(join(f.cwd, "file.txt"), "staged\r\n"); await g(f.cwd, "add", "file.txt");
    const raw = Buffer.from([0, 255, 13, 10, 65]); await writeFile(join(f.cwd, "file.txt"), raw);
    await writeFile(join(f.cwd, ".env"), "password=synthetic-raw-backup");
    await writeFile(join(f.cwd, "executable"), "#!/bin/sh\nprintf ok\n"); await chmod(join(f.cwd, "executable"), 0o755);
    await writeFile(join(f.cwd, "line\n tab\t 中文.txt"), "name survives");
    await writeFile(join(f.cwd, ".gitignore"), "ignored\n"); await writeFile(join(f.cwd, "ignored"), "not saved");
    await mkdir(join(f.cwd, ".git/info"), { recursive: true }); await writeFile(join(f.cwd, ".git/info/exclude"), "info-ignored\n"); await writeFile(join(f.cwd, "info-ignored"), "not saved");
    await writeFile(join(f.root, "outside"), "external secret"); await symlink(join(f.root, "outside"), join(f.cwd, "link"));
    const index = await readFile(join(f.cwd, ".git/index")), head = await g(f.cwd, "rev-parse", "HEAD");
    const originalStatus = await g(f.cwd, "status", "--porcelain"), originalObjects = await g(f.cwd, "count-objects", "-v");
    const snapshot = (await f.capture())!;
    expect(await f.blob(snapshot, "file.txt")).toEqual(raw);
    expect(await f.blob(snapshot, ".env")).toEqual(Buffer.from("password=synthetic-raw-backup"));
    expect(await f.blob(snapshot, "link")).toEqual(Buffer.from(join(f.root, "outside")));
    expect(await f.blob(snapshot, "line\n tab\t 中文.txt")).toEqual(Buffer.from("name survives"));
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths).not.toContain("ignored");
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths).not.toContain("info-ignored");
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths.some(p => p.split("/").includes(".git"))).toBe(false);
    expect((await exec("git", [`--git-dir=${await f.repo()}`, "ls-tree", snapshot.tree, "executable"])).stdout).toContain("100755");
    expect(await readFile(join(f.cwd, ".git/index"))).toEqual(index);
    expect(await g(f.cwd, "rev-parse", "HEAD")).toBe(head); expect(await g(f.cwd, "status", "--porcelain")).toBe(originalStatus);
    expect(await g(f.cwd, "count-objects", "-v")).toBe(originalObjects);
    expect((await lstat((await f.store.status(f.cwd)).directory)).mode & 0o077).toBe(0);
  });

  it("is self-contained after the original Git directory and work files are moved away", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "original"); await g(f.cwd, "add", "a"); await g(f.cwd, "commit", "-m", "first");
    const snapshot = (await f.capture())!; await rename(join(f.cwd, ".git"), join(f.root, "original-git")); await rename(join(f.cwd, "a"), join(f.root, "original-a"));
    expect(await f.blob(snapshot, "a")).toEqual(Buffer.from("original"));
    await expect(readFile(join(await f.repo(), "objects/info/alternates"))).rejects.toThrow();
    expect((await new WorkspaceBackupStore(f.home).list(f.cwd))[0]?.id).toBe(snapshot.id);
  });

  it("backs up non-Git directories without creating a .git or second checkout", async () => {
    const f = await fixture(false); await f.store.configure(f.cwd, "on");
    await writeFile(join(f.cwd, ".gitignore"), "*.skip\n"); await writeFile(join(f.cwd, "a"), "a"); await writeFile(join(f.cwd, "b.skip"), "b");
    const snapshot = (await f.capture())!;
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths).toEqual([".gitignore", "a"]);
    expect(await readdir(f.cwd)).not.toContain(".git");
    expect(await readdir((await f.store.status(f.cwd)).directory)).not.toContain("a");
  });

  it("backs up only the current subdirectory, including a linked Git worktree", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "outside-scope"), "x"); await mkdir(join(f.cwd, "sub")); await writeFile(join(f.cwd, "sub/a"), "a");
    await g(f.cwd, "add", "."); await g(f.cwd, "commit", "-m", "initial");
    const nested = (await f.capture({ workspace: join(f.cwd, "sub") }))!;
    expect((await f.store.inspect(join(f.cwd, "sub"), nested.id)).paths).toEqual(["a"]);
    const worktree = join(f.root, "linked"); await g(f.cwd, "worktree", "add", "-b", "linked-test", worktree);
    const snapshot = (await f.capture({ workspace: worktree }))!;
    expect((await f.store.inspect(worktree, snapshot.id)).paths).toEqual(["outside-scope", "sub/a"]);
  });

  it("captures nested repository content and skips only its Git metadata", async () => {
    const f = await fixture(); const inner = join(f.cwd, "nested"); await mkdir(inner); await g(inner, "init", "--template=");
    await writeFile(join(inner, "a"), "a"); await writeFile(join(inner, ".gitignore"), "ignore\n"); await writeFile(join(inner, "ignore"), "hidden");
    const snapshot = (await f.capture())!;
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths).toEqual(["nested/.gitignore", "nested/a"]);
  });

  it("does not recurse forever into a deinitialized submodule; records only files currently present", async () => {
    const f = await fixture(), sub = join(f.root, "sub-source"); await mkdir(sub); await g(sub, "init", "--template=");
    await writeFile(join(sub, "a"), "sub"); await g(sub, "add", "."); await g(sub, "commit", "-m", "sub");
    await g(f.cwd, "-c", "protocol.file.allow=always", "submodule", "add", sub, "sub"); await g(f.cwd, "commit", "-m", "add sub");
    const initialized = (await f.capture())!; expect((await f.store.inspect(f.cwd, initialized.id)).paths).toContain("sub/a");
    await g(f.cwd, "submodule", "deinit", "-f", "sub");
    const uninitialized = (await f.capture())!; expect((await f.store.inspect(f.cwd, uninitialized.id)).paths).not.toContain("sub/a");
  });

  it("respects global ignores and does not execute configured fsmonitor, filters or hooks", async () => {
    const f = await fixture(); const marker = join(f.root, "EXECUTED"), excludes = join(f.root, "excludes");
    await writeFile(excludes, "global-ignore\n");
    const hooks = join(f.root, "hooks"); await mkdir(hooks);
    await writeFile(join(hooks, "reference-transaction"), `#!/bin/sh\ntouch '${marker}'\n`); await chmod(join(hooks, "reference-transaction"), 0o755);
    await writeFile(join(f.root, ".gitconfig"), `[core]\nexcludesFile = ${excludes}\nhooksPath = ${hooks}\n`);
    vi.stubEnv("HOME", f.root); vi.stubEnv("USERPROFILE", f.root);
    await g(f.cwd, "config", "core.fsmonitor", `touch ${marker}`);
    await g(f.cwd, "config", "filter.bad.clean", `touch ${marker}; cat`);
    await writeFile(join(f.cwd, ".gitattributes"), "*.txt filter=bad\n*.txt text eol=lf\n");
    await writeFile(join(f.cwd, "raw.txt"), "raw\r\n"); await writeFile(join(f.cwd, "global-ignore"), "excluded");
    const snapshot = (await f.capture())!;
    expect(await f.blob(snapshot, "raw.txt")).toEqual(Buffer.from("raw\r\n"));
    expect((await f.store.inspect(f.cwd, snapshot.id)).paths).not.toContain("global-ignore");
    await expect(lstat(marker)).rejects.toThrow();
  });

  it("keeps old snapshots and new/deleted states, deduplicates unchanged content without automatic eviction", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "before"); const a = (await f.capture())!;
    const count = await g(f.cwd, `--git-dir=${await f.repo()}`, "count-objects", "-v");
    const same = (await f.capture())!; expect(same.tree).toBe(a.tree);
    expect(await g(f.cwd, `--git-dir=${await f.repo()}`, "count-objects", "-v")).toBe(count);
    await rename(join(f.cwd, "a"), join(f.cwd, "new")); const b = (await f.capture())!;
    expect((await f.store.inspect(f.cwd, b.id)).paths).toEqual(["new"]);
    expect(await f.blob(a, "a")).toEqual(Buffer.from("before"));
    await f.store.configure(f.cwd, "off"); expect(await f.store.list(f.cwd)).toHaveLength(3);
  });

  it("does not impose a small-file cap or omit binary files", async () => {
    const f = await fixture(); const bytes = Buffer.alloc(11 * 1024 * 1024, 201); await writeFile(join(f.cwd, "big.bin"), bytes);
    const snapshot = (await f.capture())!;
    expect(snapshot.bytes).toBe(bytes.length);
    const { stdout } = await exec("git", [`--git-dir=${await f.repo()}`, "show", `${snapshot.tree}:big.bin`], { encoding: "buffer", maxBuffer: 12 * 1024 * 1024 });
    expect(stdout.length).toBe(bytes.length);
    expect(createHash("sha256").update(stdout).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("does not treat a corrupt repo or config as an ordinary non-Git workspace", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, ".git/config"), "[broken\n");
    await expect(f.store.status(f.cwd)).rejects.toThrow();
    expect(await f.store.configure(f.cwd, "off")).toMatchObject({ enabled: false, gitManaged: null });
    expect(await f.capture()).toBeUndefined();
  });

  it("does not read through a parent symlink left in the original Git index", async () => {
    const f = await fixture(); await mkdir(join(f.cwd, "dir")); await writeFile(join(f.cwd, "dir/a"), "before"); await g(f.cwd, "add", ".");
    await rename(join(f.cwd, "dir"), join(f.root, "outside")); await symlink(join(f.root, "outside"), join(f.cwd, "dir"));
    await expect(f.capture()).rejects.toThrow(/parent path/); expect(await f.store.list(f.cwd)).toEqual([]);
  });

  it("serializes simultaneous captures and leaves no shared index or incomplete history record", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "a");
    const snapshots = await Promise.all([f.capture({ runId: "a" }), f.capture({ runId: "b" })]);
    expect(snapshots[0]?.tree).toBe(snapshots[1]?.tree); expect(await f.store.list(f.cwd)).toHaveLength(2);
    expect((await readdir((await f.store.status(f.cwd)).directory)).filter(n => n.startsWith("index-"))).toEqual([]);
  });

  it("honors cancellation before capturing and publishes no snapshot", async () => {
    const f = await fixture(); const controller = new AbortController(); controller.abort(new Error("cancelled"));
    await expect(f.capture({ signal: controller.signal })).rejects.toThrow("cancelled"); expect(await f.store.list(f.cwd)).toEqual([]);
  });

  it("ignores inherited GIT_DIR and GIT_INDEX_FILE overrides", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "a");
    const poison = join(f.root, "poison-index"); await writeFile(poison, "keep");
    vi.stubEnv("GIT_DIR", join(f.root, "not-a-repo")); vi.stubEnv("GIT_INDEX_FILE", poison);
    const snapshot = (await f.capture())!; expect(snapshot.files).toBe(1); expect(await readFile(poison, "utf8")).toBe("keep");
  });

  it("does not publish successful history when the metadata directory cannot be written", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "a");
    const dir = (await f.store.status(f.cwd)).directory; await mkdir(dir, { recursive: true }); await writeFile(join(dir, "snapshots"), "obstruction");
    await expect(f.capture()).rejects.toThrow();
    expect(await readFile(join(dir, "snapshots"), "utf8")).toBe("obstruction");
  });

  it("coordinates independent processes using the same backup repository", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "a"), "a");
    const script = `import { WorkspaceBackupStore } from './src/backup/store.ts'; const s=new WorkspaceBackupStore(${JSON.stringify(f.home)}); await s.capture({workspace:${JSON.stringify(f.cwd)},sessionId:'child',runId:crypto.randomUUID(),callId:'call',tool:'write_file'});`;
    await Promise.all([exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script]), exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script])]);
    expect(await f.store.list(f.cwd)).toHaveLength(2);
  });

  it("offers persisted controls and history through CLI commands without login or restoring files", async () => {
    const f = await fixture(false); let output = "";
    await backupCli(["on", "--cwd", f.cwd], f.store, text => { output += text; }); expect(output).toContain('"enabled": true');
    const saved = (await f.capture())!; expect(await backupCommand(f.store, f.cwd, "list")).toContain(saved.id);
    expect(await backupCommand(f.store, f.cwd, `show ${saved.id}`)).toContain('"paths": []');
    await expect(backupCommand(f.store, f.cwd, "restore unsafe")).rejects.toThrow();
  });
});

describe("Turn and permission integration (offline scripted model)", () => {
  it("redacts saved diagnostic path copies without changing backup originals or identities", () => {
    const original = { version: 1 as const, id: "r", sessionId: "s", timestamp: new Date().toISOString(), type: "workspace_backup" as const,
      details: { status: "saved", snapshot: { id: "snapshot-id", workspace: "/tmp/project password=synthetic-secret" } } };
    const filtered = redactJournalRecord(original);
    expect(JSON.stringify(filtered)).not.toContain("synthetic-secret");
    expect(filtered.details.snapshot).toMatchObject({ id: "snapshot-id" });
    expect(original.details.snapshot.workspace).toContain("synthetic-secret");
    const outsideExistingRule = structuredClone(original);
    outsideExistingRule.details.snapshot.workspace = "/tmp/password=synthetic-secret";
    expect(redactJournalRecord(outsideExistingRule).details.snapshot).toMatchObject({ workspace: "/tmp/password=synthetic-secret" });
  });
  async function loopFixture(turns: ProviderTurn[], approved = true) {
    const f = await fixture(); await writeFile(join(f.cwd, "file.txt"), "before");
    const sessionId = "backup-test", journal = new MemoryEventJournal(sessionId), tools = new BuiltinTools({ homeDirectory: f.home });
    const executed = vi.spyOn(tools, "execute").mockImplementation(async c => {
      if (c.name === "write_file") await writeFile(join(f.cwd, String(c.arguments.path)), String(c.arguments.content));
      return { ok: true, output: "offline tool result" };
    });
    const permissions = new SessionPermissionPolicy(sessionId, f.cwd);
    const loop = new AgentLoop({ provider: provider(turns), cwd: f.cwd, sessionId, journal, tools, permissionPolicy: permissions,
      backupStore: f.store, approve: async () => approved });
    return { ...f, loop, executed, journal, permissions };
  }

  it("captures after approval, before mutation, once across model/tool iterations; new turn gets another", async () => {
    const f = await loopFixture([turn(call()), turn(call("run_command", { command: "echo ok" })), final, turn(call()), final]);
    const events: BackupResult[] = [];
    await f.loop.run("first", { onBackup: e => events.push(e) });
    const first = (await f.store.list(f.cwd))[0]!; expect(await f.blob(first, "file.txt")).toEqual(Buffer.from("before"));
    expect(events.filter(e => e.status === "saved")).toHaveLength(1); expect(f.executed).toHaveBeenCalledTimes(2);
    const records = await f.journal.read(), types = records.map(r => r.type);
    expect(types.indexOf("approval_resolved")).toBeLessThan(types.indexOf("workspace_backup"));
    expect(types.indexOf("workspace_backup")).toBeLessThan(types.indexOf("tool_execution_started"));
    await f.loop.run("second"); expect(await f.store.list(f.cwd)).toHaveLength(2); await f.loop.dispose();
  });

  it("makes no backup for a rejected tool, a read-only tool or pure conversation", async () => {
    const f = await loopFixture([turn(call()), final, turn(call("read_file", { path: "file.txt" })), final, final], false);
    const capture = vi.spyOn(f.store, "capture"); await f.loop.run("denied"); await f.loop.run("read"); await f.loop.run("talk");
    expect(capture).not.toHaveBeenCalled(); expect(await f.store.list(f.cwd)).toEqual([]); await f.loop.dispose();
  });

  it("A07 publishes backup notice only after its journal record, with the same stable ID", async () => {
    const f = await loopFixture([turn(call()), final]);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(done => { release = done; }), started = new Promise<void>(done => { entered = done; });
    const append = f.journal.append.bind(f.journal);
    vi.spyOn(f.journal, "append").mockImplementation(async record => { if (record.type === "workspace_backup") { entered(); await gate; } await append(record); });
    const notices: { result: BackupResult; id: string }[] = [];
    const running = f.loop.run("backup ordering", { onBackup: (result, id) => notices.push({ result, id }) });
    try {
      await started;
      const before = await f.loop.capture(records => records.filter(r => r.type === "workspace_backup"));
      expect(before).toEqual([]); expect(notices).toEqual([]); expect(f.executed).not.toHaveBeenCalled();
      release(); await running;
      const after = await f.loop.capture(records => records.filter(r => r.type === "workspace_backup"));
      expect(after).toHaveLength(1); expect(notices).toHaveLength(1); expect(notices[0]!.id).toBe(after[0]!.id); expect(f.executed).toHaveBeenCalledTimes(1);
    } finally { release(); await running.catch(() => {}); await f.loop.dispose(); }
  });

  it("reports backup failure, continues tools, and does not retry backup on the same turn", async () => {
    const f = await loopFixture([turn(call()), turn(call()), final]);
    const capture = vi.spyOn(f.store, "capture").mockRejectedValue(new Error("disk full password=synthetic-secret"));
    const events: BackupResult[] = []; await f.loop.run("write", { onBackup: e => events.push(e) });
    expect(capture).toHaveBeenCalledTimes(1); expect(f.executed).toHaveBeenCalledTimes(2);
    expect(events[0]).toMatchObject({ status: "failed", message: expect.stringContaining("No backup is available for this turn") });
    expect(JSON.stringify(events)).not.toContain("synthetic-secret"); expect(await f.store.list(f.cwd)).toEqual([]);
    expect((await f.journal.read()).find(r => r.type === "workspace_backup")?.details.status).toBe("failed"); await f.loop.dispose();
  });

  it("stops before execution when cancelled during backup", async () => {
    const f = await loopFixture([turn(call()), final]); const controller = new AbortController();
    vi.spyOn(f.store, "capture").mockImplementation(async () => { controller.abort(new Error("stop")); throw controller.signal.reason; });
    await expect(f.loop.run("write", { signal: controller.signal })).rejects.toThrow();
    expect(f.executed).not.toHaveBeenCalled(); expect(await readFile(join(f.cwd, "file.txt"), "utf8")).toBe("before"); await f.loop.dispose();
  });

  it("rechecks permission revision after backup before dispatch", async () => {
    const f = await loopFixture([turn(call()), final]);
    vi.spyOn(f.store, "capture").mockImplementation(async () => { f.permissions.revoke(); return undefined; });
    await f.loop.run("write"); expect(f.executed).not.toHaveBeenCalled(); await f.loop.dispose();
  });

  it("keeps backup metadata out of model history while journal persists its outcome", async () => {
    const f = await loopFixture([turn(call()), final]); await f.loop.run("write");
    const snapshot = (await f.store.list(f.cwd))[0]!; expect(JSON.stringify(f.loop.history())).not.toContain(snapshot.tree);
    const disk = new FileEventJournal({ sessionId: "backup-test", directory: join(f.home, "sessions") });
    for (const record of await f.journal.read()) await disk.append(record);
    expect((await disk.read()).find(r => r.type === "workspace_backup")?.details.status).toBe("saved"); await f.loop.dispose();
    const raw = await readFile(disk.filePath, "utf8");
    expect(strictJournal(raw, "backup-test").find(r => r.type === "workspace_backup")).toBeDefined();
    const cleaned = cleanJournal(raw, "backup-test", Date.now() + 86_400_000);
    expect(cleaned.text).toContain(snapshot.id);
    const preview = await new StorageMaintenance(f.home).preview();
    expect(preview.warnings).toEqual([]);
    expect(preview.items.some(item => item.path.includes("/backups/"))).toBe(false);
  });
});

describe("Runtime Host backup controls", () => {
  it("shares workspace settings and history across sessions and rejects other-workspace snapshot queries", async () => {
    const f = await fixture(false);
    const host = new RuntimeHost({ homeDirectory: f.home, defaultWorkspace: f.cwd, emit: () => {},
      providerFactory: () => ({ ...provider([]), setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] }; } }) });
    try {
      const a = await host.request("session/create", {}) as { session: { id: string } };
      const b = await host.request("session/create", {}) as { session: { id: string } };
      const params = { sessionId: a.session.id };
      expect(await host.request("backup/status", params)).toMatchObject({ enabled: false });
      await host.request("backup/configure", { ...params, mode: "on" });
      expect(await host.request("backup/status", { sessionId: b.session.id })).toMatchObject({ enabled: true, mode: "on" });
      const saved = (await f.capture())!;
      expect(await host.request("backup/list", params)).toEqual([saved]);
      expect(await host.request("backup/inspect", { ...params, id: saved.id })).toMatchObject({ paths: [] });
      const elsewhere = join(f.root, "elsewhere"); await mkdir(elsewhere);
      const c = await host.request("session/create", { cwd: elsewhere }) as { session: { id: string } };
      await expect(host.request("backup/inspect", { sessionId: c.session.id, id: saved.id })).rejects.toThrow("not found");
      await expect(host.request("backup/configure", { ...params, mode: "invalid" })).rejects.toThrow();
    } finally { await host.shutdown(); }
  });
});

describe("TUI backup controls", () => {
  it("routes /backup to the shared persistent store without sending a model request", async () => {
    const f = await fixture(false), input = new PassThrough(); let output = "";
    const stream = new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } });
    const ui = new TerminalUi({ input, output: stream, onBackup: action => backupCommand(f.store, f.cwd, action) });
    const model = provider([]), loop = new AgentLoop({ provider: model, cwd: f.cwd, backupStore: f.store, approve: async () => false });
    try {
      const chat = ui.chat(loop, model as InteractiveModelProvider, f.cwd);
      input.write("/backup on\n"); await expect.poll(() => output.includes('"enabled": true')).toBe(true);
      input.write("/backup list\n"); await expect.poll(() => output.includes("[]")).toBe(true);
      input.write("/exit\n"); await chat;
      expect((await new WorkspaceBackupStore(f.home).status(f.cwd)).enabled).toBe(true);
    } finally { ui.close(); await loop.dispose(); }
  });

  it("shows backup failure in a CLI/TUI run without treating it as tool failure", async () => {
    const f = await fixture(), tools = new BuiltinTools({ homeDirectory: f.home });
    vi.spyOn(f.store, "capture").mockRejectedValue(new Error("synthetic backup failure"));
    vi.spyOn(tools, "execute").mockResolvedValue({ ok: true, output: "done" });
    const loop = new AgentLoop({ provider: provider([turn(call()), final]), cwd: f.cwd, tools, backupStore: f.store, approve: async () => true });
    let output = ""; const ui = new TerminalUi({ output: new Writable({ write(chunk, _encoding, done) { output += chunk.toString(); done(); } }) });
    try { await ui.runOnce(loop, "write"); expect(output).toContain("No backup is available for this turn"); expect(loop.state().phase).toBe("completed"); }
    finally { ui.close(); await loop.dispose(); }
  });
});

describe.skipIf(process.platform !== "darwin")("native MXC backup boundary", () => {
  it("executes real shell/file edits after backup and denies backup store access", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "file.txt"), "original");
    const tools = new BuiltinTools({ homeDirectory: f.home });
    const loop = new AgentLoop({ provider: provider([turn(call("run_command", { command: "printf shell > file.txt" })), turn(call()), final]),
      cwd: f.cwd, tools, backupStore: f.store, approve: async () => true });
    try {
      await loop.run("modify through both tools");
      const snapshot = (await f.store.list(f.cwd))[0]!; expect(await f.blob(snapshot, "file.txt")).toEqual(Buffer.from("original"));
      expect(await readFile(join(f.cwd, "file.txt"), "utf8")).toBe("new"); expect(await f.store.list(f.cwd)).toHaveLength(1);
      const executor = tools.sandbox as MxcExecutor;
      expect((await executor.execute({ cwd: f.cwd, command: `ls ${shellQuote(await f.repo())}`, timeoutMs: 5000, writable: true })).ok).toBe(false);
      expect((await executor.execute({ cwd: f.cwd, command: `printf bad > ${shellQuote(join(await f.repo(), "HEAD"))}`, timeoutMs: 5000, writable: true })).ok).toBe(false);
    } finally { await loop.dispose(); }
  });
});
