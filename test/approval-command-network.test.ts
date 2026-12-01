import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { analyzeShell } from "../src/security/shell-analysis.js";
import { networkTarget } from "../src/security/permission-rules.js";
import { reviewShellApproval } from "../src/runtime/approval-reviewer.js";
import { CredentialStore } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import type { ToolCall, ToolExecutionContext, ProviderRequest } from "../src/core/types.js";
import type { SandboxExecutor } from "../src/sandbox/mxc-executor.js";
import type { SessionPermissionPreset } from "../src/security/approval.js";

const roots: string[] = [], services: CredentialService[] = [];
afterEach(async () => { services.splice(0).forEach(service => service.close()); await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const provenance = { sessionId: "policy-change", runId: "same-turn" };
const shell = (command: string, network = "deny"): ToolCall => ({ callId: crypto.randomUUID(), name: "run_command", arguments: { command, network } });
async function fixture(sandbox?: SandboxExecutor) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-command-policy-"))); roots.push(root);
  const cwd = join(root, "project"), home = join(root, "control"); await mkdir(cwd);
  const policy = new SessionPermissionPolicy(provenance.sessionId, cwd);
  const credentials = new CredentialService(new CredentialStore(home, { get: async () => Buffer.alloc(32, 4) })); services.push(credentials);
  const tools = new BuiltinTools({ homeDirectory: home, credentials, permissions: policy, ...(sandbox ? { sandbox } : {}) });
  const normalize = (call: ToolCall) => tools.normalizeToolCall(call, { cwd, ...provenance });
  tools.trustWorkspace(await normalize(shell("pwd")));
  const approve = vi.fn<ToolExecutionContext["approve"]>(async () => false), context = { cwd, approve };
  return { root, cwd, policy, tools, normalize, approve, context };
}

it.each(["printf a | cat", "printf a\nprintf b", "pwd && ls", "pwd # comment\nprintf ok", "printf x#literal\nprintf b", "printf 'x'#literal\nprintf b", "printf x\\#literal\nprintf b", "printf '%s' 'quoted\nwords'\npwd"])("Auto reviews the complete ordinary composition: %j", async command => {
  const f = await fixture(); f.policy.setPreset("auto");
  const execute = vi.spyOn(f.tools, "execute").mockResolvedValue({ ok: true, output: "fixture" });
  const review = vi.fn(async () => "allow" as const), call = shell(command);
  const normalized = await f.normalize(call);
  expect(normalized.shell).toMatchObject({ highRisk: true, modelReviewEligible: true, trustable: false });
  expect(f.policy.canGrantCommand(normalized)).toBe(false);
  const executor = new ToolExecutor({ tools: f.tools, permissionPolicy: f.policy, context: f.context, ...provenance, reviewApproval: review });
  await executor.execute([call]);
  expect(review).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ normalizedArgs: expect.objectContaining({ command }) }), undefined);
  expect(f.approve).not.toHaveBeenCalled(); expect(execute).toHaveBeenCalledOnce();
});

it.each(["printf ok\nrm fixture", "printf ok\nchmod 777 fixture", "printf ok | rm fixture", "pwd\nsudo pwd", "printf ok\nrm -rf /", "printf x#literal\nrm -rf /", "printf 'x'#literal\nrm -rf /", "printf x\\#literal\nrm -rf /", "printf ok\nmkfs /dev/disk99"])("does not send a dangerous later command to automatic review: %j", async command => {
  const f = await fixture(); f.policy.setPreset("auto");
  const execute = vi.spyOn(f.tools, "execute").mockResolvedValue({ ok: true, output: "fixture" });
  const review = vi.fn(async () => "allow" as const);
  await new ToolExecutor({ tools: f.tools, permissionPolicy: f.policy, context: f.context, ...provenance, reviewApproval: review }).execute([shell(command)]);
  expect(review).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
});

it.each(["printf x\\ #literal; ", "printf x\\\t#literal; ", "printf x\\\n#literal; ", "printf 'x'#literal; ", "printf x\r#literal; "])("preserves executable commands after a word-internal hash: %j", async prefix => {
  const f = await fixture();
  const risky = await analyzeShell(`${prefix}chmod 777 fixture`, f.cwd);
  expect(risky.commands.at(-1)?.[0]).toBe("chmod");
  expect(risky).toMatchObject({ highRisk: true, lowRisk: false, modelReviewEligible: false, trustable: false });
  const forbidden = await analyzeShell(`${prefix}rm -rf /`, f.cwd);
  expect(forbidden.deny?.code).toBe("safety_rule_catastrophic_delete");
});

it.each(["printf x # ", "printf x\t# ", "printf x; # ", "printf x \\\n# "])("ignores commands inside a real shell comment: %j", async prefix => {
  const f = await fixture();
  const value = await analyzeShell(`${prefix}rm -rf /\npwd`, f.cwd);
  expect(value.commands.map(args => args[0])).toEqual(["printf", "pwd"]);
  expect(value.deny).toBeUndefined(); expect(value.modelReviewEligible).toBe(true);
});

