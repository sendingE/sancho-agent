import type { ToolCall, ToolExecutionContext, ToolExecutionResult } from "../core/types.js";
import {
  BuiltinPermissionPolicy,
  checkSafetyRules,
  permissionPolicyFailure,
  highRiskApproval,
  credentialApproval,
} from "../security/builtin-permission-policy.js";
import { isPermissionPreset } from "../security/approval.js";
import { SessionPermissionPolicy } from "../security/session-permission-policy.js";
import type {
  NormalizedToolCall,
  PermissionDecision,
  PermissionPolicy,
  SecurityProfile,
} from "../security/types.js";
import { BuiltinTools } from "../tools/builtin-tools.js";
import type { ApprovalReviewVerdict } from "./approval-reviewer.js";
import { ToolCallAudit, type ToolAuditEvent } from "./tool-audit.js";

export interface ToolExecutionObserver {
  onAudit?: (event: ToolAuditEvent) => void | Promise<void>;
  onPlan?: (calls: readonly ToolCall[], parallel: boolean) => void | Promise<void>;
  onToolCallNormalized?: (call: ToolCall, normalizedCall: NormalizedToolCall) => void | Promise<void>;
  onPermissionDecision?: (
    call: ToolCall,
    normalizedCall: NormalizedToolCall,
    decision: PermissionDecision,
  ) => void | Promise<void>;
  onToolStarted?: (call: ToolCall) => void | Promise<void>;
  /** After approval, before the write-ahead execution handoff and side effects. */
  beforeExecution?: (call: ToolCall) => void | Promise<void>;
  onApprovalRequested?: (call: ToolCall, description: string) => void | Promise<void>;
  onApprovalResolved?: (call: ToolCall, approved: boolean) => void | Promise<void>;
  onToolCompleted?: (call: ToolCall, result: ToolExecutionResult) => void | Promise<void>;
}

export interface ToolExecutorOptions {
  tools: BuiltinTools;
  context: ToolExecutionContext;
  permissionPolicy?: PermissionPolicy;
  securityProfile?: SecurityProfile;
  sessionId?: string;
  runId?: string;
  reviewApproval?: (call: NormalizedToolCall, signal?: AbortSignal) => Promise<ApprovalReviewVerdict>;
}

export interface ToolBatchResult {
  parallel: boolean;
  results: ToolExecutionResult[];
}

export class ToolExecutor {
  private readonly permissionPolicy: PermissionPolicy;

  constructor(private readonly options: ToolExecutorOptions) {
    this.permissionPolicy = options.permissionPolicy ?? new BuiltinPermissionPolicy();
    options.tools.usePermissions(this.permissionPolicy);
  }

  definitions() {
    return this.options.tools.definitions();
  }

  async execute(calls: readonly ToolCall[], observer: ToolExecutionObserver = {}): Promise<ToolBatchResult> {
    // Freeze identities and arguments before handing a plan to observers.
    calls = structuredClone([...calls]);
    const parallel = calls.length > 1 && calls.every((call) => this.options.tools.supportsParallel(call.name));
    const audits = calls.map((call) => new ToolCallAudit(
      call, this.options.sessionId ?? "standalone", this.options.runId ?? "standalone", observer.onAudit,
    ));
    for (const audit of audits) await audit.emit("requested", { parallel });
    try {
      await observer.onPlan?.(structuredClone([...calls]), parallel);
      if (parallel) return await this.executeParallel(calls, observer, audits);
      return await this.executeSequential(calls, observer, audits);
    } catch (error) {
      // Unattempted siblings also get an explicit outcome. A failed audit writer
      // leaves an honest gap; it cannot produce a synthetic success record.
      if (!audits.some((audit) => audit.writeFailed)) {
        for (const audit of audits) {
          await audit.finish(this.options.context.signal?.aborted ? "cancelled" : "skipped", {
            reason: "batch_interrupted",
          });
        }
      }
      throw error;
    }
  }

