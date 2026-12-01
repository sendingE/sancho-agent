import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { WorkspaceBackupStore, backupGit, type WorkspaceSnapshot } from "./store.js";
import { alive, atomicWrite, digest, missing, names, readRegular, safePath, withFileLock } from "../storage/files.js";
import { safeDiagnostic } from "../security/log-redaction.js";

export const BACKUP_IDLE_DAYS = 15;
export const BACKUP_TARGET_BYTES = 500 * 1024 * 1024;
const DAY = 86_400_000;
export interface BackupProject {
  key: string; workspace: string; bytes: number; lastAttemptAt: string | null;
  snapshots: WorkspaceSnapshot[]; fingerprint: string; active: boolean; recoveryPending: boolean; error?: string;
}
export interface BackupCleanupPreview {
  createdAt: string;
  projects: BackupProject[]; totalBytes: number; targetBytes: number; idleDays: number;
  action: "prune" | "clear"; project?: string;
  warnings: string[];
}
export interface BackupCleanupResult {
  removed: { project: string; id: string; reason: string }[];
  skipped: { project: string; reason: string }[];
  failed: { project: string; message: string }[];
  beforeBytes: number; afterBytes: number; targetMet: boolean; warnings: string[];
}

/** Owns only Sancho backup stores, never the original worktree or its Git. */
export class BackupMaintenance {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pending: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  constructor(readonly store: WorkspaceBackupStore) {}
  get home(): string { return this.store.home; }

