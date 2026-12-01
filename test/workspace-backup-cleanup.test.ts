import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceBackupStore } from "../src/backup/store.js";
import { BACKUP_IDLE_DAYS, BACKUP_TARGET_BYTES, BackupMaintenance } from "../src/backup/maintenance.js";
import { BackupControl } from "../src/backup/control.js";
import { backupCli, backupCommand } from "../src/backup/cli.js";
import { atomicWrite, digest, leaseSession, withFileLock } from "../src/storage/files.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { RuntimeHost } from "../src/runtime-host/host.js";

const exec = promisify(execFile), roots: string[] = [], DAY = 86_400_000;
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-backup-cleanup-test-"))); roots.push(root);
  const cwd = join(root, "work"), home = join(root, "home"); await mkdir(cwd); await mkdir(home);
  await exec("git", ["init", "--template="], { cwd });
  const store = new WorkspaceBackupStore(home), maintenance = new BackupMaintenance(store), control = new BackupControl(maintenance);
  const directory = store.directory(cwd), key = digest(cwd);
  const capture = async (content = "example") => {
    await writeFile(join(cwd, "file"), content);
    return (await store.capture({ workspace: cwd, sessionId: "s", runId: "r", callId: "c", tool: "run_command" }))!;
  };
  const age = async (days: number) => atomicWrite(home, join(directory, "activity.json"), JSON.stringify({ version: 1, workspace: cwd, lastAttemptAt: new Date(Date.now() - days * DAY).toISOString() }));
  const refs = async () => (await exec("git", [`--git-dir=${join(directory, "repository.git")}`, "for-each-ref", "--format=%(refname)"])).stdout;
  return { root, home, cwd, store, maintenance, control, directory, key, capture, age, refs };
}
const provider = () => ({ model: "offline", setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] }; }, async respond() { throw new Error("No real or fake model call expected"); } });
async function loopFor(f: Awaited<ReturnType<typeof fixture>>, sessionId = "session") {
  const journal = new FileEventJournal({ sessionId, directory: join(f.home, "sessions") });
  const tools = new BuiltinTools({ homeDirectory: f.home });
  const loop = new AgentLoop({ cwd: f.cwd, sessionId, journal, provider: provider(), backupStore: f.store, tools, approve: async () => false });
  await loop.initialize(); return { loop, journal, tools };
}

