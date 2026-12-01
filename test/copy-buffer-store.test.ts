import { afterEach, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopyBufferStore } from "../src/desktop/copy-buffer-store.js";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function store() { const root = await mkdtemp(join(tmpdir(), "sancho-buffers-")); roots.push(root); return new CopyBufferStore(root); }
it("serializes concurrent copies and retains exact Unicode, whitespace, sources and archived buffers across restart", async () => {
  const s = await store();
  const [a,b] = await Promise.all([s.save("  原文🧑🏽‍💻\n\n", { sourceSessionId: "session-a" }), s.save("second")]);
  expect((await s.list()).map(x => x.id)).toEqual([b.id,a.id]);
  await s.remove(b.id); expect((await s.list()).map(x => x.id)).toEqual([a.id]);
  const reloaded = new CopyBufferStore(roots[0]); expect((await reloaded.list())[0]?.text).toBe("  原文🧑🏽‍💻\n\n");
  expect((await reloaded.list(true)).find(x => x.id === b.id)?.removedAt).toBeTruthy();
  await reloaded.restore(b.id); expect((await reloaded.list()).map(x => x.id)).toEqual([b.id,a.id]);
  await reloaded.save(" + suffix", { append: true }); expect((await reloaded.list())[0]?.text).toBe("second + suffix");
  expect((await reloaded.list())[1]?.sourceSessionId).toBe("session-a");
});
it("does not overwrite malformed existing storage or destroy earlier contents after a failed update", async () => {
  const s = await store(); await mkdir(s.directory, { recursive: true }); await writeFile(s.path, "{broken");
  await expect(s.save("new")).rejects.toThrow("original file was kept"); expect(await readFile(s.path, "utf8")).toBe("{broken");
  await writeFile(s.path, JSON.stringify({ version:1, buffers:[] })); await s.save("recover without reboot");
  const before = await readFile(s.path,"utf8"); await expect(s.save("lost", { id:"missing" })).rejects.toThrow("item was removed"); expect(await readFile(s.path,"utf8")).toBe(before);
});
