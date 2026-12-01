import { mkdtemp, mkdir, realpath, readFile, writeFile, rm, copyFile, rename, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ContextFileDrags } from "../src/desktop/context-file-drag.js";
import { StorageMaintenance } from "../src/storage/maintenance.js";
import { temporaryOwnerPath } from "../src/storage/temporary-owner.js";
import { DEFAULT_STORAGE_POLICY, saveStoragePolicy } from "../src/storage/policy.js";
const roots: string[] = [], start = Date.parse("2026-01-01T00:00:00Z"), hour = 3_600_000;
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sancho-drag-retention-")); roots.push(root);
  const home = join(root, "home"), temp = join(root, "temp"); await mkdir(home); await mkdir(temp); let now = start;
  const drags = new ContextFileDrags(temp, { home, now: () => now });
  const bytes = Buffer.from("Synthetic original 中文 🐕\n"), entry = await drags.prepare("fixture", "original", "text/plain", bytes);
  const ownerPath = temporaryOwnerPath(home, dirname(entry.file));
  const maintenance = new StorageMaintenance(home, { temporaryRoot: temp, now: () => now });
  const owner = async () => JSON.parse(await readFile(ownerPath, "utf8"));
  const dead = async () => { await writeFile(ownerPath, JSON.stringify({ ...await owner(), pid: 2147483647 })); };
  const preview = async () => maintenance.preview();
  const clean = async () => maintenance.clean(await preview());
  return { root, home, temp, drags, bytes, entry, ownerPath, owner, dead, preview, clean, setNow: (value: number) => { now = value; } };
}
it("retains a fresh file and deletes the owned intermediate only after 24h and creator exit", async () => {
  const f = await fixture(), library = join(f.home, "library-original.txt"), finder = join(f.root, "Finder-destination.txt");
  await writeFile(library, f.bytes); await copyFile(f.entry.file, finder); await f.dead();
  f.setNow(start + 24 * hour - 1); expect((await f.clean()).removed).toEqual([]); expect(await readFile(f.entry.file)).toEqual(f.bytes);
  f.setNow(start + 24 * hour); const result = await f.clean(); expect(result.failed).toEqual([]); expect(result.removed.map(item => item.path)).toContain(f.entry.file);
  await expect(readFile(f.entry.file)).rejects.toMatchObject({ code: "ENOENT" }); expect(await readFile(library)).toEqual(f.bytes); expect(await readFile(finder)).toEqual(f.bytes);
});
it("keeps an expired copy while its creating process is alive", async () => {
  const f = await fixture(); f.setNow(start + 48 * hour); expect((await f.clean()).removed).toEqual([]); expect(await readFile(f.entry.file)).toEqual(f.bytes);
});
it("renews last use for cached drag copies, independently for each clip", async () => {
  const f = await fixture(); f.setNow(start + 20 * hour); const reused = await f.drags.prepare("fixture", "original", "text/plain", f.bytes); expect(reused.file).toBe(f.entry.file);
  expect((await f.owner()).lastUsedAt).toBe(new Date(start + 20 * hour).toISOString()); await f.dead(); f.setNow(start + 25 * hour); expect((await f.clean()).removed).toEqual([]);
  f.setNow(start + 44 * hour); expect((await f.clean()).removed.map(item => item.path)).toContain(f.entry.file);
});
it("uses fixed 24h rather than the unrelated configurable temporaryHours", async () => {
  const f = await fixture(); await f.dead(); await saveStoragePolicy(f.home, { ...DEFAULT_STORAGE_POLICY, temporaryHours: 1 }); f.setNow(start + 2 * hour);
  expect((await f.clean()).removed).toEqual([]); await saveStoragePolicy(f.home, { ...DEFAULT_STORAGE_POLICY, temporaryHours: 999 }); f.setNow(start + 24 * hour);
  expect((await f.clean()).removed.map(item => item.path)).toContain(f.entry.file);
});
it("a missing or malformed ownership proof preserves files and renew failure uses a fresh copy", async () => {
  const f = await fixture(); await unlink(f.ownerPath); f.setNow(start + 20 * hour);
  const next = await f.drags.prepare("fixture", "original", "text/plain", f.bytes); expect(next.file).not.toBe(f.entry.file);
  expect(await readFile(f.entry.file)).toEqual(f.bytes); expect(await readFile(next.file)).toEqual(f.bytes);
  const nextOwner = temporaryOwnerPath(f.home, dirname(next.file)); await writeFile(nextOwner, JSON.stringify({ version: 1, path: dirname(next.file), kind: "drag", pid: 2147483647, lastUsedAt: "invalid" }));
  f.setNow(start + 100 * hour); expect((await f.clean()).removed).toEqual([]);
});
it.each(["changed bytes", "unregistered file", "replaced directory"])("does not delete contents it cannot verify: %s", async change => {
  const f = await fixture(); await f.dead(); f.setNow(start + 48 * hour);
  if (change === "changed bytes") await writeFile(f.entry.file, "external modification");
  else if (change === "unregistered file") await writeFile(join(dirname(f.entry.file), "external.txt"), "not Sancho's drag copy");
  else { const old = dirname(f.entry.file); await rename(old, old + "-old"); await mkdir(old); await writeFile(f.entry.file, f.bytes); }
  expect((await f.clean()).removed).toEqual([]); expect(await readFile(f.entry.file)).toBeDefined();
});
it("does not follow a replaced clip directory symlink into another location", async () => {
  const f = await fixture(); await f.dead(); const directory = dirname(f.entry.file), outside = join(f.root, "outside"); await mkdir(outside); await writeFile(join(outside, "original.txt"), f.bytes);
  await rename(directory, directory + "-old"); await symlink(outside, directory); f.setNow(start + 48 * hour);
  expect((await f.clean()).removed).toEqual([]); expect(await readFile(join(outside, "original.txt"))).toEqual(f.bytes);
});
it("rechecks ownership after preview and skips a copy whose last use changed", async () => {
  const f = await fixture(); await f.dead(); f.setNow(start + 25 * hour); const preview = await f.preview();
  expect(preview.items.some(item => item.eligible && item.path === dirname(f.entry.file))).toBe(true);
  await writeFile(f.ownerPath, JSON.stringify({ ...await f.owner(), lastUsedAt: new Date(start + 24 * hour).toISOString() }));
  const result = await new StorageMaintenance(f.home, { temporaryRoot: f.temp, now: () => start + 25 * hour }).clean(preview);
  expect(result.removed).toEqual([]); expect(await readFile(f.entry.file)).toEqual(f.bytes);
});

it("canonicalizes a symlinked temporary root before owner registration and cleanup", async () => {
  const f = await fixture(), alias = join(f.root, "temp-alias"); await symlink(f.temp, alias);
  const drags = new ContextFileDrags(alias, { home: f.home, now: () => start });
  const entry = await drags.prepare("alias", "alias", "text/plain", f.bytes);
  expect(entry.file.startsWith(await realpath(f.temp))).toBe(true);
  const aliasFile = join(alias, relative(await realpath(f.temp), entry.file));
  expect(await drags.resolveFiles([aliasFile])).toEqual({ clipId: "alias" });
  expect(await drags.resolveFiles([entry.file])).toEqual({ clipId: "alias" });
  const ownerPath = temporaryOwnerPath(f.home, dirname(entry.file)), owner = JSON.parse(await readFile(ownerPath, "utf8"));
  expect(owner.path).toBe(await realpath(dirname(entry.file)));
  await writeFile(ownerPath, JSON.stringify({ ...owner, pid: 2147483647 }));
  f.setNow(start + 24 * hour); expect((await f.clean()).removed.map(item => item.path)).toContain(entry.file);
});