it("does not expand legacy reusable grants or deterministic allows when correcting hash parsing", async () => {
  const f = await fixture(); f.policy.setPreset("auto");
  for (const command of ["printf ok # actual comment", "printf x#literal"]) {
    const call = await f.normalize(shell(command));
    expect(call.shell).toMatchObject({ highRisk: false, lowRisk: false, trustable: false, modelReviewEligible: true });
    expect(f.policy.canGrantCommand(call)).toBe(false);
    expect(f.policy.check(call, { ...provenance, profile: "workspace-write" }).reasonCode).toBe("model_review_required");
  }
  for (const command of ["printf 'x#literal'", "printf x\\#literal"]) {
    const call = await f.normalize(shell(command));
    expect(call.shell).toMatchObject({ lowRisk: true, trustable: true });
    expect(f.policy.canGrantCommand(call)).toBe(true);
  }
});

it("preserves quoted/heredoc text and keeps complex grammar on its original approval path", async () => {
  const f = await fixture();
  const quoted = await analyzeShell("printf '%s' 'rm -rf /\ntext' | cat", f.cwd);
  expect(quoted.commands.map(args => args[0])).toEqual(["printf", "cat"]); expect(quoted.deny).toBeUndefined();
  const heredoc = await analyzeShell("cat <<'EOF'\nrm -rf /\nEOF", f.cwd);
  expect(heredoc.modelReviewEligible).toBe(false); expect(heredoc.deny).toBeUndefined();
  for (const command of ["printf '$(rm -rf /)'", "printf '%s' \"$(pwd)\"", "printf a > output", "pwd\npython3 -c 'print(1)'"]) {
    const value = await analyzeShell(command, f.cwd);
    // A literal quoted substitution can remain eligible; executable substitution cannot.
    if (command.includes('"$(pwd)"') || command.includes(">") || command.includes("python3")) expect(value.modelReviewEligible).toBe(false);
  }
});

it.each(["deny", "outbound"])("Full Allow does not ask for a command merely because its capability is %s", async network => {
  const f = await fixture(); f.policy.setPreset("full-allow");
  const execute = vi.spyOn(f.tools, "execute").mockResolvedValue({ ok: true, output: "fixture" });
  await new ToolExecutor({ tools: f.tools, permissionPolicy: f.policy, context: f.context, ...provenance }).execute([shell("printf a | cat", network)]);
  expect(f.approve).not.toHaveBeenCalled(); expect(execute).toHaveBeenCalledOnce();
});

it.each([
  { mode: "manual", asks: 1, executes: 0 },
  { mode: "auto-edit", asks: 0, executes: 1 },
  { mode: "review", asks: 1, executes: 0 },
] satisfies { mode: SessionPermissionPreset; asks: number; executes: number }[])("separates outbound capability without changing $mode command gates", async ({ mode, asks, executes }) => {
  const f = await fixture(); f.policy.setPreset(mode);
  const execute = vi.spyOn(f.tools, "execute").mockResolvedValue({ ok: true, output: "fixture" });
  const review = vi.fn(async () => "allow" as const);
  await new ToolExecutor({ tools: f.tools, permissionPolicy: f.policy, context: f.context, ...provenance, reviewApproval: review }).execute([shell("pwd", "outbound")]);
  expect(f.approve).toHaveBeenCalledTimes(asks); expect(execute).toHaveBeenCalledTimes(executes);
  expect(review).not.toHaveBeenCalled(); expect(f.policy.network.all).toEqual([]);
});

it("reviews original multiline text with truthful network metadata and no attached context", async () => {
  const f = await fixture(), command = "printf a | cat\nprintf b", normalized = await f.normalize(shell(command, "outbound"));
  const requests: ProviderRequest[] = [];
  const result = await reviewShellApproval({ model: "fixture", async respond(request) { requests.push(request); return { status: "completed", text: '{"decision":"allow"}', toolCalls: [], outputItems: [] }; } }, normalized, "Run the requested check", 1000);
  expect(result.verdict).toBe("allow");
  expect(requests[0]?.input).toEqual([{ role: "user", content: [{ type: "input_text", text: JSON.stringify({ userIntent: "Run the requested check", command, network: "outbound", background: false }) }] }]);
  expect(requests[0]?.instructions).not.toContain("has no network"); expect(requests[0]?.tools).toEqual([]);
});

it("Auto assesses an outbound command while leaving destination authorization separate", async () => {
  const f = await fixture(); f.policy.setPreset("auto");
  const execute = vi.spyOn(f.tools, "execute").mockResolvedValue({ ok: true, output: "fixture" });
  const review = vi.fn(async () => "allow" as const);
  await new ToolExecutor({ tools: f.tools, permissionPolicy: f.policy, context: f.context, ...provenance, reviewApproval: review }).execute([shell("npm test\nprintf done", "outbound")]);
  expect(review).toHaveBeenCalledOnce(); expect(f.approve).not.toHaveBeenCalled(); expect(execute).toHaveBeenCalledOnce();
  expect(f.policy.network.all).toEqual([]);
});