  private async executeSequential(
    calls: readonly ToolCall[],
    observer: ToolExecutionObserver,
    audits: readonly ToolCallAudit[],
  ): Promise<ToolBatchResult> {
    const results: ToolExecutionResult[] = [];
    let terminalSeen = false;
    for (const [index, call] of calls.entries()) {
      const audit = audits[index]!;
      let result: ToolExecutionResult;
      if (terminalSeen) {
        await audit.finish("skipped", { reason: "earlier_tool_ended_turn" });
        result = { ok: false, output: "Skipped because an earlier tool ended the turn." };
      } else result = await this.executeAudited(call, observer, audit);
      results.push(result);
      await observer.onToolCompleted?.(call, result);
      terminalSeen ||= result.terminal === true;
    }
    return { parallel: false, results };
  }

  private async executeParallel(calls: readonly ToolCall[], observer: ToolExecutionObserver, audits: readonly ToolCallAudit[]): Promise<ToolBatchResult> {
    // Wait for already-started siblings to report their own outcome before the
    // batch/turn closes. Never assign the first rejection to every sibling.
    const settled = await Promise.allSettled(calls.map((call, index) => this.executeAudited(call, observer, audits[index]!)));
    const results = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    for (const [index, call] of calls.entries()) {
      const result = results[index];
      if (result) await observer.onToolCompleted?.(call, result);
    }
    return { parallel: true, results };
  }

  private async executeAudited(call: ToolCall, observer: ToolExecutionObserver, audit: ToolCallAudit): Promise<ToolExecutionResult> {
    let result: ToolExecutionResult;
    try {
      result = await this.executeOne(call, observer, audit);
    } catch (error) {
      if (!audit.writeFailed) {
        await audit.finish(audit.dispatched ? "result_unknown" : this.options.context.signal?.aborted ? "cancelled" : "failed", {
          reason: this.options.context.signal?.aborted ? "abort_signal" : "exception",
        });
      }
      throw error;
    }
    await audit.finish(result.ok ? result.processId ? "background_started" : "succeeded" : "failed", {
      resultOk: result.ok,
      ...(result.processId ? { processId: result.processId } : {}),
    });
    return result;
  }

