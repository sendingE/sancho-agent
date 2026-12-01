import type { AgentJournalRecord } from "../runtime/types.js";

const known = new Set(`cancellation_requested cancellation_settled cancellation_unconfirmed model_attempt session_started session_reset session_recovered run_started user_message input_admitted input_promoted input_cancelled input_requeued sampling_started provider_retry context_compacted context_budget context_summary_usage context_compaction response_discarded compaction_queued compaction_started compaction_finished queue_paused queue_resumed assistant_turn tool_batch_planned tool_audit tool_call_normalized permission_decision_recorded tool_execution_started approval_requested approval_resolved session_permissions_changed network_permission tool_execution_completed completion_feedback run_completed run_failed run_aborted`.split(" "));
known.add("workspace_backup"); // Durable history link; never a deletable tool-audit detail.
known.add("session_title_generation"); // Session metadata survives cleanup; not an audit deletion candidate.
known.add("session_title_updated"); // Explicit user title override, retained as session metadata.
known.add("generated_image_saved"); // Durable image link from P06, likewise retained byte-for-byte.
known.add("team_session"); // Team ownership and run links survive audit cleanup.
known.add("approval_review_usage"); // Part of the durable model usage total.
export function strictJournal(text: string, sessionId: string): AgentJournalRecord[] {
  const records: AgentJournalRecord[] = [], ids = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const record = JSON.parse(line) as AgentJournalRecord;
    if (record.version !== 1 || record.sessionId !== sessionId || typeof record.id !== "string" || !known.has(record.type)
      || !Number.isFinite(Date.parse(record.timestamp)) || !record.details || typeof record.details !== "object" || Array.isArray(record.details)) throw new Error("Journal has unknown or damaged records; retained without rewriting.");
    if (ids.has(record.id)) throw new Error("Duplicate journal record identifier; retained.");
    ids.add(record.id); records.push(record);
  }
  if (!records.length) throw new Error("Empty or unreadable journal retained.");
  return records;
}

/** Selection only. Preserve every retained physical line byte-for-byte, including LF. */
export function cleanJournal(text: string, sessionId: string, cutoff: number): { text: string; removed: number } {
  const records = strictJournal(text, sessionId), groups = new Map<string, AgentJournalRecord[]>();
  const last = records.at(-1)!;
  for (const record of records) if (record.type === "tool_audit" && typeof record.details.executionId === "string") {
    const key = record.details.executionId;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  const stages = new Set(["normalized", "permission_decided", "approval_requested", "approval_resolved", "execution_dispatching"]);
  const remove = new Set<string>(), completedCalls = new Map<string, { first: number; last: number }>();
  const callGroups = new Map<string, number>();
  for (const group of groups.values()) for (const call of new Set(group.map(record => String(record.details.callId)))) callGroups.set(call, (callGroups.get(call) ?? 0) + 1);
  for (const group of groups.values()) {
    const first = group[0]!, end = group.at(-1)!;
    const details = end.details.details as Record<string, unknown> | undefined;
    const safeOutcome = ["succeeded", "failed", "policy_denied", "approval_denied", "policy_changed", "cancelled", "skipped"].includes(String(details?.outcome));
    if (first.details.stage !== "requested" || end.details.stage !== "settled" || !safeOutcome
      || typeof first.details.callId !== "string" || typeof first.details.runId !== "string"
      || !group.every((record, index) => record.details.schemaVersion === 1 && record.details.sequence === index + 1 && record.details.callId === first.details.callId && record.details.runId === first.details.runId
        && (index === 0 || index === group.length - 1 || stages.has(String(record.details.stage))))) continue;
    if (callGroups.get(first.details.callId) === 1) completedCalls.set(first.details.callId, { first: records.indexOf(first), last: records.indexOf(end) });
    if (group.some(record => record.id === last.id || Date.parse(record.timestamp) >= cutoff || !Number.isFinite(Date.parse(String(record.details.occurredAt))) || Date.parse(String(record.details.occurredAt)) >= cutoff)) continue;
    for (const record of group) remove.add(record.id);
  }
  for (const [index, record] of records.entries()) if (record.type === "network_permission" && record.id !== last.id && Date.parse(record.timestamp) < cutoff && typeof record.details.callId === "string") {
    const group = completedCalls.get(record.details.callId);
    if (group && index > group.first && index < group.last) remove.add(record.id);
  }
  let removed = 0;
  const result = text.split(/(?<=\n)/).filter(line => {
    if (!line.trim()) return true;
    if (remove.has((JSON.parse(line) as AgentJournalRecord).id)) { removed++; return false; }
    return true;
  }).join("");
  return { text: result, removed };
}