it("does not turn a previously dispatched call into Full Allow and restores approval when leaving it", async () => {
  const f = await fixture(), call = await f.normalize(shell("pwd", "outbound"));
  const target = networkTarget("https://public.example.invalid", "shell_network");
  const old = (f.tools as any).networkAuthorizer(call, f.context, undefined, false);
  f.policy.setPreset("full-allow");
  expect(await old(target)).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).toHaveBeenCalledOnce(); f.approve.mockClear();
  const full = (f.tools as any).networkAuthorizer(call, f.context, undefined, true);
  expect(await full(target)).toEqual({ allowed: true, allowPrivate: false }); expect(f.approve).not.toHaveBeenCalled();
  f.policy.setPreset("auto");
  expect(await full(networkTarget("https://next.example.invalid", "shell_network"))).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).toHaveBeenCalledOnce();
});

it.each(["deny", "ask"] as const)("Full Allow preserves an explicit network %s rule", async action => {
  const f = await fixture(); f.policy.setPreset("full-allow");
  const target = networkTarget("https://public.example.invalid", "shell_network");
  f.policy.setRules({ version: 1, rules: [{ id: "explicit", resource: "shell_network", target: target.origin, action }] });
  const authorize = (f.tools as any).networkAuthorizer(await f.normalize(shell("pwd", "outbound")), f.context, undefined, true);
  expect(await authorize(target)).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).toHaveBeenCalledTimes(action === "ask" ? 1 : 0);
});

it("does not resolve a pending network request by switching back to Full Allow", async () => {
  const f = await fixture(), target = networkTarget("https://public.example.invalid", "shell_network");
  let resolve!: (value: boolean) => void; f.approve.mockImplementation(() => new Promise(done => { resolve = done; }));
  f.policy.setPreset("full-allow"); const authorize = (f.tools as any).networkAuthorizer(await f.normalize(shell("pwd", "outbound")), f.context, undefined, true);
  f.policy.setPreset("auto"); const first = authorize(target); await vi.waitFor(() => expect(f.approve).toHaveBeenCalledOnce());
  f.policy.setPreset("full-allow"); const second = authorize(target); resolve(false);
  expect(await first).toEqual({ allowed: false, allowPrivate: false }); expect(await second).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).toHaveBeenCalledOnce();
});

it("rechecks the mode after the automatic network audit and preserves revision revocation", async () => {
  const f = await fixture(), target = networkTarget("https://public.example.invalid", "shell_network");
  f.policy.setPreset("full-allow");
  (f.tools as any).networkAudit = async () => f.policy.setPreset("auto");
  const authorize = (f.tools as any).networkAuthorizer(await f.normalize(shell("pwd", "outbound")), f.context, undefined, true);
  expect(await authorize(target)).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).toHaveBeenCalledOnce();
  f.approve.mockClear(); f.policy.revoke();
  expect(await authorize(target)).toEqual({ allowed: false, allowPrivate: false }); expect(f.approve).not.toHaveBeenCalled();
});

it.each(["revoke", "abort"])("does not create a stale approval when %s happens during the automatic network audit", async change => {
  const f = await fixture(), controller = new AbortController(), target = networkTarget("https://public.example.invalid", "shell_network");
  f.policy.setPreset("full-allow");
  (f.tools as any).networkAudit = async () => { if (change === "revoke") f.policy.revoke(); else controller.abort(new Error("Synthetic abort")); };
  const authorize = (f.tools as any).networkAuthorizer(await f.normalize(shell("pwd", "outbound")), { ...f.context, signal: controller.signal }, undefined, true);
  if (change === "revoke") expect(await authorize(target)).toEqual({ allowed: false, allowPrivate: false });
  else await expect(authorize(target)).rejects.toThrow("Synthetic abort");
  expect(f.approve).not.toHaveBeenCalled();
});

it("binds the network default before asynchronous normalization at execution handoff", async () => {
  const sandbox: SandboxExecutor = { execute: vi.fn(async () => ({ ok: true, output: "fixture" })), processes: () => [], stop: async () => {} };
  const f = await fixture(sandbox); f.policy.setPreset("auto-edit"); const call = shell("pwd", "outbound"), normalized = await f.normalize(call), decision = f.policy.check(normalized, { ...provenance, profile: "workspace-write" });
  const normalize = f.tools.normalizeToolCall.bind(f.tools); vi.spyOn(f.tools, "normalizeToolCall").mockImplementation(async (...args) => { f.policy.setPreset("full-allow"); return normalize(...args); });
  const capture = vi.spyOn(f.tools as any, "networkAuthorizer");
  const result = await f.tools.execute(call, f.context, normalized, decision); expect(result.ok).toBe(true);
  expect(capture).toHaveBeenCalledWith(expect.anything(), f.context, undefined, false);
});
