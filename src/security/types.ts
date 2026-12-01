import type { JsonObject } from "../core/types.js";

export type SecurityProfile = "restricted" | "workspace-write" | "danger-full-access";

export interface ToolEffects {
  reads: string[];
  writes: string[];
  deletes: string[];
  processes: string[];
  network: string[];
  credentials: string[];
  unknown: boolean;
}

export interface NormalizedMcpCallMetadata {
  serverKey: string;
  serverId: string;
  serverScope: "global" | "project";
  transport: "stdio" | "http" | "sse";
  target: string;
  originalTool: string;
  description?: string;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

/** Normalized tool call passed to safety rules and the permission policy. */
export interface NormalizedToolCall {
  version: 1;
  toolCallId: string;
  tool: string;
  knownTool: boolean;
  normalizedArgs: JsonObject;
  cwd: string;
  workspaceIdentity?: string;
  shell?: import("./shell-analysis.js").ShellAnalysis;
  mcp?: NormalizedMcpCallMetadata;
  effects: ToolEffects;
  executable?: {
    path: string;
    argv: string[];
    scriptHashes: string[];
  };
  provenance: {
    sessionId: string;
    runId: string;
    toolCallId: string;
  };
  validationErrors: string[];
  fingerprint: string;
}

export interface ExecutionConstraints {
  filesystem: {
    scope: "workspace" | "host";
    reads: string[];
    writes: string[];
    deletes: string[];
    deniedReads?: string[];
    deniedWrites?: string[];
  };
  network: {
    mode: "deny" | "inherit" | "allowlist" | "outbound" | "server";
    targets: string[];
  };
  environment: {
    mode: "minimal" | "inherit";
  };
}

interface PermissionDecisionBase {
  version: 1;
  toolCallId: string;
  toolCallFingerprint: string;
  policyVersion: string;
  reasonCode: string;
  reason: string;
}

export type PermissionDecision =
  | (PermissionDecisionBase & {
      outcome: "deny";
    })
  | (PermissionDecisionBase & {
      outcome: "allow";
      constraints: ExecutionConstraints;
    })
  | (PermissionDecisionBase & {
      outcome: "ask";
      approvalPrompt: string;
      constraints: ExecutionConstraints;
    });

export interface PermissionContext {
  sessionId: string;
  runId: string;
  profile: SecurityProfile;
}

export interface PermissionPolicy {
  readonly version: string;
  readonly revision?: number;
  check(
    call: NormalizedToolCall,
    context: PermissionContext,
  ): PermissionDecision | Promise<PermissionDecision>;
}

export interface ToolCallNormalizationContext {
  cwd: string;
  sessionId: string;
  runId: string;
}
