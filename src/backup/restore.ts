import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WorkspaceBackupStore, backupGit } from "./store.js";
import { alive, atomicWrite, digest, missing, names, readRegular, safePath, withFileLock } from "../storage/files.js";
import { safeDiagnostic } from "../security/log-redaction.js";
import {
  MAX_RESTORE_FILE_BYTES, MAX_RESTORE_TOTAL_BYTES, matchesImage, observeFile, replaceFile,
  restoreRoot, sameState, selectedPaths, syncDirectory, type FileImage, type FileState, type Observation,
} from "./restore-files.js";

const PREVIEW_TTL = 10 * 60_000;
const MAX_PREVIEWS = 32;
const MAX_RECEIPTS = 32;
const MAX_INSPECT_TEXT_BYTES = 64 * 1024;
const MAX_RESTORE_METADATA_BYTES = 256 * 1024;
const MAX_RECEIPT_BYTES = Math.ceil(MAX_RESTORE_TOTAL_BYTES / 3) * 4 + MAX_RESTORE_METADATA_BYTES;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TREE = /^[a-f0-9]{40,64}$/;
const relativeWithin = (root: string, target: string) => {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
};
const sourceContains = (a: string, b: string) => relativeWithin(a, b) || relativeWithin(b, a);
const text = (value: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(value);

async function readBounded(home: string, path: string, limit: number): Promise<string> {
  const file = await open(await safePath(home, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error("Invalid or oversized restore metadata.");
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== info.size) throw new Error("Restore metadata changed while being read.");
    return text(bytes.subarray(0, used));
  } finally { await file.close(); }
}

type Source = { kind: "snapshot" | "receipt"; id: string };
type ImageRecord = { data: string; mode: number } | null;
type PlanFile = { path: string; parent: string; current: FileState; target: { hash: string; mode: number } | null };
type Plan = { version: 1; workspace: string; root: string; source: Source; token: string; expiresAt: number; files: PlanFile[] };
type ReceiptFile = PlanFile & { before: ImageRecord; phase: "not_started" | "attempting" | "applied" | "reverted" | "unconfirmed"; after?: FileState };
type Receipt = { version: 1; id: string; workspace: string; root: string; source: Source; phase: "in_progress" | "applied" | "rolled_back" | "rollback_incomplete"; files: ReceiptFile[] };
type BuiltPlan = { files: PlanFile[]; observed: Observation[]; targets: (FileImage | null)[] };
const toStored = (image: FileImage | null): ImageRecord => image === null ? null : { data: image.bytes.toString("base64"), mode: image.mode };
function fromStored(image: ImageRecord): FileImage | null {
  if (image === null) return null;
  if (typeof image.data !== "string" || image.data.length > Math.ceil(MAX_RESTORE_FILE_BYTES / 3) * 4 ||
    !Number.isInteger(image.mode) || image.mode < 0 || image.mode > 0o777) throw new Error("Invalid restore recovery data.");
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.length > MAX_RESTORE_FILE_BYTES || bytes.toString("base64") !== image.data) throw new Error("Invalid restore recovery bytes.");
  return { bytes, mode: image.mode };
}
function id(value: string): string {
  if (!UUID.test(value)) throw new Error("Invalid workspace restore identifier.");
  return value;
}
function previewDisposition(file: PlanFile) {
  if (file.current?.hash === file.target?.hash && file.current?.mode === file.target?.mode) return "unchanged";
  if (!file.current) return "restore_missing_file";
  return file.target ? "possible_manual_edit" : "remove_created_file";
}

