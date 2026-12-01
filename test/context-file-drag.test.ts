import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ContextFileDrags } from "../src/desktop/context-file-drag.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "sancho-file-drag-test-")); roots.push(root); return { root, drags: new ContextFileDrags(root) }; }

it("writes original bytes with a safe format-correct filename, preserving Unicode text and same-name clip identities", async () => {
  const { drags } = await fixture(), original = await readFile("build/icon.png");
  const first = await drags.prepare("a", "../长文件名".repeat(80) + ".jpg", "image/png", original);
  expect(basename(first.file)).toMatch(/\.png$/); expect(Buffer.byteLength(basename(first.file))).toBeLessThanOrEqual(240);
  expect(basename(first.file)).not.toMatch(/[\/\\:]/); expect(await readFile(first.file)).toEqual(original);
  if (process.platform !== "win32") expect((await stat(first.file)).mode & 0o777).toBe(0o600);
  const text = "  中文与emoji 🐕\n\t末行保留\n", a = await drags.prepare("text-a", "同名", "text/plain", Buffer.from(text));
  const b = await drags.prepare("text-b", "同名", "text/plain", Buffer.from(text));
  expect(a.file).not.toBe(b.file); expect(basename(a.file)).toBe("同名.txt"); expect(await readFile(a.file, "utf8")).toBe(text);
  expect(await drags.resolveFiles([await realpath(a.file)])).toEqual({ clipId: "text-a" });
  expect(await drags.resolveFiles([b.file])).toEqual({ clipId: "text-b" });
});

it("reuses intact snapshots, rejects modified or symlinked registrations, and regenerates from the original", async () => {
  const { root, drags } = await fixture(), bytes = Buffer.from("原文\n");
  const a = await drags.prepare("a", "原文", "text/plain", bytes), repeated = await drags.prepare("a", "原文", "text/plain", bytes);
  expect(repeated.file).toBe(a.file); await writeFile(a.file, "变更\n"); expect(await drags.resolveFiles([a.file])).toBeNull();
  const [fresh, concurrent] = await Promise.all([drags.prepare("a", "原文", "text/plain", bytes), drags.prepare("a", "原文", "text/plain", bytes)]);
  expect(fresh.file).not.toBe(a.file); expect(concurrent.file).toBe(fresh.file); expect(await readFile(fresh.file)).toEqual(bytes);
  const outside = join(root, "outside.txt"); await writeFile(outside, bytes); expect(await drags.resolveFiles([outside])).toBeNull();
  await unlink(fresh.file); await symlink(outside, fresh.file); expect(await drags.resolveFiles([fresh.file])).toBeNull();
  expect(await drags.resolveFiles([a.file, outside])).toBeNull(); expect(await drags.resolveFiles([""])).toBeNull();
  const renamed = await drags.prepare("a", "重命名", "text/plain", bytes); expect(basename(renamed.file)).toBe("重命名.txt");
  const replacement = join(root, "same-bytes.txt"); await writeFile(replacement, bytes); await rename(replacement, renamed.file);
  expect(await drags.resolveFiles([renamed.file])).toBeNull();
});

it("reports storage failure without a registration and permits a later explicit retry after storage recovers", async () => {
  const { root } = await fixture(), base = join(root, "later"), drags = new ContextFileDrags(base);
  await expect(drags.prepare("a", "资料", "text/plain", Buffer.from("原文"))).rejects.toThrow();
  expect(await drags.resolveFiles([join(base, "资料.txt")])).toBeNull();
  await mkdir(base); const result = await drags.prepare("a", "资料", "text/plain", Buffer.from("原文"));
  expect(await readFile(result.file, "utf8")).toBe("原文");
});

it("recreates a cleared or replaced private root without following its replacement", async () => {
  const { root, drags } = await fixture(), bytes = Buffer.from("原文\n");
  const a = await drags.prepare("a", "原文", "text/plain", bytes), removed = dirname(dirname(a.file));
  await rm(removed, { recursive: true });
  expect(await drags.resolveFiles([a.file])).toBeNull();
  const [same, other] = await Promise.all([drags.prepare("a", "原文", "text/plain", bytes), drags.prepare("b", "原文", "text/plain", bytes)]);
  expect(dirname(dirname(same.file))).not.toBe(removed);
  expect(dirname(dirname(other.file))).toBe(dirname(dirname(same.file)));
  expect(await readFile(same.file)).toEqual(bytes); expect(await readFile(other.file)).toEqual(bytes);
  const replaced = dirname(dirname(same.file)), outside = join(root, "replacement");
  await rm(replaced, { recursive: true }); await mkdir(outside); await symlink(outside, replaced);
  const fresh = await drags.prepare("a", "原文", "text/plain", bytes);
  expect(dirname(dirname(fresh.file))).not.toBe(replaced);
  expect(await drags.resolveFiles([fresh.file])).toEqual({ clipId: "a" });
});
