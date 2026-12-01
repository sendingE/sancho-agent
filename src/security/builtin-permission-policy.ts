import { homedir } from "node:os";
import type {
  ExecutionConstraints,
  NormalizedToolCall,
  PermissionContext,
  PermissionDecision,
  PermissionPolicy,
} from "./types.js";

const POLICY_VERSION = "sancho-builtin-policy/3";
const PROTECTED_PATH_SEGMENTS = new Set([".git", ".sancho", ".mcp.json", ".claude", ".agents"]);
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);

function isSensitiveEnvOrNpmrcPart(part: string): boolean {
  if (part === ".env" || part === ".npmrc") return true;
  if (part.startsWith(".env.") && !ALLOWED_ENV_TEMPLATES.has(part.toLowerCase())) return true;
  return false;
}

export class BuiltinPermissionPolicy implements PermissionPolicy {
  readonly version: string = POLICY_VERSION;

  check(call: NormalizedToolCall, context: PermissionContext): PermissionDecision {
    const safetyDeny = checkSafetyRules(call, context);
    if (safetyDeny) return safetyDeny;
    if (call.effects.credentials.length) return credentialApproval(call);
    if (call.tool === "read_tool_output") return allow(call, "session_output", "Read sanitized output owned by this session only.");
    if (call.tool === "team_wait") return allow(call, "team_result", "Read the delegated task outcome owned by this session.");
    if (call.tool === "list_credentials") return allow(call, "credential_metadata", "Show credential names and scopes for this workspace. Real credential values are not sent to the model.");
    if (call.tool === "read_process" || call.tool === "stop_process") return allow(call, "session_process", "Read or stop this Session's sandbox process.");

    if (context.profile === "restricted") {
      if (call.tool === "read_file" || call.tool === "list_files" || call.tool === "load_skill" || call.tool === "read_skill_resource") {
        return allow(call, "restricted_read", "Read-only workspace and enabled skill access is allowed.");
      }
      return deny(call, "restricted_profile", "The restricted security profile does not allow this action.");
    }

    if (call.tool === "generate_image") return allow(call, "subscription_image_generation", "When the user requests an image, use the fixed ChatGPT subscription image service and managed storage for the original. This does not grant shell or arbitrary network access.");
    if (call.tool === "team_spawn") return ask(call, "team_spawn_requires_approval",
      "Launching a team member starts a separate model turn.",
      "Approve this assignment and a separate model turn in a team pane?");
    if (call.tool === "team_cancel") return allow(call, "team_cancel", "Cancel an owned team member's delegated task.");

    if (call.tool === "read_file" || call.tool === "list_files") {
      return allow(call, "workspace_read", "Read-only workspace access is allowed.");
    }

    if (call.tool === "load_skill" || call.tool === "read_skill_resource") {
      return allow(call, "skill_read", "Read-only access to enabled, trusted skill files is allowed.");
    }

    if (call.tool === "write_file") {
      return ask(
        call,
        "workspace_write_requires_approval",
        "Writing a workspace file requires approval.",
        describeWrite(call),
      );
    }

    if (call.tool === "run_command") {
      if (call.shell?.highRisk) return highRiskApproval(call);
      return ask(
        call,
        "shell_requires_approval",
        "Shell execution requires approval.",
        describeShell(call),
      );
    }

    if (call.mcp) {
      return ask(
        call,
        "mcp_tool_requires_approval",
        "Calling an external MCP tool requires approval.",
        describeMcp(call),
      );
    }

    return deny(call, "unsupported_tool_policy", `No built-in permission rule exists for tool: ${call.tool}`);
  }
}

/**
 * Non-bypassable safety rules checked before the replaceable permission policy.
 */
export function checkSafetyRules(
  call: NormalizedToolCall,
  context: PermissionContext,
): PermissionDecision | undefined {
  if (call.validationErrors.length > 0) {
    return deny(call, "invalid_tool_call", `Invalid tool call: ${call.validationErrors.join("; ")}`);
  }
  if (!call.knownTool) return deny(call, "unknown_tool", `Unknown tool: ${call.tool}`);
  if (call.shell?.deny) return deny(call, call.shell.deny.code, call.shell.deny.reason);
  if ([...call.effects.reads, ...call.effects.writes].some((path) => path.split(/[\\/]+/).some((part) => isSensitiveEnvOrNpmrcPart(part)))) return deny(call, "safety_rule_sensitive_file", "Tools cannot read or write credential configuration files by default.");

  const safetyDeny = safetyDenyReason(call);
  if (safetyDeny) return deny(call, safetyDeny.code, safetyDeny.reason);
  if (context.profile === "restricted" && !["read_file", "list_files", "load_skill", "read_skill_resource", "read_tool_output", "team_wait"].includes(call.tool)) {
    return deny(call, "restricted_profile", "The restricted security profile does not allow this action.");
  }
  return undefined;
}