/** Standalone human CLI. Never available as a model tool. */
export class WorkspaceRestore {
  constructor(private readonly store: WorkspaceBackupStore) {}
  private directory(workspace: string) { return join(this.store.home, "workspace-restore", digest(workspace)); }
  private planPath(workspace: string, token: string) { return join(this.directory(workspace), "previews", id(token) + ".json"); }
  private receiptPath(workspace: string, receipt: string) { return join(this.directory(workspace), "receipts", id(receipt) + ".json"); }
  private async persist(path: string, value: Plan | Receipt) {
    await atomicWrite(this.store.home, path, JSON.stringify(value) + "\n");
    // Before-images and the directory entry must be flushed before we touch a workspace file.
    const home = resolve(this.store.home);
    for (let cursor = dirname(resolve(path)); relativeWithin(home, cursor); cursor = dirname(cursor)) {
      syncDirectory(cursor);
      if (cursor === home) break;
    }
  }
  private async workspace(cwd: string) {
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Workspace restore currently supports macOS and Linux.");
    const workspace = await realpath(cwd), home = await realpath(this.store.home).catch(() => resolve(this.store.home));
    if (sourceContains(workspace, home)) throw new Error("Workspace restore requires a separate workspace and Sancho data directory.");
    if (workspace.split(sep).some(part => part.toLowerCase() === ".git")) throw new Error("Git metadata cannot be a restore workspace.");
    await this.assertNotGitMetadata(workspace);
    return workspace;
  }

  private async assertNotGitMetadata(directory: string) {
    try {
      const [inside, gitDir, commonDir, ...extra] = text(await backupGit([
        "rev-parse", "--is-inside-git-dir", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir",
      ], directory, undefined, undefined, {}, true, [0], 32 * 1024)).replace(/\n$/, "").split("\n");
      if (inside !== "false" || !gitDir || !commonDir || extra.length || !isAbsolute(gitDir) || !isAbsolute(commonDir) ||
        [gitDir, commonDir].some(path => relativeWithin(path, directory))) {
        throw new Error("Git metadata cannot be used as a restore destination.");
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("fatal: not a git repository")) throw error;
    }
  }

  private async snapshotTargets(workspace: string, snapshotId: string, paths: string[], observed: Observation[]) {
    const snap = (await this.store.records(workspace)).find(item => item.id === id(snapshotId));
    if (!snap || snap.cleanup) throw new Error("The workspace backup is missing or was selected for cleanup.");
    const repo = join(this.store.directory(workspace), "repository.git");
    await safePath(this.store.home, repo);
    await readRegular(this.store.home, join(repo, "HEAD"));
    const objectInfo = await safePath(this.store.home, join(repo, "objects", "info"));
    for (const name of ["alternates", "http-alternates"]) {
      try { await lstat(join(objectInfo, name)); }
      catch (error) { if (missing(error)) continue; throw error; }
      throw new Error("The workspace backup uses an unexpected alternate object store.");
    }
    const run = (args: string[], limit = 64 * 1024) => backupGit([
      `--git-dir=${repo}`, "--no-replace-objects", ...args,
    ], this.store.directory(workspace), undefined, undefined, {}, true, [0], limit);
    const ref = text(await run(["rev-parse", "--verify", `refs/sancho/snapshots/${snap.id}`])).trim();
    if (ref !== snap.tree || !TREE.test(ref)) throw new Error("The selected backup reference does not match its recorded snapshot.");
    const entries = new Map<string, { oid: string; executable: boolean }>();
    for (const line of text(await run(["ls-tree", "--full-tree", "-z", ref, "--", ...paths.map(path => `:(literal)${path}`)])).split("\0")) {
      if (!line) continue;
      const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t([\s\S]+)$/u.exec(line);
      if (!match || !paths.includes(match[3]!)) throw new Error("The selection contains a directory, link, or unsupported snapshot entry.");
      entries.set(match[3]!, { oid: match[2]!, executable: match[1] === "100755" });
    }
    if (entries.size !== paths.length) throw new Error("Every selected file must be a regular file recorded in the backup.");
    const result: FileImage[] = [];
    let targetBytes = 0;
    for (const [index, path] of paths.entries()) {
      const entry = entries.get(path)!;
      const bytes = await run(["cat-file", "blob", entry.oid], Math.min(MAX_RESTORE_FILE_BYTES, MAX_RESTORE_TOTAL_BYTES - targetBytes));
      targetBytes += bytes.length;
      const currentMode = observed[index]!.state?.mode ?? 0o600;
      // A Git tree records executability, not the original POSIX permissions.
      // Preserve current access bits; never restore setuid, ownership or xattrs.
      result.push({ bytes, mode: (currentMode & 0o666) | (entry.executable ? (currentMode & 0o111) || 0o100 : 0) });
    }
    return result;
  }

