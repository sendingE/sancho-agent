import { lstat, realpath, unlink, rmdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, basename, resolve, dirname, relative } from "node:path";
import { tmpdir } from "node:os";
import { resolveSanchoHome } from "../auth/store.js";
import { safeDiagnostic } from "../security/log-redaction.js";
import { alive, atomicWrite, digest, fingerprintFile, missing, names, processGroupAlive, readRegular, safePath, sessionActive, validId, withFileLock } from "./files.js";
import { cleanJournal, strictJournal } from "./journal-cleanup.js";
import { storagePolicy, type StoragePolicy } from "./policy.js";
import type { OutputMetadata } from "./tool-output.js";
import { DRAG_RETENTION_MS, temporaryOwnerPath } from "./temporary-owner.js";

const DAY = 86_400_000;
export type CleanupKind = "logs" | "temporary" | "cache" | "tool_output" | "dependency_cache";
export interface CleanupItem { id: string; kind: CleanupKind; path: string; bytes: number; reclaimableBytes: number; fingerprint: string; eligible: boolean; reason: string; sessionId?: string; referenced?: boolean; }
export interface CleanupOptions { includeReferenced?: boolean; workspace?: string }
export interface CleanupPreview { createdAt: string; policy: StoragePolicy; items: CleanupItem[]; totalBytes: number; reclaimableBytes: number; warnings: string[]; }
export interface CleanupResult { removed: Array<{ path: string; bytes: number }>; skipped: Array<{ path: string; reason: string }>; failed: Array<{ path: string; reason: string }>; reclaimedBytes: number; }
interface InternalItem extends CleanupItem { replacement?: string; files?: Array<{ path: string; fingerprint: string; bytes: number }>; directories?: string[]; lock: string; root: string; }

