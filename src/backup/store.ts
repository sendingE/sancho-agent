import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveSanchoHome } from "../auth/store.js";
import { assertId, atomicWrite, digest, ensureDirectory, leaseWorkspace, missing, names, readRegular, safePath, withFileLock } from "../storage/files.js";

export type BackupMode = "auto" | "on" | "off";
export interface BackupStatus { workspace: string; mode: BackupMode; enabled: boolean; gitManaged: boolean | null; directory: string }
export interface WorkspaceSnapshot {
  version: 1; id: string; workspace: string; sessionId: string; runId: string; callId: string; tool: string;
  createdAt: string; tree: string; files: number; bytes: number;
  cleanup?: { at: string; reason: "idle" | "capacity" | "manual"; status: "pending" | "done" };
}
export type BackupResult = { status: "saved"; snapshot: WorkspaceSnapshot }
  | { status: "disabled"; workspace: string }
  | { status: "failed"; workspace: string; message: string };
export interface BackupRequest { workspace: string; sessionId: string; runId: string; callId: string; tool: string; signal?: AbortSignal }
export interface BackupCleanupPlan { version: 1; pending: boolean; at: string; reason: "idle" | "capacity" | "manual"; snapshots: { id: string; tree: string }[] }

/** No shell, inherited Git overrides, hooks, filters, checkout, or user-index writes. */
export async function backupGit(args: string[], cwd: string, signal?: AbortSignal, input?: Buffer | Readable,
  overrides: Record<string, string> = {}, isolated = false, acceptedExitCodes: readonly number[] = [0],
  stdoutLimit = Number.POSITIVE_INFINITY): Promise<Buffer> {
  signal?.throwIfAborted();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !key.startsWith("GIT_"))) as Record<string, string>;
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...overrides });
  if (isolated) Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" });
  const child = spawn(process.platform === "darwin" ? "/usr/bin/git" : "git", [
    "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.hooksPath=/dev/null",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args,
  ], { cwd, env, stdio: ["pipe", "pipe", "pipe"], ...(signal ? { signal } : {}) });
  const chunks: Buffer[] = []; let stderr = "", bytes = 0, overflow = false;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= stdoutLimit) chunks.push(chunk);
    else if (!overflow) { overflow = true; child.kill(); }
  });
  child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString(); });
  const completion = new Promise<void>((done, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code !== null && acceptedExitCodes.includes(code) ? done() : reject(new Error(`Git backup command failed (${code}): ${stderr.trim()}`)));
  });
  const sent = pipeline(input instanceof Readable ? input : Readable.from(input ? [input] : []), child.stdin);
  const results = await Promise.allSettled([completion, sent]);
  signal?.throwIfAborted();
  if (overflow) throw new Error("Git backup output exceeded the restore read limit.");
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return Buffer.concat(chunks);
}
const git = backupGit;
const decode = (value: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(value);
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep)); };
async function isGitWorkspace(workspace: string, signal?: AbortSignal): Promise<boolean> {
  try { return decode(await git(["rev-parse", "--is-inside-work-tree"], workspace, signal)).trim() === "true"; }
  catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.message.includes("fatal: not a git repository")) return false;
    throw error;
  }
}

export class WorkspaceBackupStore {
  constructor(readonly home = resolveSanchoHome()) {}

  directory(workspace: string): string { return join(resolve(this.home), "backups", digest(workspace)); }

  async locked<T>(workspace: string, operation: () => Promise<T>, waitMs = 5000): Promise<T> {
    const directory = this.directory(workspace);
    await ensureDirectory(this.home, directory);
    return withFileLock(join(directory, "capture"), operation, waitMs);
  }

  private async mode(directory: string): Promise<BackupMode> {
    let mode: BackupMode = "auto";
    try {
      const config = JSON.parse((await readRegular(this.home, join(directory, "settings.json"))).toString());
      if (config.version !== 1 || !["auto", "on", "off"].includes(config.mode)) throw new Error("Invalid backup settings.");
      mode = config.mode;
    } catch (error) { if (!missing(error)) throw error; }
    return mode;
  }

