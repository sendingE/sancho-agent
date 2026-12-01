import type { JsonObject } from "../core/types.js";
import { redactLogValue } from "../security/log-redaction.js";
import { contextHash, estimateCharacters, summaryMessage } from "./context-manager.js";
import type { AgentJournalRecord } from "./types.js";

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}
function fields(target: JsonObject | undefined, names: readonly string[]): void {
  if (!target) return;
  for (const name of names) if (Object.hasOwn(target, name)) target[name] = redactLogValue(target[name]);
}
function each(value: unknown, visit: (item: JsonObject) => void): void {
  if (Array.isArray(value)) for (const item of value) { const entry = object(item); if (entry) visit(entry); }
}
function toolCall(call: JsonObject): void { fields(call, ["arguments", "rawArguments", "parseError"]); }

/** Known provider content only: encrypted reasoning and unknown protocol payloads
 * are opaque, and call_id/id/role/type/name are never rewritten. */
function conversationItem(item: JsonObject): void {
  if (item.type === "function_call") fields(item, ["arguments"]);
  else if (item.type === "custom_tool_call") fields(item, ["input"]);
  else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") fields(item, ["output"]);
  else if (item.type === "reasoning") each(item.summary, (part) => fields(part, ["text"]));
  else if (item.type === "message" || typeof item.role === "string") {
    if (typeof item.content === "string") fields(item, ["content"]);
    else each(item.content, (part) => {
      fields(part, ["text", "refusal", "image_url", "file_url", "filename"]);
      fields(object(part.sanchoImage), ["name"]);
      each(part.annotations, (annotation) => {
        if (annotation.type === "url_citation") fields(annotation, ["url", "title"]);
        else if (annotation.type === "file_citation" || annotation.type === "file_path") fields(annotation, ["filename"]);
      });
    });
  }
}

/** Explicit projection prevents a generic recursive matcher from altering
 * protocol identities, permission fingerprints or provider accounting. */
export function redactJournalRecord(record: AgentJournalRecord): AgentJournalRecord {
  const saved = structuredClone(record);
  const details = saved.details;
  if (["run_started", "user_message", "input_admitted"].includes(saved.type)) fields(object(details.sessionTitle), ["title"]);
  switch (saved.type) {
    case "session_title_updated": case "session_title_generation": fields(details, ["title", "error"]); break;
    case "workspace_backup":
      fields(details, ["message", "workspace"]);
      fields(object(details.snapshot), ["workspace"]);
      break;
    case "run_started": case "user_message": fields(details, ["message"]); fields(object(details.presentation), ["text", "originalText"]); each(details.images, image => fields(image, ["name"])); break;
    case "input_admitted": fields(object(details.input), ["text"]); fields(object(object(details.input)?.presentation), ["text", "originalText"]); each(object(details.input)?.images, image => fields(image, ["name"])); break;
    case "compaction_queued": fields(object(details.request), ["focus"]); break;
    case "assistant_turn":
      fields(details, ["text"]);
      each(details.outputItems, conversationItem);
      each(details.toolCalls, toolCall);
      break;
    case "tool_batch_planned": each(details.calls, toolCall); break;
    case "context_compacted": {
      const originalSummary = object(details.summary)?.text;
      const summaryWasFirst = typeof originalSummary === "string" && Array.isArray(details.input)
        && JSON.stringify(details.input[0]) === JSON.stringify(summaryMessage(originalSummary));
      each(details.input, conversationItem);
      const summary = object(details.summary);
      fields(summary, ["text"]);
      fields(object(summary?.budget), ["warning"]);
      if (summaryWasFirst && summary && typeof summary.text === "string" && Array.isArray(details.input)) details.input[0] = summaryMessage(summary.text);
      if (summary && Array.isArray(details.input) && typeof summary.installedHistoryHash === "string") {
        summary.installedHistoryHash = contextHash(details.input as JsonObject[]);
      }
      // These describe the operation when it happened, not a new LLM request:
      // sourceHash, usage, estimatesBefore/After and budget remain historical.
      // finalCharacters describes the actual stored input; usage anchors are
      // in-memory only and are not restored across processes.
      if (Array.isArray(details.input)) details.finalCharacters = estimateCharacters(details.input as JsonObject[]);
      break;
    }
    case "tool_call_normalized": {
      const call = object(details.normalizedCall);
      fields(call, ["normalizedArgs", "cwd", "effects", "validationErrors"]);
      fields(object(call?.shell), ["commands", "reasons", "targets"]);
      fields(object(object(call?.shell)?.deny), ["reason"]);
      fields(object(call?.mcp), ["target", "description"]);
      fields(object(call?.executable), ["path", "argv"]);
      break;
    }
    case "permission_decision_recorded": fields(object(details.decision), ["reason", "approvalPrompt", "constraints"]); break;
    case "approval_requested": fields(details, ["description"]); break;
    case "tool_execution_completed": fields(object(details.result), ["output"]); each(object(details.result)?.images, image => fields(image, ["name"])); break;
    case "completion_feedback": fields(details, ["feedback"]); break;
    case "run_failed": fields(details, ["error"]); break;
    case "run_aborted": case "provider_retry": fields(details, ["reason"]); break;
    case "context_compaction": fields(details, ["message"]); break;
    case "session_recovered": each(details.outputs, (item) => fields(item, ["output"])); break;
    case "network_permission": fields(details, ["origin", "reason"]); break;
    case "session_permissions_changed":
      each(details.commands, (grant) => fields(grant, ["command"]));
      each(details.mcpTools, (grant) => fields(grant, ["target"]));
      each(details.network, (grant) => fields(grant, ["origin"]));
      break;
    case "context_budget": fields(object(details.budget), ["warning"]); break;
    // These are controlled metadata, not raw content; do not expand collection.
    default: break;
  }
  return saved;
}
