import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageMaintenance } from "../src/storage/maintenance.js";
import { ToolOutputStore } from "../src/storage/tool-output.js";
import { recordTemporaryOwner } from "../src/storage/temporary-owner.js";
import { atomicWrite, digest, withFileLock } from "../src/storage/files.js";

vi.mock("node:fs/promises", async original => { const fs = await original<typeof import("node:fs/promises")>(); return { ...fs, rename: vi.fn(fs.rename) }; });
const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const roots: string[] = [];
beforeEach(() => { vi.mocked(rename).mockImplementation(fs.rename); });
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() { const root = await mkdtemp(join(tmpdir(), "sancho-a05-failure-")); roots.push(root); const home = join(root, "home"), temp = join(root, "tmp"); await mkdir(home); await mkdir(temp); return { root, home, temp }; }
const failedWrite = () => Object.assign(new Error("synthetic storage failure"), { code: "ENOSPC" });

describe("A05 failed storage and cross-process boundaries", () => {
  it("keeps an original journal byte-for-byte when atomic publication fails", async () => {
    const f = await fixture(), path = join(f.home, "sessions/session.jsonl"); await mkdir(join(f.home, "sessions"));
    const timestamp = "2020-01-01T00:00:00.000Z", base = { version: 1, sessionId: "session", timestamp };
    const original = [
      { ...base, id: "first", type: "tool_audit", details: { schemaVersion: 1, executionId: "e", callId: "c", runId: "r", stage: "requested", sequence: 1, occurredAt: timestamp } },
      { ...base, id: "last", type: "tool_audit", details: { schemaVersion: 1, executionId: "e", callId: "c", runId: "r", stage: "settled", sequence: 2, occurredAt: timestamp, details: { outcome: "succeeded" } } },
      { ...base, id: "chat", type: "user_message", details: { message: "keep this" } },
    ].map(r => JSON.stringify(r) + "\n").join(""); await writeFile(path, original);
    const manager = new StorageMaintenance(f.home, { temporaryRoot: f.temp }), preview = await manager.preview();
    vi.mocked(rename).mockImplementation(async (from, to) => { if (String(to) === path) throw failedWrite(); return fs.rename(from, to); });
    const result = await manager.clean(preview); expect(result.failed).toHaveLength(1); expect(result.reclaimedBytes).toBe(0); expect(await readFile(path, "utf8")).toBe(original);
  });
  it("degrades to preview if output metadata fails after the text write", async () => {
    const f = await fixture(), capture = new ToolOutputStore(f.home, "s").capture(); capture.append("safe line\n".repeat(10000));
    vi.mocked(rename).mockImplementation(async (from, to) => { if (String(to).endsWith(capture.id + ".json")) throw failedWrite(); return fs.rename(from, to); });
    const result = await capture.snapshot(true); expect(result.output).toContain("Could not save the full output"); expect(result.outputRef).toBeUndefined();
    expect(await readFile(join(f.home, "tool-results/s", capture.id + ".txt"), "utf8")).toContain("safe line");
  });
  it("never propagates new owner metadata I/O failure into a command kill branch", async () => {
    const f = await fixture(); vi.mocked(rename).mockRejectedValue(failedWrite());
    await expect(recordTemporaryOwner(f.home, join(f.temp, "sancho-sandbox-test"), "sandbox", 123)).resolves.toBeUndefined();
  });
  it("never steals a lock with an unreadable owner", async () => {
    const f = await fixture(), path = join(f.home, "file"), lock = join(f.home, ".sancho-locks", digest(resolve(path)) + ".lock");
    await mkdir(lock, { recursive: true }); await writeFile(join(lock, "owner.json"), "BROKEN");
    const action = vi.fn(async () => {}); await expect(withFileLock(path, action, 25)).rejects.toThrow("owner is unknown"); expect(action).not.toHaveBeenCalled();
  });
  it("serializes two actual Node processes rather than relying on an in-memory mutex", async () => {
    const f = await fixture(), path = join(f.home, "shared"), module = resolve("src/storage/files.ts");
    const program = `import { withFileLock, atomicWrite } from ${JSON.stringify(module)}; await withFileLock(${JSON.stringify(path)}, async()=>{process.stdout.write('LOCKED\\n'); await new Promise(r=>process.stdin.once('data',r)); await atomicWrite(${JSON.stringify(f.home)},${JSON.stringify(path)},'child');});`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: f.root } });
    let error = ""; child.stderr.on("data", chunk => { error += String(chunk); });
    const exited = once(child, "exit");
    try {
      await once(child.stdout, "data");
      let entered = false;
      const parent = withFileLock(path, async () => { entered = true; expect(await readFile(path, "utf8")).toBe("child"); await atomicWrite(f.home, path, "parent"); });
      await new Promise(resolveWait => setTimeout(resolveWait, 50)); expect(entered).toBe(false);
      child.stdin.end("finish\n"); await parent; expect((await exited)[0], error).toBe(0);
      expect(await readFile(path, "utf8")).toBe("parent");
    } finally { if (child.exitCode === null) child.kill(); await exited; }
  }, 10000);
});
