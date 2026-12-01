import { randomUUID } from "node:crypto";
import type { JsonObject } from "../core/types.js";
import type { AgentJournalEventType, AgentJournalRecord } from "./types.js";
import type { ProviderErrorCategory } from "./provider-error.js";

export type CancellationSource = "user" | "external_signal" | "session_disposed" | "identity_changed" | "host_shutdown" | "permissions_revoked";
export type CancellationScope = "execution" | "queue" | "queued_compaction" | "queued_input";
export interface CancellationTicket {
  readonly id: string;
  readonly startedAt: number;
  readonly context: JsonObject;
  readonly write: Promise<void>;
}

/** Diagnostic metadata only. It observes work; it never aborts or times it out. */
export class CancellationAudit {
  private context: JsonObject = {};
  private readonly tools = new Map<string, JsonObject>();

  constructor(private readonly record: (type: AgentJournalEventType, details: JsonObject) => Promise<void>) {}

  begin(): void {
    this.context = { runId: null, operationId: null, phase: "preparing", contextSave: "not_started" };
    this.tools.clear();
  }

  snapshot(): JsonObject {
    return structuredClone({ ...this.context, tools: [...this.tools.values()] });
  }

  observe(type: AgentJournalEventType, details: JsonObject): void {
    switch (type) {
      case "run_started":
        this.begin(); this.context.runId = details.runId; break;
      case "compaction_started":
        this.begin(); this.context.operationId = details.operationId; this.context.phase = "compacting"; break;
      case "compaction_finished":
        if (details.operationId === this.context.operationId) this.context.phase = `compaction_${details.status}`;
        break;
      case "context_compaction":
        this.context.operationId = details.operationId;
        if (details.status === "running") { this.context.contextSave = "not_started"; this.context.phase = "compacting"; }
        break;
      case "sampling_started": this.context.phase = "preparing_model"; break;
      case "model_attempt":
        this.context.modelAttempt = { id: details.id, attempt: details.attempt, purpose: details.purpose, phase: details.phase };
        this.context.phase = details.phase === "started" ? "waiting_model" : "processing_model_result";
        break;
      case "provider_retry": this.context.phase = "retrying"; break;
      case "context_compacted": this.context.phase = "saving_context"; this.context.contextSave = "writing"; break;
      case "tool_audit": {
        if (typeof details.executionId !== "string") break;
        if (details.stage === "settled") this.tools.delete(details.executionId);
        else this.tools.set(details.executionId, {
          executionId: details.executionId, callId: details.callId, toolName: details.toolName, stage: details.stage,
        });
        this.context.phase = this.tools.size ? "executing_tools" : "processing_tool_results";
        break;
      }
      case "approval_requested": this.context.phase = "awaiting_approval"; break;
      case "approval_resolved": this.context.phase = "executing_tools"; break;
      case "run_completed": this.context.phase = "completed"; break;
      case "run_failed": this.context.phase = "failed"; break;
      case "run_aborted": this.context.phase = "aborted"; break;
    }
  }

  contextSaved(state: "saved" | "not_committed" | "unknown"): void { this.context.contextSave = state; }

  request(source: CancellationSource, scope: CancellationScope, targetId?: string): CancellationTicket {
    const context = scope === "execution" ? this.snapshot() : {
      runId: null, operationId: scope === "queued_compaction" ? targetId ?? null : null,
      inputId: scope === "queued_input" ? targetId ?? null : null,
      phase: "queued", contextSave: "not_started", tools: [],
    };
    const id = randomUUID(), startedAt = performance.now();
    const write = this.record("cancellation_requested", {
      schemaVersion: 1, cancellationId: id, source, scope,
      occurredAt: new Date().toISOString(), executionStatus: "unconfirmed", ...context,
    });
    // Synchronous Stop must deliver the signal even if logging fails. The
    // owning execution/queue promise observes this failure during settlement.
    void write.catch(() => undefined);
    return { id, startedAt, context, write };
  }

  async settle(ticket: CancellationTicket,
    outcome: "execution_exited" | "queue_paused" | "queued_item_cancelled" | "request_rejected",
    failed = false, errorCategory?: ProviderErrorCategory): Promise<void> {
    await ticket.write;
    const finalContext = outcome === "execution_exited" ? this.snapshot() : undefined;
    await this.record("cancellation_settled", {
      schemaVersion: 1, cancellationId: ticket.id,
      runId: ticket.context.runId ?? finalContext?.runId ?? null,
      operationId: ticket.context.operationId ?? finalContext?.operationId ?? null,
      elapsedMs: Math.max(0, performance.now() - ticket.startedAt), outcome,
      completion: failed ? "failed" : "cancelled", occurredAt: new Date().toISOString(),
      ...(errorCategory ? { errorCategory } : {}),
      ...(finalContext ? { finalContext } : {}),
      // Exiting the driver is not proof that remote work/background processes stopped.
      backgroundProcesses: "not_covered", remoteExecution: "unconfirmed",
    });
  }
}

/** Restart can confirm a missing receipt, never the old process's actual exit. */
export function unconfirmedCancellations(records: readonly AgentJournalRecord[]): JsonObject[] {
  const pending = new Map<string, AgentJournalRecord>();
  for (const record of records) {
    const id = record.details.cancellationId;
    if (typeof id !== "string") continue;
    if (record.type === "cancellation_requested") pending.set(id, record);
    if (record.type === "cancellation_settled" || record.type === "cancellation_unconfirmed") pending.delete(id);
  }
  return [...pending].map(([id, record]) => {
    const { runId, operationId } = record.details;
    const saved = records.some(r => r.type === "context_compacted" && (
      typeof operationId === "string"
        ? r.details.operationId === operationId || (r.details.summary as JsonObject | undefined)?.operationId === operationId
        : typeof runId === "string" && r.details.runId === runId
    ));
    return {
      schemaVersion: 1, cancellationId: id, runId: runId ?? null, operationId: operationId ?? null,
      source: record.details.source, scope: record.details.scope,
      executionStatus: "unconfirmed", reason: "runtime_restarted_without_settlement",
      contextSave: saved ? "saved" : "unconfirmed",
    };
  });
}