export class StorageMaintenance {
  private timer: ReturnType<typeof setInterval> | undefined;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(readonly home = resolveSanchoHome(), private readonly options: { temporaryRoot?: string; now?: () => number } = {}) {}
  private now(): number { return this.options.now?.() ?? Date.now(); }
  async preview(options: CleanupOptions = {}): Promise<CleanupPreview> {
    const policy = await storagePolicy(this.home), scan = await this.scan(policy, options);
    const totalBytes = scan.items.reduce((sum, item) => sum + item.bytes, 0);
    if (totalBytes > policy.warningBytes) scan.warnings.push("Managed storage is above the warning threshold. Referenced history and active files are kept even when the storage target is exceeded.");
    return { createdAt: new Date(this.now()).toISOString(), policy, totalBytes, reclaimableBytes: scan.items.filter(i => i.eligible).reduce((n, i) => n + i.reclaimableBytes, 0),
      warnings: scan.warnings, items: scan.items.map(({ replacement: _replacement, files: _files, directories: _directories, lock: _lock, root: _root, ...item }) => item) };
  }
  async clean(preview: CleanupPreview, options: CleanupOptions = {}): Promise<CleanupResult> {
    if (!preview || !Array.isArray(preview.items)) throw new Error("Cleanup requires a preview.");
    return withFileLock(join(this.home, "storage", "maintenance"), async () => {
      const result: CleanupResult = { removed: [], skipped: [], failed: [], reclaimedBytes: 0 };
      for (const requested of preview.items.filter(item => item.eligible)) {
        const before = await this.scan(await storagePolicy(this.home), options);
        let item = before.items.find(candidate => candidate.id === requested.id);
        if (!item?.eligible || item.fingerprint !== requested.fingerprint) { result.skipped.push({ path: requested.path, reason: item?.reason ?? "A file, reference, or activity status changed after the preview." }); continue; }
        try {
          await withFileLock(item.lock, async () => {
            // Recompute under the same lock used by journal/output/cache producers.
            const current = await this.scan(await storagePolicy(this.home), options);
            item = current.items.find(candidate => candidate.id === requested.id);
            if (!item?.eligible || item.fingerprint !== requested.fingerprint) { result.skipped.push({ path: requested.path, reason: "The pre-cleanup check found changes or files in use." }); return; }
            if (item.replacement !== undefined) {
              await atomicWrite(this.home, item.path, item.replacement);
              result.removed.push({ path: item.path, bytes: item.reclaimableBytes }); result.reclaimedBytes += item.reclaimableBytes;
            } else {
              for (const file of item.files ?? []) {
                const data = await fingerprintFile(item.root, file.path);
                if (data.fingerprint !== file.fingerprint) throw new Error("File changed since preview; remaining files retained.");
                await unlink(file.path); result.removed.push({ path: file.path, bytes: data.bytes }); result.reclaimedBytes += data.bytes;
              }
              for (const dir of (item.directories ?? []).reverse()) { await safePath(item.root, dir); await rmdir(dir); }
              if (item.kind === "temporary" && item.directories?.length) {
                const owner = temporaryOwnerPath(this.home, item.path);
                const data = await readRegular(this.home, owner);
                await unlink(owner); result.removed.push({ path: owner, bytes: data.length }); result.reclaimedBytes += data.length;
              }
            }
          }, 100);
        } catch (e) { result.failed.push({ path: requested.path, reason: safeDiagnostic(e) }); }
      }
      for (const item of preview.items.filter(i => !i.eligible)) result.skipped.push({ path: item.path, reason: item.reason });
      return result;
    });
  }
  async start(notify: (message: string) => void = () => undefined): Promise<void> {
    const tick = () => { this.pending = this.pending.then(() => this.automatic()).then(result => {
      if (result && (result.reclaimedBytes || result.failed.length)) notify(`Storage maintenance reclaimed ${result.reclaimedBytes} bytes. Failed items: ${result.failed.length}. See Storage Management for details.`);
      return this.preview().then(preview => { if (preview.warnings.some(message => message.includes("warning threshold"))) notify("Managed storage is above the warning threshold. Open Storage Management. Referenced history is kept when reclaiming storage."); });
    }).catch(e => notify(`Storage maintenance did not finish: ${safeDiagnostic(e)}`)); return this.pending; };
    await tick();
    if (!this.timer) { this.timer = setInterval(() => void tick(), DAY); this.timer.unref(); }
  }
  async close(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = undefined; await this.pending; }
  async automatic(): Promise<CleanupResult | undefined> {
    return withFileLock(join(this.home, "storage", "schedule"), async () => {
      const policy = await storagePolicy(this.home); if (!policy.automatic) return;
      const path = join(this.home, "storage", "last-maintenance.json");
      try { const saved = JSON.parse((await readRegular(this.home, path)).toString()); if (typeof saved.at !== "number") throw new Error("Invalid maintenance clock."); if (this.now() - saved.at < DAY) return; }
      catch (e) { if (!missing(e)) throw e; }
      // A failed attempt also counts toward the daily interval, avoiding restart storms.
      await atomicWrite(this.home, path, JSON.stringify({ at: this.now(), status: "running" }));
      try {
        const preview = await this.preview(), result = await this.clean(preview);
        await atomicWrite(this.home, path, JSON.stringify({ at: this.now(), status: "completed", result, warnings: preview.warnings }));
        return result;
      } catch (e) { await atomicWrite(this.home, path, JSON.stringify({ at: this.now(), status: "failed", reason: safeDiagnostic(e) })); throw e; }
    }, 100);
  }

