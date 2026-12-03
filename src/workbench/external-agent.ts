export type ExternalAgentId = "codex" | "agy" | "pi";

export interface ExternalAgentInput {
  text: string;
  images: readonly { mimeType: string; data: string }[];
}

export interface ExternalAgentCapabilities {
  image?: boolean;
  steer?: boolean;
  approvals?: boolean;
}

export interface ExternalApprovalOption {
  id: string;
  label: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export type ExternalAgentEvent =
  | { kind: "text" | "thought"; text: string }
  | { kind: "tool"; id: string; title: string; status: "running" | "completed" | "failed"; detail?: string }
  | { kind: "approval"; id: string; title: string; detail?: string; options: readonly ExternalApprovalOption[] }
  | { kind: "approval_resolved"; id: string }
  | { kind: "notice" | "disconnect"; message: string };

export interface ExternalAgentConnectOptions {
  executable: string;
  cwd: string;
  localSessionId: string;
  remoteSessionId?: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  emit(event: ExternalAgentEvent): void;
}

export interface ExternalAgentSession {
  remoteSessionId: string;
  /** A newly allocated ID may be unavailable after closing before the first prompt. */
  remoteSessionIdProvisional?: true;
  capabilities: ExternalAgentCapabilities;
  send(input: ExternalAgentInput): Promise<ExternalAgentSendResult>;
  steer?(input: ExternalAgentInput): Promise<void>;
  cancel(): Promise<void>;
  respondApproval?(id: string, optionId: string): Promise<void>;
  close(): Promise<void>;
}

/** A handled input may complete while the agent's fresh session stays unsaved. */
export type ExternalAgentSendResult = "completed" | "completed_without_session" | "cancelled";

export interface ExternalAgentDriver {
  connect(options: ExternalAgentConnectOptions): Promise<ExternalAgentSession>;
}

export class ExternalAgentError extends Error {
  constructor(message: string, readonly delivery: "not_started" | "unknown" = "unknown") {
    super(message);
    this.name = "ExternalAgentError";
  }
}
