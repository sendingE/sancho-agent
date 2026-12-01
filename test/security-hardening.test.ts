import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { analyzeShell } from "../src/security/shell-analysis.js";
import { BuiltinPermissionPolicy } from "../src/security/builtin-permission-policy.js";
import type { NormalizedToolCall } from "../src/security/types.js";

const roots: string[] = [];
afterEach(async () => { for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture() { const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-hardening-"))); roots.push(root); return root; }
const call = (command: string) => ({ callId: "call", name: "run_command", arguments: { command }, rawArguments: JSON.stringify({ command }) });
describe("safety rules and reusable approvals", () => {
  it("denies root/home/workspace deletion across quoting, wrappers and split flags", async () => {
    const cwd = await fixture();
    for (const command of ["rm -r -f /", "/bin/rm --recursive --force /", "sudo rm -rf /", "rm -rf .", `rm -rf '${cwd}'`, `rm -rf '${homedir()}'`, "rm -rf $TARGET", "diskutil eraseDisk APFS New /dev/disk99"]) {
      expect((await analyzeShell(command, cwd)).deny, command).toBeDefined();
    }
  });
  it("does not offer reusable grants for deletion, compound commands or scripts", async () => {
    const cwd = await fixture(), tools = new BuiltinTools(), policy = new SessionPermissionPolicy("s", cwd);
    for (const command of ["rm -rf build", "git reset --hard", "rg --pre ./filter test", "echo ok; echo again", "node task.js"]) {
      const normalized = await tools.normalizeToolCall(call(command), { cwd, sessionId: "s", runId: "r" });
      expect(normalized.shell?.highRisk).toBe(true); expect(policy.canGrantCommand(normalized)).toBe(false);
    }
    for (const command of ["./ls", "npm test"]) {
      const normalized = await tools.normalizeToolCall(call(command), { cwd, sessionId: "s", runId: "r" });
      expect(normalized.shell).toMatchObject({ highRisk: false, trustable: false });
      expect(policy.canGrantCommand(normalized)).toBe(false);
    }
    const safe = await tools.normalizeToolCall(call("echo safe"), { cwd, sessionId: "s", runId: "r" });
    expect(policy.canGrantCommand(safe)).toBe(true);
  });
  it("requires explicit approval despite an allow-all policy", async () => {
    const cwd = await fixture(), tools = new BuiltinTools(), approve = vi.fn(async () => false);
    const base = new BuiltinPermissionPolicy();
    const policy = { version: base.version, check: (value: NormalizedToolCall) => { const decision = base.check(value, { sessionId: "s", runId: "r", profile: "workspace-write" }); return decision.outcome === "ask" ? { ...decision, outcome: "allow" as const } : decision; } };
    await new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve } }).execute([call("rm -rf build")]);
    expect(approve).toHaveBeenCalledOnce(); expect(approve.mock.calls[0]?.[2]).toMatchObject({ requireExplicit: true });
  });
  it("rejects script content changes made while approval was pending", async () => {
    const cwd = await fixture(); await writeFile(join(cwd, "task.sh"), "echo before");
    const sandbox = { execute: vi.fn(), processes: () => [], stop: async () => {} };
    const tools = new BuiltinTools({ sandbox });
    const batch = await new ToolExecutor({ tools, context: { cwd, approve: async () => { await writeFile(join(cwd, "task.sh"), "echo changed"); return true; } } }).execute([call("sh task.sh")]);
    expect(batch.results[0]?.output).toContain("changed after"); expect(sandbox.execute).not.toHaveBeenCalled();
  });
  it("does not execute if permissions were revoked while approval was pending", async () => {
    const cwd = await fixture(), tools = new BuiltinTools(), policy = new SessionPermissionPolicy("s", cwd);
    const batch = await new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "s", context: { cwd, approve: async () => { policy.revoke(); return true; } } }).execute([call("echo safe")]);
    expect(batch.results[0]?.output).toContain("Permissions changed");
    expect(tools.isWorkspaceTrusted(await tools.normalizeToolCall(call("echo safe"), { cwd, sessionId: "s", runId: "r" }))).toBe(false);
  });
  it("fails closed if the sandbox cannot launch, without running on the host", async () => {
    const cwd = await fixture();
    const tools = new BuiltinTools({ sandbox: { execute: async () => { throw new Error("sandbox unavailable"); }, processes: () => [], stop: async () => {} } });
    const batch = await new ToolExecutor({ tools, context: { cwd, approve: async () => true } }).execute([call("echo fixture")]);
    expect(batch.results[0]).toEqual({ ok: false, output: "sandbox unavailable" });
  });
});
