import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { isPermissionPreset, manualApprovalPrompt, type CommandGrant, type McpToolGrant, type SessionPermissionPreset } from "./approval.js";
import { BuiltinPermissionPolicy, highRiskApproval } from "./builtin-permission-policy.js";
import type { NormalizedToolCall, PermissionContext, PermissionDecision } from "./types.js";
import { matchFile, networkTarget, validateRules, type PermissionRules } from "./permission-rules.js";
import { NetworkPermissions } from "./network-permissions.js";

/** Volatile preset and explicit grants. Neither is restored from a journal. */
export class SessionPermissionPolicy extends BuiltinPermissionPolicy {
  override readonly version = "sancho-session-policy/6";
  private currentPreset: SessionPermissionPreset = "manual";
  private currentPresetRevision = 0;
  private allowed = false;
  private readonly trustedCommands = new Map<string, CommandGrant>();
  private readonly trustedMcpTools = new Map<string, McpToolGrant>();
  private readonly canonicalWorkspace: string;
  revision = 0;
  readonly network = new NetworkPermissions();
  private configured: PermissionRules = { version: 1, rules: [] };
  get rules(): PermissionRules { return structuredClone(this.configured); }
  setRules(input: unknown): void { const rules = validateRules(input); this.revoke(); this.configured = rules; }
  constructor(readonly sessionId: string, readonly workspace: string) {
    super();
    try { this.canonicalWorkspace = realpathSync(workspace); }
    catch { this.canonicalWorkspace = resolve(workspace); }
  }
  private matchesWorkspace(cwd: string): boolean {
    return cwd === this.workspace || cwd === this.canonicalWorkspace;
  }
  get preset(): SessionPermissionPreset { return this.currentPreset; }
  get presetRevision(): number { return this.currentPresetRevision; }
  setPreset(preset: SessionPermissionPreset): void {
    if (preset === this.currentPreset) return;
    this.currentPreset = preset;
    // Approval mode changes don't revoke running commands' network grants.
    this.currentPresetRevision++;
  }
  get workspaceWrite(): boolean { return this.allowed; }
  get commands(): CommandGrant[] { return [...this.trustedCommands.values()].map((grant) => ({ ...grant })); }
  get mcpTools(): McpToolGrant[] { return [...this.trustedMcpTools.values()].map((grant) => ({ ...grant })); }
  grant(): void { this.allowed = true; }
  revoke(): void { this.allowed = false; this.trustedCommands.clear(); this.trustedMcpTools.clear(); this.network.revoke(); this.revision++; }
  revokeCommand(id: string): void { this.trustedCommands.delete(id); this.revision++; }
  revokeMcpTool(id: string): void { this.trustedMcpTools.delete(id); this.revision++; }
  revokeMcpServer(serverKeyOrWorkspacePrefix: string): boolean {
    let removed = false;
    for (const [id, grant] of this.trustedMcpTools) {
      if (grant.serverKey === serverKeyOrWorkspacePrefix || grant.serverKey.startsWith(serverKeyOrWorkspacePrefix)) {
        this.trustedMcpTools.delete(id);
        removed = true;
      }
    }
    if (removed) this.revision++;
    return removed;
  }
  revokeNetwork(id: string): void { this.network.revoke(id); this.revision++; }
  mcpToolGrant(call: NormalizedToolCall): McpToolGrant {
    if (!call.mcp) throw new Error("Not an MCP tool call.");
    const id = `mcp-${createHash("sha256").update(JSON.stringify([call.mcp.serverKey, call.workspaceIdentity ?? "", call.mcp.originalTool, call.mcp.transport, call.mcp.target])).digest("hex").slice(0, 24)}`;
    return {
      id,
      serverKey: call.mcp.serverKey,
      serverId: call.mcp.serverId,
      toolName: call.mcp.originalTool,
      qualifiedName: call.tool,
      transport: call.mcp.transport,
      target: call.mcp.target,
    };
  }
  canGrantMcpTool(call: NormalizedToolCall): boolean {
    return this.preset !== "read-only" && Boolean(call.mcp) && call.knownTool && !call.validationErrors.length &&
      call.provenance.sessionId === this.sessionId && this.matchesWorkspace(call.cwd) &&
      (this.trustedMcpTools.size < 100 || this.trustedMcpTools.has(this.mcpToolGrant(call).id));
  }
  grantMcpTool(call: NormalizedToolCall): void {
    if (!this.canGrantMcpTool(call)) throw new Error("MCP tool cannot receive session approval.");
    const grant = this.mcpToolGrant(call);
    this.trustedMcpTools.set(grant.id, grant);
  }
  commandGrant(call: NormalizedToolCall): CommandGrant {
    // Exclude per-invocation IDs, but bind every execution argument and shell.
    const id = createHash("sha256").update(JSON.stringify([call.tool, call.cwd, call.workspaceIdentity, call.normalizedArgs, call.executable])).digest("hex");
    return { id, command: String(call.normalizedArgs.command), timeoutMs: Number(call.normalizedArgs.timeout_ms) };
  }
  canGrantCommand(call: NormalizedToolCall): boolean {
    return this.preset !== "read-only" && call.tool === "run_command" && call.knownTool && call.cwd === this.workspace &&
      !call.effects.credentials.length &&
      call.shell?.trustable === true && !call.shell.highRisk &&
      call.provenance.sessionId === this.sessionId && !call.validationErrors.length &&
      (this.trustedCommands.size < 100 || this.trustedCommands.has(this.commandGrant(call).id)) &&
      super.check(call, { sessionId: this.sessionId, runId: call.provenance.runId, profile: "workspace-write" }).outcome === "ask";
  }
  grantCommand(call: NormalizedToolCall): void {
    if (!this.canGrantCommand(call)) throw new Error("Command cannot receive session approval.");
    const grant = this.commandGrant(call);
    this.trustedCommands.set(grant.id, grant);
  }
  canGrant(call: NormalizedToolCall): boolean {
    if (this.preset === "read-only") return false;
    const path = call.effects.writes[0];
    if (!path) return false;
    const child = relative(this.workspace, path);
    return call.tool === "write_file" && call.knownTool && !call.validationErrors.length &&
      call.provenance.sessionId === this.sessionId && call.cwd === this.workspace &&
      !call.effects.unknown && call.effects.writes.length === 1 && !call.effects.deletes.length &&
      !call.effects.network.length && !call.effects.processes.length && !call.effects.credentials.length &&
      child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  }
  override check(call: NormalizedToolCall, context: PermissionContext): PermissionDecision {
    const effectiveContext = this.preset === "read-only" ? { ...context, profile: "restricted" as const } : context;
    let decision = { ...super.check(call, effectiveContext), policyVersion: this.version };
    if (decision.outcome === "deny") return decision;
    if (call.tool === "generate_image") {
      const network = this.network.check(networkTarget("https://chatgpt.com", "tool_network"), this.configured);
      if (network.action === "deny") return { ...decision, outcome: "deny", reasonCode: "configured_deny", reason: "The user's network rules deny access to the subscription image service." };
      if (network.action === "ask" && network.source === "rule") return { ...decision, outcome: "ask", reasonCode: "configured_ask", reason: "The user's network rules require approval for the subscription image service.", approvalPrompt: "The user's network rules require approval to connect to ChatGPT for this image generation. It uses the ChatGPT subscription allowance." };
    }
    if (call.mcp && call.effects.network[0]) {
      const network = this.network.check(networkTarget(call.effects.network[0], "tool_network"), this.configured);
      if (network.action === "deny") return { ...decision, outcome: "deny", reasonCode: "configured_deny", reason: "Workspace network rules block this MCP server origin." };
      if (network.action === "ask" && network.source === "rule") return { ...decision, outcome: "ask", reasonCode: "configured_ask", reason: "Workspace network rules require per-call approval for this MCP endpoint.", approvalPrompt: decision.outcome === "ask" ? decision.approvalPrompt : manualApprovalPrompt(call) };
    }
    const matches = this.configured.rules.filter((rule) => rule.resource === "command" ? call.tool === "run_command" && call.normalizedArgs.command === rule.target
      : rule.resource === "file_read" ? [...call.effects.reads, ...(rule.action === "deny" ? [...call.effects.writes, ...call.effects.deletes] : [])].some((path) => matchFile(rule, path, this.workspace))
      : rule.resource === "file_write" ? [...call.effects.writes, ...call.effects.deletes].some((path) => matchFile(rule, path, this.workspace)) : false);
    if (matches.some((rule) => rule.action === "deny")) return { ...decision, outcome: "deny", reasonCode: "configured_deny", reason: "The user's permission rules deny this operation." };
    const paths = (resource: "file_read" | "file_write") => this.configured.rules.filter((rule) => rule.resource === resource && rule.action === "deny").map((rule) => resolve(this.workspace, rule.target.replace(/\/\*\*$/, "")));
    decision = { ...decision, constraints: { ...decision.constraints, filesystem: { ...decision.constraints.filesystem, deniedReads: paths("file_read"), deniedWrites: paths("file_write") } } };
    if (matches.some((rule) => rule.action === "ask")) return { ...decision, outcome: "ask", reasonCode: "configured_ask", reason: "The user's rules require approval each time.", approvalPrompt: "The user's rules require approval each time for this operation." };
    if (this.preset === "manual") {
      if (decision.outcome === "ask") return decision;
      return { ...decision, outcome: "ask", reasonCode: "manual_requires_approval", reason: "Manual mode requires per-call approval.", approvalPrompt: manualApprovalPrompt(call) };
    }

    const canonicalPreset = isPermissionPreset(this.preset);
    const shellCall = call.tool === "run_command";
    // Outbound targets are authorized separately by the network proxy. A
    // declared network capability is not a verdict about the command's risk.
    if (canonicalPreset && shellCall && call.effects.credentials.length) return decision;

    if (matches.some((rule) => rule.action === "allow") && !call.effects.credentials.length && !call.shell?.highRisk && (call.tool !== "run_command" || this.canGrantCommand(call))) return { ...decision, outcome: "allow", reasonCode: "configured_allow", reason: "The user's rules allow this operation. Sandbox and safety restrictions still apply." };
    if (decision.outcome !== "ask") return decision;

    if (call.mcp && decision.reasonCode === "mcp_tool_requires_approval" && context.sessionId === this.sessionId && call.provenance.sessionId === this.sessionId && this.matchesWorkspace(call.cwd)) {
      if (this.preset === "full-allow") {
        return { ...decision, outcome: "allow", reasonCode: "preset_full_allow", reason: "Full Allow authorizes enabled MCP tools while active." };
      }
      if (this.canGrantMcpTool(call) && this.trustedMcpTools.has(this.mcpToolGrant(call).id)) {
        return { ...decision, outcome: "allow", reasonCode: "session_mcp_tool", reason: "User allowed this MCP server tool for the current session until revocation or Runtime Host restart." };
      }
      if (this.preset === "auto" && call.mcp.annotations?.destructiveHint !== true) {
        return { ...decision, reasonCode: "model_review_required", reason: "This MCP tool call needs model review or your approval." };
      }
      return decision;
    }

    if (decision.reasonCode === "workspace_write_requires_approval" && context.sessionId === this.sessionId && this.canGrant(call)) {
      if (canonicalPreset || this.preset === "workspace-edits") return { ...decision, outcome: "allow", reasonCode: "preset_workspace_edits", reason: "The selected mode allows this workspace file edit. Workspace trust and sandbox restrictions still apply." };
      if (!this.allowed) return decision;
      return { ...decision, outcome: "allow", reasonCode: "session_workspace_write", reason: "User allowed file editing in this session's workspace until revocation or Runtime Host restart." };
    }

    if (!shellCall || !call.shell || call.effects.credentials.length || context.sessionId !== this.sessionId || call.provenance.sessionId !== this.sessionId || call.cwd !== this.workspace) return decision;
    if (this.preset === "full-allow") return { ...decision, outcome: "allow", reasonCode: "preset_full_allow", reason: "Full Allow authorizes this command inside the sandbox. Network targets remain subject to their separate policy." };
    if (canonicalPreset && call.shell.lowRisk && !call.shell.highRisk) return { ...decision, outcome: "allow", reasonCode: "preset_safe_command", reason: "The selected mode allows a recognized low-risk command inside the sandbox." };
    if (this.preset === "auto" && (!call.shell.highRisk || call.shell.modelReviewEligible === true)) return { ...decision, reasonCode: "model_review_required", reason: "This command needs model review or your approval. Network targets are authorized separately." };

    if (!canonicalPreset && !call.shell.trustable) return { ...highRiskApproval(call), constraints: decision.constraints, policyVersion: this.version };
    if (decision.reasonCode === "shell_requires_approval" && this.canGrantCommand(call) && this.trustedCommands.has(this.commandGrant(call).id)) return { ...decision, outcome: "allow", reasonCode: "session_command", reason: "User trusted this exact command, arguments, shell and workspace for this session until revocation or Runtime Host restart." };
    return decision;
  }
}