export function permissionPolicyFailure(
  call: NormalizedToolCall,
  error: unknown,
): PermissionDecision {
  const message = error instanceof Error ? error.message : String(error);
  return deny(call, "permission_policy_error", `Permission check failed closed: ${message}`);
}

function deny(call: NormalizedToolCall, reasonCode: string, reason: string): PermissionDecision {
  return {
    ...decisionBase(call, reasonCode, reason),
    outcome: "deny",
  };
}

function allow(
  call: NormalizedToolCall,
  reasonCode: string,
  reason: string,
): PermissionDecision {
  return {
    ...decisionBase(call, reasonCode, reason),
    outcome: "allow",
    constraints: createExecutionConstraints(call),
  };
}

function ask(
  call: NormalizedToolCall,
  reasonCode: string,
  reason: string,
  approvalPrompt: string,
): Extract<PermissionDecision, { outcome: "ask" }> {
  return {
    ...decisionBase(call, reasonCode, reason),
    outcome: "ask",
    approvalPrompt,
    constraints: createExecutionConstraints(call),
  };
}

function decisionBase(call: NormalizedToolCall, reasonCode: string, reason: string) {
  return {
    version: 1 as const,
    toolCallId: call.toolCallId,
    toolCallFingerprint: call.fingerprint,
    policyVersion: POLICY_VERSION,
    reasonCode,
    reason,
  };
}

function createExecutionConstraints(call: NormalizedToolCall): ExecutionConstraints {
  const remoteMcp = Boolean(call.mcp && call.effects.network.length > 0);
  return {
    filesystem: {
      scope: "workspace",
      reads: [...call.effects.reads],
      writes: [...call.effects.writes],
      deletes: [...call.effects.deletes],
    },
    network: {
      mode: call.effects.credentials.length || call.tool === "generate_image" || remoteMcp ? "allowlist" : call.normalizedArgs.network === "outbound" ? "outbound" : call.normalizedArgs.network === "server" ? "server" : "deny",
      targets: [...call.effects.network],
    },
    environment: {
      mode: call.tool === "run_command" ? "inherit" : "minimal",
    },
  };
}

