import { afterEach, expect, it } from "vitest";
import sharp from "sharp";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClipStore } from "../src/context/clip-store.js";
import { imagePolicyForModel, fitImageSize, patchCount, estimateImageTokens } from "../src/context/image-policy.js";
import { describeImage, prepareImage } from "../src/context/image-preparation.js";
import { estimateItemsTokens, budgetSignature, resolveContextBudget } from "../src/runtime/context-budget.js";
import type { UserImage } from "../src/runtime/types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const image: UserImage = { assetId: "a".repeat(64), bytes: 1, mimeType: "image/png", name: "test.png" };
const policy = imagePolicyForModel("gpt-5.6-sol");
const pixels = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: { r: 32, g: 114, b: 207, alpha: 0.5 } } }).png().toBuffer();

it("matches documented patch and tile examples and marks unknown model rules as estimates", () => {
  expect(estimateImageTokens({ width: 1024, height: 1024 }, policy)).toBe(1229);
  expect(estimateImageTokens({ width: 2048, height: 2048 }, policy)).toBe(3000);
  expect(estimateImageTokens({ width: 4096, height: 512, sendOriginal: true }, imagePolicyForModel("gpt-6-astra"))).toBe(2458);
  expect(estimateImageTokens({ width: 1024, height: 1024 }, imagePolicyForModel("gpt-4o"))).toBe(765);
  expect(imagePolicyForModel("gpt-5.6-sol-2026-11-01").source).toBe("documented");
  expect(imagePolicyForModel("gpt-6.1-sol")).toMatchObject({ source: "estimated", originalSupported: false });
  expect(imagePolicyForModel("gpt-6.1-sol", { supportsImageDetailOriginal: true, inputModalities: ["text", "image"] })).toMatchObject({ source: "estimated", originalSupported: true, imagesSupported: true });
});

it("fits square and extreme aspect ratios without upscaling or exceeding the patch limit", () => {
  for (const [width, height] of [[2048, 2048], [65535, 10], [1, 65535], [9001, 4503], [12, 13]]) {
    const fit = fitImageSize(width!, height!, { maxDimension: 2048, maxPatches: 2500 });
    expect(fit.width).toBeLessThanOrEqual(width!); expect(fit.height).toBeLessThanOrEqual(height!);
    expect(Math.max(fit.width, fit.height)).toBeLessThanOrEqual(2048);
    expect(patchCount(fit.width, fit.height)).toBeLessThanOrEqual(2500);
  }
  expect(fitImageSize(2048, 2048, { maxDimension: 2048, maxPatches: 2500 })).toEqual({ width: 1600, height: 1600 });
  expect(() => fitImageSize(NaN, 100, policy.high)).toThrow();
});

it("counts pixels independently of base64 length, local names and stored bytes", () => {
  const input = (bytes: number, data: string) => [{ role: "user", content: [{ type: "input_image", image_url: data, sanchoImage: { ...image, width: 2048, height: 2048, bytes } }] }];
  const small = estimateItemsTokens(input(100, "sancho-asset://a"), policy);
  expect(estimateItemsTokens(input(20_000_000, "data:image/png;base64," + "A".repeat(100000)), policy)).toBe(small);
  expect(small).toBeGreaterThan(3000); expect(small).toBeLessThan(3200);
  const base = { instructions: "a", tools: [] };
  const a = resolveContextBudget("gpt-6.1-sol", { source: "account_live", contextWindow: 500000, supportsImageDetailOriginal: true });
  const b = resolveContextBudget("gpt-6.1-sol", { source: "account_live", contextWindow: 500000, supportsImageDetailOriginal: false });
  expect(budgetSignature(base, a)).not.toBe(budgetSignature(base, b));
});

it("prepares bounded, decodable transparent pixels while original mode preserves exact bytes", async () => {
  const bytes = await pixels(2048, 2048), prepared = await prepareImage(bytes, image, policy);
  expect(prepared).toMatchObject({ width: 1600, height: 1600, sourceWidth: 2048, sourceHeight: 2048, detail: "high" });
  const actual = await sharp(Buffer.from(prepared.url.split(",")[1]!, "base64")).metadata();
  expect(actual).toMatchObject({ width: 1600, height: 1600, hasAlpha: true });
  const original = await prepareImage(bytes, { ...image, sendOriginal: true }, policy);
  expect(original.detail).toBe("original"); expect(Buffer.from(original.url.split(",")[1]!, "base64")).toEqual(bytes);
});

it("preserves embedded metadata on optimized pass-through and explicit originals", async () => {
  const bytes = await sharp(await pixels(48, 24)).jpeg().withExif({
    IFD0: { ImageDescription: "Synthetic metadata fixture" },
    IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1", GPSLongitudeRef: "E", GPSLongitude: "4/1 5/1 6/1" },
  }).toBuffer();
  const before = await sharp(bytes).metadata();
  expect(before.exif).toBeDefined();
  for (const sendOriginal of [false, true]) {
    const prepared = await prepareImage(bytes, { ...image, sendOriginal }, policy);
    const sent = Buffer.from(prepared.url.split(",")[1]!, "base64");
    expect(sent).toEqual(bytes);
    expect((await sharp(sent).metadata()).exif).toEqual(before.exif);
  }
});