  private async receipt(workspace: string, receiptId: string): Promise<Receipt> {
    const value = JSON.parse(await readBounded(this.store.home, this.receiptPath(workspace, receiptId), MAX_RECEIPT_BYTES)) as Receipt;
    if (value.version !== 1 || value.id !== receiptId || value.workspace !== workspace ||
      !["in_progress", "applied", "rolled_back", "rollback_incomplete"].includes(value.phase) ||
      !Array.isArray(value.files) || selectedPaths(value.files.map(file => file.path)).length !== value.files.length) {
      throw new Error("Invalid workspace restore receipt.");
    }
    return value;
  }

  private async build(workspace: string, root: string, source: Source, paths: string[]): Promise<BuiltPlan> {
    for (const parent of new Set(paths.map(path => dirname(join(workspace, path))))) {
      if (parent === workspace) continue;
      if (await realpath(parent) !== parent) throw new Error("The workspace or a parent directory changed. Preview again.");
      await this.assertNotGitMetadata(parent);
    }
    const observed: Observation[] = [];
    let currentBytes = 0;
    for (const path of paths) {
      const file = observeFile(workspace, root, path);
      currentBytes += file.image?.bytes.length ?? 0;
      if (currentBytes > MAX_RESTORE_TOTAL_BYTES) throw new Error("The current selected files exceed the restore size limit.");
      observed.push(file);
    }
    let targets: (FileImage | null)[];
    if (source.kind === "snapshot") targets = await this.snapshotTargets(workspace, source.id, paths, observed);
    else {
      const receipt = await this.receipt(workspace, source.id);
      if (receipt.root !== root) throw new Error("The receipt belongs to a different workspace directory identity.");
      targets = paths.map((path, index) => {
        const file = receipt.files.find(entry => entry.path === path);
        if (!file || file.phase === "not_started") throw new Error("The recovery receipt does not cover one of the selected files.");
        const before = fromStored(file.before);
        if (!matchesImage(file.current, before)) throw new Error("The recovery receipt bytes or mode do not match its saved file state.");
        // Explicit recovery is available even when the previous process was
        // interrupted, but absence is not in itself authority to delete a file.
        if (file.before === null) {
          if (!file.after || (file.phase !== "applied" && file.phase !== "unconfirmed")) {
            throw new Error("This receipt lacks verified creation evidence. Review the file manually; it will not be removed.");
          }
          const current = observed[index]!.state;
          if (current && !sameState(current, file.after)) {
            throw new Error("The current file no longer matches what the restore created. Review the file manually; it will not be removed.");
          }
        }
        // Restoring saved bytes uses a fresh preview, not inferred ownership of edits.
        return before;
      });
    }
    const files = paths.map((path, index): PlanFile => {
      const before = observed[index]!, target = targets[index] ?? null;
      return { path, parent: before.parent, current: before.state, target: target && { hash: digest(target.bytes), mode: target.mode } };
    });
    return { files, observed, targets };
  }

