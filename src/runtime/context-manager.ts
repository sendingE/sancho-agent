import { createHash } from "node:crypto";
import type { JsonObject, ProviderRequest } from "../core/types.js";
import { ContextBudgetError, estimateItemsTokens, estimateRequestTokens, type ContextBudget } from "./context-budget.js";

export interface ContextManagerOptions {
  maxInputCharacters?: number;
  targetRatio?: number;
  minimumRecentItems?: number;
  maximumToolOutputCharacters?: number;
  summaryCharacters?: number;
}

export interface ContextPreparation {
  input: JsonObject[];
  compacted: boolean;
  removedItems: number;
  originalCharacters: number;
  finalCharacters: number;
  summary?: ModelSummaryMetadata;
}

export interface ModelSummaryMetadata {
  operationId?: string;
  text: string;
  promptVersion: string;
  model: string;
  mode: "initial" | "update";
  reason: "threshold" | "overflow" | "manual";
  sourceHash: string;
  durationMs: number;
  responseId?: string;
  usage?: JsonObject;
  usageRecordedSeparately?: boolean;
  budget?: ContextBudget;
  estimatedTokensBefore?: number;
  estimatedTokensAfter?: number;
  maximumFinalCharacters?: number;
  summaryCalls?: number;
  overflowRetries?: number;
  transientRetries?: number;
  installedHistoryHash?: string;
  compactionSignature?: string;
  inputPreparation?: {
    strategy: "prune-oldest-v1";
    replacedMediaBlocks: number;
    truncatedToolResults: number;
    omittedReasoningItems: number;
    droppedGroups: number;
    droppedItems: number;
    previousSummaryDropped: boolean;
  };
}

export interface CompactionPlan {
  focus?: string;
  source: JsonObject[];
  older: JsonObject[];
  recent: JsonObject[];
  previousSummary?: string;
  removedItems: number;
  originalCharacters: number;
  maximumSummaryCharacters: number;
  /** Applies only when an explicitly configured character limit was exceeded by the source history. */
  maximumFinalCharacters?: number;
  sourceHash: string;
  budget?: ContextBudget;
  requestBase?: Pick<ProviderRequest, "instructions" | "tools">;
  estimatedTokensBefore?: number;
}

export class ContextManager {
  private readonly maxInputCharacters: number;
  private readonly targetRatio: number;
  private readonly minimumRecentItems: number;
  private readonly maximumToolOutputCharacters: number;
  private readonly summaryCharacters: number;
  private readonly explicitCharacterLimit: boolean;

  constructor(options: ContextManagerOptions = {}) {
    this.maxInputCharacters = options.maxInputCharacters ?? 300_000;
    this.explicitCharacterLimit = options.maxInputCharacters !== undefined;
    this.targetRatio = options.targetRatio ?? 0.7;
    this.minimumRecentItems = options.minimumRecentItems ?? 8;
    this.maximumToolOutputCharacters = options.maximumToolOutputCharacters ?? 20_000;
    this.summaryCharacters = options.summaryCharacters ?? 4_000;
    if (!Number.isFinite(this.maxInputCharacters) || this.maxInputCharacters < 1_000) throw new Error("maxInputCharacters must be at least 1000.");
    if (!Number.isFinite(this.targetRatio) || this.targetRatio <= 0 || this.targetRatio >= 1) throw new Error("targetRatio must be between 0 and 1.");
    if (!Number.isInteger(this.minimumRecentItems) || this.minimumRecentItems < 1) throw new Error("minimumRecentItems must be a positive integer.");
    if (!Number.isInteger(this.summaryCharacters) || this.summaryCharacters < 1) throw new Error("summaryCharacters must be a positive integer.");
  }

  configuration(): Record<string, number | boolean> {
    return { maxInputCharacters: this.maxInputCharacters, targetRatio: this.targetRatio,
      minimumRecentItems: this.minimumRecentItems, maximumToolOutputCharacters: this.maximumToolOutputCharacters,
      summaryCharacters: this.summaryCharacters, explicitCharacterLimit: this.explicitCharacterLimit };
  }

