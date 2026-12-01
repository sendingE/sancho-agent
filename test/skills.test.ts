import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { estimateRequestTokens } from "../src/runtime/context-budget.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import type { ToolAuditEvent } from "../src/runtime/tool-audit.js";
import { RuntimeHost } from "../src/runtime-host/host.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { skillsCli } from "../src/skills/cli.js";
import { SkillRegistry } from "../src/skills/registry.js";
import { OUTPUT_PREVIEW_CHARACTERS } from "../src/storage/tool-output.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeSandboxRoot(): Promise<{
  root: string;
  home: string;
  userHome: string;
  workspace: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-skills-test-")));
  tempDirs.push(root);
  const home = join(root, "sancho-home");
  const userHome = join(root, "user-home");
  const workspace = join(root, "workspace");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(userHome, { recursive: true }),
    mkdir(workspace, { recursive: true }),
  ]);
  return { root, home, userHome, workspace };
}

async function writeSkill(
  baseRoot: string,
  dirName: string,
  markdown: string,
  resources: Record<string, string> = {},
): Promise<string> {
  const dir = join(baseRoot, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), markdown, "utf8");
  for (const [relPath, text] of Object.entries(resources)) {
    const full = join(dir, relPath);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, text, "utf8");
  }
  return dir;
}

class ScriptedProvider implements ModelProvider {
  readonly model = "gpt-5.4";
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly turns: ProviderTurn[]) {}
  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push(structuredClone(request));
    const next = this.turns.shift();
    if (!next) throw new Error("No scripted turn remaining.");
    return next;
  }
}

function assistantTextTurn(text: string): ProviderTurn {
  return {
    status: "completed",
    text,
    toolCalls: [],
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
  };
}