  private async scan(policy: StoragePolicy, options: CleanupOptions): Promise<{ items: InternalItem[]; warnings: string[] }> {
    const items: InternalItem[] = [], warnings: string[] = [], now = this.now();
    const journals = new Map<string, string>(); let referencesKnown = true;
    const activeWorkspaces = new Set<string>(), activeSessions = new Set<string>();
    const isReferenced = (id: string) => [...journals.values()].some(text => text.includes(id));
    const activeReference = (id: string) => [...activeSessions].some(sessionId => journals.get(sessionId)?.includes(id));
    const item = (kind: CleanupKind, path: string, data: Buffer, eligible: boolean, reason: string, extra: Partial<InternalItem> = {}) => {
      const entry: InternalItem = { id: digest(kind + path), kind, path, bytes: data.length, reclaimableBytes: data.length, fingerprint: digest(data), eligible, reason, lock: path, root: this.home, ...extra };
      items.push(entry); return entry;
    };
    const warn = (path: string, e: unknown) => warnings.push(`${path}: ${safeDiagnostic(e)}. Kept.`);
    const sessionDir = join(this.home, "sessions");
    try {
      await safePath(this.home, sessionDir);
      for (const name of await names(sessionDir)) {
        if (!name.endsWith(".jsonl")) continue;
        const sessionId = name.slice(0, -6), path = join(sessionDir, name);
        if (!validId(sessionId)) { referencesKnown = false; continue; }
        try {
          const data = await readRegular(this.home, path), text = data.toString(), records = strictJournal(text, sessionId);
          journals.set(sessionId, text);
          const active = await sessionActive(this.home, sessionId);
          if (active) activeSessions.add(sessionId);
          if (active) for (const record of records) if (typeof record.details.cwd === "string") activeWorkspaces.add(resolve(record.details.cwd));
          const cleaned = cleanJournal(text, sessionId, now - policy.logDays * DAY);
          item("logs", path, data, !active && cleaned.removed > 0, active ? "Active session" : cleaned.removed ? `${cleaned.removed} completed auxiliary audit entries can be removed. Chat and recovery records are kept.` : "No expired auxiliary audit entries can safely be removed.", {
            sessionId, replacement: cleaned.text, reclaimableBytes: data.length - Buffer.byteLength(cleaned.text), lock: path });
        } catch (e) { referencesKnown = false; warn(path, e); }
      }
    } catch (e) { referencesKnown = false; warn(sessionDir, e); }

    const outputRoot = join(this.home, "tool-results");
    try {
      await safePath(this.home, outputRoot);
      for (const sessionId of await names(outputRoot)) {
        if (!validId(sessionId)) continue;
        const dir = join(outputRoot, sessionId); await safePath(this.home, dir);
        for (const name of await names(dir)) {
          if (/^[a-f0-9-]{36}\.txt$/.test(name)) {
            const outputId = name.slice(0, -4), metadata = join(dir, outputId + ".json"), textPath = join(dir, name);
            try { await lstat(metadata); }
            catch (e) {
              if (!missing(e)) { warn(metadata, e); continue; }
              try {
                const data = await readRegular(this.home, textPath), referenced = isReferenced(outputId);
                const old = (await lstat(textPath)).mtimeMs < now - policy.orphanDays * DAY;
                const eligible = referencesKnown && !await sessionActive(this.home, sessionId) && !activeReference(outputId) && old && (!referenced || options.includeReferenced === true);
                item("tool_output", textPath, data, eligible, eligible ? "Expired full output with incomplete metadata. Cleanup follows the reference policy." : "Metadata is missing. Kept because the item has not expired, is still referenced, or belongs to an active session.", { sessionId, referenced, lock: join(sessionDir, sessionId + ".jsonl"), files: [{ path: textPath, fingerprint: digest(data), bytes: data.length }] });
              } catch (error) { warn(textPath, error); }
            }
            continue;
          }
          if (!name.endsWith(".json")) continue;
          const path = join(dir, name), id = name.slice(0, -5);
          try {
            const data = await readRegular(this.home, path), meta = JSON.parse(data.toString()) as OutputMetadata;
            if (!validId(id) || meta.version !== 1 || meta.id !== id || meta.sessionId !== sessionId || typeof meta.running !== "boolean" || !Number.isSafeInteger(meta.pid) || !Number.isFinite(Date.parse(meta.createdAt))) throw new Error("Unknown output metadata");
            const textPath = join(dir, id + ".txt"), text = await readRegular(this.home, textPath);
            const referenced = isReferenced(id);
            const active = await sessionActive(this.home, sessionId) || activeReference(id) || (meta.running && alive(meta.pid));
            const old = Date.parse(meta.createdAt) < now - policy.orphanDays * DAY;
            const eligible = referencesKnown && !active && old && (!referenced || options.includeReferenced === true);
            const reason = !referencesKnown ? "Session references are incomplete. Kept as a precaution." : active ? "Active session or background process" : !old ? "Not expired" : referenced && !options.includeReferenced ? "The session still references the full output, which was kept automatically." : referenced ? "Manual deletion keeps the conversation. The full output will no longer be readable." : "Expired and unreferenced by any session";
            item("tool_output", textPath, Buffer.concat([data, text]), eligible, reason, { sessionId, referenced, lock: join(sessionDir, `${sessionId}.jsonl`),
              files: [{ path: textPath, fingerprint: digest(text), bytes: text.length }, { path, fingerprint: digest(data), bytes: data.length }] });
          } catch (e) { warn(path, e); }
        }
      }
    } catch (e) { warn(outputRoot, e); }

    const catalogs = join(this.home, "model-catalogs");
    try {
      await safePath(this.home, catalogs);
      let current: { accountId?: string } = {};
      try { current = JSON.parse((await readRegular(this.home, join(catalogs, ".current.json"))).toString()); } catch (e) { if (!missing(e)) warn(catalogs, e); }
      // Saved login identity takes precedence over a late response from an older catalog.
      // Never return, log, rewrite or delete authentication material here.
      try {
        const auth = JSON.parse((await readRegular(this.home, join(this.home, "auth.json"))).toString());
        current = auth.version === 1 && auth.type === "chatgpt_subscription" && typeof auth.accountId === "string" && auth.accountId.trim()
          && typeof auth.accessToken === "string" && typeof auth.refreshToken === "string" && Number.isFinite(auth.expiresAt) ? { accountId: auth.accountId } : {};
      } catch (e) { if (!missing(e)) { current = {}; warn(join(this.home, "auth.json"), new Error("Account identity unavailable; model caches retained")); } }
      const entries: Array<{ path: string; data: Buffer; accountId: string; used: number; fetched: number; usePath: string; useData?: Buffer }> = [];
      for (const name of await names(catalogs)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = join(catalogs, name);
        try {
          const data = await readRegular(this.home, path), value = JSON.parse(data.toString());
          if (value.version !== 1 || value.provider !== "chatgpt_subscription" || typeof value.accountId !== "string" || !Number.isFinite(value.fetchedAt) || !Array.isArray(value.models)) throw new Error("Unknown catalog");
          const usePath = join(catalogs, `.use-${name}`); let used = NaN, useData: Buffer | undefined;
          try { useData = await readRegular(this.home, usePath); used = JSON.parse(useData.toString()).lastUsedAt; } catch (e) { if (!missing(e)) warn(usePath, e); }
          entries.push({ path, data, accountId: value.accountId, used, fetched: value.fetchedAt, usePath, ...(useData ? { useData } : {}) });
        } catch (e) { warn(path, e); }
      }
      const keep = entries.filter(e => e.accountId === current.accountId).sort((a, b) => b.fetched - a.fetched)[0]?.path;
      for (const entry of entries) {
        const eligible = typeof current.accountId === "string" && current.accountId.trim().length > 0 && entry.path !== keep && Number.isFinite(entry.used) && entry.used < now - policy.cacheDays * DAY;
        const data = Buffer.concat([entry.data, entry.useData ?? Buffer.alloc(0)]);
        item("cache", entry.path, data, eligible, entry.path === keep ? "Keep the latest model cache for this account." : eligible ? "Older model cache that has not been used recently" : "Still in use or missing usage or account metadata. Kept.", {
          lock: join(catalogs, "index"), files: [{ path: entry.path, fingerprint: digest(entry.data), bytes: entry.data.length }, ...(entry.useData ? [{ path: entry.usePath, fingerprint: digest(entry.useData), bytes: entry.useData.length }] : [])] });
      }
    } catch (e) { warn(catalogs, e); }

    // Only our exact atomic-write names within owned storage directories.
    const managedDirectories = [join(this.home, "storage"), sessionDir, catalogs];
    for (const id of await names(outputRoot)) if (validId(id)) managedDirectories.push(join(outputRoot, id));
    for (const id of await names(join(this.home, "storage", "leases"))) if (validId(id)) managedDirectories.push(join(this.home, "storage", "leases", id));
    for (const directory of managedDirectories) {
      try {
        await safePath(this.home, directory);
        for (const name of await names(directory)) {
          const atomic = /^\.storage-(\d+)-[a-f0-9-]{36}\.tmp$/.exec(name);
          const lease = directory.includes("/storage/leases/") ? /^(\d+)-[a-f0-9-]{36}\.json$/.exec(name) : null;
          const match = atomic ?? lease; if (!match) continue;
          const path = join(directory, name), data = await readRegular(this.home, path);
          const eligible = !alive(Number(match[1])) && (await lstat(path)).mtimeMs < now - policy.temporaryHours * 3_600_000;
          item("temporary", path, data, eligible, eligible ? "Expired write or lock file whose owning process has exited" : "The owner is still active or the entry has not expired.", { lock: join(this.home, "storage", "temporary"), files: [{ path, fingerprint: digest(data), bytes: data.length }] });
        }
      } catch (e) { warn(directory, e); }
    }

    const temp = await realpath(this.options.temporaryRoot ?? tmpdir());
    for (const [root, pattern] of [[temp, /^sancho-sandbox-[A-Za-z0-9]+$/], [join(this.home, "credentials"), /^proxy-[A-Za-z0-9]+$/]] as const) {
    await safePath(root, root);
    for (const name of await names(root)) {
      if (!pattern.test(name)) continue;
      const path = join(root, name);
      try {
        const ownerPath = temporaryOwnerPath(this.home, path), ownerData = await readRegular(this.home, ownerPath);
        const owner = JSON.parse(ownerData.toString());
        if (owner.version !== 1 || owner.path !== resolve(path) || !["sandbox", "proxy"].includes(owner.kind) || !Number.isInteger(owner.pid) || !Number.isFinite(Date.parse(owner.createdAt))) continue;
        const stat = await lstat(path);
        if (owner.device !== stat.dev || owner.inode !== stat.ino) continue;
        const tree = await treeFiles(root, path), old = stat.mtimeMs < now - policy.temporaryHours * 3_600_000;
        const eligible = old && !alive(owner.pid) && Number.isInteger(owner.childPid) && !alive(owner.childPid) && !processGroupAlive(owner.childPid) && await noOpenFiles(path);
        item("temporary", path, Buffer.concat([tree.signature, ownerData]), eligible, eligible ? "Expired temporary directory whose owning process has exited" : "The directory has not expired, or its owner is still active or cannot be verified.", { root, lock: join(this.home, "storage", "temporary"), files: tree.files, directories: tree.directories, bytes: tree.bytes + ownerData.length, reclaimableBytes: tree.bytes + ownerData.length });
      } catch (e) { if (!missing(e)) warn(path, e); }
    }
    }

    const ownerDirectory = join(this.home, "storage", "temporary-owners");
    try {
      await safePath(this.home, ownerDirectory);
      for (const name of await names(ownerDirectory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = join(ownerDirectory, name), data = await readRegular(this.home, path), owner = JSON.parse(data.toString());
        if (owner.version !== 1 || typeof owner.path !== "string" || path !== temporaryOwnerPath(this.home, owner.path)) continue;
        let absent = false; try { await lstat(owner.path); } catch (e) { absent = missing(e); }
        if (owner.kind === "drag") {
          if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.childPid !== null
            || !Number.isFinite(Date.parse(owner.createdAt)) || !Number.isFinite(Date.parse(owner.lastUsedAt))) continue;
          const ageEligible = now >= Date.parse(owner.lastUsedAt) + DRAG_RETENTION_MS;
          if (absent) {
            const eligible = ageEligible && !alive(owner.pid);
            item("temporary", path, data, eligible, eligible ? "The drag copy no longer exists and its ownership record has expired." : "The drag record has not expired or its creating process is still active.", { lock: join(this.home, "storage", "temporary"), files: [{ path, fingerprint: digest(data), bytes: data.length }] });
            continue;
          }
          // Only the single original drag file in its exact registered clip directory.
          // Never scan Context Tray originals or a Finder destination for deletion.
          const relativePath = relative(temp, owner.path).replaceAll("\\", "/");
          if (!/^sancho-drag-[A-Za-z0-9]+\/clip-[A-Za-z0-9]+$/.test(relativePath)) continue;
          await safePath(temp, owner.path);
          const stat = await lstat(owner.path), file = owner.file;
          if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== owner.device || stat.ino !== owner.inode
            || !file || typeof file.name !== "string" || !file.name || file.name === "." || file.name === ".."
            || /[\\/]/.test(file.name) || !/^[a-f0-9]{64}$/.test(file.hash)) continue;
          const tree = await treeFiles(temp, owner.path), target = join(owner.path, file.name), info = await lstat(target);
          if (tree.directories.length !== 1 || tree.files.length !== 1 || tree.files[0]!.path !== target
            || !info.isFile() || info.dev !== file.device || info.ino !== file.inode || info.size !== file.size
            || tree.files[0]!.fingerprint !== file.hash) continue;
          const eligible = ageEligible && !alive(owner.pid);
          item("temporary", owner.path, Buffer.concat([tree.signature, data]), eligible,
            eligible ? "The last drag was at least 24 hours ago and its creating process has exited." : "The last drag was under 24 hours ago or its creating process is still active.", {
              root: temp, lock: join(this.home, "storage", "temporary"), files: tree.files, directories: tree.directories,
              bytes: tree.bytes + data.length, reclaimableBytes: tree.bytes + data.length,
            });
          continue;
        }
        if (!absent) continue;
        const eligible = !alive(owner.pid) && Date.parse(owner.createdAt) < now - policy.temporaryHours * 3_600_000;
        item("temporary", path, data, eligible, eligible ? "Expired ownership record for a directory that no longer exists" : "The owning process is still active or the record has not expired.", { lock: join(this.home, "storage", "temporary"), files: [{ path, fingerprint: digest(data), bytes: data.length }] });
      }
    } catch (e) { warn(ownerDirectory, e); }

