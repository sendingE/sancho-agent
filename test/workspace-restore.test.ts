import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { backupCli } from "../src/backup/cli.js";
import { WorkspaceRestore } from "../src/backup/restore.js";
import * as fileOperations from "../src/backup/restore-files.js";
import { WorkspaceBackupStore } from "../src/backup/store.js";
import { digest, leaseSession } from "../src/storage/files.js";

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("explicit workspace restore", () => {
  let temporary: string, workspace: string, home: string;
  let store: WorkspaceBackupStore, restore: WorkspaceRestore;
  const write = (path: string, value: string) => writeFile(join(workspace, path), value);
  const read = (path: string) => readFile(join(workspace, path), "utf8");
  const capture = async () => {
    const snapshot = await store.capture({ workspace, sessionId: "fixture", runId: "run", callId: "call", tool: "run_command" });
    expect(snapshot).toBeDefined();
    return { kind: "snapshot" as const, id: snapshot!.id };
  };
  beforeEach(async () => {
    temporary = await realpath(await mkdtemp(join(tmpdir(), "sancho-restore-")));
    workspace = join(temporary, "workspace"); home = join(temporary, "home");
    await mkdir(workspace); await mkdir(home);
    store = new WorkspaceBackupStore(home); restore = new WorkspaceRestore(store);
    await store.configure(workspace, "on");
  });
  afterEach(async () => {
    vi.useRealTimers(); vi.restoreAllMocks();
    await rm(temporary, { force: true, recursive: true });
  });

  test("non-Git preview is read-only; exact confirmation restores selected files and makes a separate undo", async () => {
    await mkdir(join(workspace, "sub"));
    await write("sub/my file.txt", "before"); await write("other", "other before");
    const snap = await capture();
    await write("sub/my file.txt", "edited"); await write("other", "other edited"); await write("new", "new");
    const preview = await restore.preview(workspace, snap, ["sub/my file.txt"]);
    expect(preview.files[0]).toMatchObject({ path: "sub/my file.txt", disposition: "possible_manual_edit" });
    expect(await read("sub/my file.txt")).toBe("edited");
    await expect(restore.apply(workspace, preview.token, ["other"])).rejects.toThrow(/exact/);
    const applied = await restore.apply(workspace, preview.token, ["sub/my file.txt"]);
    expect(applied).toMatchObject({ phase: "applied", files: [{ path: "sub/my file.txt", phase: "applied" }] });
    expect(await read("sub/my file.txt")).toBe("before"); expect(await read("other")).toBe("other edited"); expect(await read("new")).toBe("new");
    await expect(restore.apply(workspace, preview.token, ["sub/my file.txt"])).rejects.toThrow();
    const undone = await restore.preview(workspace, { kind: "receipt", id: applied.id! }, ["sub/my file.txt"]);
    expect((await restore.apply(workspace, undone.token, ["sub/my file.txt"])).phase).toBe("applied");
    expect(await read("sub/my file.txt")).toBe("edited");
  });

  test("Git workspace restore recreates a missing leaf and its executable bit without writing HEAD or index", async () => {
    const git = (args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: ["ignore", "pipe", "ignore"] });
    git(["init", "--template="]);
    await write("script", "sample"); await chmod(join(workspace, "script"), 0o700); git(["add", "script"]);
    const before = await Promise.all([read(".git/HEAD"), readFile(join(workspace, ".git/index"))]);
    const snap = await capture(); await unlink(join(workspace, "script"));
    const preview = await restore.preview(workspace, snap, ["script"]);
    expect(preview.files[0]?.disposition).toBe("restore_missing_file");
    const applied = await restore.apply(workspace, preview.token, ["script"]);
    expect(await read("script")).toBe("sample"); expect((await stat(join(workspace, "script"))).mode & 0o777).toBe(0o700);
    const undo = await restore.preview(workspace, { kind: "receipt", id: applied.id! }, ["script"]);
    expect(undo.files[0]?.disposition).toBe("remove_created_file");
    await restore.apply(workspace, undo.token, ["script"]);
    await expect(read("script")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await Promise.all([read(".git/HEAD"), readFile(join(workspace, ".git/index"))])).toEqual(before);
  });

  test("checks the whole selection again before any write, including a same-content file replacement", async () => {
    await write("a", "old a"); await write("b", "old b");
    const snap = await capture(); await write("a", "new a"); await write("b", "new b");
    const preview = await restore.preview(workspace, snap, ["a", "b"]);
    await write("replacement", "new b"); await rename(join(workspace, "replacement"), join(workspace, "b"));
    await expect(restore.apply(workspace, preview.token, ["a", "b"])).rejects.toThrow(/changed since/);
    expect(await read("a")).toBe("new a"); expect(await read("b")).toBe("new b");
  });

  test("does not traverse linked parents, hardlinks, snapshot links, .git, or paths absent from the snapshot", async () => {
    await mkdir(join(workspace, "nested")); await write("nested/file", "saved");
    await symlink("nested/file", join(workspace, "snaplink")); await write("plain", "plain");
    const snap = await capture();
    await expect(restore.preview(workspace, snap, ["../other"])).rejects.toThrow(/relative/);
    await expect(restore.preview(workspace, snap, [".GiT/config"])).rejects.toThrow(/metadata/);
    await expect(restore.preview(workspace, snap, ["plain", "PLAIN"])).rejects.toThrow(/aliased/);
    await expect(restore.preview(workspace, snap, ["snaplink"])).rejects.toThrow();
    await expect(restore.preview(workspace, snap, ["unknown"])).rejects.toThrow(/recorded/);
    const preview = await restore.preview(workspace, snap, ["nested/file"]);
    const outside = join(temporary, "outside"); await mkdir(outside); await writeFile(join(outside, "file"), "outside");
    await rename(join(workspace, "nested"), join(workspace, "renamed"));
    await symlink(outside, join(workspace, "nested"));
    await expect(restore.apply(workspace, preview.token, ["nested/file"])).rejects.toThrow();
    expect(await readFile(join(outside, "file"), "utf8")).toBe("outside");
    await link(join(workspace, "plain"), join(workspace, "alias"));
    await expect(restore.preview(workspace, snap, ["plain"])).rejects.toThrow(/single-link/);
  });

  test("refuses an active overlapping persistent session and allows the same preview after closing", async () => {
    await mkdir(join(workspace, "sub")); await write("sub/file", "old");
    const snap = await capture(); await write("sub/file", "new");
    const preview = await restore.preview(workspace, snap, ["sub/file"]);
    const release = await leaseSession(home, "active", undefined, { id: "active-lease", workspace: join(workspace, "sub") });
    try {
      await expect(restore.apply(workspace, preview.token, ["sub/file"])).rejects.toThrow(/Close active Sancho sessions/);
      expect(await read("sub/file")).toBe("new");
    } finally { await release(); }
    expect((await restore.apply(workspace, preview.token, ["sub/file"])).phase).toBe("applied");
  });

  test("saves before-images and rolls back an earlier file on a later write failure", async () => {
    await write("a", "old a"); await write("b", "old b");
    const snap = await capture(); await write("a", "current a"); await write("b", "current b");
    const preview = await restore.preview(workspace, snap, ["a", "b"]);
    const replace = fileOperations.replaceFile;
    vi.spyOn(fileOperations, "replaceFile").mockImplementation((...args) => {
      if (args[2] === "b") throw new Error("simulated write failure");
      replace(...args);
    });
    const result = await restore.apply(workspace, preview.token, ["a", "b"]);
    expect(result).toMatchObject({ phase: "rolled_back", files: [{ path: "a", phase: "reverted" }, { path: "b", phase: "not_started" }] });
    expect(await read("a")).toBe("current a"); expect(await read("b")).toBe("current b");
    expect(await restore.status(workspace, result.id!)).toMatchObject({ phase: "rolled_back" });
  });

  test("reports incomplete rollback when a new manual edit prevents compensation and retains a usable receipt", async () => {
    await write("a", "old a"); await write("b", "old b");
    const snap = await capture(); await write("a", "current a"); await write("b", "current b");
    const preview = await restore.preview(workspace, snap, ["a", "b"]);
    const replace = fileOperations.replaceFile;
    const inject = vi.spyOn(fileOperations, "replaceFile").mockImplementation((...args) => {
      if (args[2] === "b") { writeFileSync(join(workspace, "a"), "intervening user edit"); throw new Error("simulated write failure"); }
      replace(...args);
    });
    const result = await restore.apply(workspace, preview.token, ["a", "b"]);
    expect(result).toMatchObject({ phase: "rollback_incomplete", files: [{ path: "a", phase: "unconfirmed" }, { path: "b", phase: "not_started" }] });
    expect(await read("a")).toBe("intervening user edit");
    inject.mockRestore();
    const undo = await restore.preview(workspace, { kind: "receipt", id: result.id! }, ["a"]);
    expect(undo.files[0]?.disposition).toBe("possible_manual_edit");
    await restore.apply(workspace, undo.token, ["a"]);
    expect(await read("a")).toBe("current a");
  });

  test("CLI uses literal argv and returns content-free previews and receipts", async () => {
    await write("named file", "unsent original bytes"); const snap = await capture(); await write("named file", "later");
    const output = vi.fn();
    await backupCli(["restore-preview", snap.id, "--cwd", workspace, "--", "named file"], store, output);
    const preview = JSON.parse(output.mock.calls[0]![0]);
    expect(output.mock.calls[0]![0]).not.toContain("unsent original bytes");
    await backupCli(["restore-inspect", preview.token, "--cwd", workspace, "--", "named file"], store, output);
    expect(JSON.parse(output.mock.calls[1]![0])).toMatchObject({ current: { text: "later" }, target: { text: "unsent original bytes" } });
    await expect(backupCli(["restore-inspect", preview.token, "nope", "--cwd", workspace], store, output)).rejects.toThrow(/not selected/);
    await backupCli(["restore-apply", preview.token, "--cwd", workspace, "--", "named file"], store, output);
    const receipt = JSON.parse(output.mock.calls[2]![0]);
    expect(receipt).toMatchObject({ phase: "applied" }); expect(await read("named file")).toBe("unsent original bytes");
    await backupCli(["restore-status", receipt.id, "--cwd", workspace], store, output);
    expect(JSON.parse(output.mock.calls[3]![0])).toMatchObject({ phase: "applied" });
    await backupCli(["restore-list", "--cwd", workspace], store, output);
    expect(JSON.parse(output.mock.calls[4]![0])).toMatchObject([{ id: receipt.id, phase: "applied" }]);
    expect(output.mock.calls[4]![0]).not.toContain("unsent original bytes");
  });

  test("retains file changes when the preview expires", async () => {
    await write("a", "old"); const snap = await capture(); await write("a", "current");
    const preview = await restore.preview(workspace, snap, ["a"]);
    vi.spyOn(Date, "now").mockReturnValue(new Date(preview.expiresAt).valueOf() + 1);
    await expect(restore.apply(workspace, preview.token, ["a"])).rejects.toThrow(/expired/);
    expect(await read("a")).toBe("current");
  });

  test("blocks a separately named Git metadata directory within a workspace", async () => {
    await write("ordinary", "old"); const snap = await capture();
    const directory = join(workspace, "git-metadata");
    execFileSync("git", ["init", "--template=", "--separate-git-dir", directory], { cwd: workspace, stdio: "ignore" });
    const previous = await read("git-metadata/HEAD");
    await expect(restore.preview(workspace, snap, ["git-metadata/HEAD"])).rejects.toThrow(/metadata/);
    expect(await read("git-metadata/HEAD")).toBe(previous);
  });

  test("undo cannot remove a replacement or a file whose creation the receipt did not verify", async () => {
    await write("file", "snapshot bytes"); const snap = await capture(); await unlink(join(workspace, "file"));
    const plan = await restore.preview(workspace, snap, ["file"]);
    const result = await restore.apply(workspace, plan.token, ["file"]);
    const receipt = { kind: "receipt" as const, id: result.id! };
    const receiptFile = join(home, "workspace-restore", digest(workspace), "receipts", `${receipt.id}.json`);
    const raw = JSON.parse(await readFile(receiptFile, "utf8"));
    await write("file", "manual bytes");
    await expect(restore.preview(workspace, receipt, ["file"])).rejects.toThrow(/no longer matches/);
    for (const phase of ["attempting", "unconfirmed", "reverted"]) {
      const row = { ...raw.files[0], phase };
      if (phase !== "reverted") delete row.after;
      await writeFile(receiptFile, JSON.stringify({ ...raw, phase: "in_progress", files: [row] }));
      await expect(restore.preview(workspace, receipt, ["file"])).rejects.toThrow(/verified creation/);
    }
    expect(await read("file")).toBe("manual bytes");
  });

  test("refuses malformed before images that no longer match the stored bytes, mode or absence", async () => {
    await write("file", "original"); const snap = await capture(); await write("file", "later");
    const plan = await restore.preview(workspace, snap, ["file"]);
    const result = await restore.apply(workspace, plan.token, ["file"]);
    const receipt = { kind: "receipt" as const, id: result.id! };
    const receiptFile = join(home, "workspace-restore", digest(workspace), "receipts", `${receipt.id}.json`);
    const raw = JSON.parse(await readFile(receiptFile, "utf8"));
    for (const before of [null, { ...raw.files[0].before, data: Buffer.from("mismatch").toString("base64") },
      { ...raw.files[0].before, mode: raw.files[0].before.mode ^ 0o100 }]) {
      await writeFile(receiptFile, JSON.stringify({ ...raw, files: [{ ...raw.files[0], before }] }));
      await expect(restore.preview(workspace, receipt, ["file"])).rejects.toThrow(/do not match/);
    }
    expect(await read("file")).toBe("original");
  });

  test("reserves the 32nd receipt for recovery and refuses more writes after it is used", async () => {
    await write("file", "original"); const snap = await capture(); await write("file", "later");
    await write("extra", "outside the selection");
    const plan = await restore.preview(workspace, snap, ["file"]);
    const result = await restore.apply(workspace, plan.token, ["file"]);
    const directory = join(home, "workspace-restore", digest(workspace), "receipts");
    const initial = JSON.parse(await readFile(join(directory, `${result.id}.json`), "utf8"));
    for (let count = 1; count < 31; count++) {
      const id = randomUUID();
      await writeFile(join(directory, `${id}.json`), JSON.stringify({ ...initial, id }));
    }
    await write("file", "manual");
    const next = await restore.preview(workspace, snap, ["file"]);
    await expect(restore.apply(workspace, next.token, ["file"])).rejects.toThrow(/receipt limit/);
    expect(await read("file")).toBe("manual");
    const undo = await restore.preview(workspace, { kind: "receipt", id: result.id! }, ["file"]);
    const undone = await restore.apply(workspace, undo.token, ["file"]);
    expect(await read("file")).toBe("later");
    const afterUndo = await restore.preview(workspace, { kind: "receipt", id: undone.id! }, ["file"]);
    await expect(restore.apply(workspace, afterUndo.token, ["file"])).rejects.toThrow(/receipt limit/);
    expect(await read("file")).toBe("later");
    expect(await read("extra")).toBe("outside the selection");
    expect(await restore.list(workspace)).toHaveLength(32);
  });
});