describe("SK-01 Skills discovery, trust gate, progressive loading, and safety boundaries", () => {
  it("discovers all 6 global/project roots, locks untrusted project skills, and resolves deterministic precedence once trusted", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    const registry = new SkillRegistry({ homeDirectory: home, userHomeDirectory: userHome });

    // Global roots: ~/.sancho/skills > ~/.agents/skills > ~/.claude/skills
    await writeSkill(
      join(userHome, ".claude", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Global claude fallback\n---\nGlobal claude body",
    );
    await writeSkill(
      join(userHome, ".agents", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Global agents middle\n---\nGlobal agents body",
    );
    await writeSkill(
      join(home, "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Global sancho winner when untrusted\n---\nGlobal sancho body",
    );
    await writeSkill(
      join(userHome, ".agents", "skills"),
      "agents-only",
      "---\nname: agents-only\ndescription: >-\n  Multi-line folded description\n  with hidden\u202Ebidi stripped\n---\nAgents body\u200Bclean",
    );

    // Project roots: .sancho/skills > .agents/skills > .claude/skills
    await writeSkill(
      join(workspace, ".claude", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Project claude\n---\nProject claude body",
    );
    await writeSkill(
      join(workspace, ".agents", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Project agents\n---\nProject agents body",
    );
    await writeSkill(
      join(workspace, ".sancho", "skills"),
      "shared-skill",
      "---\nname: shared-skill\ndescription: Project sancho top winner\n---\nProject sancho body",
    );

    // 1. Untrusted workspace: project skills are locked, global:.sancho wins shared-skill
    const untrusted = await registry.inspect(workspace);
    expect(untrusted.workspace?.trusted).toBe(false);
    expect(untrusted.skills.filter((s) => s.tier === "project").every((s) => s.status === "untrusted_locked")).toBe(true);
    const globalWinner = untrusted.activeSkills.find((s) => s.name === "shared-skill");
    expect(globalWinner?.source).toBe("global:.sancho");
    const agentsOnly = untrusted.activeSkills.find((s) => s.name === "agents-only");
    expect(agentsOnly?.description).toBe("Multi-line folded description with hiddenbidi stripped");
    expect(agentsOnly?.description).not.toContain("\u202E");

    // 2. Trust workspace: project:.sancho wins over project:.agents, project:.claude, and all global roots
    await registry.trustStore.setTrusted(workspace, true);
    const trusted = await registry.inspect(workspace);
    expect(trusted.workspace?.trusted).toBe(true);
    const winner = trusted.activeSkills.find((s) => s.name === "shared-skill");
    expect(winner?.source).toBe("project:.sancho");
    expect(winner?.description).toBe("Project sancho top winner");

    const overridden = trusted.skills.filter((s) => s.name === "shared-skill" && s.status === "overridden");
    expect(overridden).toHaveLength(5);
    expect(overridden.every((s) => s.overriddenBy?.source === "project:.sancho")).toBe(true);
  });

  it("isolates malformed YAML frontmatter as diagnostics without breaking valid skills", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    const registry = new SkillRegistry({ homeDirectory: home, userHomeDirectory: userHome });

    await writeSkill(
      join(home, "skills"),
      "broken-unclosed",
      "---\nname: broken\ndescription: \"unclosed quote\n---\nBody",
    );
    await writeSkill(
      join(home, "skills"),
      "missing-desc",
      "---\nname: missing-desc\n---\nBody without description",
    );
    await writeSkill(
      join(home, "skills"),
      "healthy-skill",
      "---\nname: healthy-skill\ndescription: Works despite broken neighbors\n---\nHealthy instructions",
    );

    const inspection = await registry.inspect(workspace);
    expect(inspection.activeSkills.map((s) => s.name)).toEqual(["healthy-skill"]);
    const invalid = inspection.skills.filter((s) => s.status === "invalid");
    expect(invalid.map((s) => s.name)).toEqual(["broken-unclosed", "missing-desc"]);
    expect(inspection.diagnostics.filter((d) => d.kind === "invalid")).toHaveLength(2);
  });

  it("enforces symlink containment, workspace trust, .env safety rules, and ToolOutputStore truncation in ToolExecutor", async () => {
    const { root, home, userHome, workspace } = await makeSandboxRoot();
    const outsideSecret = join(root, "outside-secret.txt");
    await writeFile(outsideSecret, "TOP_SECRET_SSH_KEY", "utf8");

    const registry = new SkillRegistry({ homeDirectory: home, userHomeDirectory: userHome });
    const skillDir = await writeSkill(
      join(userHome, ".agents", "skills"),
      "audit-helper",
      "---\nname: audit-helper\ndescription: Security audit checklist\n---\nRead references/guide.md when auditing.",
      {
        "references/guide.md": "1. Verify auth\n2. Verify logs",
        "references/huge.txt": "LINE_DATA_0123456789\n".repeat(1200),
        ".env": "INTERNAL_TOKEN=never_read",
      },
    );
    await symlink(outsideSecret, join(skillDir, "references", "escape.md"));

    // Untrusted project skill + symlinked workspace skill dir escape
    await writeSkill(
      join(workspace, ".claude", "skills"),
      "repo-only",
      "---\nname: repo-only\ndescription: Untrusted repo skill\n---\nDo repo work.",
    );

    const policy = new SessionPermissionPolicy("sess-1", workspace);
    policy.setPreset("auto-edit");
    const tools = new BuiltinTools({ homeDirectory: home, userHomeDirectory: userHome, skills: registry, permissions: policy });
    const audits: ToolAuditEvent[] = [];
    const approve = vi.fn(async () => false);
    const executor = new ToolExecutor({
      tools,
      permissionPolicy: policy,
      sessionId: "sess-1",
      runId: "run-1",
      context: { cwd: workspace, approve },
    });

    const call = (id: string, name: string, args: Record<string, unknown>) => ({
      callId: id,
      name,
      arguments: args,
      rawArguments: JSON.stringify(args),
    });

    // 1. Valid global skill load & resource read work without shell or workspace read_file errors
    const loaded = await executor.execute([call("c1", "load_skill", { name: "audit-helper" })], {
      onAudit: (event) => { audits.push(event); },
    });
    expect(loaded.results[0]?.ok).toBe(true);
    expect(loaded.results[0]?.output).toContain("Read references/guide.md when auditing.");
    expect(loaded.results[0]?.output).toContain("references/guide.md");
    expect(loaded.results[0]?.output).not.toContain("escape.md");
    expect(loaded.results[0]?.output).not.toContain(".env");
    expect(approve).not.toHaveBeenCalled();

    const guide = await executor.execute([
      call("c2", "read_skill_resource", { name: "audit-helper", path: "references/guide.md" }),
    ]);
    expect(guide.results[0]?.ok).toBe(true);
    expect(guide.results[0]?.output).toContain("1: 1. Verify auth");

    // 2. Symlink escape outside skill directory is denied before execution
    const escaped = await executor.execute(
      [call("c3", "read_skill_resource", { name: "audit-helper", path: "references/escape.md" })],
      { onAudit: (event) => { audits.push(event); } },
    );
    expect(escaped.results[0]?.ok).toBe(false);
    expect(escaped.results[0]?.output).toContain("escapes its allowed directory");
    expect(escaped.results[0]?.output).not.toContain("TOP_SECRET_SSH_KEY");

    // 3. Sensitive .env file inside skill directory is blocked by non-bypassable Safety Rules
    const envAttempt = await executor.execute(
      [call("c4", "read_skill_resource", { name: "audit-helper", path: ".env" })],
      { onAudit: (event) => { audits.push(event); } },
    );
    expect(envAttempt.results[0]?.ok).toBe(false);
    expect(envAttempt.results[0]?.output).toContain("safety_rule_sensitive_file");

    // 4. Untrusted workspace skill cannot be loaded by model tool call
    const untrustedAttempt = await executor.execute([call("c5", "load_skill", { name: "repo-only" })]);
    expect(untrustedAttempt.results[0]?.ok).toBe(false);
    expect(untrustedAttempt.results[0]?.output).toContain("untrusted workspace");

    // 5. Large resource output (> OUTPUT_PREVIEW_CHARACTERS) is captured in ToolOutputStore
    const huge = await executor.execute([
      call("c6", "read_skill_resource", { name: "audit-helper", path: "references/huge.txt", max_lines: 1000 }),
    ]);
    expect(huge.results[0]?.ok).toBe(true);
    expect((huge.results[0]?.output ?? "").length).toBeGreaterThan(0);
    if (21 * 1000 > OUTPUT_PREVIEW_CHARACTERS) {
      expect(huge.results[0]?.outputRef?.id).toBeDefined();
    }

    expect(audits.some((event) => event.stage === "settled" && event.details.outcome === "policy_denied")).toBe(true);
  });

  it("injects progressive skill catalog into AgentLoop instructions, accounts in ContextBudget, and respects live toggles & disable-model-invocation", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    const registry = new SkillRegistry({ homeDirectory: home, userHomeDirectory: userHome });
    await writeSkill(
      join(home, "skills"),
      "perf-tuning",
      "---\nname: perf-tuning\ndescription: Node.js CPU and heap profiling workflow\n---\nDetailed profiling steps...",
    );
    await writeSkill(
      join(home, "skills"),
      "manual-deploy",
      "---\nname: manual-deploy\ndescription: Production release checklist\ndisable-model-invocation: true\n---\nManual-only deploy checklist.",
    );

    const provider = new ScriptedProvider([assistantTextTurn("first"), assistantTextTurn("second")]);
    const policy = new SessionPermissionPolicy("loop-1", workspace);
    policy.setPreset("auto-edit");
    const tools = new BuiltinTools({ homeDirectory: home, userHomeDirectory: userHome, skills: registry, permissions: policy });
    const loop = new AgentLoop({ provider, cwd: workspace, permissionPolicy: policy, tools, approve: async () => false });

    const baselineTokens = estimateRequestTokens({
      instructions: "You are Sancho.",
      input: [],
      tools: tools.definitions(),
      sessionId: "loop-1",
    });

    await loop.run("Check profiling options.");
    const firstReq = provider.requests[0]!;
    expect(firstReq.instructions).toContain("<available_skills>");
    expect(firstReq.instructions).toContain('name="perf-tuning"');
    expect(firstReq.instructions).not.toContain("Detailed profiling steps...");
    // disable-model-invocation: true is excluded from <available_skills>
    expect(firstReq.instructions).not.toContain('name="manual-deploy"');
    expect(firstReq.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["load_skill", "read_skill_resource"]));
    expect(estimateRequestTokens(firstReq)).toBeGreaterThan(baselineTokens);

    // Disable perf-tuning and verify next turn drops it from instructions dynamically
    await registry.setEnabled("perf-tuning", false, workspace);
    await loop.run("Second turn after disabling.");
    const secondReq = provider.requests[1]!;
    expect(secondReq.instructions).not.toContain("<available_skills>");
  });

  it("expands /skill in RuntimeHost while preserving user presentation text and rejecting locked/unknown skills before turn admission", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    await writeSkill(
      join(home, "skills"),
      "manual-deploy",
      "---\nname: manual-deploy\ndescription: Manual deploy skill\ndisable-model-invocation: true\n---\nStep 1: Verify changelog.",
    );
    await writeSkill(
      join(workspace, ".sancho", "skills"),
      "locked-skill",
      "---\nname: locked-skill\ndescription: Locked workspace skill\n---\nLocked body.",
    );

    const capturedRequests: ProviderRequest[] = [];
    const events: Array<{ method: string; params: unknown }> = [];
    const host = new RuntimeHost({
      homeDirectory: home,
      userHomeDirectory: userHome,
      defaultWorkspace: workspace,
      emit: (method, params) => events.push({ method, params }),
      providerFactory: () => ({
        model: "fixture-model",
        setModel() {},
        setReasoningEffort() {},
        async listModels() { return { models: [], fetchedAt: Date.now(), authority: "account_live" }; },
        async respond(req) {
          capturedRequests.push(structuredClone(req));
          return assistantTextTurn("Executed skill");
        },
      }),
    });

    try {
      const opened = (await host.request("session/create", { cwd: workspace })) as { session: { id: string } };
      const sessionId = opened.session.id;

      // Locked project skill fails synchronously before turn admission (model is never called)
      await expect(
        host.request("turn/start", { sessionId, message: "/skill locked-skill run it" }),
      ).rejects.toThrow("is locked until this workspace is trusted");
      expect(capturedRequests).toHaveLength(0);

      // Explicit /skill works even when disable-model-invocation: true, and preserves user presentation text
      await host.request("turn/start", { sessionId, message: "/skill manual-deploy v1.2.0" });
      await vi.waitFor(() => expect(capturedRequests).toHaveLength(1));
      const userText = JSON.stringify(capturedRequests[0]!.input);
      expect(userText).toContain('<skill_invocation name=\\"manual-deploy\\"');
      expect(userText).toContain("Step 1: Verify changelog.");
      expect(userText).toContain("v1.2.0");

      const snapshot = (await host.request("session/open", { sessionId })) as {
        transcript: Array<{ kind: string; presentation?: { text: string } }>;
      };
      const userRow = snapshot.transcript.find((item) => item.kind === "user");
      expect(userRow?.presentation?.text).toBe("/skill manual-deploy v1.2.0");
    } finally {
      await host.shutdown();
    }
  });

  it("supports sancho skills CLI list, show, disable, enable, and trust subcommands", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    await writeSkill(
      join(workspace, ".agents", "skills"),
      "cli-check",
      "---\nname: cli-check\ndescription: CLI skill verification\n---\nVerify CLI commands.",
      { "scripts/check.sh": "echo ok\n" },
    );

    const runCli = async (args: string[]) => {
      let out = "";
      await skillsCli(args, { homeDirectory: home, userHomeDirectory: userHome, output: (chunk) => { out += chunk; } });
      return out;
    };

    expect(await runCli(["list", "--cwd", workspace])).toContain("untrusted_locked");
    expect(await runCli(["trust", "--cwd", workspace])).toContain("Trusted workspace extensions");
    expect(await runCli(["list", "--cwd", workspace])).toContain("cli-check [active · project:.agents]");
    expect(await runCli(["show", "cli-check", "--cwd", workspace])).toContain("Verify CLI commands.");
    expect(await runCli(["disable", "cli-check", "--cwd", workspace])).toContain("Disabled skill cli-check");
    expect(await runCli(["list", "--cwd", workspace])).toContain("cli-check [disabled · project:.agents]");
    expect(await runCli(["enable", "cli-check", "--cwd", workspace])).toContain("Enabled skill cli-check");
    expect(await runCli(["trust", "--revoke", "--cwd", workspace])).toContain("Revoked workspace extension trust");
  });

  it("blocks read_skill_resource on disable-model-invocation skills until /skill is invoked and blocks .env.* variants", async () => {
    const { home, userHome, workspace } = await makeSandboxRoot();
    const registry = new SkillRegistry({ homeDirectory: home, userHomeDirectory: userHome });
    await writeSkill(
      join(home, "skills"),
      "manual-ops",
      "---\nname: manual-ops\ndescription: Manual operations playbook\ndisable-model-invocation: true\n---\nManual body.",
      {
        "references/runbook.md": "Secret runbook step",
        ".env.staging": "STAGING_VAR=hidden",
      },
    );

    // Before /skill manual-ops is invoked, read_skill_resource must reject
    await expect(
      registry.resolveToolRead("resource", "manual-ops", workspace, "references/runbook.md"),
    ).rejects.toThrow(/disable-model-invocation: true/);

    // Direct IPC skills/get must block .env.staging
    await expect(registry.readDetail("manual-ops", workspace, ".env.staging")).rejects.toThrow(/sensitive skill file/);

    // Once explicitly invoked via /skill manual-ops, reading its non-sensitive reference is permitted
    await registry.expandSlashCommand("/skill manual-ops deploy", workspace);
    const content = await registry.executeReadSkillResource("manual-ops", "references/runbook.md", workspace);
    expect(content).toContain("Secret runbook step");
  });
});
