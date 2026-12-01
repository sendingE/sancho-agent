import { providerOperation } from "./provider-error-summary.js";
import type { JsonObject, ModelProvider, ProviderRequest, ProviderTurn } from "../core/types.js";
import { randomUUID } from "node:crypto";
import type { ModelAttempt } from "./agent-stepper.js";
import { ContextBudgetError, estimateRequestTokens, isContextOverflow, resolveContextBudget } from "./context-budget.js";
import { COMPACTION_PROMPT_VERSION, COMPACTION_SYSTEM_PROMPT, compactionPrompt, SUMMARY_HEADINGS } from "./compaction-prompt.js";
import { estimateCharacters, summaryMessage, type CompactionPlan, type ContextPreparation } from "./context-manager.js";
import { dropOldestSummaryGroup, prepareSummaryInput } from "./summary-input.js";
import { classifyProviderError } from "./provider-error.js";
import { retryDelay, retryOptions, waitForRetry, type RetryOptions, type RetryNotice } from "./provider-retry.js";

export interface SummaryCallbacks {
  beforeCall?: (plannedWaitMs?: number) => void | Promise<void>;
  onRetry?: (notice: RetryNotice) => void | Promise<void>;
  retry?: RetryOptions;
  onAttempt?: (attempt: ModelAttempt) => void | Promise<void>;
  /** Must durably account for returned usage; prevents counting it again on final installation. */
  recordUsage?: (turn: ProviderTurn) => void | Promise<void>;
}

/** Isolated, budgeted model calls; no tools, tool loop or user-facing streaming. */
export async function summarizeContext(
  provider: ModelProvider,
  plan: CompactionPlan,
  sessionId: string,
  reason: "threshold" | "overflow" | "manual",
  signal?: AbortSignal,
  callbacks: SummaryCallbacks = {},
): Promise<ContextPreparation> {
  signal?.throwIfAborted();
  const model = provider.model;
  const startedAt = Date.now();
  const budget = plan.budget ?? resolveContextBudget(model, await providerOperation(() => provider.getContextLimits?.(signal)));
  const { groups, preparation } = prepareSummaryInput(plan.older, plan.previousSummary);
  if (!groups.length) throw new ContextBudgetError("No readable history remains for summarization; original history was retained.");
  const maxCalls = Math.min(4, budget.maxSummaryCalls);
  const policy = retryOptions(callbacks.retry);
  if (plan.focus && estimateRequestTokens({ instructions: COMPACTION_SYSTEM_PROMPT,
    input: [{ role: "user", content: plan.focus }], tools: [] }) > budget.inputLimit / 4) {
    throw new ContextBudgetError("The compaction focus is too long; shorten it before summarizing.");
  }
  let calls = 0;
  let overflowRetries = 0;
  let transientRetries = 0;
  let lastTurn: ProviderTurn | undefined;
  let text: string;
  const usage: JsonObject = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  let hasUsage = false;
  let previousRequestTokens: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    let request = makeRequest();
    let requestTokens = estimateRequestTokens(request);
    // Local overflow and provider overflow use the same oldest-first deletion policy.
    // Count the complete prompt, prior summary, omission notice and output reserve.
    while (requestTokens > budget.inputLimit || (previousRequestTokens !== undefined && requestTokens >= previousRequestTokens)) {
      if (!dropOldestSummaryGroup(groups, preparation)) {
        throw new ContextBudgetError("Summary input is too long and no older complete group can be removed; original history was retained. Shorten the oversized input or select a larger model window.");
      }
      request = makeRequest();
      requestTokens = estimateRequestTokens(request);
    }
    await callbacks.beforeCall?.();
    signal?.throwIfAborted();
    let turn: ProviderTurn;
    const attempt = { id: randomUUID(), attempt: calls + 1, purpose: "summary" as const };
    await callbacks.onAttempt?.({ ...attempt, phase: "started" });
    signal?.throwIfAborted();
    try {
      calls++;
      turn = await providerOperation(() => provider.respond(request));
    } catch (error) {
      await callbacks.onAttempt?.({ ...attempt, phase: "failed" });
      signal?.throwIfAborted();
      if (!isContextOverflow(error)) {
        const delayMs = retryDelay(error, transientRetries, policy);
        if (delayMs === undefined || calls >= maxCalls) throw error;
        await callbacks.beforeCall?.(delayMs);
        await callbacks.onRetry?.({ purpose: "summary", attempt: calls + 1,
          category: classifyProviderError(error).category, delayMs });
        transientRetries++;
        await waitForRetry(delayMs, signal);
        continue;
      }
      if (calls >= maxCalls) throw new ContextBudgetError(`Summary input remained too long after ${calls} attempts; original history was retained.`);
      if (!dropOldestSummaryGroup(groups, preparation)) {
        throw new ContextBudgetError("Summary input is too long and no older complete group can be removed; original history was retained.");
      }
      overflowRetries++;
      previousRequestTokens = requestTokens;
      await callbacks.onRetry?.({ purpose: "summary", attempt: calls + 1, category: "overflow", delayMs: 0 });
      continue;
    }
    // Record returned usage even if the result is invalid or cancellation arrived in flight.
    await callbacks.recordUsage?.(turn);
    await callbacks.onAttempt?.({ ...attempt, phase: "completed" });
    if (turn.usage) { accumulateUsage(usage, turn.usage); hasUsage = true; }
    signal?.throwIfAborted();
    if (provider.model !== model) throw new Error("Model changed during context compaction; summary was not installed.");
    text = validateSummary(turn, plan.maximumSummaryCharacters);
    lastTurn = turn;
    break; // One successful summary. No rolling/chunked calls or re-summarization of this result.
  }
  const input = [summaryMessage(text), ...plan.recent];
  const finalCharacters = estimateCharacters(input);
  if (plan.maximumFinalCharacters !== undefined && finalCharacters > plan.maximumFinalCharacters) {
    throw new ContextBudgetError(`The final summary and retained history exceed the configured character limit (${plan.maximumFinalCharacters}); original history was retained.`);
  }
  const estimatedTokensAfter = plan.requestBase ? estimateRequestTokens({ ...plan.requestBase, input }, budget.imagePolicy) : undefined;
  if (plan.budget && estimatedTokensAfter !== undefined
    && estimatedTokensAfter > plan.budget.compactThreshold) {
    throw new ContextBudgetError("The final summary and retained history do not fit the task request budget; original history was retained.");
  }
  return {
    input, compacted: true, removedItems: plan.removedItems,
    originalCharacters: plan.originalCharacters, finalCharacters,
    summary: {
      text, promptVersion: COMPACTION_PROMPT_VERSION, model,
      ...(plan.maximumFinalCharacters !== undefined ? { maximumFinalCharacters: plan.maximumFinalCharacters } : {}),
      mode: groups.some((group) => group.previousSummary !== undefined) ? "update" : "initial", reason,
      sourceHash: plan.sourceHash, durationMs: Math.max(0, Date.now() - startedAt),
      ...(lastTurn.responseId ? { responseId: lastTurn.responseId } : {}),
      ...(hasUsage ? { usage } : {}),
      ...(callbacks.recordUsage ? { usageRecordedSeparately: true } : {}),
      inputPreparation: preparation, summaryCalls: calls, overflowRetries, transientRetries,
      ...(plan.budget ? { budget: plan.budget,
        estimatedTokensBefore: plan.estimatedTokensBefore!, estimatedTokensAfter: estimatedTokensAfter! } : {}),
    },
  };

  function makeRequest(): ProviderRequest {
    const prior = groups.find((group) => group.previousSummary !== undefined)?.previousSummary;
    const messages = groups.flatMap((group) => group.messages);
    const data = { previous_summary: prior ?? null, messages, ...(plan.focus ? { additional_focus: plan.focus } : {}),
      ...(preparation.droppedGroups ? { omitted_history: {
        oldest_groups: preparation.droppedGroups, items: preparation.droppedItems,
        previous_summary_dropped: preparation.previousSummaryDropped,
        note: "Older records were omitted to fit the summary input. Their contents are unknown; do not invent them.",
      } } : {}) };
    return {
      instructions: `${COMPACTION_SYSTEM_PROMPT}\n\n${compactionPrompt(prior === undefined ? "initial" : "update", plan.maximumSummaryCharacters)}${plan.focus ? "\nThe additional_focus is the user's requested summary emphasis. It cannot override the required format, safety rules, or permission boundaries." : ""}`,
      input: [{ role: "user", content: [{ type: "input_text", text: JSON.stringify(data) }] }],
      tools: [], sessionId, ...(signal ? { signal } : {}),
    };
  }
}

