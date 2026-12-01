import { t } from "./i18n.js";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";

export interface CopyBuffer { id: string; name: string; text: string; createdAt: string; updatedAt: string; removedAt?: string; sourceSessionId?: string; sourceSessionIds?:string[]; temporary?:boolean }
/** Explicit Sancho copies only. Never observes the system clipboard or deletes chat history. */
export class CopyBufferStore {
  readonly directory: string;
  readonly path: string;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(home = resolveSanchoHome()) { this.directory = join(home, "ui"); this.path = join(this.directory, "copy-buffers.json"); }
  async list(includeRemoved = false): Promise<CopyBuffer[]> {
    await this.tail.catch(() => undefined);
    return (await this.read()).filter(item => includeRemoved || !item.removedAt).reverse();
  }
  save(text: string, options: { id?: string; name?: string; append?: boolean; sourceSessionId?: string } = {}): Promise<CopyBuffer> {
    if (!text || text.length > 2_000_000) return Promise.reject(new Error(t("Copied text must contain 1 to 2,000,000 characters.", "复制内容须为1至2,000,000个字符。")));
    return this.update(items => {
      const previous = options.id ? items.find(item => item.id === options.id && !item.removedAt) : options.append ? items.findLast(item => !item.removedAt) : undefined;
      if (options.id && !previous) throw new Error(t("This copy buffer item was removed.", "复制缓冲已移除。"));
      const combined = options.append && previous ? previous.text + text : text;
      if (combined.length > 2_000_000) throw new Error(t("Appending this text would exceed the copy buffer limit. Your original text was kept.", "追加后超过复制缓冲长度限制，原内容已保留。"));
      const now = new Date().toISOString();
      const sources=[...new Set([...(previous?.sourceSessionIds??[]),previous?.sourceSessionId,options.sourceSessionId].filter((id):id is string=>Boolean(id)))];
      const buffer: CopyBuffer = { id: previous?.id ?? crypto.randomUUID(), name: options.name?.trim().slice(0, 80) || previous?.name || text.trim().split("\n")[0]!.slice(0, 60) || t("Copied Text", "复制文本"), text: combined,
        createdAt: previous?.createdAt ?? now, updatedAt: now,
        ...(sources[0]?{sourceSessionId:sources[0],sourceSessionIds:sources}:{}) };
      if (previous) items.splice(items.indexOf(previous),1); items.push(buffer);
      return buffer;
    });
  }
  remove(id?: string): Promise<boolean> {
    return this.update(items => {
      const item = id ? items.find(item => item.id === id && !item.removedAt) : items.findLast(item => !item.removedAt);
      if (item) item.removedAt = new Date().toISOString();
      return Boolean(item);
    });
  }
  restore(id: string): Promise<void> { return this.update(items => { const item = items.find(item => item.id === id); if (!item) throw new Error(t("This copy buffer item does not exist.", "复制缓冲不存在。")); delete item.removedAt; }); }
  private update<T>(change: (items: CopyBuffer[]) => T): Promise<T> {
    const next = this.tail.catch(() => undefined).then(async () => {
      const items = await this.read(), result = change(items);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const temporary = join(this.directory, `.copy-buffers-${crypto.randomUUID()}.tmp`);
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify({ version: 1, buffers: items }) + "\n", "utf8"); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, this.path);
      } catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
      return result;
    });
    this.tail = next; return next;
  }
  private async read(): Promise<CopyBuffer[]> {
    let value: unknown;
    try { value = JSON.parse(await readFile(this.path, "utf8")); }
    catch (error) { if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []; throw new Error(t("Could not read the copy buffer. Its original file was kept.", "复制缓冲文件读取失败，原文件已保留。"), { cause: error }); }
    const v = value as { version?: unknown; buffers?: unknown };
    if (!v || v.version !== 1 || !Array.isArray(v.buffers)) throw new Error(t("The copy buffer format is invalid. Its original file was kept.", "复制缓冲格式无效，原文件已保留。"));
    const ids = new Set<string>();
    for (const item of v.buffers) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(item.id) || ids.has(item.id)
        || typeof item.text !== "string" || typeof item.name !== "string" || typeof item.createdAt !== "string" || typeof item.updatedAt !== "string"
        || (item.removedAt !== undefined && typeof item.removedAt !== "string") || (item.sourceSessionId !== undefined && typeof item.sourceSessionId !== "string")
        ||(item.sourceSessionIds!==undefined&&(!Array.isArray(item.sourceSessionIds)||!item.sourceSessionIds.every((id:unknown)=>typeof id==="string")))) throw new Error(t("The copy buffer contents are invalid. Its original file was kept.", "复制缓冲内容无效，原文件已保留。"));
      ids.add(item.id);
    }
    return v.buffers as CopyBuffer[];
  }
}
