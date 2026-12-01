import type { JsonObject } from "../core/types.js";
import { ContextBudgetError } from "./context-budget.js";
import { isSafePairBoundary, type ModelSummaryMetadata } from "./context-manager.js";

export const SUMMARY_TOOL_RESULT_CHARACTERS = 2_000;
type Preparation = NonNullable<ModelSummaryMetadata["inputPreparation"]>;
export interface SummaryGroup { messages: JsonObject[]; previousSummary?: string }

/** Work on historical data copies only. Never mutate live history, tool arguments or journal records. */
export function prepareSummaryInput(older: readonly JsonObject[], previousSummary?: string): {
  groups: SummaryGroup[]; preparation: Preparation;
} {
  const preparation: Preparation = { strategy: "prune-oldest-v1", replacedMediaBlocks: 0,
    truncatedToolResults: 0, omittedReasoningItems: 0, droppedGroups: 0, droppedItems: 0,
    previousSummaryDropped: false };
  const messages: JsonObject[] = [];
  for (const original of older) {
    if (original.type === "reasoning") { preparation.omittedReasoningItems++; continue; }
    const item = structuredClone(original);
    if (Array.isArray(item.content)) item.content = content(item.content);
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const output = Array.isArray(item.output) ? content(item.output) : item.output;
      const text = typeof output === "string" ? output : JSON.stringify(output ?? null);
      item.output = truncate(text);
    }
    messages.push(item);
  }
  // Ordinary messages form individual groups. Interleaved tool batches stay atomic.
  if (!isSafePairBoundary(messages, messages.length)) {
    throw new ContextBudgetError("Summary history contains unmatched tool calls; original history was retained.");
  }
  const groups: SummaryGroup[] = previousSummary === undefined ? [] : [{ previousSummary, messages: [] }];
  let start = 0;
  for (let end = 1; end <= messages.length; end++) {
    if (!isSafePairBoundary(messages, end)) continue;
    groups.push({ messages: messages.slice(start, end) });
    start = end;
  }
  return { groups, preparation };

  function truncate(text: string): string {
    if (text.length <= SUMMARY_TOOL_RESULT_CHARACTERS) return text;
    preparation.truncatedToolResults++;
    let end = SUMMARY_TOOL_RESULT_CHARACTERS;
    if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
    return `${text.slice(0, end)}\n[Sancho truncated ${text.length - end} tool-result characters for summarization]`;
  }

  function content(blocks: unknown[]): unknown[] {
    return blocks.flatMap((value): unknown[] => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [value];
      const block = value as JsonObject;
      if (["image", "input_image", "image_url", "document", "input_file", "file"].includes(String(block.type))) {
        preparation.replacedMediaBlocks++;
        const image = ["image", "input_image", "image_url"].includes(String(block.type));
        return [{ type: "input_text", text: image ? "[image omitted for summarization]" : "[document omitted for summarization]" }];
      }
      if (["thinking", "redacted_thinking", "reasoning"].includes(String(block.type))) {
        preparation.omittedReasoningItems++;
        return [];
      }
      const result = { ...block };
      if (Array.isArray(result.content)) result.content = content(result.content);
      if (result.type === "tool_result") {
        result.content = truncate(typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? null));
      }
      return [result];
    });
  }
}

/** Delete from the request copy only; keep at least one complete group to summarize. */
export function dropOldestSummaryGroup(groups: SummaryGroup[], preparation: Preparation): boolean {
  if (groups.length <= 1) return false;
  const removed = groups.shift()!;
  preparation.droppedGroups++;
  preparation.droppedItems += removed.messages.length + (removed.previousSummary === undefined ? 0 : 1);
  if (removed.previousSummary !== undefined) preparation.previousSummaryDropped = true;
  return true;
}