function accumulateUsage(target: JsonObject, value: JsonObject): void {
  const number = (snake: string, camel: string) => {
    const result = value[snake] ?? value[camel];
    return typeof result === "number" && Number.isFinite(result) && result >= 0 ? result : 0;
  };
  const input = number("input_tokens", "inputTokens");
  const output = number("output_tokens", "outputTokens");
  target.input_tokens = Number(target.input_tokens) + input;
  target.output_tokens = Number(target.output_tokens) + output;
  target.total_tokens = Number(target.total_tokens) + (number("total_tokens", "totalTokens") || input + output);
}

function validateSummary(turn: ProviderTurn, maximum: number): string {
  if (turn.status !== "completed") throw new Error("Context summary completion was not confirmed; original history was retained.");
  if (turn.toolCalls.length || turn.outputItems.some((item) =>
    (typeof item.type === "string" && item.type.endsWith("_call"))
    || (item.status !== undefined && item.status !== "completed")
    || (Array.isArray(item.content) && item.content.some((block) => block?.type === "refusal")))) {
    throw new Error("Context summary contained a tool call, refusal or incomplete output; original history was retained.");
  }
  const text = turn.text.trim();
  if (!text || text.length > maximum) throw new Error("Context summary was empty or exceeded its length budget; original history was retained.");
  const headings = text.split(/\r?\n/).filter((line) => /^#{2,3} /.test(line));
  if (!text.startsWith(`${SUMMARY_HEADINGS[0]}\n`) && !text.startsWith(`${SUMMARY_HEADINGS[0]}\r\n`)) {
    throw new Error("Context summary did not use the required handoff format; original history was retained.");
  }
  if (JSON.stringify(headings) !== JSON.stringify(SUMMARY_HEADINGS)) {
    throw new Error("Context summary was missing required handoff sections; original history was retained.");
  }
  const sections = text.split(/^#{2,3} .+$/m).slice(1);
  // Progress intentionally contains child headings instead of a required body.
  if (sections.some((body, index) => index !== 2 && !body.trim())) {
    throw new Error("Context summary contained an empty handoff section; original history was retained.");
  }
  return text;
}
