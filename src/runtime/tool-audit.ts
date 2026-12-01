import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { JsonObject, ToolCall } from "../core/types.js";

export type ToolAuditStage =
  | "requested"
  | "normalized"
  | "permission_decided"
  | "approval_requested"
  | "approval_resolved"
  | "execution_dispatching"
  | "settled";

export type ToolAuditOutcome =
  | "succeeded"
  | "failed"
  | "policy_denied"
  | "approval_denied"
  | "policy_changed"
  | "cancelled"
  | "result_unknown"
  | "background_started"
  | "skipped";

export interface ToolAuditEvent {
  schemaVersion: 1;
  sessionId: string;
  runId: string;
  executionId: string;
  callId: string;
  toolName: string;
  /** Sequence within this invocation, not a session replay cursor. */
  sequence: number;
  occurredAt: string;
  elapsedMs: number;
  stage: ToolAuditStage;
  details: JsonObject;
}

/** Runtime-produced metadata only; raw arguments, output and errors stay out. */
export class ToolCallAudit {
  private readonly executionId = randomUUID();
  private readonly startedAt = performance.now();
  private sequence = 0;
  settled = false;
  writeFailed = false;
  dispatched = false;

  constructor(
    private readonly call: ToolCall,
    private readonly sessionId: string,
    private readonly runId: string,
    private readonly record: ((event: ToolAuditEvent) => void | Promise<void>) | undefined,
  ) {}

  async emit(stage: ToolAuditStage, details: JsonObject = {}): Promise<void> {
    // Propagate a broken writer; do not turn it into a tool failure or retry
    // recursively through the audit error path.
    try {
      await this.record?.({
        schemaVersion: 1,
        sessionId: this.sessionId,
        runId: this.runId,
        executionId: this.executionId,
        callId: this.call.callId,
        toolName: this.call.name,
        sequence: ++this.sequence,
        occurredAt: new Date().toISOString(),
        elapsedMs: Math.max(0, performance.now() - this.startedAt),
        stage,
        details,
      });
    } catch (error) {
      this.writeFailed = true;
      throw error;
    }
  }

  async finish(outcome: ToolAuditOutcome, details: JsonObject = {}): Promise<void> {
    if (this.settled || this.writeFailed) return;
    await this.emit("settled", { ...details, outcome, dispatched: this.dispatched });
    this.settled = true;
  }
}
