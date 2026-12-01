import { join, resolve } from "node:path";
import { lstat, unlink } from "node:fs/promises";
import { atomicWrite, digest, readRegular, safePath } from "./files.js";

export const temporaryOwnerPath = (home: string, path: string) => join(home, "storage", "temporary-owners", digest(resolve(path)) + ".json");
/** Owner records must live outside the workload-writable scratch directory. */
export async function recordTemporaryOwner(home: string, path: string, kind: "sandbox" | "proxy", childPid: number | null): Promise<void> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await atomicWrite(home, temporaryOwnerPath(home, path), JSON.stringify({ version: 1, pid: process.pid, childPid, path: resolve(path), kind, device: stat.dev, inode: stat.ino, createdAt: new Date().toISOString() }));
  }
  catch { /* No ownership proof: maintenance retains the directory. Never kill/re-run a command for metadata I/O. */ }
}
export async function forgetTemporaryOwner(home: string, path: string): Promise<void> {
  try { const owner = temporaryOwnerPath(home, path); await safePath(home, owner); await unlink(owner); } catch { /* A retained owner record cannot authorize deletion while this process lives. */ }
}

export interface DragTemporaryFile { name: string; device: number; inode: number; size: number; hash: string }
export const DRAG_RETENTION_MS = 24 * 3_600_000;

/** Only the creating Main process can register a newly allocated drag directory. */
export async function recordDragTemporaryOwner(home: string, path: string, file: DragTemporaryFile, lastUsedAt: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await atomicWrite(home, temporaryOwnerPath(home, path), JSON.stringify({ version: 1, pid: process.pid, childPid: null,
      path: resolve(path), kind: "drag", device: stat.dev, inode: stat.ino, createdAt: lastUsedAt, lastUsedAt, file }));
  } catch { /* No proof means no cleanup, never a failed drag just for metadata. */ }
}

/** If a cached copy cannot renew its lease, use a fresh copy instead of letting
 * an older timestamp authorize early deletion of the newly used file. */
export async function touchDragTemporaryOwner(home: string, path: string, file: DragTemporaryFile, lastUsedAt: string): Promise<boolean> {
  try {
    const ownerPath = temporaryOwnerPath(home, path);
    const owner = JSON.parse((await readRegular(home, ownerPath)).toString());
    const stat = await lstat(path);
    if (owner.version !== 1 || owner.kind !== "drag" || owner.pid !== process.pid || owner.path !== resolve(path)
      || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== owner.device || stat.ino !== owner.inode
      || !Number.isFinite(Date.parse(owner.createdAt)) || !Number.isFinite(Date.parse(owner.lastUsedAt))
      || !owner.file || Object.entries(file).some(([key, value]) => owner.file[key] !== value)) return false;
    await atomicWrite(home, ownerPath, JSON.stringify({ ...owner, lastUsedAt }));
    return true;
  } catch { return false; }
}
