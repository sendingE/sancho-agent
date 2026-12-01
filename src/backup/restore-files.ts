import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from "node:fs";
import { dirname, posix } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, missing } from "../storage/files.js";

export const MAX_RESTORE_FILES = 32;
export const MAX_RESTORE_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_RESTORE_TOTAL_BYTES = 16 * 1024 * 1024;

export type FileImage = { bytes: Buffer; mode: number };
export type FileState = { hash: string; mode: number; stamp: string } | null;
export type Observation = { parent: string; state: FileState; image: FileImage | null };

function identity(info: BigIntStats): string { return `${info.dev}:${info.ino}`; }
function stamp(info: BigIntStats): string { return `${identity(info)}:${info.mtimeNs}:${info.ctimeNs}`; }

export function restoreRoot(workspace: string): string {
  const info = lstatSync(workspace, { bigint: true });
  if (!info.isDirectory() || realpathSync(workspace) !== workspace) throw new Error("The restore workspace is not a canonical directory.");
  return identity(info);
}

export function selectedPaths(paths: string[]): string[] {
  if (!paths.length || paths.length > MAX_RESTORE_FILES) throw new Error(`Select 1–${MAX_RESTORE_FILES} file paths.`);
  const result = new Set<string>();
  const foldedPaths = new Set<string>();
  for (const path of paths) {
    if (typeof path !== "string" || Buffer.byteLength(path) > 1024 || /[\\\x00-\x1f\x7f]/u.test(path) ||
        path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error("Select literal relative file paths without traversal or Git metadata.");
    }
    // Different spellings may refer to one file on a case-insensitive or Unicode-normalizing volume.
    const key = path.normalize("NFC").toLowerCase();
    if (foldedPaths.has(key)) throw new Error("The restore selection contains duplicate or aliased paths.");
    foldedPaths.add(key);
    result.add(path);
  }
  return [...result].sort();
}

// Only the standalone CLI calls this synchronous helper; no promise is awaited
// while cwd is pinned. Relative file mutations remain in the verified directory
// even if another process swaps a pathname after the check.
function inParent<T>(workspace: string, root: string, path: string, expectedParent: string | undefined,
  action: (leaf: string, parent: string) => T): T {
  const home = process.cwd();
  const parent = posix.join(workspace, posix.dirname(path));
  const leaf = posix.basename(path);
  if (restoreRoot(workspace) !== root || realpathSync(parent) !== parent) throw new Error("The workspace or a parent directory changed. Preview again.");
  const info = lstatSync(parent, { bigint: true });
  const parentId = identity(info);
  if (!info.isDirectory() || !root.startsWith(`${info.dev}:`) || (expectedParent && parentId !== expectedParent)) {
    throw new Error("The selected parent is outside the workspace volume or changed. Preview again.");
  }
  process.chdir(parent);
  try {
    if (process.cwd() !== parent || identity(lstatSync(".", { bigint: true })) !== parentId ||
      restoreRoot(workspace) !== root || realpathSync(parent) !== parent) {
      throw new Error("The selected parent moved or changed. Preview again.");
    }
    return action(leaf, parentId);
  } finally { process.chdir(home); }
}

function readFile(leaf: string): { state: FileState; image: FileImage | null } {
  let fd: number;
  try { fd = openSync(leaf, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return { state: null, image: null }; throw error; }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n) !== 0n) {
      throw new Error("Restore only supports single-link regular files with ordinary permission bits.");
    }
    if (info.size > BigInt(MAX_RESTORE_FILE_BYTES)) throw new Error("A selected file exceeds the restore file-size limit.");
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const received = readSync(fd, bytes, used, bytes.length - used, null);
      if (!received) break;
      used += received;
    }
    const after = fstatSync(fd, { bigint: true });
    if (used !== Number(info.size) || stamp(info) !== stamp(after) || stamp(after) !== stamp(lstatSync(leaf, { bigint: true }))) {
      throw new Error("The selected file changed while it was read. Preview again.");
    }
    const mode = Number(info.mode & 0o777n), data = bytes.subarray(0, used);
    return { state: { hash: digest(data), mode, stamp: stamp(after) }, image: { bytes: data, mode } };
  } finally { closeSync(fd); }
}

export function observeFile(workspace: string, root: string, path: string): Observation {
  return inParent(workspace, root, path, undefined, (leaf, parent) => ({ parent, ...readFile(leaf) }));
}

export function sameState(a: FileState, b: FileState): boolean {
  return a === b || (a !== null && b !== null && a.hash === b.hash && a.mode === b.mode && a.stamp === b.stamp);
}

export function matchesImage(state: FileState, image: FileImage | null): boolean {
  return state === image || (state !== null && image !== null && state.hash === digest(image.bytes) && state.mode === image.mode);
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function replaceFile(workspace: string, root: string, path: string, parent: string, expected: FileState, next: FileImage | null,
  didWrite: (state: FileState) => void): void {
  inParent(workspace, root, path, parent, leaf => {
    if (!sameState(readFile(leaf).state, expected)) throw new Error("The file changed after preview. Preview again.");
    if (!next) {
      if (expected) {
        unlinkSync(leaf); didWrite(null);
        if (readFile(leaf).state) throw new Error("The file reappeared before its removal could be verified.");
        syncDirectory(".");
      }
      return;
    }
    const temporary = `.sancho-restore-${randomUUID()}.tmp`;
    const fd = openSync(temporary, "wx", 0o600);
    try {
      let inserted: string;
      try { writeFileSync(fd, next.bytes); fchmodSync(fd, next.mode); fsyncSync(fd); inserted = identity(fstatSync(fd, { bigint: true })); }
      finally { closeSync(fd); }
      if (!sameState(readFile(leaf).state, expected)) throw new Error("The file changed after preview. Preview again.");
      if (expected) renameSync(temporary, leaf);
      else { linkSync(temporary, leaf); unlinkSync(temporary); }
      // Bind the receipt to the inode we just published, not whatever now
      // happens to occupy the pathname. A concurrent edit must block rollback.
      const after = readFile(leaf);
      if (!after.state?.stamp.startsWith(`${inserted}:`) || !matchesImage(after.state, next)) throw new Error("The restored file changed before it could be verified.");
      didWrite(after.state);
      syncDirectory(".");
    } finally { try { unlinkSync(temporary); } catch (error) { if (!missing(error)) throw error; } }
  });
}