  /** File lengths on disk, not the sum of snapshot source sizes (objects are shared). */
  private async size(path: string): Promise<number> {
    await safePath(this.home, path);
    let info; try { info = await lstat(path); } catch (e) { if (missing(e)) return 0; throw e; }
    if (info.isDirectory()) {
      let total = 0;
      for (const name of await names(path)) if (name !== ".sancho-locks") total += await this.size(join(path, name));
      return total;
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error("The backup store contains links or nonregular files. They were kept and skipped.");
    return info.size;
  }

  private async activeWorkspaces(exempt: ReadonlySet<string>): Promise<{ all: boolean; paths: Set<string> }> {
    const paths = new Set<string>();
    try {
      const root = join(this.home, "storage", "leases"); await safePath(this.home, root);
      for (const session of await names(root)) {
        await safePath(this.home, join(root, session));
        for (const file of await names(join(root, session))) {
          const owner = JSON.parse((await readRegular(this.home, join(root, session, file))).toString());
          if (!alive(owner.pid)) continue;
          if (owner.pid === process.pid && exempt.has(file.replace(/\.json$/, ""))) continue;
          let workspace = owner.workspace;
          if (typeof workspace !== "string") {
            // Compatibility with leases from before R03-P01. Unknown live leases protect all stores.
            const raw = (await readRegular(this.home, join(this.home, "sessions", `${session}.jsonl`))).toString();
            for (const line of raw.split("\n")) {
              try { const value = JSON.parse(line); if (typeof value.details?.cwd === "string") workspace = value.details.cwd; } catch { /* Find valid creation record. */ }
            }
          }
          if (typeof workspace !== "string" || !isAbsolute(workspace)) return { all: true, paths };
          paths.add(workspace);
        }
      }
      return { all: false, paths };
    } catch { return { all: true, paths }; }
  }

  private async inspect(key: string, active: { all: boolean; paths: Set<string> }): Promise<BackupProject> {
    const directory = join(this.home, "backups", key);
    const project: BackupProject = { key, workspace: "", bytes: 0, lastAttemptAt: null, snapshots: [], fingerprint: "", active: active.all, recoveryPending: false };
    try {
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("The backup directory is unknown and was kept.");
      project.bytes = await this.size(directory);
      let activity: { version: number; workspace: string; lastAttemptAt: string } | undefined;
      try { activity = JSON.parse((await readRegular(this.home, join(directory, "activity.json"))).toString()); }
      catch (e) { if (!missing(e)) throw e; }
      if (activity) {
        if (activity.version !== 1 || typeof activity.workspace !== "string" || !Number.isFinite(Date.parse(activity.lastAttemptAt))) throw new Error("The last backup time is invalid. The backup was kept.");
        project.workspace = activity.workspace; project.lastAttemptAt = activity.lastAttemptAt;
      } else {
        const files = (await names(join(directory, "snapshots"))).filter(name => !/^\.storage-\d+-[a-f0-9-]{36}\.tmp$/.test(name));
        if (!files.length) return project; // Settings only; no backup to delete.
        project.workspace = JSON.parse((await readRegular(this.home, join(directory, "snapshots", files[0]!))).toString()).workspace;
      }
      if (typeof project.workspace !== "string" || !isAbsolute(project.workspace) || digest(project.workspace) !== key) throw new Error("The backup directory identity does not match. It was kept.");
      project.active ||= active.paths.has(project.workspace);
      return await this.store.locked(project.workspace, async () => {
        project.snapshots = await this.store.records(project.workspace);
        project.recoveryPending = (await this.store.cleanupPlan(project.workspace))?.pending ?? false;
        if (!activity) project.lastAttemptAt = project.snapshots[0]?.createdAt ?? null;
        // Read again under the writer lock; a capture may have completed since directory enumeration.
        try {
          const current = JSON.parse((await readRegular(this.home, join(directory, "activity.json"))).toString());
          if (current.version !== 1 || current.workspace !== project.workspace || !Number.isFinite(Date.parse(current.lastAttemptAt))) throw new Error("Invalid backup activity.");
          project.lastAttemptAt = current.lastAttemptAt;
        } catch (e) { if (!missing(e)) throw e; }
        project.bytes = await this.size(directory);
        await this.validateRepository(project);
        project.fingerprint = this.fingerprint(project);
        return project;
      }, 100);
    } catch (e) { project.error = safeDiagnostic(e); return project; }
  }

  private async run(project: BackupProject, args: string[], input?: Buffer): Promise<Buffer> {
    const directory = this.store.directory(project.workspace);
    return backupGit([`--git-dir=${join(directory, "repository.git")}`, ...args], directory, this.abort.signal, input, {}, true);
  }

  private async validateRepository(project: BackupProject): Promise<void> {
    const directory = this.store.directory(project.workspace), repository = join(directory, "repository.git");
    try { await readRegular(this.home, join(repository, "HEAD")); }
    catch (e) { if (missing(e) && !project.snapshots.length) return; throw e; }
    for (const file of ["objects/info/alternates", "objects/info/http-alternates", "shallow"]) {
      try { await readRegular(this.home, join(repository, file)); throw new Error("The backup depends on an external object store and was kept."); }
      catch (e) { if (!missing(e)) throw e; }
    }
    const refs = (await this.run(project, ["for-each-ref", "--format=%(refname) %(objectname)"])).toString().trim().split("\n").filter(Boolean);
    const live = new Map(project.snapshots.map(item => [`refs/sancho/snapshots/${item.id}`, item]));
    for (const line of refs) {
      const [ref, tree] = line.split(" "), item = live.get(ref!);
      if (!item || item.tree !== tree || item.cleanup?.status === "done") throw new Error("The backup references do not match the index. The backup was kept.");
      live.delete(ref!);
    }
    if ([...live.values()].some(item => !item.cleanup)) throw new Error("A backup reference is missing. The backup was kept.");
  }

  async preview(action: "prune" | "clear" = "prune", project?: string, exempt: ReadonlySet<string> = new Set()): Promise<BackupCleanupPreview> {
    if (!["prune", "clear"].includes(action) || (action === "clear" && !/^[a-f0-9]{64}$/.test(project ?? ""))) throw new Error("Select a valid backup project.");
    const active = await this.activeWorkspaces(exempt), projects: BackupProject[] = [];
    const root = join(this.home, "backups"); await safePath(this.home, root);
    for (const key of await names(root)) projects.push(await this.inspect(key, active));
    if (action === "clear" && !projects.some(item => item.key === project)) throw new Error("The backup project does not exist. Preview again.");
    return { createdAt: new Date(Date.now()).toISOString(), projects, totalBytes: projects.reduce((sum, item) => sum + item.bytes, 0), targetBytes: BACKUP_TARGET_BYTES,
      idleDays: BACKUP_IDLE_DAYS, action, ...(project ? { project } : {}),
      warnings: projects.filter(item => item.error).map(item => safeDiagnostic(`${item.key}: ${item.error}`)) };
  }

  private fingerprint(project: BackupProject): string { return digest(JSON.stringify([project.lastAttemptAt, project.snapshots, project.recoveryPending])); }

  private async saveSnapshot(project: BackupProject, snapshot: WorkspaceSnapshot): Promise<void> {
    await atomicWrite(this.home, join(this.store.directory(project.workspace), "snapshots", `${snapshot.id}.json`), JSON.stringify(snapshot) + "\n");
  }

  private async remove(project: BackupProject, snapshot: WorkspaceSnapshot, reason: "idle" | "capacity" | "manual", result: BackupCleanupResult): Promise<void> {
    snapshot.cleanup ??= { at: new Date().toISOString(), reason, status: "pending" };
    // Intent is durable before changing refs. The exact ID/tree pair bounds crash recovery.
    await this.saveSnapshot(project, snapshot);
    const ref = `refs/sancho/snapshots/${snapshot.id}`;
    const refs = (await this.run(project, ["for-each-ref", `--format=%(refname) %(objectname)`, ref])).toString().trim();
    if (refs) {
      if (refs !== `${ref} ${snapshot.tree}`) throw new Error("The backup references have changed. Deletion stopped.");
      await this.run(project, ["update-ref", "-d", ref, snapshot.tree]);
    }
    snapshot.cleanup.status = "done";
    await this.saveSnapshot(project, snapshot);
    result.removed.push({ project: project.key, id: snapshot.id, reason: snapshot.cleanup.reason });
  }

  private async reclaim(project: BackupProject): Promise<void> {
    const marker = join(this.store.directory(project.workspace), "gc.json");
    await atomicWrite(this.home, marker, JSON.stringify({ version: 1, pending: true }) + "\n");
    await this.run(project, ["reflog", "expire", "--expire=now", "--all"]);
    await this.run(project, ["-c", "gc.autoDetach=false", "gc", "--prune=now", "--quiet"]);
    await atomicWrite(this.home, marker, JSON.stringify({ version: 1, pending: false }) + "\n");
  }

  private async deleteBatch(project: BackupProject, targets: WorkspaceSnapshot[], reason: "idle" | "capacity" | "manual", result: BackupCleanupResult): Promise<void> {
    const path = join(this.store.directory(project.workspace), "cleanup-plan.json");
    const old = await this.store.cleanupPlan(project.workspace);
    const plan = old?.pending ? old : { version: 1 as const, pending: true, at: new Date().toISOString(), reason, snapshots: targets.map(({ id, tree }) => ({ id, tree })) };
    await atomicWrite(this.home, path, JSON.stringify(plan) + "\n");
    for (const target of plan.snapshots) {
      const item = project.snapshots.find(item => item.id === target.id && item.tree === target.tree);
      if (!item) throw new Error("Cleanup target changed; retained.");
      if (item.cleanup?.status !== "done") await this.remove(project, item, plan.reason, result);
    }
    await this.reclaim(project);
    await atomicWrite(this.home, path, JSON.stringify({ ...plan, pending: false }) + "\n");
  }

  async clean(preview: BackupCleanupPreview, exempt: ReadonlySet<string> = new Set()): Promise<BackupCleanupResult> {
    return withFileLock(join(this.home, "storage", "maintenance"), async () => {
      const fresh = await this.preview(preview.action, preview.project, exempt);
      const result: BackupCleanupResult = { removed: [], skipped: [], failed: [], beforeBytes: fresh.totalBytes,
        afterBytes: fresh.totalBytes, targetMet: false, warnings: [...fresh.warnings] };
      const candidates = new Map<string, BackupProject>();
      for (const project of fresh.projects) {
        if (preview.action === "clear" && project.key !== preview.project) continue;
        const original = preview.projects.find(item => item.key === project.key);
        let reason: string | undefined;
        if (project.error) reason = project.error;
        else if (project.active) reason = "The project is in use by an open session, a running or queued task, a background task, or another instance.";
        else if (original?.active || original?.error) reason = "The project was protected when previewed. Preview again before confirming.";
        else if (!project.workspace) reason = "There are no backups to remove.";
        else if (!original || project.fingerprint !== original.fingerprint) reason = "The backup changed after the preview. Preview again.";
        if (reason) result.skipped.push({ project: project.key, reason });
        else candidates.set(project.key, project);
      }
      const total = () => fresh.projects.reduce((sum, item) => sum + item.bytes, 0);
      const operate = async (project: BackupProject, body: () => Promise<void>) => {
        try {
          await this.store.locked(project.workspace, async () => {
            // Capture and readers use this same lock. Revalidate after acquiring it.
            const records = await this.store.records(project.workspace);
            let at = records[0]?.createdAt ?? null;
            try { at = JSON.parse((await readRegular(this.home, join(this.store.directory(project.workspace), "activity.json"))).toString()).lastAttemptAt; }
            catch (e) { if (!missing(e)) throw e; }
            const recovering = (await this.store.cleanupPlan(project.workspace))?.pending ?? false;
            if (digest(JSON.stringify([at, records, recovering])) !== project.fingerprint) throw new Error("The backup changed. Remaining cleanup was skipped.");
            await this.size(this.store.directory(project.workspace)); // Reject links before Git can traverse its object store.
            await this.validateRepository(project);
            await body();
            project.recoveryPending = (await this.store.cleanupPlan(project.workspace))?.pending ?? false;
            project.fingerprint = this.fingerprint(project);
            project.bytes = await this.size(this.store.directory(project.workspace));
          }, 100);
        } catch (e) {
          candidates.delete(project.key);
          result.failed.push({ project: project.key, message: safeDiagnostic(e) });
          try { project.bytes = await this.size(this.store.directory(project.workspace)); } catch { /* Usage remains uncertain. */ }
        }
      };
      for (const project of [...candidates.values()]) {
        await operate(project, async () => {
          // Recovery is a separate phase: only durable pending IDs, never new snapshots.
          const plan = await this.store.cleanupPlan(project.workspace);
          if (plan?.pending) {
            await this.deleteBatch(project, [], plan.reason, result);
            candidates.delete(project.key);
            result.skipped.push({ project: project.key, reason: "Resumed the previous cleanup. No new backups were added to its scope." });
            return;
          }
          // Confirmation may cross the idle threshold. Never enlarge the deletion
          // scope the user saw: use the server-owned preview's cutoff, not now.
          const expired = project.lastAttemptAt !== null && Date.parse(project.lastAttemptAt) <= Date.parse(preview.createdAt) - BACKUP_IDLE_DAYS * DAY;
          if ((preview.action === "clear" || expired) && project.snapshots.some(item => !item.cleanup)) {
            await this.deleteBatch(project, project.snapshots.filter(item => !item.cleanup), preview.action === "clear" ? "manual" : "idle", result);
            return;
          }
          let gcPending = false;
          try {
            const value = JSON.parse((await readRegular(this.home, join(this.store.directory(project.workspace), "gc.json"))).toString());
            if (value.version !== 1 || typeof value.pending !== "boolean") throw new Error("Invalid Git recovery marker.");
            gcPending = value.pending;
          } catch (e) { if (!missing(e)) throw e; }
          if (gcPending || total() > BACKUP_TARGET_BYTES) {
            await this.reclaim(project);
          }
        });
      }
      // Pack all eligible stores first, then delete one oldest snapshot per project per round.
      if (preview.action === "prune") {
        while (total() > BACKUP_TARGET_BYTES) {
          let progress = false;
          for (const project of [...candidates.values()].sort((a, b) => a.key.localeCompare(b.key))) {
            if (total() <= BACKUP_TARGET_BYTES) break;
            const remaining = project.snapshots.filter(item => !item.cleanup);
            if (remaining.length <= 1) continue;
            await operate(project, async () => {
              await this.deleteBatch(project, [remaining.at(-1)!], "capacity", result); progress = true;
            });
          }
          if (!progress) break; // Finite: every successful round removes an existing candidate.
        }
      }
      result.afterBytes = total();
      result.targetMet = result.afterBytes <= BACKUP_TARGET_BYTES && !fresh.warnings.length && !result.failed.length;
      if (result.afterBytes > BACKUP_TARGET_BYTES) result.warnings.push("Backups still exceed the 500 MiB target. Active projects and the last backup of each unexpired project are kept. New backups can continue.");
      await atomicWrite(this.home, join(this.home, "storage", "last-backup-cleanup.json"), JSON.stringify({ at: new Date().toISOString(), ...result }) + "\n");
      return result;
    });
  }

  async automatic(): Promise<BackupCleanupResult | undefined> {
    return withFileLock(join(this.home, "storage", "backup-schedule"), async () => {
      const path = join(this.home, "storage", "last-backup-maintenance.json");
      try {
        const previous = JSON.parse((await readRegular(this.home, path)).toString());
        if (Number.isFinite(Date.parse(previous.at)) && Date.now() - Date.parse(previous.at) < DAY) return;
      } catch (e) { if (!missing(e) && !(e instanceof SyntaxError)) throw e; }
      await atomicWrite(this.home, path, JSON.stringify({ at: new Date().toISOString() }) + "\n");
      return this.clean(await this.preview());
    }, 100);
  }

  start(notify: (message: string) => void): void {
    if (this.timer) return;
    const tick = () => {
      this.pending = this.pending.then(async () => {
        if (this.abort.signal.aborted) return;
        try {
          const result = await this.automatic();
          if (result && (result.failed.length || result.warnings.length)) notify(`Backup maintenance: ${result.failed.length} failed. ${result.warnings.join(" ")}`);
        } catch (e) { if (!this.abort.signal.aborted) notify(`Backup maintenance did not finish: ${safeDiagnostic(e)}`); }
      });
    };
    tick(); this.timer = setInterval(tick, DAY); this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.abort.abort(new Error("Backup maintenance shutdown."));
    await this.pending;
  }
}
