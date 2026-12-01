import { recordDragTemporaryOwner, touchDragTemporaryOwner, type DragTemporaryFile } from "../storage/temporary-owner.js";
import { t } from "./i18n.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, writeFile } from "node:fs/promises";
import { dirname, basename, isAbsolute, join, resolve } from "node:path";

const extensions: Record<string, string> = {
  "text/plain": "txt", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/svg+xml": "svg", "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff",
  "image/heic": "heic", "image/heif": "heif", "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico",
};
export function contextExportName(title: string, mime: string): { name: string; extension: string } {
  const extension = extensions[mime] ?? "bin";
  const fallback = t("Context Item", "资料");
  let stem = title.replace(/[\u0000-\u001f\u007f/\\:<>"|?*]/g, "_").trim().replace(/[. ]+$/, "") || fallback;
  const compatible = mime === "image/jpeg" ? /\.jpe?g$/i : new RegExp(`\\.${extension}$`, "i");
  const suffix = compatible.exec(stem)?.[0] ?? `.${extension}`;
  if (compatible.test(stem)) stem = stem.slice(0, -suffix.length);
  else if (mime.startsWith("image/")) stem = stem.replace(/\.(?:png|jpe?g|webp|gif|svg|avif|bmp|tiff?|heic|heif|ico)$/i, "");
  stem = stem.replace(/[. ]+$/, "") || fallback;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = `_${stem}`;
  const points: string[] = [];
  let length = Buffer.byteLength(suffix, "utf8");
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(stem)) {
    const size = Buffer.byteLength(segment, "utf8"); if (length + size > 240) break;
    points.push(segment); length += size;
  }
  return { name: (points.join("") || fallback) + suffix, extension };
}

interface DragFile { file: string; clipId: string }
interface FileIdentity { device: number; inode: number; canonical: string }
interface RegisteredFile extends DragFile, FileIdentity { size: number; hash: string }
/** Private, on-demand copies; original library files are never handed to the OS. */
export class ContextFileDrags {
  private root: Promise<{ path: string; device: number; inode: number }> | undefined;
  private readonly cached = new Map<string, Promise<RegisteredFile>>();
  private readonly registered = new Map<string, RegisteredFile>();
  constructor(private readonly temporaryDirectory: string, private readonly retention?: { home: string; now?: () => number }) {}

  private usedAt(): string { return new Date(this.retention?.now?.() ?? Date.now()).toISOString(); }
  private proof(entry: RegisteredFile): DragTemporaryFile { return { name: basename(entry.file), device: entry.device, inode: entry.inode, size: entry.size, hash: entry.hash }; }

  async prepare(clipId: string, title: string, mime: string, bytes: Buffer): Promise<DragFile> {
    const { name } = contextExportName(title, mime);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const key = JSON.stringify([clipId, name, hash]);
    const previous = this.cached.get(key);
    const operation = (async () => {
      if (previous) {
        const entry = await previous;
        if (await this.fingerprint(entry.file, bytes.length, hash, entry) && (!this.retention ||
          await touchDragTemporaryOwner(this.retention.home, dirname(entry.file), this.proof(entry), this.usedAt()))) return entry;
      }
      return this.create(clipId, name, bytes, hash);
    })();
    this.cached.set(key, operation);
    try { return await operation; }
    catch (error) { if (this.cached.get(key) === operation) this.cached.delete(key); throw error; }
  }
  async resolveFiles(paths: unknown): Promise<{ clipId: string } | null> {
    if (!Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== "string" || !isAbsolute(paths[0])) return null;
    const entry = this.registered.get(resolve(paths[0]));
    return entry && await this.fingerprint(resolve(paths[0]), entry.size, entry.hash, entry) ? { clipId: entry.clipId } : null;
  }
  private async directory(): Promise<string> {
    const previous = this.root;
    const operation = (async () => {
      if (previous) {
        const entry = await previous, info = await lstat(entry.path).catch(() => undefined);
        if (info?.isDirectory() && info.dev === entry.device && info.ino === entry.inode) return entry;
      }
      const path = await realpath(await mkdtemp(join(this.temporaryDirectory, "sancho-drag-"))), info = await lstat(path);
      return { path, device: info.dev, inode: info.ino };
    })();
    this.root = operation;
    try { return (await operation).path; }
    catch (error) { if (this.root === operation) this.root = undefined; throw error; }
  }
  private async create(clipId: string, name: string, bytes: Buffer, hash: string): Promise<RegisteredFile> {
    const directory = await mkdtemp(join(await this.directory(), "clip-"));
    const file = join(directory, name);
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    const identity = await this.fingerprint(file, bytes.length, hash);
    if (!identity) throw new Error(t("The drag-out copy could not be verified. Drag the item again.", "拖放副本校验失败，请重新拖动。"));
    const entry = { file, clipId, size: bytes.length, hash, ...identity };
    if (this.retention) await recordDragTemporaryOwner(this.retention.home, directory, this.proof(entry), this.usedAt());
    this.registered.set(resolve(file), entry);
    this.registered.set(identity.canonical, entry);
    // Register only the known temporary-root alias, then verify the requested
    // path itself on return; do not resolve arbitrary unregistered input paths.
    this.registered.set(resolve(join(this.temporaryDirectory, basename(dirname(directory)), basename(directory), name)), entry);
    return entry;
  }
  private async fingerprint(path: string, size: number, hash: string, expected?: FileIdentity): Promise<FileIdentity | undefined> {
    try {
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size !== size) return;
        const canonical = await realpath(path);
        if (expected && (info.dev !== expected.device || info.ino !== expected.inode || canonical !== expected.canonical)) return;
        if (createHash("sha256").update(await handle.readFile()).digest("hex") !== hash) return;
        const current = await lstat(path);
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) return;
        return { device: info.dev, inode: info.ino, canonical };
      } finally { await handle.close(); }
    } catch { return undefined; }
  }
}