    if (options.workspace) {
      try {
        const workspace = await realpath(options.workspace), path = join(workspace, "node_modules", ".cache", "sancho");
        if (workspace === "/" || workspace === resolve(this.home) || relative(workspace, this.home).startsWith("..") === false) throw new Error("Choose a project directory outside Sancho storage.");
        const tree = await treeFiles(workspace, path), active = [...activeWorkspaces].some(cwd => cwd === workspace || (!relative(workspace, cwd).startsWith("..") && !relative(workspace, cwd).startsWith("/")));
        item("dependency_cache", path, tree.signature, referencesKnown && !active, active ? "A Sancho instance still owns this project. Quit that instance before cleanup." : "Manual cleanup only. Stop this project's npm and pnpm tasks first. Cleanup removes the Sancho cache while keeping installed dependencies.", { root: workspace, lock: join(this.home, "storage", "dependency-cache"), files: tree.files, directories: tree.directories, bytes: tree.bytes, reclaimableBytes: tree.bytes });
      } catch (e) { if (!missing(e)) warn(options.workspace, e); }
    }
    return { items, warnings };
  }
}

/** A second, read-only OS occupancy snapshot; unavailable/ambiguous => keep. */
function noOpenFiles(path: string): Promise<boolean> {
  const binary = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
  return new Promise(resolveEmpty => {
    execFile(binary, ["-t", "+D", path], { timeout: 2000, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } }, (error, stdout, stderr) => {
      // lsof uses 1 for no matches; warnings or any returned PID remain occupied/unknown.
      resolveEmpty(Boolean(error && "code" in error && error.code === 1 && !stdout.trim() && !stderr.trim()));
    });
  });
}

async function treeFiles(root: string, path: string): Promise<{ files: NonNullable<InternalItem["files"]>; directories: string[]; bytes: number; signature: Buffer }> {
  const files: NonNullable<InternalItem["files"]> = [], directories: string[] = [];
  const walk = async (current: string): Promise<void> => {
    await safePath(root, current);
    const stat = await lstat(current);
    if (stat.isDirectory()) { directories.push(current); for (const name of (await names(current)).sort()) await walk(join(current, name)); }
    else { files.push({ path: current, ...await fingerprintFile(root, current) }); }
  };
  await walk(path);
  return { files, directories, bytes: files.reduce((n, f) => n + f.bytes, 0), signature: Buffer.from(JSON.stringify({ files, directories })) };
}
