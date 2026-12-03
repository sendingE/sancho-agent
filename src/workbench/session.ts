import type { TimedAgentActivity } from "../core/types.js";
import type { JournalFailureInfo } from "../runtime/journal-error.js";
import type { AgentRunPhase, CompactionRequest, UserImage, UserInputPresentation } from "../runtime/types.js";
import type { ApprovalRequest, SessionPermissions } from "../security/approval.js";
import type { ExternalAgentCapabilities, ExternalAgentId, ExternalApprovalOption } from "./external-agent.js";
import type { SessionSyncPoint } from "./session-sync.js";

export interface SessionSummary {
  id: string;
  backend?: ExternalAgentId;
  title: string;
  titleIsDefault?: true;
  titleUpdatedAt?: string;
  cwd: string;
  phase: AgentRunPhase;
  createdAt: string;
  updatedAt: string;
  active: boolean;
}

export interface TranscriptItem {
  id: string;
  kind: "user" | "assistant" | "tool" | "status" | "permission" | "notice";
  timestamp: string;
  text?: string;
  englishText?: string;
  images?: UserImage[];
  presentation?: UserInputPresentation;
  callId?: string;
  name?: string;
  ok?: boolean;
  arguments?: unknown;
}

export interface WorkbenchApproval extends ApprovalRequest {
  externalOptions?: readonly ExternalApprovalOption[];
}

export interface FailedAttemptPreview {
  readonly runId: string;
  readonly attemptId: string;
  readonly text: string;
  readonly truncated: boolean;
}

export interface OpenSession {
  sync?: SessionSyncPoint;
  session: SessionSummary;
  state: { activeRunId: string | null; phase: string; persistenceError?: JournalFailureInfo; activeCompactionId?: string | null; compactions?: CompactionRequest[]; queuePaused?: boolean };
  transcript: TranscriptItem[];
  streamingText?: string;
  failedAttempt?: FailedAttemptPreview;
  config: { provider?: string; model: string; reasoningEffort: string | null; longContext?: boolean };
  permissions?: SessionPermissions;
  pendingApprovals?: WorkbenchApproval[];
  external?: {
    capabilities: ExternalAgentCapabilities;
    pending: { id: string; text: string }[];
    stopping: boolean;
  };
  activity?: TimedAgentActivity;
}
