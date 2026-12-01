import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { atomicWrite, readRegular, withFileLock, missing, assertId } from "../storage/files.js";
import type { JsonObject } from "../core/types.js";
import type { UserImage } from "../runtime/types.js";
import { describeImage, prepareImage, type PreparedImage } from "./image-preparation.js";
import { imagePolicyForModel, type ImageInputPolicy } from "./image-policy.js";

export interface ClipSource { sessionId?: string; messageId?: string; workspace?: string }
export interface ContextClip {
  id: string; kind: "text" | "image"; title: string; createdAt: string;
  text?: string; image?: UserImage; source?: ClipSource; removedAt?: string;
}
interface ClipIndex { version: 1; clips: ContextClip[] }

/** One local library, independent of sessions. Assets remain available to sent messages. */
export class ClipStore {
  readonly directory: string;
  readonly indexPath: string;
  private readonly prepared = new Map<string, Promise<PreparedImage>>();
  constructor(readonly home: string) {
    this.directory = join(home, "context-tray");
    this.indexPath = join(this.directory, "index.json");
  }
  private async index(): Promise<ClipIndex> {
    try {
      const value = JSON.parse((await readRegular(this.home, this.indexPath)).toString("utf8")) as ClipIndex;
      if (value.version !== 1 || !Array.isArray(value.clips)) throw new Error("The Context Tray data format is unrecognized. The original file was kept.");
      for (const clip of value.clips) {
        assertId(clip.id);
        if (!["text", "image"].includes(clip.kind) || typeof clip.title !== "string") throw new Error("A Context Tray record is corrupt. The original file was kept.");
      }
      return value;
    } catch (error) { if (missing(error)) return { version: 1, clips: [] }; throw error; }
  }
  async list(includeRemoved = false): Promise<ContextClip[]> { return (await this.index()).clips.filter(clip => includeRemoved || !clip.removedAt).reverse(); }
  async get(id: string): Promise<ContextClip> {
    assertId(id);
    const clip = (await this.index()).clips.find(item => item.id === id);
    if (!clip) throw new Error("This Context Tray item does not exist.");
    return clip;
  }
  async save(value: unknown): Promise<ContextClip> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Context Tray item.");
    const input = value as Record<string, unknown>;
    const sourceInput = input.source && typeof input.source === "object" ? input.source as Record<string, unknown> : {};
    const source: ClipSource = {};
    for (const key of ["sessionId", "messageId", "workspace"] as const) if (typeof sourceInput[key] === "string") source[key] = sourceInput[key];
    const clip: ContextClip = { id: randomUUID(), kind: input.kind === "image" ? "image" : "text", title: "Context item", createdAt: new Date().toISOString(), source };
    if (clip.kind === "text") {
      if (typeof input.text !== "string" || !input.text.trim()) throw new Error("Select the text to save.");
      clip.text = input.text;
      clip.title = typeof input.title === "string" && input.title.trim() ? input.title : input.text.trim().replace(/\s+/g, " ").slice(0, 36);
    } else {
      const name = typeof input.title === "string" && input.title.trim() ? input.title : "Image";
      clip.title = name;
      clip.image = { ...await this.storeImage(input), clipId: clip.id };
    }
    await withFileLock(this.indexPath, async () => {
      const index = await this.index();
      index.clips.push(clip);
      await atomicWrite(this.home, this.indexPath, JSON.stringify(index) + "\n");
    });
    return clip;
  }
  /** Persist an original without adding a tray card. Sent/generated images own references too. */
  async storeImage(input: Record<string, unknown>): Promise<UserImage> {
    if (typeof input.base64 !== "string" || !input.base64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.base64)) throw new Error("Could not read the image data.");
    const bytes = Buffer.from(input.base64, "base64");
    if (!bytes.length) throw new Error("The image data is empty.");
    const mimeType = typeof input.mimeType === "string" && /^image\/[a-z0-9.+-]+$/i.test(input.mimeType) ? input.mimeType : "image/png";
    const assetId = createHash("sha256").update(bytes).digest("hex");
    const name = typeof input.title === "string" && input.title.trim() ? input.title : "Image";
    const image: UserImage = { assetId, mimeType, name, bytes: bytes.length };
    if (typeof input.width === "number" && input.width > 0) image.width = input.width;
    if (typeof input.height === "number" && input.height > 0) image.height = input.height;
    const info = await describeImage(bytes);
    if (info) { image.width = info.width; image.height = info.height; image.mimeType = info.mimeType; }
    await atomicWrite(this.home, join(this.directory, "assets", assetId + ".bin"), bytes);
    return image;
  }
  async remove(id: string, restore = false): Promise<void> {
    assertId(id);
    await withFileLock(this.indexPath, async () => {
      const index = await this.index(), clip = index.clips.find(item => item.id === id);
      if (!clip) throw new Error("The Context Tray item does not exist.");
      if (restore) delete clip.removedAt; else clip.removedAt = new Date().toISOString();
      await atomicWrite(this.home, this.indexPath, JSON.stringify(index) + "\n");
    });
  }
  async rename(id: string, title: string): Promise<ContextClip> {
    assertId(id); title = title.trim(); if (!title) throw new Error("Enter a name for the Context Tray item.");
    return withFileLock(this.indexPath, async () => {
      const index = await this.index(), clip = index.clips.find(item => item.id === id);
      if (!clip) throw new Error("The Context Tray item does not exist.");
      clip.title = title;
      await atomicWrite(this.home, this.indexPath, JSON.stringify(index) + "\n");
      return clip;
    });
  }
  private async imageBytes(image: UserImage): Promise<Buffer> {
    if (!image || !/^[a-f0-9]{64}$/.test(image.assetId) || !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType)) throw new Error("The image reference is invalid.");
    const bytes = await readRegular(this.home, join(this.directory, "assets", image.assetId + ".bin"));
    if (createHash("sha256").update(bytes).digest("hex") !== image.assetId) throw new Error("The image copy failed verification and was not sent.");
    return bytes;
  }
  async imageUrl(image: UserImage): Promise<string> {
    return `data:${image.mimeType};base64,${(await this.imageBytes(image)).toString("base64")}`;
  }
  async prepareForModel(image: UserImage, policy = imagePolicyForModel("unknown"), signal?: AbortSignal): Promise<PreparedImage> {
    signal?.throwIfAborted();
    // Verify the original on every request, even when a prepared copy is cached.
    const bytes = await this.imageBytes(image);
    signal?.throwIfAborted();
    const key = JSON.stringify([image.assetId, Boolean(image.sendOriginal), policy]);
    let job = this.prepared.get(key);
    if (!job) {
      job = prepareImage(bytes, image, policy); this.prepared.set(key, job);
      void job.then(value => {
        if (value.url.length > 16 * 1024 * 1024) this.prepared.delete(key);
        // This is disposable memory, never original files or durable references.
        while (this.prepared.size > 8) this.prepared.delete(this.prepared.keys().next().value!);
      }, () => { this.prepared.delete(key); });
    }
    let result: PreparedImage;
    try { result = await job; }
    catch (error) { signal?.throwIfAborted(); throw new Error(`Could not prepare the image copy: ${error instanceof Error ? error.message : String(error)}. The original was kept.`, { cause: error }); }
    signal?.throwIfAborted(); return result;
  }
  async materialize(input: readonly JsonObject[], policy?: ImageInputPolicy, signal?: AbortSignal): Promise<JsonObject[]> {
    return Promise.all(input.map(async item => {
      const field = Array.isArray(item.content) ? "content" : item.type === "function_call_output" && Array.isArray(item.output) ? "output" : undefined;
      if (!field) return item;
      const content = await Promise.all((item[field] as unknown[]).map(async (part: unknown) => {
        if (!part || typeof part !== "object") return part;
        const block = part as JsonObject;
        if (block.type !== "input_image" || typeof block.image_url !== "string" || !block.image_url.startsWith("sancho-asset://")) return part;
        const image = block.sanchoImage as UserImage | undefined;
        if (!image || block.image_url !== `sancho-asset://${image.assetId}`) throw new Error("The image reference does not match its asset.");
        const prepared = await this.prepareForModel(image, policy, signal);
        return { type: "input_image", image_url: prepared.url, detail: prepared.detail };
      }));
      return { ...item, [field]: content };
    }));
  }
}
