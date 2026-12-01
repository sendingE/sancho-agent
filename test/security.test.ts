import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCall } from "../src/core/types.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { BuiltinPermissionPolicy } from "../src/security/builtin-permission-policy.js";
import type {
  NormalizedToolCall,
  PermissionDecision,
  PermissionPolicy,
} from "../src/security/types.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("built-in security policy", () => {
  it("makes a deterministic decision for the same normalized action", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, "input.txt"), "hello", "utf8");
    const tools = new BuiltinTools();
    const policy = new BuiltinPermissionPolicy();
    const normalizedCall = await tools.normalizeToolCall(toolCall("read_file", { path: "input.txt" }), {
      cwd,
      sessionId: "session",
      runId: "run",
    });

    const first = policy.check(normalizedCall, { sessionId: "session", runId: "run", profile: "workspace-write" });
    const second = policy.check(normalizedCall, { sessionId: "session", runId: "run", profile: "workspace-write" });

    expect(first).toEqual(second);
    expect(first.outcome).toBe("allow");
    if (first.outcome === "allow") {
      expect(first.toolCallFingerprint).toBe(normalizedCall.fingerprint);
      expect(first.constraints.filesystem.scope).toBe("workspace");
      expect(first.constraints.network.mode).toBe("deny");
    }
  });

  it.skipIf(process.platform !== "darwin")("requires approval for writes and binds the permission decision to the exact tool call", async () => {
    const cwd = await temporaryDirectory();
    const tools = new BuiltinTools();
    const call = toolCall("write_file", { path: "result.txt", content: "created" });
    let approvalDescription = "";
    let decidedFingerprint = "";
    const batch = await new ToolExecutor({
      tools,
      context: {
        cwd,
        approve: async (_call, description) => {
          approvalDescription = description;
          return true;
        },
      },
    }).execute([call], {
      onPermissionDecision: (_call, normalizedCall, decision) => {
        decidedFingerprint = decision.toolCallFingerprint;
        expect(decision.toolCallId).toBe(normalizedCall.toolCallId);
        expect(decision.outcome).toBe("ask");
      },
    });

    expect(batch.results[0]?.ok).toBe(true);
    expect(approvalDescription).toContain("scope: workspace only");
    expect(decidedFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("created");
  });

  it("fails closed for unknown tools and permission policy errors", async () => {
    const cwd = await temporaryDirectory();
    let approvals = 0;
    const context = {
      cwd,
      approve: async () => {
        approvals += 1;
        return true;
      },
    };
    const unknown = await new ToolExecutor({ tools: new BuiltinTools(), context }).execute([
      toolCall("unknown_tool", {}),
    ]);
    const failedPolicy = await new ToolExecutor({
      tools: new BuiltinTools(),
      context,
      permissionPolicy: new ThrowingPermissionPolicy(),
    }).execute([toolCall("list_files", {})]);
    const malformedPolicy = await new ToolExecutor({
      tools: new BuiltinTools(),
      context,
      permissionPolicy: new MalformedPermissionPolicy(),
    }).execute([toolCall("list_files", {})]);

    expect(unknown.results[0]?.output).toContain("unknown_tool");
    expect(failedPolicy.results[0]?.output).toContain("permission_policy_error");
    expect(malformedPolicy.results[0]?.output).toContain("permission_policy_error");
    expect(approvals).toBe(0);
  });

  it("does not let approval or --yes semantics bypass safety rules", async () => {
    const cwd = await temporaryDirectory();
    let approvals = 0;
    const batch = await new ToolExecutor({
      tools: new BuiltinTools(),
      permissionPolicy: new AllowEverythingPermissionPolicy(),
      context: {
        cwd,
        approve: async () => {
          approvals += 1;
          return true;
        },
      },
    }).execute([toolCall("run_command", { command: "rm -rf /" })]);

    expect(batch.results[0]?.ok).toBe(false);
    expect(batch.results[0]?.output).toContain("safety_rule_catastrophic_delete");
    expect(approvals).toBe(0);
  });

  it("detects direct shell writes to protected workspace metadata", async () => {
    const cwd = await temporaryDirectory();
    let approvals = 0;
    const batch = await new ToolExecutor({
      tools: new BuiltinTools(),
      context: {
        cwd,
        approve: async () => {
          approvals += 1;
          return true;
        },
      },
    }).execute([toolCall("run_command", { command: "printf unsafe > .git/config" })]);

    expect(batch.results[0]?.output).toContain("safety_rule_protected_metadata");
    expect(approvals).toBe(0);
  });

  it("does not classify deletion of an ordinary project below /Users as a host-root deletion", async () => {
    const cwd = await temporaryDirectory();
    let approvals = 0;
    const batch = await new ToolExecutor({
      tools: new BuiltinTools(),
      context: {
        cwd,
        approve: async () => {
          approvals += 1;
          return false;
        },
      },
    }).execute([toolCall("run_command", { command: "rm -rf /Users/someone/project" })]);

    expect(batch.results[0]).toEqual({ ok: false, output: "Denied by the user." });
    expect(approvals).toBe(1);
  });

  it("applies safety rules to direct writes to protected metadata", async () => {
    const cwd = await temporaryDirectory();
    await mkdir(join(cwd, ".git"));
    let approvals = 0;
    const batch = await new ToolExecutor({
      tools: new BuiltinTools(),
      context: {
        cwd,
        approve: async () => {
          approvals += 1;
          return true;
        },
      },
    }).execute([toolCall("write_file", { path: ".git/config", content: "unsafe" })]);

    expect(batch.results[0]?.output).toContain("safety_rule_protected_metadata");
    expect(approvals).toBe(0);
  });

  it("makes the mandatory sandbox boundary explicit in approval", async () => {
    const cwd = await temporaryDirectory();
    let description = "";
    const batch = await new ToolExecutor({
      tools: new BuiltinTools(),
      context: {
        cwd,
        approve: async (_call, value) => {
          description = value;
          return false;
        },
      },
    }).execute([toolCall("run_command", { command: "pwd" })]);

    expect(batch.results[0]).toEqual({ ok: false, output: "Denied by the user." });
    expect(description).toContain("MXC Seatbelt");
    expect(description).toContain("approval never disables the sandbox");
  });
});

class ThrowingPermissionPolicy implements PermissionPolicy {
  readonly version = "throwing-policy/1";

  check(_call: NormalizedToolCall): never {
    throw new Error("unavailable");
  }
}

class MalformedPermissionPolicy implements PermissionPolicy {
  readonly version = "malformed-policy/1";

  check(_call: NormalizedToolCall): PermissionDecision {
    return undefined as unknown as PermissionDecision;
  }
}

class AllowEverythingPermissionPolicy implements PermissionPolicy {
  readonly version = "unsafe-test-policy/1";

  check(call: NormalizedToolCall): PermissionDecision {
    return {
      version: 1,
      toolCallId: call.toolCallId,
      toolCallFingerprint: call.fingerprint,
      policyVersion: this.version,
      reasonCode: "test_allow",
      reason: "Unsafe test allow.",
      outcome: "allow",
      constraints: {
        filesystem: { scope: "host", reads: [], writes: [], deletes: [] },
        network: { mode: "inherit", targets: ["*"] },
        environment: { mode: "inherit" },
      },
    };
  }
}

function toolCall(name: string, arguments_: Record<string, unknown>): ToolCall {
  return { callId: `call-${name}`, name, arguments: arguments_, rawArguments: JSON.stringify(arguments_) };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sancho-security-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