  async status(cwd: string, signal?: AbortSignal): Promise<BackupStatus> {
    const workspace = await realpath(cwd), directory = this.directory(workspace);
    const mode = await this.mode(directory);
    // Explicitly off does not require a working Git installation/repository.
    const gitManaged = mode === "off" ? null : await isGitWorkspace(workspace, signal);
    return { workspace, mode, enabled: mode === "on" || (mode === "auto" && gitManaged === true), gitManaged, directory };
  }

  /** Protect existing backups even if capture was later switched off. Without backups or enabled capture, avoid writing to disk. */
  async protectWorkspace(cwd: string, leaseId: string): Promise<(() => Promise<void>) | undefined> {
    const workspace = await realpath(cwd).catch(error => { if (!missing(error)) throw error; return undefined; });
    if (!workspace) return undefined;
    const directory = this.directory(workspace);
    await safePath(this.home, directory);
    for (const name of ["activity.json", "snapshots", "repository.git"]) {
      const exists = await lstat(join(directory, name)).then(() => true, error => { if (!missing(error)) throw error; return false; });
      if (exists) return leaseWorkspace(this.home, leaseId, workspace);
    }
    // A missing or broken Git installation is still reported on snapshot
    // capture. With no backup data to protect, probe failure creates no lease.
    const mode = await this.mode(directory).catch(() => undefined);
    const enabled = mode === "on" || (mode === "auto" && await isGitWorkspace(workspace).catch(() => false));
    if (enabled) return leaseWorkspace(this.home, leaseId, workspace);
  }

  async configure(cwd: string, mode: BackupMode): Promise<BackupStatus> {
    if (!["auto", "on", "off"].includes(mode)) throw new Error("Backup mode must be auto, on or off.");
    const workspace = await realpath(cwd);
    await atomicWrite(this.home, join(this.directory(workspace), "settings.json"), JSON.stringify({ version: 1, mode }) + "\n");
    return this.status(workspace);
  }