  async preview(cwd: string, source: Source, selection: string[]) {
    const workspace = await this.workspace(cwd), paths = selectedPaths(selection), root = restoreRoot(workspace);
    return this.store.locked(workspace, async () => {
      const { files } = await this.build(workspace, root, source, paths);
      const token = randomUUID(), expiresAt = Date.now() + PREVIEW_TTL;
      const dir = dirname(this.planPath(workspace, token));
      await safePath(this.store.home, dir);
      let retained = 0;
      for (const name of await names(dir)) {
        if (!name.endsWith(".json") || !UUID.test(name.slice(0, -5))) continue;
        const path = join(dir, name);
        const prior = JSON.parse(await readBounded(this.store.home, path, MAX_RESTORE_METADATA_BYTES)) as Plan;
        if (prior.version === 1 && prior.workspace === workspace && prior.token + ".json" === name && prior.expiresAt < Date.now()) await unlink(path);
        else retained++;
      }
      if (retained >= MAX_PREVIEWS) throw new Error("Too many pending restore previews. Wait for an earlier preview to expire.");
      await this.persist(this.planPath(workspace, token), { version: 1, workspace, root, source, token, expiresAt, files });
      return { workspace, source, token, expiresAt: new Date(expiresAt).toISOString(), files: files.map(file => ({
        path: file.path, disposition: previewDisposition(file), current: file.current?.hash ?? null, target: file.target?.hash ?? null,
      })) };
    });
  }

  async status(cwd: string, receiptId: string) {
    const workspace = await this.workspace(cwd);
    return this.store.locked(workspace, async () => this.publicReceipt(await this.receipt(workspace, receiptId)));
  }

  async list(cwd: string) {
    const workspace = await this.workspace(cwd);
    return this.store.locked(workspace, async () => {
      const directory = join(this.directory(workspace), "receipts");
      await safePath(this.store.home, directory);
      const ids = (await names(directory)).map(name => name.endsWith(".json") ? name.slice(0, -5) : "").filter(id => UUID.test(id));
      if (ids.length > MAX_RECEIPTS) throw new Error("The restore recovery receipt limit was exceeded.");
      const receipts = [];
      for (const id of ids) receipts.push(this.publicReceipt(await this.receipt(workspace, id)));
      return receipts;
    });
  }

  private async loadPlan(workspace: string, root: string, token: string): Promise<Plan> {
    const plan = JSON.parse(await readBounded(this.store.home, this.planPath(workspace, token), MAX_RESTORE_METADATA_BYTES)) as Plan;
    if (plan.version !== 1 || plan.token !== token || plan.workspace !== workspace || plan.root !== root ||
      !Number.isFinite(plan.expiresAt) || plan.expiresAt <= Date.now()) {
      throw new Error("The restore preview expired or changed workspace.");
    }
    return plan;
  }

  async inspect(cwd: string, token: string, path: string) {
    const workspace = await this.workspace(cwd), root = restoreRoot(workspace), paths = selectedPaths([path]);
    return this.store.locked(workspace, async () => {
      const plan = await this.loadPlan(workspace, root, token), selected = plan.files.find(file => file.path === path);
      if (!selected) throw new Error("This file was not selected in the restore preview.");
      const { files, observed, targets } = await this.build(workspace, root, plan.source, paths);
      if (JSON.stringify(files[0]) !== JSON.stringify(selected)) throw new Error("A selected file or backup changed since preview. Preview again.");
      const view = (image: FileImage | null) => {
        if (!image) return null;
        const { bytes, mode } = image;
        if (bytes.length <= MAX_INSPECT_TEXT_BYTES && !bytes.includes(0)) {
          try { return { bytes: bytes.length, mode, text: text(bytes) }; } catch { /* Refuse lossy binary display. */ }
        }
        return { bytes: bytes.length, mode, textUnavailable: true };
      };
      return { path, current: view(observed[0]!.image), target: view(targets[0] ?? null) };
    });
  }

  private publicReceipt(receipt: Receipt, failure?: unknown) {
    return {
      id: receipt.id, phase: receipt.phase, source: receipt.source,
      files: receipt.files.map(({ path, phase }) => ({ path, phase })),
      ...(failure === undefined ? {} : { error: safeDiagnostic(failure) }),
    };
  }

