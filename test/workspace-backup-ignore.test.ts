import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceBackupStore, backupGit, type WorkspaceSnapshot } from "../src/backup/store.js";

const observation = vi.hoisted(() => ({ blocked: new Set<string>(), reads: [] as string[], failIgnore: false }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const check = (path: unknown) => { if (observation.blocked.has(String(path))) { observation.reads.push(String(path)); throw new Error("Ignored candidate contents must not be read"); } };
  return { ...actual, open: (...args: Parameters<typeof actual.open>) => { check(args[0]); return actual.open(...args); },
    readlink: (...args: any[]) => { check(args[0]); return (actual.readlink as any)(...args); } };
});
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: (command: string, args: string[], options: any) => observation.failIgnore && args.includes("check-ignore")
    ? actual.spawn(process.execPath, ["-e", "process.stderr.write('synthetic ignore failure');process.exit(128)"], options)
    : actual.spawn(command, args, options) };
});
const exec = promisify(execFile), roots: string[] = [];
afterEach(async () => { observation.blocked.clear(); observation.reads.length = 0; observation.failIgnore = false; vi.unstubAllEnvs(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function g(cwd: string, ...args: string[]) { return (await exec("git", args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Synthetic Backup", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Synthetic Backup", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } })).stdout.trim(); }
async function fixture(managed = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-backup-ignore-"))); roots.push(root);
  const cwd = join(root, "work"), home = join(root, "home"); await mkdir(cwd); await mkdir(home); if (managed) await g(cwd, "init", "--template=");
  const store = new WorkspaceBackupStore(home);
  const capture = (options = {}) => store.capture({ workspace: cwd, sessionId: "fixture", runId: "turn", callId: "tool", tool: "write_file", ...options });
  const paths = async (snapshot: WorkspaceSnapshot) => (await store.inspect(snapshot.workspace, snapshot.id)).paths;
  const blob = async (snapshot: WorkspaceSnapshot, name: string) => g(cwd, `--git-dir=${store.directory(snapshot.workspace)}/repository.git`, "show", `${snapshot.tree}:${name}`);
  return { root, cwd, home, store, capture, paths, blob };
}

it("excludes an unchanged tracked old-snapshot file on the very next ignore-only change, before reading it", async () => {
  const f = await fixture(), file = join(f.cwd, "tracked.secret"), original = "synthetic original bytes";
  await writeFile(file, original); await writeFile(join(f.cwd, "keep.txt"), "ordinary"); await g(f.cwd, "add", "."); await g(f.cwd, "commit", "-m", "synthetic");
  const first = (await f.capture())!, index = await readFile(join(f.cwd, ".git/index")), head = await g(f.cwd, "rev-parse", "HEAD"), objects = await g(f.cwd, "count-objects", "-v");
  expect(await f.paths(first)).toContain("tracked.secret");
  await writeFile(join(f.cwd, ".gitignore"), "tracked.secret\n"); observation.blocked.add(file);
  const next = (await f.capture())!;
  expect(await f.paths(next)).toEqual([".gitignore", "keep.txt"]); expect(observation.reads).toEqual([]);
  expect(await readFile(file, "utf8")).toBe(original); expect(await readFile(join(f.cwd, ".git/index"))).toEqual(index); expect(await g(f.cwd, "rev-parse", "HEAD")).toBe(head);
  expect(await g(f.cwd, "count-objects", "-v")).toBe(objects); expect(await f.blob(first, "tracked.secret")).toBe(original); expect(await f.paths(first)).toContain("tracked.secret");
  await writeFile(file, "synthetic later edit"); const later = (await f.capture())!;
  expect(await f.paths(later)).not.toContain("tracked.secret"); expect(observation.reads).toEqual([]); expect(await f.blob(first, "tracked.secret")).toBe(original);
});

it("checks tracked symlink contents before readlink and does not access the external target", async () => {
  const f = await fixture(), link = join(f.cwd, "private.link"); await writeFile(join(f.root, "outside"), "outside"); await symlink(join(f.root, "outside"), link); await g(f.cwd, "add", "private.link");
  const first = (await f.capture())!; await writeFile(join(f.cwd, ".gitignore"), "private.link\n"); observation.blocked.add(link);
  expect(await f.paths((await f.capture())!)).toEqual([".gitignore"]); expect(observation.reads).toEqual([]); expect(await f.blob(first, "private.link")).toBe(join(f.root, "outside"));
});

it("honors ordered negation and deeper ignore rules for tracked files", async () => {
  const f = await fixture(); await mkdir(join(f.cwd, "sub"));
  for (const name of ["hide.secret", "keep.secret", "sub/hide.secret", "sub/keep.secret"]) await writeFile(join(f.cwd, name), name);
  await g(f.cwd, "add", "."); await writeFile(join(f.cwd, ".gitignore"), "*.secret\n!keep.secret\n/sub/*.secret\n"); await writeFile(join(f.cwd, "sub/.gitignore"), "!keep.secret\n");
  expect(await f.paths((await f.capture())!)).toEqual([".gitignore", "keep.secret", "sub/.gitignore", "sub/keep.secret"]);
});

it("uses NUL records for newline, tab, leading-dash, space and Unicode tracked names", async () => {
  const f = await fixture(); const names = ["line\nname.private", "tab\tname.private", "--flag.private", "空 格.private", "bracket[1].private"];
  for (const name of names) await writeFile(join(f.cwd, name), "synthetic"); await g(f.cwd, "add", "--", ...names);
  const first = (await f.capture())!; expect(await f.paths(first)).toEqual([...names].sort());
  await writeFile(join(f.cwd, ".gitignore"), "*.private\n"); for (const name of names) observation.blocked.add(join(f.cwd, name));
  expect(await f.paths((await f.capture())!)).toEqual([".gitignore"]); expect(observation.reads).toEqual([]);
});

it("applies info/exclude and configured excludes to tracked paths without changing their index", async () => {
  const f = await fixture(); for (const name of ["info.private", "global.private", "keep"]) await writeFile(join(f.cwd, name), name);
  await g(f.cwd, "add", "."); const index = await readFile(join(f.cwd, ".git/index"));
  const excludes = join(f.root, "excludes"); await writeFile(excludes, "global.private\n"); await g(f.cwd, "config", "core.excludesFile", excludes); await mkdir(join(f.cwd, ".git/info"), { recursive: true }); await writeFile(join(f.cwd, ".git/info/exclude"), "info.private\n");
  expect(await f.paths((await f.capture())!)).toEqual(["keep"]); expect(await readFile(join(f.cwd, ".git/index"))).toEqual(index);
});

it("re-evaluates rules after removal and still backs up the current original bytes", async () => {
  const f = await fixture(); await writeFile(join(f.cwd, "file"), "first"); await g(f.cwd, "add", "file"); await writeFile(join(f.cwd, ".gitignore"), "file\n");
  expect(await f.paths((await f.capture())!)).toEqual([".gitignore"]);
  await writeFile(join(f.cwd, ".gitignore"), ""); await writeFile(join(f.cwd, "file"), "current raw bytes"); const next = (await f.capture())!;
  expect(await f.paths(next)).toContain("file"); expect(await f.blob(next, "file")).toBe("current raw bytes");
});

it("uses the same rule engine in a manually enabled non-Git workspace", async () => {
  const f = await fixture(false); await f.store.configure(f.cwd, "on"); await writeFile(join(f.cwd, "file"), "old"); const first = (await f.capture())!;
  await writeFile(join(f.cwd, ".gitignore"), "file\n"); observation.blocked.add(join(f.cwd, "file"));
  expect(await f.paths((await f.capture())!)).toEqual([".gitignore"]); expect(observation.reads).toEqual([]); expect(await f.blob(first, "file")).toBe("old");
});

it("checks tracked paths in nested repositories and can exclude an entire nested directory", async () => {
  const f = await fixture(), inner = join(f.cwd, "nested"); await mkdir(inner); await g(inner, "init", "--template="); await writeFile(join(inner, "file"), "old"); await g(inner, "add", "file");
  const first = (await f.capture())!; expect(await f.paths(first)).toContain("nested/file");
  await writeFile(join(inner, ".gitignore"), "file\n"); observation.blocked.add(join(inner, "file")); expect(await f.paths((await f.capture())!)).toEqual(["nested/.gitignore"]);
  await writeFile(join(f.cwd, ".gitignore"), "nested/\n"); expect(await f.paths((await f.capture())!)).toEqual([".gitignore"]); expect(observation.reads).toEqual([]);
});

it("checks Git worktree/subdirectory candidates using the effective source repository rules", async () => {
  const f = await fixture(); await mkdir(join(f.cwd, "sub")); await writeFile(join(f.cwd, "sub/file"), "old"); await g(f.cwd, "add", "."); await g(f.cwd, "commit", "-m", "synthetic");
  await writeFile(join(f.cwd, ".gitignore"), "sub/file\n"); expect(await f.paths((await f.capture({ workspace: join(f.cwd, "sub") }))!)).toEqual([]);
  const linked = join(f.root, "linked"); await g(f.cwd, "worktree", "add", "-b", "fixture", linked); await writeFile(join(linked, ".gitignore"), "sub/file\n");
  expect(await f.paths((await f.capture({ workspace: linked }))!)).toEqual([".gitignore"]);
});

it("treats no ignore matches as success without relaxing other Git failures", async () => {
  const f = await fixture(); await writeFile(join(f.cwd, "keep"), "ordinary"); expect(await f.paths((await f.capture())!)).toEqual(["keep"]);
  await expect(backupGit(["rev-parse", "--verify", "nonexistent-ref"], f.cwd)).rejects.toThrow("Git backup command failed");
});

it("does not publish a snapshot when the ignore check fails; prior snapshots and source index survive", async () => {
  const f = await fixture(); await writeFile(join(f.cwd, "file"), "old"); await g(f.cwd, "add", "file"); const first = (await f.capture())!, index = await readFile(join(f.cwd, ".git/index"));
  observation.failIgnore = true; await expect(f.capture()).rejects.toThrow("synthetic ignore failure"); observation.failIgnore = false;
  expect(await f.store.list(f.cwd)).toEqual([first]); expect(await f.blob(first, "file")).toBe("old"); expect(await readFile(join(f.cwd, ".git/index"))).toEqual(index);
  const aborted = new AbortController(); aborted.abort(); await expect(f.capture({ signal: aborted.signal })).rejects.toMatchObject({ name: "AbortError" }); expect(await f.store.list(f.cwd)).toEqual([first]);
});
