import type { JsonObject, ToolCall } from "../core/types.js";
import type { JournalFailureInfo } from "./journal-error.js";
import type { ContextBudget } from "./context-budget.js";
import type { CompactionBaseline } from "./agent-stepper.js";

export interface CompactionRequest {
  id: string;
  focus: string;
  binding: string;
  admittedSeq: number;
  status: "queued" | "running" | "completed" | "cancelled" | "failed";
  createdAt: string;
}
export type QueuedOperation = { kind: "task"; input: UserInputRecord } | { kind: "compact"; request: CompactionRequest };

export type AgentRunPhase =
  | "idle"
  | "sampling"
  | "awaiting_approval"
  | "executing_tools"
  | "completed"
  | "failed"
  | "aborted";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface AgentSessionState {
  /** The latest promoted user text, before attached context is expanded. */
  latestUserIntent?: string;
  version: 1;
  sessionId: string;
  cwd: string;
  activeRunId: string | null;
  phase: AgentRunPhase;
  conversation: JsonObject[];
  /** Summary text from the last committed model compaction, never inferred from user text. */
  contextSummary: string | null;
  compactionBaseline?: CompactionBaseline;
  compactions: CompactionRequest[];
  activeCompactionId: string | null;
  queuePaused: boolean;
  contextBudget?: ContextBudget;
  pendingToolCalls: ToolCall[];
  startedToolCallIds: string[];
  userInputs: UserInputRecord[];
  nextInputSequence: number;
  totalTurns: number;
  compactedItems: number;
  usage: TokenUsage;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
  /** Live storage health; never presented as a successfully persisted event. */
  persistenceError?: JournalFailureInfo;
}

export type InputDelivery = "steer" | "follow_up";

export type UserInputStatus = "admitted" | "promoted" | "cancelled";

export interface UserImage {
  clipId?: string;
  assetId: string;
  mimeType: string;
  name: string;
  bytes: number;
  width?: number;
  height?: number;
  sendOriginal?: boolean;
}

/** UI projection only; canonical text still contains the complete referenced material. */
export interface UserInputPresentation { text: string; contextClipIds: string[]; originalText?: string }

export interface UserInputRecord {
  version: 1;
  id: string;
  sessionId: string;
  targetRunId: string | null;
  delivery: InputDelivery;
  text: string;
  images?: UserImage[];
  presentation?: UserInputPresentation;
  admittedSeq: number;
  status: UserInputStatus;
  createdAt: string;
  promotedAt?: string;
  cancelledAt?: string;
}

export interface InputAdmission {
  messageId: string;
  delivery: InputDelivery;
  targetRunId: string | null;
  admittedSeq: number;
  status: UserInputStatus;
}

export type AgentJournalEventType =
  | "workspace_backup"
  | "cancellation_requested"
  | "cancellation_settled"
  | "cancellation_unconfirmed"
  | "model_attempt"
  | "session_title_generation"
  | "session_title_updated"
  | "session_started"
  | "session_reset"
  | "session_recovered"
  | "run_started"
  | "user_message"
  | "input_admitted"
  | "input_promoted"
  | "input_cancelled"
  | "input_requeued"
  | "sampling_started"
  | "provider_retry"
  | "context_compacted"
  | "context_budget"
  | "context_summary_usage"
  | "approval_review_usage"
  | "context_compaction"
  | "response_discarded"
  | "compaction_queued"
  | "compaction_started"
  | "compaction_finished"
  | "queue_paused"
  | "queue_resumed"
  | "assistant_turn"
  | "tool_batch_planned"
  | "tool_audit"
  | "tool_call_normalized"
  | "permission_decision_recorded"
  | "tool_execution_started"
  | "approval_requested"
  | "approval_resolved"
  | "session_permissions_changed"
  | "network_permission"
  | "tool_execution_completed"
  | "generated_image_saved"
  | "completion_feedback"
  | "run_completed"
  | "run_failed"
  | "run_aborted"
  | "team_session";

export interface AgentJournalRecord {
  version: 1;
  id: string;
  sessionId: string;
  timestamp: string;
  type: AgentJournalEventType;
  details: JsonObject;
}