it.each(["resize", "orientation"])("strips metadata only from the %s copy, keeping the durable original", async (conversion) => {
  const bytes = await sharp(await pixels(conversion === "resize" ? 2048 : 48, conversion === "resize" ? 2048 : 24))
    .jpeg().withMetadata({ orientation: conversion === "orientation" ? 6 : 1 }).withExifMerge({
      IFD0: { ImageDescription: "Synthetic metadata fixture" },
      IFD3: { GPSLatitudeRef: "N", GPSLatitude: "1/1 2/1 3/1" },
    }).toBuffer();
  expect((await sharp(bytes).metadata()).exif).toBeDefined();
  const root = await mkdtemp(join(tmpdir(), "sancho-image-metadata-")); roots.push(root);
  const store = new ClipStore(root);
  const clip = await store.save({ kind: "image", base64: bytes.toString("base64"), title: "synthetic.jpg" });
  const prepared = await store.prepareForModel(clip.image!, policy);
  const sent = Buffer.from(prepared.url.split(",")[1]!, "base64");
  const meta = await sharp(sent).metadata();
  expect(sent).not.toEqual(bytes);
  expect(meta.exif).toBeUndefined(); expect(meta.orientation).toBeUndefined(); expect(meta.icc).toBeUndefined();
  expect(meta).toMatchObject(conversion === "resize" ? { width: 1600, height: 1600 } : { width: 24, height: 48 });
  const original = await store.prepareForModel({ ...clip.image!, sendOriginal: true }, policy);
  expect(Buffer.from(original.url.split(",")[1]!, "base64")).toEqual(bytes);
  expect(await readFile(join(root, "context-tray", "assets", clip.image!.assetId + ".bin"))).toEqual(bytes);
});

it("normalizes EXIF orientation and adapts animated GIF to its first frame", async () => {
  const jpeg = await sharp(await pixels(48, 24)).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  expect(await describeImage(jpeg)).toMatchObject({ width: 24, height: 48 });
  expect(await prepareImage(jpeg, image, policy)).toMatchObject({ width: 24, height: 48 });
  const gif = await sharp({ create: { width: 16, height: 32, channels: 4, background: "blue" } }).gif({ loop: 0, delay: [100, 100] }).toBuffer();
  // A single GIF page remains valid too; build a two-page fixture using raw pageHeight.
  const raw = Buffer.alloc(16 * 32 * 4, 255);
  for (let i = 16 * 16 * 4; i < raw.length; i += 4) { raw[i + 1] = 0; raw[i + 2] = 0; }
  const animated = await sharp(raw, { raw: { width: 16, height: 32, channels: 4, pageHeight: 16 } }).gif({ delay: [100, 100] }).toBuffer();
  expect((await sharp(animated, { animated: true }).metadata()).pages).toBe(2);
  const first = await prepareImage(animated, image, policy);
  expect(first).toMatchObject({ width: 16, height: 16, detail: "high" }); expect(first.url).toMatch(/^data:image\/png/);
  await expect(prepareImage(animated, { ...image, sendOriginal: true }, policy)).rejects.toThrow("animated original");
  expect((await prepareImage(gif, image, policy)).width).toBe(16);
});

it("fails visibly on invalid pixels and unsupported models instead of omitting media", async () => {
  const corrupt = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVwAAAABJRU5ErkJggg==", "base64");
  await expect(prepareImage(corrupt, image, policy)).rejects.toThrow();
  await expect(prepareImage(Buffer.from("not an image"), image, policy)).rejects.toThrow("The original was kept");
  await expect(prepareImage(await pixels(1, 1), image, imagePolicyForModel("text-only", { inputModalities: ["text"] }))).rejects.toThrow("does not support images");
});

it("keeps durable originals through preparation, cancellation, remove, reload and tampering checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-image-input-")); roots.push(root);
  const store = new ClipStore(root), bytes = await pixels(2048, 2048);
  const clip = await store.save({ kind: "image", base64: bytes.toString("base64"), title: "original.png" });
  const asset = join(root, "context-tray", "assets", clip.image!.assetId + ".bin");
  const block = { type: "input_image", image_url: `sancho-asset://${clip.image!.assetId}`, sanchoImage: clip.image };
  const wire = await store.materialize([{ type: "function_call_output", call_id: "a", output: [block] }], policy);
  expect((wire[0]!.output as any[])[0]).toMatchObject({ type: "input_image", detail: "high" });
  expect(JSON.stringify(wire)).not.toContain("sanchoImage"); expect(await readFile(asset)).toEqual(bytes);
  await store.remove(clip.id); expect(await new ClipStore(root).prepareForModel(clip.image!, policy)).toMatchObject({ width: 1600 });
  const abort = new AbortController(); abort.abort(); await expect(store.prepareForModel(clip.image!, policy, abort.signal)).rejects.toThrow();
  await writeFile(asset, "tampered"); await expect(store.prepareForModel(clip.image!, policy)).rejects.toThrow("failed verification");
});