  /** Existing persistent sessions use this same maintenance lock to acquire a lease. */
  private async assertWorkspaceIdle(workspace: string) {
    const root = join(this.store.home, "storage", "leases");
    await safePath(this.store.home, root);
    for (const session of await names(root)) {
      const dir = join(root, session);
      await safePath(this.store.home, dir);
      for (const name of await names(dir)) {
        const owner = JSON.parse((await readRegular(this.store.home, join(dir, name))).toString()) as { pid: number; workspace?: string };
        if (!alive(owner.pid)) continue;
        const path = owner.workspace;
        if (!Number.isSafeInteger(owner.pid) || typeof path !== "string" || !isAbsolute(path) ||
          sourceContains(workspace, await realpath(path).catch(() => resolve(path)))) {
          throw new Error("Close active Sancho sessions for this workspace before restoring. An unidentified live session also blocks restore.");
        }
      }
    }
  }

  async apply(cwd: string, token: string, selection: string[]) {
    const workspace = await this.workspace(cwd), paths = selectedPaths(selection), root = restoreRoot(workspace);
    return withFileLock(join(this.store.home, "storage", "maintenance"), async () => {
      await this.assertWorkspaceIdle(workspace);
      return this.store.locked(workspace, async () => {
        const planPath = this.planPath(workspace, token);
        const original = await this.loadPlan(workspace, root, token);
        if (JSON.stringify(original.files.map(file => file.path)) !== JSON.stringify(paths)) {
          throw new Error("The restore confirmation did not match the exact file selection.");
        }
        const { files, observed, targets } = await this.build(workspace, root, original.source, paths);
        if (JSON.stringify(files) !== JSON.stringify(original.files)) throw new Error("A selected file or backup changed since preview. Preview again.");
        const changes = files.map((file, index) => ({ file, before: observed[index]!.image, target: targets[index] ?? null }))
          .filter(({ file }) => previewDisposition(file) !== "unchanged");
        if (!changes.length) { await unlink(planPath); return { phase: "unchanged" as const, files: [] }; }
        const receipt: Receipt = {
          version: 1, id: randomUUID(), workspace, source: original.source, root, phase: "in_progress",
          files: changes.map(({ file, before }) => ({ ...file, before: toStored(before), phase: "not_started" })),
        };
        const save = () => this.persist(this.receiptPath(workspace, receipt.id), receipt);
        const receipts = dirname(this.receiptPath(workspace, receipt.id));
        await safePath(this.store.home, receipts);
        // Leave at least one durable receipt slot for recovery of the restore.
        const limit = original.source.kind === "snapshot" ? MAX_RECEIPTS - 1 : MAX_RECEIPTS;
        if ((await names(receipts)).length >= limit) throw new Error("The restore recovery receipt limit is reached. No workspace files were changed.");
        await unlink(planPath);
        await save();
        try {
          for (const [index, row] of receipt.files.entries()) {
            row.phase = "attempting";
            await save();
            replaceFile(workspace, root, row.path, row.parent, row.current, changes[index]!.target, after => {
              row.after = after; row.phase = "applied";
            });
            await save();
          }
          receipt.phase = "applied";
          await save();
          return this.publicReceipt(receipt);
        } catch (failure) {
          let incomplete = false;
          for (const row of [...receipt.files].reverse()) {
            if (row.phase === "not_started") continue;
            try {
              if (row.after !== undefined) {
                replaceFile(workspace, root, row.path, row.parent, row.after, fromStored(row.before), () => { row.phase = "reverted"; });
              } else if (sameState(observeFile(workspace, root, row.path).state, row.current)) row.phase = "not_started";
              else throw new Error("The attempted write has no verified result.");
            } catch { row.phase = "unconfirmed"; incomplete = true; }
          }
          receipt.phase = incomplete ? "rollback_incomplete" : "rolled_back";
          try { await save(); } catch { throw new Error(`Restore failed and its final receipt could not be written. Inspect recovery receipt ${receipt.id} before making further changes.`, { cause: failure }); }
          return this.publicReceipt(receipt, failure);
        }
      });
    });
  }
}
