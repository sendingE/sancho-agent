import type { JsonObject } from "../core/types.js";
import { redactLogText } from "../security/log-redaction.js";
import type { AgentJournalEventType, AgentJournalRecord } from "./types.js";

export function isUserInputEvent(type: AgentJournalEventType): boolean {
  return type === "run_started" || type === "input_admitted" || type === "user_message";
}

/** Store with the first input, including an explicit null for attachment-only input. */
export function firstInputTitle(type: AgentJournalEventType, details: JsonObject): JsonObject {
  const input = type === "input_admitted" ? details.input as JsonObject : details;
  const presentation = input.presentation as JsonObject | undefined;
  const text = typeof presentation?.text === "string" ? presentation.text
    : typeof input.text === "string" ? input.text : typeof input.message === "string" ? input.message : "";
  // Redact the full text before shortening: a truncated secret may no longer match.
  const compact = redactLogText(text).trim().replace(/\s+/g, " "), characters: string[] = [];
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(compact)) {
    characters.push(segment);
    if (characters.length > 42) break;
  }
  const title = characters.length > 42 ? `${characters.slice(0, 41).join("")}…` : characters.join("");
  return { source: "first_user_message", title: title || null };
}

export function localTitleRecord(records: readonly AgentJournalRecord[]): AgentJournalRecord | undefined {
  const first = records.find(record => isUserInputEvent(record.type));
  const value = first?.details.sessionTitle as JsonObject | undefined;
  return value?.source === "first_user_message" && (typeof value.title === "string" || value.title === null) ? first : undefined;
}