  private async executeOne(call: ToolCall, observer: ToolExecutionObserver, audit: ToolCallAudit): Promise<ToolExecutionResult> {
    throwIfAborted(this.options.context.signal);
    const evaluatedCall = structuredClone(call);
    const permissionRevision = this.permissionPolicy.revision;
    const normalizedCall = await this.options.tools.normalizeToolCall(evaluatedCall, {
      cwd: this.options.context.cwd,
      sessionId: this.options.sessionId ?? "standalone",
      runId: this.options.runId ?? "standalone",
    });
    await audit.emit("normalized", { fingerprint: normalizedCall.fingerprint, validationErrorCount: normalizedCall.validationErrors.length });
    await observer.onToolCallNormalized?.(evaluatedCall, normalizedCall);

    const sessionPolicy = this.permissionPolicy instanceof SessionPermissionPolicy ? this.permissionPolicy : undefined;
    const preset = sessionPolicy?.preset;
    const presetRevision = sessionPolicy?.presetRevision;
    let approvedByUser = false;
    const decisionIsCurrent = () => this.permissionPolicy.revision === permissionRevision &&
      (sessionPolicy?.presetRevision === presetRevision || (approvedByUser && sessionPolicy?.preset !== "read-only"));

    let decision: PermissionDecision;
    const permissionContext = {
      sessionId: this.options.sessionId ?? "standalone",
      runId: this.options.runId ?? "standalone",
      profile: this.options.securityProfile ?? "workspace-write",
    } as const;
    const safetyDeny = checkSafetyRules(normalizedCall, permissionContext);
    if (safetyDeny) decision = safetyDeny;
    else {
      try {
        decision = await this.permissionPolicy.check(structuredClone(normalizedCall), permissionContext);
      } catch (error) {
        decision = permissionPolicyFailure(normalizedCall, error);
      }
    }
    if (!decisionMatchesToolCall(
      decision,
      normalizedCall,
      safetyDeny?.policyVersion ?? this.permissionPolicy.version,
    )) {
      decision = permissionPolicyFailure(
        normalizedCall,
        new Error("Permission decision was not bound to the checked tool call or contains invalid constraints."),
      );
    }
    const network = normalizedCall.normalizedArgs.network;
    const listens = normalizedCall.tool === "run_command" && network === "server";
    const usesCredentials = normalizedCall.effects.credentials.length > 0;
    const configuredAsk = decision.reasonCode === "configured_ask";
    const allowedByMode = preset === "full-allow" && decision.reasonCode === "preset_full_allow";
    const reviewableByMode = preset === "auto" && normalizedCall.shell?.modelReviewEligible === true;
    const legacyNeedsReview = !isPermissionPreset(preset) && normalizedCall.shell?.trustable === false;
    const highRisk = (normalizedCall.shell?.highRisk === true || legacyNeedsReview) && !allowedByMode && !reviewableByMode;
    const needsTrust = ["run_command", "write_file"].includes(call.name) && !this.options.tools.isWorkspaceTrusted(normalizedCall);
    if (decision.outcome !== "deny") {
      if (highRisk && !configuredAsk) decision = { ...highRiskApproval(normalizedCall), constraints: decision.constraints, policyVersion: this.permissionPolicy.version };
      if (listens && !configuredAsk && !highRisk) decision = { ...decision, outcome: "ask", reasonCode: "listener_requires_approval", reason: "Listening requires separate approval.", approvalPrompt: "This command requests permission to listen on a TCP port. Confirm this launch. The network policy handles outbound destinations separately." };
      if (usesCredentials) decision = { ...credentialApproval(normalizedCall), constraints: decision.constraints, policyVersion: this.permissionPolicy.version };
      if (needsTrust) decision = { ...decision, outcome: "ask", approvalPrompt: `First execution or project modification in this session: ${normalizedCall.cwd}\nConfirm that you trust the code in this directory. Approval does not expand sandbox permissions.\n${decision.outcome === "ask" ? decision.approvalPrompt : decision.reason}` };
    }
    const requireExplicit = preset === "manual" || configuredAsk || needsTrust || listens || usesCredentials ||
      normalizedCall.tool === "team_spawn" || highRisk || decision.reasonCode === "high_risk_requires_approval";
    if (decision.outcome === "ask" && preset === "auto" && decision.reasonCode === "model_review_required" &&
      !requireExplicit && this.options.reviewApproval && decisionIsCurrent()) {
      await audit.emit("approval_requested", { source: "model_review" });
      throwIfAborted(this.options.context.signal);
      if (!decisionIsCurrent()) {
        await audit.finish("policy_changed");
        return { ok: false, output: "Permissions changed while this action was pending; submit it again." };
      }
      const verdict = await this.options.reviewApproval(normalizedCall, this.options.context.signal);
      throwIfAborted(this.options.context.signal);
      if (!decisionIsCurrent()) {
        await audit.finish("policy_changed");
        return { ok: false, output: "Permissions changed while this action was pending; submit it again." };
      }
      await audit.emit("approval_resolved", { source: "model_review", verdict });
      if (verdict === "allow") decision = { ...decision, outcome: "allow", reasonCode: "model_review_allowed", reason: "The approval reviewer allowed this sandboxed command." };
      if (verdict === "deny") decision = { ...decision, outcome: "deny", reasonCode: "model_review_denied", reason: "The approval reviewer denied this command." };
    }
    await audit.emit("permission_decided", {
      outcome: decision.outcome, reasonCode: decision.reasonCode, policyVersion: decision.policyVersion,
      fingerprint: decision.toolCallFingerprint, workspaceTrustRequired: needsTrust,
    });
    await observer.onPermissionDecision?.(evaluatedCall, normalizedCall, decision);

    if ((decision.outcome !== "deny" || decision.reasonCode === "model_review_denied") && !decisionIsCurrent()) {
      await audit.finish("policy_changed");
      return { ok: false, output: "Permissions changed while this action was pending; submit it again." };
    }

    if (decision.outcome === "deny") {
      await audit.finish("policy_denied", { reasonCode: decision.reasonCode });
      return {
        ok: false,
        output: `Denied by permission policy (${decision.reasonCode}): ${decision.reason}`,
      };
    }

    if (decision.outcome === "ask") {
      await audit.emit("approval_requested");
      await observer.onApprovalRequested?.(evaluatedCall, decision.approvalPrompt);
      const approved = await this.options.context.approve(
        structuredClone(evaluatedCall),
        decision.approvalPrompt,
        { normalizedCall: structuredClone(normalizedCall), reasonCode: decision.reasonCode, workspaceTrustRequired: needsTrust, requireExplicit: requireExplicit || preset === "auto", ...(this.options.context.signal ? { signal: this.options.context.signal } : {}) },
      );
      await audit.emit("approval_resolved", { approved, source: "approval_callback" });
      await observer.onApprovalResolved?.(evaluatedCall, approved);
      throwIfAborted(this.options.context.signal);
      if (!approved) {
        await audit.finish("approval_denied");
        return { ok: false, output: "Denied by the user." };
      }
      approvedByUser = true;
    }

    throwIfAborted(this.options.context.signal);
    if (!decisionIsCurrent()) {
      await audit.finish("policy_changed");
      return { ok: false, output: "Permissions changed while this action was pending; submit it again." };
    }
    await observer.beforeExecution?.(evaluatedCall);
    throwIfAborted(this.options.context.signal);
    if (!decisionIsCurrent()) {
      await audit.finish("policy_changed");
      return { ok: false, output: "Permissions changed before execution; submit it again." };
    }
    await observer.onToolStarted?.(evaluatedCall);
    throwIfAborted(this.options.context.signal);
    if (!decisionIsCurrent()) {
      await audit.finish("policy_changed");
      return { ok: false, output: "Permissions changed before execution; submit it again." };
    }
    // Write-ahead handoff marker, NOT proof of an OS process starting. A crash
    // after this marker with no settled event leaves the result unknown.
    await audit.emit("execution_dispatching");
    throwIfAborted(this.options.context.signal);
    if (!decisionIsCurrent()) {
      await audit.finish("policy_changed");
      return { ok: false, output: "Permissions changed before execution; submit it again." };
    }
    if (needsTrust) this.options.tools.trustWorkspace(normalizedCall);
    audit.dispatched = true;
    return this.options.tools.execute(evaluatedCall, {
      cwd: this.options.context.cwd,
      ...(this.options.context.imageGenerationState ? { imageGenerationState: this.options.context.imageGenerationState } : {}),
      ...(this.options.context.signal ? { signal: this.options.context.signal } : {}),
      approve: this.options.context.approve,
    }, normalizedCall, decision);
  }
}

function decisionMatchesToolCall(
  decision: PermissionDecision,
  normalizedCall: NormalizedToolCall,
  policyVersion: string,
): boolean {
  if (!decision || typeof decision !== "object") return false;
  if (!["allow", "ask", "deny"].includes(decision.outcome)) return false;
  if (decision.toolCallId !== normalizedCall.toolCallId) return false;
  if (decision.toolCallFingerprint !== normalizedCall.fingerprint) return false;
  if (decision.policyVersion !== policyVersion && decision.reasonCode !== "permission_policy_error") return false;
  if (decision.outcome === "deny") return true;
  if (decision.outcome === "ask" && typeof decision.approvalPrompt !== "string") return false;
  return Boolean(decision.constraints?.filesystem && decision.constraints.network && decision.constraints.environment);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error(signal.reason === undefined ? "Tool execution was aborted." : String(signal.reason));
  error.name = "AbortError";
  throw error;
}
