import { constants } from "node:fs";
import { mkdir, lstat, open, readFile, realpath, rename, rmdir, unlink, readdir } from "node:fs/promises";
import { dirname, join, resolve, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const validId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
export function assertId(id: string): void { if (!validId(id)) throw new Error("Invalid storage identifier."); }
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}
export function processGroupAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}
export function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === "ENOENT"; }

/** Trust the explicitly selected root, never links underneath it. No recursive deletion here. */
export async function safePath(root: string, path: string): Promise<string> {
  const suffix = relative(resolve(root), resolve(path));
  if (suffix === ".." || suffix.startsWith(`..${sep}`) || suffix.startsWith(sep)) throw new Error("Storage path escapes its root.");
  let cursor = resolve(root);
  for (const part of ["", ...suffix.split(sep).filter(Boolean)]) {
    if (part) cursor = join(cursor, part);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) throw new Error("Storage links are not followed.");
    } catch (e) { if (!missing(e)) throw e; }
  }
  return resolve(path);
}
export async function ensureDirectory(root: string, path = root): Promise<void> {
  await safePath(root, path);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await safePath(root, path);
}
export async function readRegular(root: string, path: string): Promise<Buffer> {
  await safePath(root, path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular, non-hardlinked storage file.");
    return await handle.readFile();
  } finally { await handle.close(); }
}
export async function fingerprintFile(root: string, path: string): Promise<{ fingerprint: string; bytes: number }> {
  await safePath(root, path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular, non-hardlinked storage file.");
    const hash = createHash("sha256"); let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk); bytes += chunk.length; }
    return { fingerprint: hash.digest("hex"), bytes };
  } finally { await handle.close(); }
}
export async function atomicWrite(root: string, path: string, data: string | Buffer): Promise<void> {
  await ensureDirectory(root, dirname(path));
  await safePath(root, path);
  const temporary = join(dirname(path), `.storage-${process.pid}-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(data); await handle.sync(); await handle.close();
    if (!(await readRegular(root, temporary)).equals(Buffer.from(data))) throw new Error("Storage write verification failed.");
    await safePath(root, path); await rename(temporary, path);
  } finally { await handle.close().catch(() => undefined); await unlink(temporary).catch(e => { if (!missing(e)) throw e; }); }
}

/** Cooperative cross-process lock. Unknown/corrupt owners are never guessed stale. */
export async function withFileLock<T>(path: string, operation: () => Promise<T>, waitMs = 5000): Promise<T> {
  const parent = dirname(path), directory = join(parent, ".sancho-locks");
  await ensureDirectory(parent, directory);
  const lock = join(directory, digest(resolve(path)) + ".lock"), owner = join(lock, "owner.json");
  const started = Date.now();
  for (;;) {
    let created = false;
    try {
      await mkdir(lock, { mode: 0o700 });
      created = true;
      const file = await open(owner, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ pid: process.pid })); } finally { await file.close(); }
      break;
    } catch (e) {
      if (created) { await unlink(owner).catch(() => undefined); await rmdir(lock).catch(() => undefined); throw e; }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Recovery is serialized inside the old directory. Never recursively rm a lock.
      const recovery = join(lock, "recovering");
      let claimed = false;
      try {
        await safePath(directory, lock);
        const value = JSON.parse((await readRegular(directory, owner)).toString()) as { pid: number };
        if (!alive(value.pid)) {
          await mkdir(recovery); claimed = true;
          const current = JSON.parse((await readRegular(directory, owner)).toString()) as { pid: number };
          if (!alive(current.pid)) await unlink(owner);
        }
      } catch { /* Busy, incomplete owner, or another recovery: retain. */ }
      finally { if (claimed) { await rmdir(recovery).catch(() => undefined); await rmdir(lock).catch(() => undefined); } }
      if (Date.now() - started >= waitMs) throw new Error("Storage is busy or its lock owner is unknown; no cleanup was performed.");
      await delay(20);
    }
  }
  try { return await operation(); }
  finally { await unlink(owner); await rmdir(lock); }
}

export async function names(path: string): Promise<string[]> {
  try { return await readdir(path); } catch (e) { if (missing(e)) return []; throw e; }
}
export async function sessionActive(home: string, sessionId: string): Promise<boolean> {
  assertId(sessionId);
  const dir = join(home, "storage", "leases", sessionId);
  try {
    await safePath(home, dir);
    for (const name of await names(dir)) {
      const owner = JSON.parse((await readRegular(home, join(dir, name))).toString()) as { pid: number };
      if (alive(owner.pid)) return true;
    }
    return false;
  } catch { return true; }
}
export async function leaseSession(home: string, sessionId: string, journal = join(home, "sessions", `${sessionId}.jsonl`), identity?: { id: string; workspace?: string }): Promise<() => Promise<void>> {
  assertId(sessionId);
  let path = "";
  await withFileLock(join(home, "storage", "maintenance"), () => withFileLock(journal, async () => {
    if (identity) assertId(identity.id);
    path = join(home, "storage", "leases", sessionId, `${identity?.id ?? `${process.pid}-${randomUUID()}`}.json`);
    await atomicWrite(home, path, JSON.stringify({ pid: process.pid, ...(identity?.workspace ? { workspace: identity.workspace } : {}) }));
  }));
  return async () => { await unlink(path).catch(e => { if (!missing(e)) throw e; }); };
}

/** Same lease record and maintenance lock as file journals, without a journal path. */
export async function leaseWorkspace(home: string, id: string, workspace: string): Promise<() => Promise<void>> {
  assertId(id);
  // A unique storage scope, never a journal or a session ID. Older cleanup
  // readers also honor the embedded workspace on the standard lease record.
  const directory = join(home, "storage", "leases", `workspace-${id}`);
  const path = join(directory, `${id}.json`);
  await safePath(home, path);
  await withFileLock(join(home, "storage", "maintenance"), () =>
    atomicWrite(home, path, JSON.stringify({ pid: process.pid, workspace })));
  return async () => {
    await safePath(home, path);
    await unlink(path).catch(e => { if (!missing(e)) throw e; });
    await rmdir(directory).catch(e => { if (!missing(e) && (e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e; });
  };
}

export async function canonicalRoot(path: string): Promise<string> { await mkdir(path, { recursive: true, mode: 0o700 }); return realpath(path); }