  async capture(request: BackupRequest): Promise<WorkspaceSnapshot | undefined> {
    const state = await this.status(request.workspace, request.signal);
    if (!state.enabled) return undefined;
    // A custom Sancho home inside the workspace must never be recursively backed up.
    // This is a failed backup, not a silent extra exclusion or an execution veto.
    const home = await realpath(this.home).catch(() => resolve(this.home));
    if (inside(state.workspace, home)) throw new Error("The Sancho data directory is inside the workspace. Move SANCHO_HOME outside the workspace so Sancho can create a separate backup.");
    await ensureDirectory(this.home, state.directory);
    return this.locked(state.workspace, async () => {
      request.signal?.throwIfAborted();
      await atomicWrite(this.home, join(state.directory, "activity.json"), JSON.stringify({ version: 1, workspace: state.workspace, lastAttemptAt: new Date().toISOString() }) + "\n");
      const repository = join(state.directory, "repository.git");
      await safePath(this.home, repository);
      try { await readRegular(this.home, join(repository, "HEAD")); }
      catch (error) {
        if (!missing(error)) throw error;
        await git(["init", "--bare", "--template=", repository], state.directory, request.signal, undefined, {}, true);
      }
      const id = randomUUID(), index = join(state.directory, `index-${id}`);
      const env = { GIT_INDEX_FILE: index };
      const args = [`--git-dir=${repository}`, `--work-tree=${state.workspace}`];
      const run = (command: string[], input?: Buffer | Readable) => git([...args, ...command], state.workspace, request.signal, input, env, true);
      try {
        await run(["read-tree", "--empty"]);
        const paths = await this.files(state.workspace, repository, index, request.signal);
        const entries: Buffer[] = []; let bytes = 0;
        for (const path of paths) {
          request.signal?.throwIfAborted();
          const absolute = join(state.workspace, path);
          if (await realpath(dirname(absolute)) !== dirname(absolute)) throw new Error(`Workspace parent path changed or is a link: ${path}`);
          let info;
          try { info = await lstat(absolute); } catch (error) { if (missing(error)) continue; throw error; }
          let mode: string, hash: string;
          if (info.isSymbolicLink()) {
            const target = await readlink(absolute, { encoding: "buffer" });
            mode = "120000"; bytes += target.length;
            hash = decode(await run(["hash-object", "-w", "--stdin"], target)).trim();
          } else {
            const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
              const actual = await handle.stat();
              if (!actual.isFile()) throw new Error(`Unsupported workspace entry: ${path}`);
              mode = actual.mode & 0o111 ? "100755" : "100644";
              const stream = handle.createReadStream({ autoClose: false });
              stream.on("data", (chunk) => { bytes += Buffer.byteLength(chunk); });
              hash = decode(await run(["hash-object", "-w", "--stdin"], stream)).trim();
            } finally { await handle.close(); }
          }
          entries.push(Buffer.from(`${mode} ${hash}\t${path}\0`));
        }
        await run(["update-index", "-z", "--index-info"], Buffer.concat(entries));
        const tree = decode(await run(["write-tree"])).trim();
        // Keep every snapshot reachable without moving any user branch or HEAD.
        await run(["update-ref", `refs/sancho/snapshots/${id}`, tree]);
        const snapshot: WorkspaceSnapshot = { version: 1, id, workspace: state.workspace,
          sessionId: request.sessionId, runId: request.runId, callId: request.callId, tool: request.tool,
          createdAt: new Date().toISOString(), tree, files: entries.length, bytes };
        await atomicWrite(this.home, join(state.directory, "snapshots", `${id}.json`), JSON.stringify(snapshot) + "\n");
        return snapshot;
      } finally {
        await unlink(index).catch(error => { if (!missing(error)) throw error; });
        await unlink(index + ".lock").catch(error => { if (!missing(error)) throw error; });
      }
    });
  }

  /** Original Git is only queried for names/ignore rules, never used for object storage. */
  private async files(workspace: string, repository: string, index: string, signal?: AbortSignal): Promise<string[]> {
    const found = new Set<string>();
    const visit = async (directory: string) => {
      const managed = await isGitWorkspace(directory, signal);
      const list = (standalone: boolean) => git([...(standalone ? [`--git-dir=${repository}`, `--work-tree=${directory}`] : []),
        "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], directory, signal,
        undefined, standalone ? { GIT_INDEX_FILE: index } : {});
      let standalone = !managed;
      let raw = await list(standalone);
      // An uninitialized submodule resolves to its parent repo and lists itself
      // as './'. Enumerate the files actually present with our empty index.
      if (decode(raw).split("\0").some(name => name && resolve(directory, name) === directory)) { standalone = true; raw = await list(true); }
      const candidates: string[] = [];
      for (const name of new Set(decode(raw).split("\0").filter(Boolean))) {
        const absolute = resolve(directory, name), path = relative(workspace, absolute);
        if (absolute === directory) throw new Error("Git returned a recursive directory entry.");
        if (!inside(workspace, absolute) || !path || path.split(sep).includes(".git")) continue;
        // Retain the existing parent-link check before passing paths to Git.
        // This reads path metadata only, never candidate file/link contents.
        let parent;
        try { parent = await realpath(dirname(absolute)); } catch (error) { if (missing(error)) continue; throw error; }
        if (parent !== dirname(absolute)) throw new Error(`Workspace parent path changed or is a link: ${path}`);
        candidates.push(name);
      }
      // ls-files --exclude-standard omits ignored untracked paths, but includes
      // tracked ones. Ignore the source index when checking every candidate.
      const ignored = candidates.length ? new Set(decode(await git([
        ...(standalone ? [`--git-dir=${repository}`, `--work-tree=${directory}`] : []),
        "check-ignore", "--no-index", "-z", "--stdin",
      ], directory, signal, Buffer.from(candidates.map(name => `${name}\0`).join("")),
      standalone ? { GIT_INDEX_FILE: index } : {}, false, [0, 1])).split("\0").filter(Boolean)) : new Set<string>();
      for (const name of candidates) {
        if (ignored.has(name)) continue;
        const absolute = resolve(directory, name), path = relative(workspace, absolute);
        let info;
        try { info = await lstat(absolute); } catch (error) { if (missing(error)) continue; throw error; }
        if (info.isDirectory()) await visit(absolute); // nested repository/submodule content, not its .git
        else found.add(path.split(sep).join("/"));
      }
    };
    await visit(workspace);
    return [...found].sort();
  }

  async list(cwd: string): Promise<WorkspaceSnapshot[]> {
    const workspace = await realpath(cwd);
    return this.locked(workspace, async () => (await this.records(workspace)).filter(item => !item.cleanup));
  }

  /** Call under the project lock. Does not resolve the possibly offline workspace. */
  async cleanupPlan(workspace: string): Promise<BackupCleanupPlan | undefined> {
    try {
      const value = JSON.parse((await readRegular(this.home, join(this.directory(workspace), "cleanup-plan.json"))).toString()) as BackupCleanupPlan;
      if (value.version !== 1 || typeof value.pending !== "boolean" || !Number.isFinite(Date.parse(value.at)) || !["idle", "capacity", "manual"].includes(value.reason) || !Array.isArray(value.snapshots)
        || value.snapshots.some(item => !/^[a-f0-9-]+$/.test(item.id) || !/^[a-f0-9]{40,64}$/.test(item.tree))) throw new Error("Invalid cleanup plan; retained.");
      return value;
    } catch (e) { if (missing(e)) return; throw e; }
  }

  async records(workspace: string): Promise<WorkspaceSnapshot[]> {
    const directory = join(this.directory(workspace), "snapshots");
    const result: WorkspaceSnapshot[] = [];
    for (const name of await names(directory)) {
      // A crashed atomicWrite may leave a known temporary copy. It is not a
      // published snapshot; retain its bytes, but do not block an existing plan.
      if (/^\.storage-\d+-[a-f0-9-]{36}\.tmp$/.test(name)) continue;
      if (!/^[a-f0-9-]+\.json$/.test(name)) throw new Error("Unknown workspace backup metadata; retained.");
      const snapshot = JSON.parse((await readRegular(this.home, join(directory, name))).toString()) as WorkspaceSnapshot;
      if (snapshot.version !== 1 || snapshot.workspace !== workspace || snapshot.id + ".json" !== name || !/^[a-f0-9]{40,64}$/.test(snapshot.tree) || !Number.isFinite(Date.parse(snapshot.createdAt))) throw new Error("Invalid workspace backup record.");
      if (snapshot.cleanup && (!Number.isFinite(Date.parse(snapshot.cleanup.at)) || !["idle", "capacity", "manual"].includes(snapshot.cleanup.reason) || !["pending", "done"].includes(snapshot.cleanup.status))) throw new Error("Invalid backup cleanup record.");
      result.push(snapshot);
    }
    const plan = await this.cleanupPlan(workspace);
    if (plan?.pending) for (const target of plan.snapshots) {
      const item = result.find(item => item.id === target.id);
      if (!item || item.tree !== target.tree) throw new Error("Cleanup plan does not match backup metadata; retained.");
      item.cleanup ??= { at: plan.at, reason: plan.reason, status: "pending" };
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async inspect(cwd: string, id: string): Promise<{ snapshot: WorkspaceSnapshot; paths: string[] }> {
    assertId(id);
    const workspace = await realpath(cwd);
    return this.locked(workspace, async () => {
    const snapshot = (await this.records(workspace)).find(item => item.id === id);
    if (!snapshot) throw new Error("Workspace backup not found.");
    if (snapshot.cleanup) throw new Error(snapshot.cleanup.status === "done" ? "This backup was removed and cannot be read or restored." : "This backup is being removed and is temporarily unavailable.");
    const repository = join(this.directory(snapshot.workspace), "repository.git");
    const paths = decode(await git([`--git-dir=${repository}`, "ls-tree", "-r", "--name-only", "-z", snapshot.tree], snapshot.workspace,
      undefined, undefined, {}, true)).split("\0").filter(Boolean);
    return { snapshot, paths };
    });
  }
}