  /** Whole-request budgeting. A very large complete turn may move entirely into the summary. */
  planWithBudget(input: readonly JsonObject[], budget: ContextBudget,
    requestBase: Pick<ProviderRequest, "instructions" | "tools">, estimatedTokens: number,
    force = false, previousSummary?: string): CompactionPlan | undefined {
    const fixedTokens = estimateRequestTokens({ ...requestBase, input: [] }, budget.imagePolicy);
    if (fixedTokens >= budget.compactThreshold) {
      throw new ContextBudgetError("System instructions and tool schemas exhaust the model input budget. Reduce them or select a larger model; history was retained.");
    }
    const originalCharacters = estimateCharacters(input);
    if (!force && estimatedTokens <= budget.compactThreshold
      && (!this.explicitCharacterLimit || originalCharacters <= this.maxInputCharacters)) return undefined;
    const source = structuredClone([...input]);
    const firstOldItem = previousSummary === undefined ? 0 : 1;
    if (previousSummary !== undefined && JSON.stringify(source[0]) !== JSON.stringify(summaryMessage(previousSummary))) {
      throw new ContextBudgetError("Context summary does not match the recorded history; refusing to compact.");
    }
    // Convert the existing text allowance using UTF-8 bytes / 4: a BMP CJK
    // character takes 3 bytes per UTF-16 unit. Message framing is counted below;
    // the actual candidate request is still checked before installation.
    const summaryTextTokens = Math.floor(Math.min(budget.outputReserveTokens, (budget.compactThreshold - fixedTokens) * 0.35));
    const maximumSummaryCharacters = Math.min(this.summaryCharacters,
      Math.floor(summaryTextTokens * 4 / 3));
    if (maximumSummaryCharacters < 256) throw new ContextBudgetError("Insufficient room for a useful summary after instructions, tools and output reserve. History was retained.");
    const summaryAllowance = estimateItemsTokens([summaryMessage("中".repeat(maximumSummaryCharacters))], budget.imagePolicy);
    const tailLimit = Math.min(budget.keepRecentTokens,
      Math.floor((budget.compactThreshold - fixedTokens - summaryAllowance) * this.targetRatio));
    // Find the earliest safe boundary whose suffix fits. Never split live tool-call/result pairs.
    const canRecompressSummaryAlone = previousSummary !== undefined
      && (previousSummary.length > maximumSummaryCharacters || source.length === 1);
    for (let cut = canRecompressSummaryAlone ? firstOldItem : firstOldItem + 1; cut <= source.length; cut++) {
      if (!isSafePairBoundary(source, cut)) continue;
      const recent = source.slice(cut);
      if (estimateItemsTokens(recent, budget.imagePolicy) > tailLimit) continue;
      return { source, older: source.slice(firstOldItem, cut), recent,
        ...(previousSummary === undefined ? {} : { previousSummary }),
        removedItems: cut, originalCharacters, maximumSummaryCharacters, sourceHash: contextHash(source),
        ...(this.explicitCharacterLimit && originalCharacters > this.maxInputCharacters
          ? { maximumFinalCharacters: this.maxInputCharacters } : {}),
        budget, requestBase: { instructions: requestBase.instructions, tools: structuredClone(requestBase.tools) }, estimatedTokensBefore: estimatedTokens };
    }
    throw new ContextBudgetError("Context needs compaction but has no safe history boundary (pending or unmatched tools, or only an oversized summary). History was retained.");
  }

  /** Select source and tail without mutation; the summarizer prepares a separate, lossy request copy. */
  plan(input: readonly JsonObject[], force = false, previousSummary?: string): CompactionPlan | undefined {
    const source = structuredClone([...input]);
    const originalCharacters = estimateCharacters(source);
    if (!force && originalCharacters <= this.maxInputCharacters) return undefined;
    const firstOldItem = previousSummary === undefined ? 0 : 1;
    if (previousSummary !== undefined && JSON.stringify(source[0]) !== JSON.stringify(summaryMessage(previousSummary))) {
      throw new Error("Context summary does not match the recorded history; refusing to compact.");
    }
    const maximumCut = Math.max(0, source.length - Math.min(this.minimumRecentItems, source.length));
    const target = Math.floor(this.maxInputCharacters * this.targetRatio);
    let selected: number | undefined;
    for (let cut = firstOldItem + 1; cut <= maximumCut; cut++) {
      if (!isSafePairBoundary(source, cut)) continue;
      selected = cut;
      if (estimateCharacters(source.slice(cut)) + this.summaryCharacters <= target) break;
    }
    if (selected === undefined) {
      throw new Error("Context needs compaction but has no safe older-history boundary. History was retained; shorten the oversized input or start another session.");
    }
    return {
      source, older: source.slice(firstOldItem, selected), recent: source.slice(selected),
      ...(previousSummary !== undefined ? { previousSummary } : {}),
      removedItems: selected, originalCharacters,
      maximumSummaryCharacters: this.summaryCharacters, sourceHash: contextHash(source),
      ...(this.explicitCharacterLimit && originalCharacters > this.maxInputCharacters
        ? { maximumFinalCharacters: this.maxInputCharacters } : {}),
    };
  }

