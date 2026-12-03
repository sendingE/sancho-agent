import type { JsonObject, ToolCall } from "../core/types.js";
import type { AgentJournalRecord } from "./types.js";

type RecoveredOutcome = "not_executed" | "unknown" | "reported_success" | "background_started";

/**
 * Interpret durable per-call facts, not the most recently observed global phase.
 * A dispatch marker is a write-ahead record, not proof of a side effect.
 */
export function recoverToolOutputs(
  calls: readonly ToolCall[],
  records: readonly AgentJournalRecord[],
  startedIds: readonly string[],
  recordsBeforeLastGap: number | null | undefined,
  runId: string | null,
): JsonObject[] {
  const pending = new Set(calls.map(call => call.callId));
  const legacyStarts = new Set(startedIds);
  const dispatches = new Set<string>();
  const plans = new Map<string, number>();
  const settled = new Map<string, JsonObject>();
  for (const [index, record] of records.entries()) {
    const details = record.details;
    if (record.type === "session_started" || record.type === "session_reset" || record.type === "run_started") {
      plans.clear(); settled.clear(); dispatches.clear();
    } else if (record.type === "assistant_turn" || record.type === "tool_batch_planned") {
      const entries = record.type === "assistant_turn" ? details.toolCalls : details.calls;
      for (const value of Array.isArray(entries) ? entries : []) {
        const callId = object(value)?.callId;
        if (typeof callId !== "string" || !pending.has(callId)) continue;
        plans.set(callId, index);
        settled.delete(callId); dispatches.delete(callId);
      }
    } else if (record.type === "tool_audit" && typeof details.callId === "string" && pending.has(details.callId)) {
      // Call IDs can recur in different runs; a deferred audit write is not
      // evidence about the invocation currently being recovered.
      if (typeof details.runId === "string" && details.runId !== runId) continue;
      if (details.stage === "execution_dispatching") {
        dispatches.add(details.callId); settled.delete(details.callId);
      } else if (details.stage === "settled") {
        const result = object(details.details);
        if (result) settled.set(details.callId, result);
      }
    }
  }
  return calls.map(({ callId }) => {
    const result = settled.get(callId);
    const plan = plans.get(callId);
    const uninterrupted = plan !== undefined && (recordsBeforeLastGap === null
      || (recordsBeforeLastGap !== undefined && recordsBeforeLastGap <= plan));
    let outcome: RecoveredOutcome;
    let output: string;
    if (result?.outcome === "background_started" && result.dispatched === true) {
      outcome = "background_started";
      output = "A background process was reported started before restart. Its current state is unknown; check it before starting another.";
    } else if (result?.outcome === "succeeded" && result.dispatched === true && result.resultOk === true) {
      outcome = "reported_success";
      output = "The tool reported success, but its result was not saved. Inspect the actual result before retrying.";
    } else if (result?.dispatched === false || (uninterrupted && !legacyStarts.has(callId) && !dispatches.has(callId) && result?.dispatched !== true)) {
      outcome = "not_executed";
      output = "The previous run stopped before this tool began executing; it was not executed.";
    } else {
      outcome = "unknown";
      output = "The available journal does not establish this tool's result; side-effect status is unknown. Inspect the actual result before retrying.";
    }
    return { callId, outcome, output };
  });
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}
