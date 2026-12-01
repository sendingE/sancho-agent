import type { ApprovalContext } from "../security/approval.js";
import type { ContextBudget, ModelContextLimits } from "../runtime/context-budget.js";
import type { ModelAttempt } from "../runtime/agent-stepper.js";
export type JsonObject = Record<string, unknown>;

export interface FunctionToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: JsonObject;
  strict: false;
}

export interface ToolCall {
  callId: string;
  itemId?: string;
  name: string;
  arguments: JsonObject;
  rawArguments: string;
  parseError?: string;
}

export interface ProviderRequest {
  instructions: string;
  input: JsonObject[];
  tools: FunctionToolDefinition[];
  sessionId: string;
  signal?: AbortSignal;
}

export interface ProviderTurn {
  provider?: string;
  model?: string;
  /** Required for installing a model summary; absent means completion is unverified. */
  status?: "completed" | "incomplete" | "failed" | "cancelled";
  outputItems: JsonObject[];
  toolCalls: ToolCall[];
  text: string;
  responseId?: string;
  usage?: JsonObject;
}

export interface ModelProvider {
  readonly model: string;
  getContextLimits?(signal?: AbortSignal): Promise<ModelContextLimits>;
  respond(request: ProviderRequest, onTextDelta?: (delta: string) => void): Promise<ProviderTurn>;
  generateImage?: ((request: ImageGenerationRequest) => Promise<{ base64: string; mimeType: string }>) | undefined;
}

export interface ImageGenerationRequest { prompt: string; sessionId: string; callId: string; turnId: string; signal?: AbortSignal }

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  /** Originals owned by local asset storage; never inline base64 in the journal. */
  images?: import("../runtime/types.js").UserImage[];
  terminal?: boolean;
  /** A background process was registered; this is not its eventual exit. */
  processId?: string;
  outputRef?: import("../storage/tool-output.js").OutputReference;
}

export interface ToolExecutionContext {
  cwd: string;
  approve: (call: ToolCall, description: string, context?: ApprovalContext) => Promise<boolean>;
  signal?: AbortSignal;
  /** Shared across tool batches in one Run; claimed before a native image request. */
  imageGenerationState?: { attempted: boolean };
}

export interface AgentEventMap {
  toolCall: (call: ToolCall) => void;
  toolResult: (call: ToolCall, result: ToolExecutionResult) => void;
}

export interface AgentRunOptions {
  images?: import("../runtime/types.js").UserImage[];
  presentation?: import("../runtime/types.js").UserInputPresentation;
  onBackup?: (result: import("../backup/store.js").BackupResult, recordId: string) => void;
  onRunStart?: (message: string, images?: import("../runtime/types.js").UserImage[], presentation?: import("../runtime/types.js").UserInputPresentation) => void;
  /** Initial input is durably recorded, independently of model execution/completion. */
  onInputAdmitted?: (admission: { runId: string | null }) => void;
  onModelAttempt?: (attempt: ModelAttempt) => void;
  onCompaction?: (event: CompactionEvent) => void;
  onContextBudget?: (budget: ContextBudget, recordId: string) => void;
  onActivity?: (activity: AgentActivity) => void;
  onTextDelta?: (delta: string) => void;
  onToolCall?: AgentEventMap["toolCall"];
  onToolResult?: AgentEventMap["toolResult"];
  onFollowUpStart?: (message: string, inputId?: string, images?: import("../runtime/types.js").UserImage[], presentation?: import("../runtime/types.js").UserInputPresentation) => void;
  signal?: AbortSignal;
}

export interface CompactionEvent {
  operationId: string;
  status: "queued" | "running" | "completed" | "noop" | "failed" | "cancelled" | "paused";
  trigger?: "manual" | "threshold" | "overflow";
  runId?: string;
  /** Durable installation succeeded; cancellation does not undo that write. */
  saved?: boolean;
  stopped?: boolean;
  message?: string;
}

export interface AgentActivity {
  phase: "waiting_model" | "responding" | "executing_tool" | "retrying" | "compacting" | "stopping";
  tool?: string;
  attempt?: number;
  purpose?: "response" | "summary";
  delayMs?: number;
}
export interface TimedAgentActivity extends AgentActivity { startedAt: number; updatedAt: number }

export interface AgentRunResult {
  text: string;
  iterations: number;
  usage?: JsonObject;
}
