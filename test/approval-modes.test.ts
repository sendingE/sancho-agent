import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceBackupStore } from "../src/backup/store.js";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn, ToolCall, ToolExecutionContext } from "../src/core/types.js";
import { CredentialService } from "../src/credentials/service.js";
import { CredentialStore } from "../src/credentials/store.js";
import { reviewShellApproval } from "../src/runtime/approval-reviewer.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temp: string[] = [];
afterEach(async () => {
  await Promise.all(temp.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const sessionId = "approval-modes";
const provenance = { sessionId, runId: "run" };
function tool(name: string, args: Record<string, unknown> = {}): ToolCall {
  return { callId: name, name, arguments: args, rawArguments: JSON.stringify(args) };
}
function shell(command: string, args: Record<string, unknown> = {}): ToolCall {
  return tool("run_command", { command, ...args });
}
function final(text = "Done"): ProviderTurn {
  return { status: "completed", text, outputItems: [], toolCalls: [] };
}
function planned(call: ToolCall): ProviderTurn {
  return { ...final(""), outputItems: [{ type: "function_call", name: call.name, call_id: call.callId, arguments: call.rawArguments }], toolCalls: [call] };
}
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-approval-modes-")));
  temp.push(root);
  const cwd = join(root, "project");
  const home = join(root, "sancho");
  await mkdir(cwd);
  const policy = new SessionPermissionPolicy(sessionId, cwd);
  const credentials = new CredentialService(new CredentialStore(home, { get: async () => Buffer.alloc(32, 7) }));
  const tools = new BuiltinTools({ homeDirectory: home, credentials, teamPaneTool: async () => ({ ok: false, output: "Fixture only." }) });
  const trustedCall = await tools.normalizeToolCall(shell("pwd"), { cwd, ...provenance });
  return { root, home, cwd, policy, tools, trust: () => tools.trustWorkspace(trustedCall) };
}

describe("approval modes in the tool executor", () => {
  it("keeps first use, listeners, managed credentials, and teammate spawn separate from Full Allow command approval", async () => {
    const { cwd, policy, tools } = await fixture();
    policy.setPreset("full-allow");
    const approve = vi.fn<ToolExecutionContext["approve"]>(async () => true);
    const reviewApproval = vi.fn(async () => "allow" as const);
    const execute = vi.spyOn(tools, "execute").mockResolvedValue({ ok: true, output: "" });
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve }, ...provenance, reviewApproval });
    await executor.execute([shell("pwd")]);
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.objectContaining({ workspaceTrustRequired: true }));
    approve.mockClear();
    await executor.execute([shell("rm local-file"), tool("write_file", { path: "local-file", content: "test" })]);
    expect(approve).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(3);
    approve.mockResolvedValue(false);
    await tools.credentials.store.save({ id: "github", label: "Fixture", workspace: cwd, env: "GH_TOKEN",
      header: "Authorization", prefix: "Bearer ", target: "https://api.github.com/repos/example/fixture/", methods: ["GET"], secret: "credential-fixture" });
    await executor.execute([
      shell("curl https://example.com", { network: "outbound" }),
      shell("node index.js", { network: "server" }),
      shell("curl https://api.github.com/repos/example/fixture/", { credentials: ["github"] }),
      tool("team_spawn", { title: "Worker", task: "Check the local files." }),
    ]);
    expect(approve.mock.calls.map(([call, , context]) => [call.name, context])).toEqual(
      ["run_command", "run_command", "team_spawn"].map(name => [name, expect.objectContaining({ requireExplicit: true, workspaceTrustRequired: false })]),
    );
    expect(execute).toHaveBeenCalledTimes(4);
    expect(reviewApproval).not.toHaveBeenCalled();
    const denied = await executor.execute([shell("rm -rf /")]);
    expect(denied.results[0]?.output).toContain("safety_rule_catastrophic_delete");
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it.each(["revocation", "mode change"])("discards a pending model review after a %s", async (change) => {
    const { cwd, policy, tools, trust } = await fixture();
    policy.setPreset("auto");
    trust();
    const approve = vi.fn(async () => true);
    const execute = vi.spyOn(tools, "execute");
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve }, ...provenance,
      reviewApproval: async () => {
        if (change === "revocation") policy.revoke();
        else policy.setPreset("manual");
        return "allow";
      },
    });
    expect((await executor.execute([shell("npm test")])).results[0]?.output).toContain("Permissions changed");
    expect(approve).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not dispatch an automatic allow evaluated before switching to Manual", async () => {
    const { cwd, policy, tools } = await fixture();
    policy.setPreset("auto-edit");
    const revision = policy.revision;
    const approve = vi.fn(async () => false);
    const execute = vi.spyOn(tools, "execute");
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve }, ...provenance });
    const call = tool("list_files", { path: "." });
    const stale = await executor.execute([call], {
      onPermissionDecision: () => policy.setPreset("manual"),
    });
    expect(stale.results[0]?.output).toContain("Permissions changed");
    expect(policy.revision).toBe(revision);
    expect(approve).not.toHaveBeenCalled();
    policy.setPreset("auto-edit");
    await executor.execute([call], { onToolCallNormalized: () => policy.setPreset("manual") });
    expect(approve).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("independent model approval", () => {
  it.each([
    ['{"decision":"allow"}', false, "allow"],
    ['{"decision":"deny"}', false, "deny"],
    ['{"decision":"ask"}', true, "ask"],
    ['{"decision":"deny","decision":"allow"}', true, "ask"],
    ["malformed", true, "ask"],
  ] as const)("handles %s without sending attachments or inserting reviewer output in model history",
    async (reviewText, asksHuman, verdict) => {
      const { cwd, policy, tools, trust, home } = await fixture();
      policy.setPreset("auto");
      trust();
      const requests: ProviderRequest[] = [];
      const call = shell("mkdir reviewed");
      const userIntent = "Run the local check.";
      const journal = new MemoryEventJournal(sessionId);
      const approve = vi.fn(async () => false);
      const execute = vi.spyOn(tools, "execute").mockResolvedValue({ ok: true, output: "done" });
      const provider: ModelProvider = { model: "selected-session-model", async respond(request) {
        requests.push(request);
        if (!request.tools.length) return { ...final(reviewText), model: this.model, usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } };
        return requests.length === 1 ? planned(call) : final();
      } };
      const loop = new AgentLoop({ provider, tools, permissionPolicy: policy, cwd, sessionId, journal, approve, backupStore: new WorkspaceBackupStore(home) });
      try {
        await loop.run(`${userIntent}\n\nATTACHED_CONTEXT_STAYS_OUT`, { presentation: { text: userIntent, contextClipIds: ["context"] } });
        expect(requests).toHaveLength(3);
        expect(requests[1]).toMatchObject({
          sessionId: expect.stringMatching(/^approval-review-/), tools: [],
          input: [{ role: "user", content: [{ type: "input_text", text: JSON.stringify({ userIntent, command: "mkdir reviewed", network: "deny", background: false }) }] }],
        });
        expect(JSON.stringify(requests[2]?.input)).not.toContain(reviewText);
        expect(approve).toHaveBeenCalledTimes(asksHuman ? 1 : 0);
        expect(execute).toHaveBeenCalledTimes(verdict === "allow" ? 1 : 0);
        expect(loop.state().usage.totalTokens).toBe(5);
        const events = await journal.read();
        expect(events).toContainEqual(expect.objectContaining({ type: "approval_review_usage", details: expect.objectContaining({ callId: call.callId, model: provider.model }) }));
        expect(events).toContainEqual(expect.objectContaining({ type: "tool_audit", details: expect.objectContaining({
          stage: "approval_resolved", details: { source: "model_review", verdict },
        }) }));
      } finally { await loop.dispose(); }
    });

  it("does not send detectable secrets and times out a provider that ignores abort", async () => {
    const { cwd, tools } = await fixture();
    const command = await tools.normalizeToolCall(shell("mkdir reviewed"), { cwd, ...provenance });
    const respond = vi.fn(() => new Promise<ProviderTurn>(() => {}));
    const provider: ModelProvider = { model: "session", respond };
    expect(await reviewShellApproval(provider, command, "Use password=sensitive-example", 50)).toEqual({ verdict: "ask" });
    expect(respond).not.toHaveBeenCalled();
    expect(await reviewShellApproval(provider, command, "Create the test folder", 20)).toEqual({ verdict: "ask" });
    expect(respond).toHaveBeenCalledOnce();
  });

  it("reviews against the latest user steer promoted after automatic compaction", async () => {
    const { cwd, policy, tools, trust, home } = await fixture();
    const journal = new MemoryEventJournal(sessionId);
    const controller = new SessionController({ sessionId, cwd, journal });
    await controller.appendUserMessage("Earlier context " + "x".repeat(20_000));
    for (let index = 0; index < 10; index++) await controller.appendUserMessage(`Recent turn ${index}`);
    policy.setPreset("auto");
    trust();
    const summary = "## Goal\nCheck project.\n## Constraints & Preferences\nLocal only.\n## Progress\n### Done\nRead.\n### In Progress\nCheck.\n### Blocked\nNone.\n## Key Decisions\nKeep API.\n## Next Steps\nTest.\n## Critical Context\nsrc/app.ts";
    let requested = false;
    let reviewInput = "";
    const approve = vi.fn(async () => false);
    const provider: ModelProvider = { model: "session", async respond(request) {
      if (request.sessionId.startsWith("approval-review-")) {
        reviewInput = JSON.stringify(request.input);
        return final('{"decision":"deny"}');
      }
      if (request.tools.length === 0) {
        await loop.steer("Do not create folders.", loop.activeRunId!);
        return final(summary);
      }
      if (requested) return final();
      requested = true;
      return planned(shell("mkdir reviewed"));
    } };
    const loop = new AgentLoop({ provider, tools, permissionPolicy: policy, cwd, sessionId, journal, approve,
      maxContextCharacters: 3000, backupStore: new WorkspaceBackupStore(home) });
    try {
      await loop.run("Proceed with the old plan.");
      expect(reviewInput).toContain("Do not create folders.");
      expect(reviewInput).not.toContain("old plan");
      expect(reviewInput).not.toContain("Check project.");
      expect(approve).not.toHaveBeenCalled();
    } finally { await loop.dispose(); }
  });

  it.skipIf(process.platform !== "darwin")("runs the exact approved command through the real local sandbox", async () => {
    const { cwd, policy, tools, trust } = await fixture();
    policy.setPreset("auto");
    trust();
    const approve = vi.fn(async () => false);
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve }, ...provenance,
      reviewApproval: async () => "allow",
    });
    const result = await executor.execute([shell("mkdir reviewed")]);
    expect(result.results[0]?.ok, result.results[0]?.output).toBe(true);
    expect((await stat(join(cwd, "reviewed"))).isDirectory()).toBe(true);
    expect(approve).not.toHaveBeenCalled();
  });
});