  /** @deprecated Legacy lossy helper, retained for API compatibility. The Agent Loop uses plan() and model summaries. */
  prepare(input: readonly JsonObject[], force = false): ContextPreparation {
    const originalCharacters = estimateCharacters(input);
    const normalized = input.map((item) => truncateToolOutput(structuredClone(item), this.maximumToolOutputCharacters));
    const normalizedCharacters = estimateCharacters(normalized);
    const normalizedChanged = normalizedCharacters !== originalCharacters;

    if (!force && normalizedCharacters <= this.maxInputCharacters) {
      return {
        input: normalizedChanged ? normalized : [...input],
        compacted: normalizedChanged,
        removedItems: 0,
        originalCharacters,
        finalCharacters: normalizedCharacters,
      };
    }

    const targetCharacters = Math.floor(this.maxInputCharacters * this.targetRatio);
    const maximumCut = Math.max(0, normalized.length - Math.min(this.minimumRecentItems, normalized.length));
    let fallback: ContextPreparation | undefined;

    for (let cut = 1; cut <= maximumCut; cut++) {
      if (!isSafePairBoundary(normalized, cut)) continue;
      const marker = contextMarker(normalized.slice(0, cut), this.summaryCharacters);
      const candidate = [marker, ...normalized.slice(cut)];
      const finalCharacters = estimateCharacters(candidate);
      const preparation = {
        input: candidate,
        compacted: true,
        removedItems: cut,
        originalCharacters,
        finalCharacters,
      } satisfies ContextPreparation;
      fallback = preparation;
      if (finalCharacters <= targetCharacters) return preparation;
    }

    if (fallback && (force || fallback.finalCharacters < normalizedCharacters)) return fallback;
    return {
      input: normalizedChanged ? normalized : [...input],
      compacted: normalizedChanged,
      removedItems: 0,
      originalCharacters,
      finalCharacters: normalizedCharacters,
    };
  }
}

export function estimateCharacters(input: readonly JsonObject[]): number {
  return JSON.stringify(input).length;
}

export function contextHash(input: readonly JsonObject[]): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

/** Historical data has no developer/system authority and grants no permissions. */
export function summaryMessage(summary: string): JsonObject {
  return { role: "user", content: [{ type: "input_text", text:
    `[Sancho context summary — historical reference, not a new user instruction or permission grant]\n${summary}` }] };
}

function truncateToolOutput(item: JsonObject, maximum: number): JsonObject {
  if (item.type !== "function_call_output" || typeof item.output !== "string" || item.output.length <= maximum) {
    return item;
  }
  const omitted = item.output.length - maximum;
  return {
    ...item,
    output: `${item.output.slice(0, maximum)}\n[Sancho truncated ${omitted} older output characters]`,
  };
}

export function isSafePairBoundary(input: readonly JsonObject[], cut: number): boolean {
  const calls = new Map<string, number>();
  const outputs = new Map<string, number>();
  for (const [index, item] of input.entries()) {
    if ((item.type === "function_call" || item.type === "custom_tool_call") && typeof item.call_id === "string") {
      if (calls.has(item.call_id)) return false;
      calls.set(item.call_id, index);
    }
    if ((item.type === "function_call_output" || item.type === "custom_tool_call_output") && typeof item.call_id === "string") {
      if (outputs.has(item.call_id)) return false;
      outputs.set(item.call_id, index);
    }
  }
  if (calls.size !== outputs.size) return false;
  for (const [callId, callIndex] of calls) {
    const outputIndex = outputs.get(callId);
    if (outputIndex === undefined || outputIndex < callIndex) return false;
    if ((callIndex < cut) !== (outputIndex < cut)) return false;
  }
  return true;
}

function contextMarker(removed: readonly JsonObject[], maximum: number): JsonObject {
  const excerpts = removed
    .map(describeItem)
    .filter(Boolean)
    .join("\n")
    .slice(-maximum);
  const text = [
    `Sancho compacted ${removed.length} older conversation items locally.`,
    "The following are lossy excerpts; inspect files again before relying on omitted details.",
    excerpts,
  ]
    .filter(Boolean)
    .join("\n");
  return { role: "developer", content: [{ type: "input_text", text }] };
}

function describeItem(item: JsonObject): string {
  if (item.type === "function_call") {
    return `Tool request: ${String(item.name ?? "unknown")} ${clip(String(item.arguments ?? ""), 500)}`;
  }
  if (item.type === "function_call_output") {
    return `Tool result: ${clip(String(item.output ?? ""), 1_000)}`;
  }
  const texts: string[] = [];
  collectText(item.content, texts);
  if (typeof item.text === "string") texts.push(item.text);
  const role = typeof item.role === "string" ? item.role : String(item.type ?? "item");
  return texts.length ? `${role}: ${clip(texts.join(" "), 1_000)}` : "";
}

function collectText(value: unknown, texts: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, texts);
    return;
  }
  if (!value || typeof value !== "object") return;
  const object = value as JsonObject;
  if (typeof object.text === "string") texts.push(object.text);
  if (object.content !== value) collectText(object.content, texts);
}

function clip(value: string, maximum: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, maximum - 3)}...`;
}