describe("R03-P01 retention and physical Git reclamation", () => {
  it("uses 15 idle days / 500 MiB and counts shared stored bytes, not source sizes", async () => {
    const f = await fixture(); await f.capture("compressible".repeat(20_000)); await f.capture("compressible".repeat(20_000));
    const preview = await f.maintenance.preview();
    expect(BACKUP_IDLE_DAYS).toBe(15); expect(BACKUP_TARGET_BYTES).toBe(524_288_000);
    expect(preview.totalBytes).toBeLessThan(preview.projects[0]!.snapshots.reduce((sum, s) => sum + s.bytes, 0));
    expect(preview.projects[0]!.error).toBeUndefined();
  });

  it("keeps 14-day projects, clears all snapshots at 15 days, preserves settings, workspace and user Git", async () => {
    const f = await fixture(); const first = await f.capture(randomBytes(32_000).toString("hex")), second = await f.capture("new"); await f.store.configure(f.cwd, "on");
    const head = await readFile(join(f.cwd, ".git/HEAD"));
    await f.age(14); expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now); await f.age(15);
    const result = await f.maintenance.clean(await f.maintenance.preview());
    expect(result.removed.map(item => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(result.failed).toEqual([]); expect(result.afterBytes).toBeLessThan(result.beforeBytes);
    expect(await f.store.list(f.cwd)).toEqual([]); expect(await f.refs()).toBe("");
    expect(await readFile(join(f.cwd, "file"), "utf8")).toBe("new"); expect(await readFile(join(f.cwd, ".git/HEAD"))).toEqual(head);
    expect((await f.store.status(f.cwd)).mode).toBe("on");
    await expect(f.store.inspect(f.cwd, first.id)).rejects.toThrow("was removed");
    await expect(exec("git", [`--git-dir=${join(f.directory, "repository.git")}`, "cat-file", "-t", first.tree])).rejects.toThrow();
  });

  it("a new backup attempt refreshes activity even when capture later fails", async () => {
    const f = await fixture(); await f.capture(); await f.age(20);
    vi.spyOn(f.store as any, "files").mockRejectedValue(new Error("synthetic capture failure"));
    await expect(f.capture()).rejects.toThrow("synthetic");
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
  });

  it("documents the approved early-probe boundary: failures before the backup lock do not refresh activity", async () => {
    const f = await fixture(); await f.capture(); await f.store.configure(f.cwd, "on"); await f.age(16);
    const before = await readFile(join(f.directory, "activity.json"));
    await writeFile(join(f.cwd, ".git/config"), "[broken");
    await expect(f.capture()).rejects.toThrow();
    expect(await readFile(join(f.directory, "activity.json"))).toEqual(before);
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toHaveLength(1);
  });

  it("reports actual size even if tiny deletions are outweighed by cleanup bookkeeping", async () => {
    const f = await fixture(); await f.capture("x");
    const result = await f.maintenance.clean(await f.maintenance.preview("clear", f.key));
    expect(result.removed).toHaveLength(1); expect(result.afterBytes).toBe((await f.maintenance.preview()).totalBytes);
    expect(await f.store.list(f.cwd)).toEqual([]);
  });

  it("migrates legacy time from the newest snapshot; missing time is retained", async () => {
    const f = await fixture(); const snapshot = await f.capture(); await unlink(join(f.directory, "activity.json"));
    snapshot.createdAt = new Date(Date.now() - 16 * DAY).toISOString();
    await writeFile(join(f.directory, "snapshots", `${snapshot.id}.json`), JSON.stringify(snapshot));
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toHaveLength(1);
    const next = await f.capture(); await unlink(join(f.directory, "activity.json"));
    await writeFile(join(f.directory, "snapshots", `${next.id}.json`), JSON.stringify({ ...next, createdAt: "unknown" }));
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
    expect(await f.refs()).toContain(next.id);
  });

  it("offline workspace alone is no deletion trigger; age policy works without visiting it", async () => {
    const f = await fixture(); await f.capture(); await rename(f.cwd, join(f.root, "offline"));
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
    await f.age(16); expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toHaveLength(1);
    expect(await readFile(join(f.root, "offline/file"), "utf8")).toBe("example");
  });

  it("retains corrupt activity, unknown refs, symlinks and metadata failures", async () => {
    const f = await fixture(); const snapshot = await f.capture(); await f.age(16);
    await writeFile(join(f.directory, "activity.json"), "broken");
    expect((await f.maintenance.preview()).warnings).not.toEqual([]);
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
    await f.age(16);
    await exec("git", [`--git-dir=${join(f.directory, "repository.git")}`, "update-ref", "refs/unknown", snapshot.tree]);
    expect((await f.maintenance.preview()).warnings.join()).toContain("do not match");
    expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
    await exec("git", [`--git-dir=${join(f.directory, "repository.git")}`, "update-ref", "-d", "refs/unknown"]);
    await symlink(f.cwd, join(f.directory, "external"));
    expect((await f.maintenance.preview()).warnings.join()).toContain("links");
    expect(await f.refs()).toContain(snapshot.id);
  });

  it("packs before capacity eviction, removes oldest in rounds, preserves newest shared content", async () => {
    const f = await fixture(); const old = await f.capture("one"), middle = await f.capture("two"), latest = await f.capture("two");
    // Simulate a large disk footprint, but run actual Git ref deletion/repacking on tiny fixtures.
    vi.spyOn(f.maintenance as any, "size").mockImplementation(async () => (await f.store.records(f.cwd)).filter(s => !s.cleanup).length * 260 * 1024 * 1024);
    const run = vi.spyOn(f.maintenance as any, "run");
    const result = await f.maintenance.clean(await f.maintenance.preview());
    expect(result.removed.map(s => s.id)).toEqual([old.id, middle.id]); expect(result.targetMet).toBe(true);
    const commands = run.mock.calls.map(call => (call[1] as string[]).join(" "));
    expect(commands.findIndex(x => x.includes("gc --prune"))).toBeLessThan(commands.findIndex(x => x.includes("update-ref -d")));
    expect(await f.store.list(f.cwd)).toEqual([latest]);
    expect((await exec("git", [`--git-dir=${join(f.directory, "repository.git")}`, "show", `${latest.tree}:file`])).stdout).toBe("two");
  });

  it("does not evict a last nonexpired snapshot or stop new backups when target is unmet", async () => {
    const f = await fixture(); await f.capture();
    vi.spyOn(f.maintenance as any, "size").mockResolvedValue(600 * 1024 * 1024);
    const result = await f.maintenance.clean(await f.maintenance.preview());
    expect(result.removed).toEqual([]); expect(result.targetMet).toBe(false); expect(result.warnings.join()).toContain("500 MiB");
    await f.capture("still works"); expect(await f.store.list(f.cwd)).toHaveLength(2);
  });

  it("capacity rounds alternate projects rather than emptying one project first", async () => {
    const f = await fixture(); await f.capture("a1"); await f.capture("a2"); await f.capture("a3");
    const other = join(f.root, "other"); await mkdir(other); await f.store.configure(other, "on");
    for (const text of ["b1", "b2", "b3"]) {
      await writeFile(join(other, "file"), text);
      await f.store.capture({ workspace: other, sessionId: "s", runId: text, callId: "c", tool: "write_file" });
    }
    vi.spyOn(f.maintenance as any, "size").mockImplementation(async (path: string) => {
      const workspace = path === f.directory ? f.cwd : other;
      return (await f.store.records(workspace)).filter(s => !s.cleanup).length * 240 * 1024 * 1024;
    });
    const result = await f.maintenance.clean(await f.maintenance.preview());
    const order = [f.key, digest(other)].sort();
    expect(result.removed.map(item => item.project)).toEqual([...order, ...order]);
    expect(await f.store.list(f.cwd)).toHaveLength(1); expect(await f.store.list(other)).toHaveLength(1);
    expect(result.targetMet).toBe(true);
  }, 15_000);
});

describe("preview, failure recovery and scheduling", () => {
  it("requires confirmation, binds tokens to inventory, rejects replays and does not delete new captures", async () => {
    const f = await fixture(); await f.capture();
    const preview = await f.control.preview("clear", f.key);
    await expect(f.control.clean(preview.token, false)).rejects.toThrow("requires explicit confirmation"); expect(await f.store.list(f.cwd)).toHaveLength(1);
    await f.capture("after preview"); const result = await f.control.clean(preview.token, true);
    expect(result.removed).toEqual([]); expect(result.skipped[0]?.reason).toContain("changed");
    await expect(f.control.clean(preview.token, true)).rejects.toThrow("has expired");
    await expect(f.control.preview("clear", "../work")).rejects.toThrow();
  });

  it("does not expand preview scope if confirmation crosses the 15-day cutoff", async () => {
    const f = await fixture(); await f.capture();
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await f.age(15 - 1_000 / DAY);
    const preview = await f.control.preview(); clock.mockReturnValue(now + 2_000);
    expect((await f.control.clean(preview.token, true)).removed).toEqual([]);
    expect(await f.store.list(f.cwd)).toHaveLength(1);
    const next = await f.control.preview(); expect((await f.control.clean(next.token, true)).removed).toHaveLength(1);
  });

  it("does not include a preview-protected project just because its external lease has ended", async () => {
    const f = await fixture(); await f.capture();
    const release = await leaseSession(f.home, "external", undefined, { id: "external-lease", workspace: f.cwd });
    const preview = await f.control.preview("clear", f.key); expect(preview.projects[0]?.active).toBe(true);
    await release();
    expect((await f.control.clean(preview.token, true)).removed).toEqual([]);
    const next = await f.control.preview("clear", f.key); expect((await f.control.clean(next.token, true)).removed).toHaveLength(1);
  });

  it("resumes the durable batch after ref deletion fails and never expands it to a new snapshot", async () => {
    const f = await fixture(); const a = await f.capture("a"), b = await f.capture("b");
    const original = (f.maintenance as any).run.bind(f.maintenance);
    let deletions = 0;
    const spy = vi.spyOn(f.maintenance as any, "run").mockImplementation(async (...args: any[]) => {
      if (args[1][0] === "update-ref" && ++deletions === 2) throw new Error("synthetic interruption");
      return original(...args);
    });
    const result = await f.maintenance.clean(await f.maintenance.preview("clear", f.key));
    expect(result.failed).toHaveLength(1); expect(await f.store.list(f.cwd)).toHaveLength(0);
    expect((await f.store.cleanupPlan(f.cwd))?.pending).toBe(true);
    spy.mockRestore(); const newer = await f.capture("new after interruption");
    const resumed = await f.maintenance.clean(await f.maintenance.preview());
    expect(resumed.failed).toEqual([]); expect(resumed.removed.every(item => [a.id, b.id].includes(item.id))).toBe(true);
    expect(await f.store.list(f.cwd)).toEqual([newer]); expect((await f.store.cleanupPlan(f.cwd))?.pending).toBe(false);
  });

  it("GC failure leaves recoverable state; metadata is not presented as a usable backup", async () => {
    const f = await fixture(); const saved = await f.capture();
    const reclaim = vi.spyOn(f.maintenance as any, "reclaim").mockRejectedValue(new Error("synthetic GC failure"));
    expect((await f.maintenance.clean(await f.maintenance.preview("clear", f.key))).failed).toHaveLength(1);
    expect(await f.store.list(f.cwd)).toEqual([]); await expect(f.store.inspect(f.cwd, saved.id)).rejects.toThrow("was removed");
    reclaim.mockRestore(); const newOne = await f.capture("keep");
    const result = await f.maintenance.clean(await f.maintenance.preview());
    expect(result.failed).toEqual([]); expect(await f.store.list(f.cwd)).toEqual([newOne]);
  });

  it("an old recovery-only preview cannot clear new snapshots after another maintenance finishes recovery", async () => {
    const f = await fixture(); await f.capture();
    const reclaim = vi.spyOn(f.maintenance as any, "reclaim").mockRejectedValue(new Error("GC failed"));
    await f.maintenance.clean(await f.maintenance.preview("clear", f.key)); reclaim.mockRestore();
    const newOne = await f.capture("new");
    const preview = await f.control.preview("clear", f.key); expect(preview.projects[0]?.recoveryPending).toBe(true);
    await new BackupMaintenance(f.store).clean(await f.maintenance.preview());
    expect((await f.control.clean(preview.token, true)).removed).toEqual([]);
    expect(await f.store.list(f.cwd)).toEqual([newOne]);
  });

  it("metadata write failure before ref removal leaves the content and a bounded pending plan", async () => {
    const f = await fixture(); const saved = await f.capture();
    const save = vi.spyOn(f.maintenance as any, "saveSnapshot").mockRejectedValue(new Error("disk full"));
    const result = await f.maintenance.clean(await f.maintenance.preview("clear", f.key));
    expect(result.failed).toHaveLength(1); expect(await f.refs()).toContain(saved.id);
    save.mockRestore(); expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toHaveLength(1);
  });

  it("metadata write failure after ref removal recovers a missing ref without touching new snapshots", async () => {
    const f = await fixture(); const saved = await f.capture();
    const original = (f.maintenance as any).saveSnapshot.bind(f.maintenance); let writes = 0;
    const spy = vi.spyOn(f.maintenance as any, "saveSnapshot").mockImplementation(async (...args: any[]) => {
      if (++writes === 2) throw new Error("status save failure"); return original(...args);
    });
    expect((await f.maintenance.clean(await f.maintenance.preview("clear", f.key))).failed).toHaveLength(1);
    expect(await f.refs()).not.toContain(saved.id); await expect(f.store.inspect(f.cwd, saved.id)).rejects.toThrow("is being removed");
    spy.mockRestore(); const newer = await f.capture("new");
    expect((await f.maintenance.clean(await f.maintenance.preview())).failed).toEqual([]);
    expect(await f.store.list(f.cwd)).toEqual([newer]);
  });

  it("corrupt persisted cleanup plans are retained rather than guessed or expanded", async () => {
    const f = await fixture(); const saved = await f.capture(); await f.age(20);
    await writeFile(join(f.directory, "cleanup-plan.json"), '{"version":1,"pending":true}');
    const preview = await f.maintenance.preview(); expect(preview.warnings).not.toEqual([]);
    expect((await f.maintenance.clean(preview)).removed).toEqual([]); expect(await f.refs()).toContain(saved.id);
  });

  it("retains atomic-write crash leftovers but resumes the exact durable deletion plan", async () => {
    const f = await fixture(); const old = await f.capture();
    const spy = vi.spyOn(f.maintenance as any, "saveSnapshot").mockRejectedValue(new Error("simulated crash"));
    await f.maintenance.clean(await f.maintenance.preview("clear", f.key)); spy.mockRestore();
    const temporary = join(f.directory, "snapshots", `.storage-99999999-${crypto.randomUUID()}.tmp`);
    await writeFile(temporary, "{unfinished");
    const newOne = await f.capture("not in plan");
    const result = await new BackupMaintenance(f.store).clean(await f.maintenance.preview());
    expect(result.failed).toEqual([]); expect(result.removed.map(item => item.id)).toEqual([old.id]);
    expect(await f.store.list(f.cwd)).toEqual([newOne]); expect(await readFile(temporary, "utf8")).toBe("{unfinished");
  });

  it("daily marker is shared across instances; manual cleanup bypasses the schedule", async () => {
    const f = await fixture(); await f.capture();
    expect(await f.maintenance.automatic()).toBeDefined();
    expect(await new BackupMaintenance(f.store).automatic()).toBeUndefined();
    await f.age(16); expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toHaveLength(1);
  });

  it("background start returns without waiting, closes safely and reports errors", async () => {
    const f = await fixture(); const notice = vi.fn();
    vi.spyOn(f.maintenance, "automatic").mockRejectedValue(new Error("synthetic error"));
    expect(f.maintenance.start(notice)).toBeUndefined();
    await expect.poll(() => notice.mock.calls.length).toBe(1); await f.maintenance.close();
  });
});

describe("active projects, both UIs and concurrency", () => {
  it("automatic skips open sessions; explicit manual cleanup permits this instance's fully idle lease", async () => {
    const f = await fixture(); await f.capture(); await f.age(16); const { loop } = await loopFor(f);
    try {
      expect((await f.maintenance.clean(await f.maintenance.preview())).removed).toEqual([]);
      await loop.withBackupMaintenance(async id => {
        expect(id).toBeDefined(); const exempt = new Set([id!]);
        await expect(loop.run("blocked")).rejects.toThrow("Backup cleanup is in progress");
        await expect(loop.enqueue("blocked")).rejects.toThrow("Backup cleanup is in progress");
        await expect(loop.compact()).rejects.toThrow("Backup cleanup is in progress");
        await expect(loop.resumeQueue()).rejects.toThrow("Backup cleanup is in progress");
        const p = await f.control.preview("clear", f.key, exempt);
        expect((await f.control.clean(p.token, true, exempt)).removed).toHaveLength(1);
      });
    } finally { await loop.dispose(); }
  });

  it("never exempts another lease, including another host with the same process PID", async () => {
    const f = await fixture(); await f.capture(); const first = await loopFor(f, "first"), second = await loopFor(f, "second");
    try {
      await first.loop.withBackupMaintenance(async id => {
        const exempt = new Set([id!]); const p = await f.control.preview("clear", f.key, exempt);
        expect((await f.control.clean(p.token, true, exempt)).removed).toEqual([]);
      });
    } finally { await first.loop.dispose(); await second.loop.dispose(); }
  });

  it("queued work and live background processes keep an opened project protected", async () => {
    const f = await fixture(); await f.capture(); const { loop, tools } = await loopFor(f);
    try {
      await loop.enqueue("queued while idle"); await loop.withBackupMaintenance(async id => { expect(id).toBeUndefined(); });
      await loop.cancelPendingInput(loop.pendingInputs()[0]!.id);
      vi.spyOn(tools.sandbox, "processes").mockReturnValue([{ id: "test", command: "dev server", running: true, output: "" }]);
      await loop.withBackupMaintenance(async id => { expect(id).toBeUndefined(); });
    } finally { await loop.dispose(); }
  });

  it("project capture lock prevents deletion and new session leases wait for maintenance", async () => {
    const f = await fixture(); await f.capture(); const preview = await f.maintenance.preview("clear", f.key);
    await f.store.locked(f.cwd, async () => {
      const result = await f.maintenance.clean(preview); expect(result.removed).toEqual([]);
    });
    let activated = false, activation: Promise<() => Promise<void>>;
    await withFileLock(join(f.home, "storage", "maintenance"), async () => {
      activation = leaseSession(f.home, "new").then(release => { activated = true; return release; });
      await new Promise(done => setTimeout(done, 40)); expect(activated).toBe(false);
    });
    await (await activation!)();
  });

  it("CLI and TUI use explicit previews and confirmations, without model calls", async () => {
    const f = await fixture(); await f.capture(); let output = "";
    await backupCli(["clear", "--cwd", f.cwd], f.store, text => { output += text; });
    expect(output).toContain("No backups have been removed"); expect(await f.store.list(f.cwd)).toHaveLength(1);
    const previewText = await backupCommand(f.store, f.cwd, "clear", f.control);
    const token = previewText.match(/confirm ([a-f0-9-]+)/)![1]!;
    expect(await backupCommand(f.store, f.cwd, `confirm ${token}`, f.control)).toContain('"removed"');
    expect(await f.store.list(f.cwd)).toHaveLength(0);
    await f.capture(); await backupCli(["clear", f.key, "--yes"], f.store, () => {});
    expect(await f.store.list(f.cwd)).toHaveLength(0);
  });

  it("Host exposes the same idle exception and preserves the chat journal", async () => {
    const f = await fixture(); await f.capture();
    const host = new RuntimeHost({ homeDirectory: f.home, defaultWorkspace: f.cwd, emit() {}, providerFactory: provider });
    try {
      const opened = await host.request("session/create", {}) as { session: { id: string } };
      const journal = join(f.home, "sessions", `${opened.session.id}.jsonl`), original = await readFile(journal);
      const p = await host.request("backup/preview", { action: "clear", project: f.key }) as { token: string };
      const result = await host.request("backup/clean", { token: p.token, confirmed: true }) as { removed: unknown[] };
      expect(result.removed).toHaveLength(1); expect(await readFile(journal)).toEqual(original);
    } finally { await host.shutdown(); }
  });
});