function safetyDenyReason(call: NormalizedToolCall): { code: string; reason: string } | undefined {
  for (const path of [...call.effects.writes, ...call.effects.deletes]) {
    const segments = path.split(/[\\/]+/).filter(Boolean);
    const protectedSegment = segments.find((segment) => PROTECTED_PATH_SEGMENTS.has(segment));
    if (protectedSegment) {
      return {
        code: "safety_rule_protected_metadata",
        reason: `Direct modification of protected ${protectedSegment} metadata is not allowed.`,
      };
    }
  }

  if (call.tool !== "run_command") return undefined;
  const command = stringArgument(call.normalizedArgs, "command");
  if (!command) return { code: "safety_rule_empty_shell", reason: "An empty shell command is not allowed." };

  const normalized = command.replace(/\s+/g, " ").trim();
  if (isRecursiveCatastrophicDelete(normalized)) {
    return {
      code: "safety_rule_catastrophic_delete",
      reason: "Recursive deletion of a root, system, or home boundary is never allowed.",
    };
  }
  if (/\bmkfs(?:\.[a-z0-9_-]+)?\b|\b(?:fdisk|sfdisk|parted)\b/i.test(normalized)) {
    return { code: "safety_rule_disk_format", reason: "Disk formatting and partition changes are never allowed." };
  }
  if (/\b(?:of=)?\/dev\/(?:r?disk\d*|sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?)\b/i.test(normalized)) {
    return { code: "safety_rule_raw_device", reason: "Writing or operating on raw block devices is never allowed." };
  }
  if (/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(command)) {
    return { code: "safety_rule_fork_bomb", reason: "Fork bombs are never allowed." };
  }
  if (/\bkill\b[^;&|\n]*(?:\s|^)-(?:[a-z]+\s+)?1(?:\s|$|[;&|])/i.test(normalized)) {
    return { code: "safety_rule_kill_all", reason: "Signalling every host process is never allowed." };
  }
  if (/(?:^|[;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)(?:\s|$)/i.test(normalized)) {
    return { code: "safety_rule_power_control", reason: "Host shutdown and reboot commands are never allowed." };
  }
  if (referencesHostControlSocket(normalized)) {
    return { code: "safety_rule_host_control_socket", reason: "Direct access to host control sockets is never allowed." };
  }
  if (mutatesProtectedUserConfiguration(normalized)) {
    return {
      code: "safety_rule_user_security_config",
      reason: "Modifying Sancho security state, shell startup files, or SSH authorization is never allowed.",
    };
  }
  if (mutatesProtectedWorkspaceMetadata(normalized)) {
    return {
      code: "safety_rule_protected_metadata",
      reason: "Direct shell modification of protected .git, .sancho, .mcp.json, .claude, or .agents metadata is not allowed.",
    };
  }
  return undefined;
}

function isRecursiveCatastrophicDelete(command: string): boolean {
  if (!/\brm\b/i.test(command)) return false;
  const recursiveAndForce = /\brm\s+(?:[^;&|\n]*\s)?-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\b/i.test(command)
    || /\brm\b[^;&|\n]*(?:--recursive\b[^;&|\n]*--force\b|--force\b[^;&|\n]*--recursive\b)/i.test(command);
  if (!recursiveAndForce) return false;
  const end = String.raw`(?=$|[\s"';&|])`;
  const home = escapeRegExp(homedir());
  return new RegExp(
    String.raw`(?:^|[\s"'])(?:\/${end}|\/(?:System|Library|usr|etc|var|bin|sbin)(?:\/|${end})|\/Users${end}|~${end}|\$\{?HOME\}?${end}|${home}${end})`,
    "i",
  ).test(command);
}

function referencesHostControlSocket(command: string): boolean {
  return /(?:\/var\/run|\/run)\/docker\.sock|DOCKER_HOST\s*=\s*unix:/i.test(command);
}

function mutatesProtectedUserConfiguration(command: string): boolean {
  const protectedTarget = /(?:^|[\s"'])(?:~|\$\{?HOME\}?)(?:\/[^\s"']*)?\/(?:\.sancho(?:\/|\b)|\.ssh\/authorized_keys\b)|(?:^|[\s"'])(?:~|\$\{?HOME\}?)\/(?:\.zshrc|\.bashrc|\.bash_profile|\.profile)\b/i;
  if (!protectedTarget.test(command)) return false;
  return appearsMutating(command);
}

function mutatesProtectedWorkspaceMetadata(command: string): boolean {
  const protectedTarget = /(?:^|[\s"'\/])(?:\.git|\.sancho|\.mcp\.json|\.claude|\.agents)(?:\/|\b)/i;
  return protectedTarget.test(command) && appearsMutating(command);
}

function appearsMutating(command: string): boolean {
  return /(?:^|[;&|]\s*|\s)(?:rm|mv|cp|install|tee|truncate|chmod|chown|ln|sed\s+-i|perl\s+-i)\b|(?:>>?|<>)\s*/i.test(command);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function describeWrite(call: NormalizedToolCall): string {
  const target = call.effects.writes[0] ?? "workspace file";
  return [`write: ${target}`, "scope: workspace only", "network: denied"].join("\n  ");
}

function describeShell(call: NormalizedToolCall): string {
  const command = stringArgument(call.normalizedArgs, "command") || "<invalid command>";
  return [
    `run: ${command}`,
    `cwd: ${call.cwd}`,
    `MXC Seatbelt: workspace writes only; protected paths remain restricted; network: ${String(call.normalizedArgs.network ?? "deny")}; inherited host environment with managed secrets masked; approval never disables the sandbox`,
  ].join("\n  ");
}

function describeMcp(call: NormalizedToolCall): string {
  const mcp = call.mcp!;
  return [
    `mcp: ${mcp.serverId} / ${mcp.originalTool} (${mcp.serverScope} · ${mcp.transport})`,
    `target: ${mcp.target}`,
    `args: ${JSON.stringify(call.normalizedArgs).slice(0, 500)}`,
    mcp.transport === "stdio"
      ? "boundary: local MCP child process (outside shell Seatbelt, minimal sanitized env)"
      : "boundary: remote MCP endpoint (server-reported hints like readOnlyHint are untrusted)",
  ].join("\n  ");
}

export function highRiskApproval(call: NormalizedToolCall): Extract<PermissionDecision, { outcome: "ask" }> {
  if (call.shell?.modelReviewEligible === true) return ask(call, "command_review_required", "This command requires review each time. Earlier approvals cannot be reused.", `${describeShell(call)}\n  ${call.shell.reasons.join("\n  ")}`);
  return ask(call, "high_risk_requires_approval", "Commands with high risk or an approval that cannot safely be reused require approval each time.", `${describeShell(call)}\n  ${call.shell?.reasons.join("\n  ") ?? ""}${call.shell?.targets.length ? `\n  targets: ${call.shell.targets.join(", ")}` : ""}`);
}

export function credentialApproval(call: NormalizedToolCall): Extract<PermissionDecision, { outcome: "ask" }> {
  return ask(call, "credential_use_requires_approval", "Each use of account credentials requires approval. Saving a credential grants no execution permission.", `${call.tool === "run_command" ? `Execute command: ${String(call.normalizedArgs.command)}` : `GitHub ${String(call.normalizedArgs.action)}: ${String(call.normalizedArgs.repository)}`}\nCredential scope: ${(call.normalizedArgs.credential_scopes as string[] ?? []).join("\n")}\nThis approval applies only to this call. Real credentials are not sent to the model or shell.${call.shell?.highRisk ? `\nHigh risk: ${call.shell.reasons.join(" ")}` : ""}`);
}

function stringArgument(arguments_: Record<string, unknown>, key: string): string | undefined {
  const value = arguments_[key];
  return typeof value === "string" ? value : undefined;
}
