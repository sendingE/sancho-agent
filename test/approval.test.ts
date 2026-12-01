import { mkdtemp, realpath, writeFile, rm, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { approvalPresentation, fileDiff, readWriteTarget } from "../src/security/approval.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { analyzeShell } from "../src/security/shell-analysis.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function temp() { const root = await mkdtemp(join(tmpdir(), "sancho-approval-")); roots.push(root); return root; }

describe("approval previews and scope", () => {
  it("trusts only the exact command/arguments/shell/workspace and retains safety rules", async () => {
    const root = await temp(), tools = new BuiltinTools();
    const normalize = (command: string, timeout_ms = 30000, callId = "1") => tools.normalizeToolCall(
      { callId, name: "run_command", arguments: { command, timeout_ms }, rawArguments: "" }, { cwd: root, sessionId: "s", runId: "r" });
    const call = await normalize("echo safe"), policy = new SessionPermissionPolicy("s", call.cwd);
    const context = { sessionId: "s", runId: "r", profile: "workspace-write" as const };
    policy.setPreset("review");
    policy.grantCommand(call);
    expect(policy.check(await normalize("echo safe", 30000, "new-call"), context).outcome).toBe("allow");
    for (const command of ["echo safe && echo other", "echo safe; echo other", "echo safer", " echo safe", "echo safe\necho other"]) {
      expect(policy.check(await normalize(command), context).outcome).toBe("ask");
    }
    expect(policy.check(await normalize("echo safe", 120000), context).outcome).toBe("ask");
    expect(policy.check({ ...call, executable: { ...call.executable!, path: "/bin/bash" } }, context).outcome).toBe("ask");
    expect(policy.check({ ...call, cwd: "/another" }, context).outcome).toBe("ask");
    expect(policy.check(call, { ...context, sessionId: "other" }).outcome).toBe("ask");
    expect(policy.check(call, { ...context, profile: "restricted" }).outcome).toBe("deny");
    const forbidden = await normalize("rm -rf /");
    expect(policy.canGrantCommand(forbidden)).toBe(false);
    expect(() => policy.grantCommand(forbidden)).toThrow();
    expect(policy.check(forbidden, context).outcome).toBe("deny");
    const grants = policy.commands; grants[0]!.command = "modified copy";
    expect(policy.commands[0]!.command).toBe("echo safe");
    policy.revokeCommand(policy.commands[0]!.id);
    expect(policy.check(call, context).outcome).toBe("ask");
    policy.grantCommand(call); policy.revoke();
    expect(policy.commands).toEqual([]);
  });
  it("shows new, empty, changed and trailing-newline-only files without inventing a diff", () => {
    expect(fileDiff("", "a\nb\n")).toMatchObject({ added: 2, removed: 0 });
    expect(fileDiff("a\n", "")).toMatchObject({ added: 0, removed: 1 });
    expect(fileDiff("a\nb\nc\n", "a\nB\nc\n")).toMatchObject({ added: 1, removed: 1, truncated: false });
    expect(fileDiff("a", "a\n")).toMatchObject({ added: 0, removed: 0, newlineChanged: true });
    expect(fileDiff("a\n", "a\n")).toMatchObject({ added: 0, removed: 0, newlineChanged: false });
    expect(fileDiff("\uFEFFa", "a")).toMatchObject({ bomChanged: true });
  });
  it("bounds minified and very long diff previews", () => {
    expect(fileDiff("", "a".repeat(10000))).toMatchObject({ truncated: true });
    const result = fileDiff("", "a\n".repeat(10000));
    expect(result.lines.length).toBeLessThanOrEqual(120);
    expect(result.truncated).toBe(true);
    expect(result.added).toBe(10000);
  });
  it("never previews a final symlink, oversized file or binary as ordinary text", async () => {
    const root = await temp(), path = join(root, "file");
    expect(await readWriteTarget(path)).toBeNull();
    await writeFile(path, "hello");
    expect(await readWriteTarget(path)).toMatchObject({ content: "hello" });
    await writeFile(path, "\uFEFFhello");
    expect(await readWriteTarget(path)).toMatchObject({ content: "\uFEFFhello" });
    await symlink(path, join(root, "link"));
    await expect(readWriteTarget(join(root, "link"))).rejects.toThrow();
    await writeFile(path, Buffer.from([0, 1, 2]));
    await expect(readWriteTarget(path)).rejects.toThrow("Binary files cannot be overwritten");
    await writeFile(path, Buffer.alloc(1024 * 1024 + 1, 65));
    await expect(readWriteTarget(path)).rejects.toThrow("1 MiB");
  });
  it("session grants cannot override restricted mode, another workspace or protected metadata", async () => {
    const root = await temp();
    const tools = new BuiltinTools();
    const call = await tools.normalizeToolCall({ callId: "1", name: "write_file", arguments: { path: "file", content: "test" }, rawArguments: "" }, { cwd: root, sessionId: "s", runId: "r" });
    const policy = new SessionPermissionPolicy("s", call.cwd);
    policy.setPreset("review");
    policy.grant();
    expect(policy.check(call, { sessionId: "s", runId: "r", profile: "workspace-write" }).outcome).toBe("allow");
    expect(policy.check(call, { sessionId: "s", runId: "r", profile: "restricted" }).outcome).toBe("deny");
    expect(policy.check(call, { sessionId: "other", runId: "r", profile: "workspace-write" }).outcome).toBe("ask");
    expect(policy.canGrant({ ...call, cwd: "/another" })).toBe(false);
    expect(policy.canGrant({ ...call, effects: { ...call.effects, writes: [join(root, "..", "outside")] } })).toBe(false);
    const protectedCall = { ...call, effects: { ...call.effects, writes: [join(root, ".git", "config")] } };
    expect(policy.check(protectedCall, { sessionId: "s", runId: "r", profile: "workspace-write" }).outcome).toBe("deny");
    policy.revoke();
    expect(policy.check(call, { sessionId: "s", runId: "r", profile: "workspace-write" }).outcome).toBe("ask");
  });
  it("applies four approval modes after independent safety and workspace rules", async () => {
    const root = await temp(), tools = new BuiltinTools();
    const context = { sessionId: "s", runId: "r", profile: "workspace-write" as const };
    const normalize = (name: string, args: Record<string, unknown>) => tools.normalizeToolCall(
      { callId: crypto.randomUUID(), name, arguments: args, rawArguments: "" }, { ...context, cwd: root });
    const write = await normalize("write_file", { path: "note.txt", content: "new" });
    const policy = new SessionPermissionPolicy("s", write.cwd);
    const command = await normalize("run_command", { command: "echo safe" });
    const unknown = await normalize("run_command", { command: "rg --version" });
    const risky = await normalize("run_command", { command: "rm note.txt" });
    const outbound = await normalize("run_command", { command: "echo safe", network: "outbound" });
    const server = await normalize("run_command", { command: "echo safe", network: "server" });
    expect(unknown.shell).toMatchObject({ highRisk: false, lowRisk: false, trustable: false });
    expect(risky.shell).toMatchObject({ highRisk: true, lowRisk: false, trustable: false });
    expect(policy.preset).toBe("manual");
    expect(policy.check(write, context).outcome).toBe("ask");
    expect(policy.check(await normalize("list_files", {}), context)).toMatchObject({ outcome: "ask", reasonCode: "manual_requires_approval" });
    policy.grant();
    policy.grantCommand(command);
    expect(policy.check(write, context).outcome).toBe("ask");
    expect(policy.check(command, context).outcome).toBe("ask");
    const initialRevision = policy.revision;
    const initialPresetRevision = policy.presetRevision;
    policy.setPreset("auto-edit");
    expect(policy.presetRevision).toBe(initialPresetRevision + 1);
    expect(policy.revision).toBe(initialRevision);
    expect(policy.check(write, context)).toMatchObject({ outcome: "allow", reasonCode: "preset_workspace_edits" });
    expect(policy.check(command, context)).toMatchObject({ outcome: "allow", reasonCode: "preset_safe_command" });
    expect(policy.check(await normalize("run_command", { command: "git status" }), context)).toMatchObject({ outcome: "allow", reasonCode: "preset_safe_command" });
    expect(policy.check(unknown, context)).toMatchObject({ outcome: "ask", reasonCode: "shell_requires_approval" });
    expect(policy.check(risky, context)).toMatchObject({ outcome: "ask", reasonCode: "high_risk_requires_approval" });
    policy.setPreset("auto");
    expect(policy.check(command, context).outcome).toBe("allow");
    expect(policy.check(unknown, context)).toMatchObject({ outcome: "ask", reasonCode: "model_review_required" });
    expect(policy.check(risky, context)).toMatchObject({ outcome: "ask", reasonCode: "high_risk_requires_approval" });
    policy.setPreset("full-allow");
    expect(policy.check(risky, context)).toMatchObject({ outcome: "allow", reasonCode: "preset_full_allow" });
    expect(policy.check(outbound, context)).toMatchObject({ outcome: "allow", reasonCode: "preset_full_allow" });
    expect(policy.check(server, context)).toMatchObject({ outcome: "allow", reasonCode: "preset_full_allow" }); // The executor retains the separate listener approval.
    expect(policy.check(write, { ...context, profile: "restricted" }).outcome).toBe("deny");
    expect(policy.check(await normalize("write_file", { path: ".git/config", content: "new" }), context).outcome).toBe("deny");

    policy.setRules({ version: 1, rules: [{ id: "rule", resource: "file_write", target: "note.txt", action: "deny" }] });
    expect(policy.check(write, context).outcome).toBe("deny");
    policy.setRules({ version: 1, rules: [{ id: "rule", resource: "command", target: "rm note.txt", action: "ask" }] });
    expect(policy.check(risky, context)).toMatchObject({ outcome: "ask", reasonCode: "configured_ask" });
    policy.setRules({ version: 1, rules: [{ id: "rule", resource: "file_write", target: "note.txt", action: "allow" }] });
    policy.setPreset("manual");
    expect(policy.check(write, context).outcome).toBe("ask");
    policy.grant();
    policy.grantCommand(command);
    policy.setPreset("read-only");
    expect(policy.check(write, context).outcome).toBe("deny");
    expect(policy.check(command, context).outcome).toBe("deny");
    expect(policy.canGrant(write)).toBe(false);
    expect(policy.canGrantCommand(command)).toBe(false);
    await writeFile(join(root, "note.txt"), "existing");
    expect(policy.check(await normalize("read_file", { path: "note.txt" }), context).outcome).toBe("allow");
    expect(policy.check(await normalize("list_files", {}), context).outcome).toBe("allow");
    expect(policy.check(await normalize("read_tool_output", { output_id: crypto.randomUUID() }), context).outcome).toBe("allow");
    expect(policy.check(await normalize("list_credentials", {}), context).outcome).toBe("deny");
    expect(policy.check(await normalize("run_command", { command: "echo safe", network: "outbound" }), context).outcome).toBe("deny");
    policy.setPreset("review");
    expect(policy.check(command, context)).toMatchObject({ outcome: "allow", reasonCode: "session_command" });
  });
  it("recognizes literal Git status without trusting overrides, paths or compound forms", async () => {
    const root = await temp();
    for (const command of ["git status", "git --no-optional-locks status --porcelain=v2 -z", "git status -sb"]) {
      expect(await analyzeShell(command, root)).toMatchObject({ trustable: false, lowRisk: true, highRisk: false });
    }
    for (const command of ["git -c core.fsmonitor=custom status", "git --config-env=core.fsmonitor=HOOK status", "git --exec-path=./tools status", "git status && echo ok"]) {
      expect(await analyzeShell(command, root)).toMatchObject({ trustable: false, lowRisk: false, highRisk: true });
    }
    for (const command of ["./git status", "git -C subdir status", "git status -- path", "git status --ignored"]) {
      expect(await analyzeShell(command, root)).toMatchObject({ trustable: false, lowRisk: false, highRisk: false });
    }
  });
  it("fingerprints an absolute Git invocation up to the file size limit", async () => {
    const root = await temp();
    const git = join(root, "git");
    await writeFile(git, "fixture for shell analysis");
    // Exercise the system path with known file contents and size on either CI runner.
    const inspect = () => {
      vi.mocked(realpath).mockResolvedValueOnce(git);
      return analyzeShell("/usr/bin/git status --short", root);
    };
    expect(await inspect()).toMatchObject({
      trustable: false, lowRisk: true, highRisk: false,
      scriptHashes: [expect.stringMatching(/\/git:\d+:\d+:[a-f0-9]{64}$/)],
    });
    expect(await analyzeShell(`"${git}" status --short`, root)).toMatchObject({
      trustable: false, lowRisk: false, highRisk: false,
    });
    await truncate(git, 2 * 1024 * 1024 + 1);
    expect(await inspect()).toMatchObject({
      trustable: false, lowRisk: false, highRisk: true, scriptHashes: [],
    });
  });
  it("describes ordinary manual approvals without displaying contents or search strings", async () => {
    const root = await temp(), tools = new BuiltinTools();
    await writeFile(join(root, "note.txt"), "private file contents");
    const read = { callId: "file", name: "read_file", arguments: { path: "note.txt" }, rawArguments: "" };
    const output = { callId: "output", name: "read_tool_output", arguments: { output_id: crypto.randomUUID(), query: "private search string" }, rawArguments: "" };
    const context = { cwd: root, sessionId: "s", runId: "r" };
    const readCard = await approvalPresentation(read, await tools.normalizeToolCall(read, context), false);
    expect(readCard).toMatchObject({ command: "note.txt", english: { title: "Allow reading this file?" } });
    expect(JSON.stringify(readCard)).not.toContain("private file contents");
    const outputCard = await approvalPresentation(output, await tools.normalizeToolCall(output, context), false);
    expect(outputCard.english?.title).toBe("Allow reading saved tool output?");
    expect(JSON.stringify(outputCard)).not.toContain("private search string");
  });
});
