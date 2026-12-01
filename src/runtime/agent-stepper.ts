import { providerOperation } from "./provider-error-summary.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  FunctionToolDefinition,
  JsonObject,
  ModelProvider,
  ProviderTurn,
  CompactionEvent,
} from "../core/types.js";
import { ContextManager, contextHash, estimateCharacters, type ContextPreparation } from "./context-manager.js";
import { summarizeContext } from "./model-compactor.js";
import { COMPACTION_PROMPT_VERSION } from "./compaction-prompt.js";
import { classifyProviderError, LocalCallbackError } from "./provider-error.js";
import { retryDelay, retryOptions, waitForRetry, type RetryOptions, type RetryNotice } from "./provider-retry.js";
import { budgetSignature, ContextBudgetError, estimateItemsTokens, estimateRequestTokens, isContextOverflow,
  resolveContextBudget, type ContextBudget, type ContextBudgetOptions } from "./context-budget.js";
export { isContextOverflow } from "./context-budget.js";

export interface AgentStepperOptions {
  provider: ModelProvider;
  contextManager?: ContextManager;
  maxProviderAttempts?: number;
  initialRetryDelayMs?: number;
  contextBudget?: ContextBudgetOptions;
  retry?: RetryOptions;
}

export interface CompactionBaseline { historyHash: string; signature: string }
export interface ModelAttempt { id: string; attempt: number; purpose: "response" | "summary"; phase: "started" | "failed" | "completed" }

export interface AgentStepRequest {
  instructions: string;
  input: readonly JsonObject[];
  tools: FunctionToolDefinition[];
  sessionId: string;
  previousSummary?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onContextCompacted?: (preparation: ContextPreparation) => void | Promise<void>;
  onRetry?: (attempt: number, reason: string, delayMs: number, notice?: RetryNotice) => void | Promise<void>;
  onAttempt?: (attempt: ModelAttempt) => void | Promise<void>;
  onSummarizing?: () => void;
  onAutomaticCompaction?: (event: CompactionEvent) => void | Promise<void>;
  /** Snapshot of newly promoted steers after a durable automatic compaction. */
  afterAutomaticCompaction?: () => Promise<readonly JsonObject[] | undefined>;
  onContextBudget?: (budget: ContextBudget) => void | Promise<void>;
  beforeSummaryCall?: (plannedWaitMs?: number) => void | Promise<void>;
  beforeProviderCall?: (plannedWaitMs?: number) => void | Promise<void>;
  recordSummaryUsage?: (turn: ProviderTurn) => void | Promise<void>;
}

export interface AgentStepResult {
  turn: ProviderTurn;
  context: ContextPreparation;
}

export class AgentStepper {
  private readonly contextManager: ContextManager;
  private readonly maxProviderAttempts: number;
  private readonly initialRetryDelayMs: number;
  private readonly retry: Required<RetryOptions>;
  private usageAnchor: { signature: string; sessionId: string; count: number; hash: string; tokens: number } | undefined;
  private notifiedBudget: string | undefined;
  private readonly fallbackIdentity = `unidentified-provider-instance:${randomUUID()}`;

  constructor(private readonly options: AgentStepperOptions) {
    this.contextManager = options.contextManager ?? new ContextManager();
    this.maxProviderAttempts = options.maxProviderAttempts ?? 3;
    this.initialRetryDelayMs = options.initialRetryDelayMs ?? 250;
    if (!Number.isSafeInteger(this.maxProviderAttempts) || this.maxProviderAttempts < 1 || this.maxProviderAttempts > 101) throw new Error("maxProviderAttempts must be an integer from 1 to 101.");
    this.retry = retryOptions({ maxRetries: this.maxProviderAttempts - 1, initialDelayMs: this.initialRetryDelayMs, ...options.retry });
  }

  reset(): void {
    this.usageAnchor = undefined;
    this.notifiedBudget = undefined;
  }

  async identity(signal?: AbortSignal): Promise<string> {
    const budget = await this.resolveBudget(signal);
    return JSON.stringify([budget.model, budget.identity ?? null,
      (this.options.provider as { reasoningEffort?: string }).reasoningEffort ?? null]);
  }

  async compact(request: AgentStepRequest, focus = "", baseline?: CompactionBaseline): Promise<ContextPreparation | undefined> {
    throwIfAborted(request.signal);
    if (!request.input.length) return undefined;
    focus = focus.replace(/\r\n/g, "\n").trim();
    if (focus.length > 32_000) throw new ContextBudgetError("The compaction focus is too long.");
    const budget = await this.resolveBudget(request.signal);
    const signature = this.compactionSignature(request, budget, focus);
    if (baseline?.historyHash === contextHash(request.input) && baseline.signature === signature) return undefined;
    await request.onContextBudget?.(budget);
    const plan = this.contextManager.planWithBudget(request.input, budget, request,
      estimateRequestTokens({ ...request, input: [...request.input] }, budget.imagePolicy), true, request.previousSummary);
    if (!plan) return undefined;
    if (focus) plan.focus = focus;
    const verify = async (waitMs = 0) => {
      throwIfAborted(request.signal);
      if (this.compactionSignature(request, await this.resolveBudget(request.signal), focus) !== signature) {
        throw new ContextBudgetError("Provider, account or configuration changed; summary was not installed.");
      }
      await request.beforeSummaryCall?.(waitMs);
    };
    request.onSummarizing?.();
    const candidate = await summarizeContext(this.options.provider, plan, request.sessionId, "manual", request.signal,
      { beforeCall: verify, retry: this.retry,
        ...(request.onAttempt ? { onAttempt: request.onAttempt } : {}),
        ...(request.recordSummaryUsage ? { recordUsage: request.recordSummaryUsage } : {}),
        onRetry: (notice) => request.onRetry?.(notice.attempt, notice.category, notice.delayMs, notice) });
    await verify();
    this.setBaseline(candidate, signature);
    await request.onContextCompacted?.(candidate);
    this.usageAnchor = undefined;
    return candidate;
  }

  private compactionSignature(request: Pick<AgentStepRequest, "instructions" | "tools">, budget: ContextBudget, focus: string): string {
    const { warning: _warning, source: _source, ...effectiveBudget } = budget;
    return createHash("sha256").update(JSON.stringify([effectiveBudget, this.contextManager.configuration(),
      COMPACTION_PROMPT_VERSION, request.instructions, request.tools, focus,
      (this.options.provider as { reasoningEffort?: string }).reasoningEffort ?? null])).digest("hex");
  }

  private setBaseline(candidate: ContextPreparation, signature: string): void {
    if (!candidate.summary) throw new Error("Missing compaction metadata.");
    candidate.summary.installedHistoryHash = contextHash(candidate.input);
    candidate.summary.compactionSignature = signature;
  }

  async step(request: AgentStepRequest): Promise<AgentStepResult> {
    throwIfAborted(request.signal);
    const budget = await this.resolveBudget(request.signal);
    const signature = budgetSignature(request, budget);
    const configuration = this.compactionSignature(request, budget, "");
    const assertProviderUnchanged = async (): Promise<void> => {
      const current = await this.resolveBudget(request.signal);
      if (budgetSignature(request, current) !== signature || this.compactionSignature(request, current, "") !== configuration) throw new ContextBudgetError("Provider, account, model or context configuration changed; no further request was sent. Committed history and inputs were retained.");
    };
    const notice = JSON.stringify([request.sessionId, budget]);
    if (notice !== this.notifiedBudget) {
      await request.onContextBudget?.(structuredClone(budget));
      this.notifiedBudget = notice;
    }
    const snapshot = structuredClone([...request.input]);
    let context: ContextPreparation = {
      input: snapshot, compacted: false, removedItems: 0,
      originalCharacters: estimateCharacters(snapshot), finalCharacters: estimateCharacters(snapshot),
    };
    const compact = async (force: boolean): Promise<void> => {
      throwIfAborted(request.signal);
      const plan = this.contextManager.planWithBudget(context.input, budget, request,
        this.estimate(request, context.input, signature, budget), force, context.summary?.text ?? request.previousSummary);
      if (!plan) return;
      const operationId = randomUUID();
      const trigger = force ? "overflow" : "threshold";
      let saved = false;
      await request.onAutomaticCompaction?.({ operationId, trigger, status: "running" });
      try {
        request.onSummarizing?.();
        const candidate = await summarizeContext(this.options.provider, plan, request.sessionId,
          force ? "overflow" : "threshold", request.signal, {
            beforeCall: async (waitMs) => { await assertProviderUnchanged(); await request.beforeSummaryCall?.(waitMs); },
            retry: this.retry,
            ...(request.onAttempt ? { onAttempt: request.onAttempt } : {}),
            onRetry: (notice) => request.onRetry?.(notice.attempt, notice.category, notice.delayMs, notice),
            ...(request.recordSummaryUsage ? { recordUsage: request.recordSummaryUsage } : {}),
          });
        throwIfAborted(request.signal);
        await assertProviderUnchanged();
        await request.beforeSummaryCall?.();
        this.setBaseline(candidate, this.compactionSignature(request, budget, ""));
        candidate.summary!.operationId = operationId;
        // The owner confirms durable storage before this candidate is used by a model call.
        await request.onContextCompacted?.(candidate);
        saved = true;
        context = candidate;
        this.usageAnchor = undefined;
      } catch (error) {
        // A persistence failure remains primary: a failed status write must not replace it.
        try { await request.onAutomaticCompaction?.({ operationId, trigger,
          status: request.signal?.aborted || isAbortError(error) ? "cancelled" : "failed", saved,
          message: "Context compaction did not complete." }); } catch { /* Owner exposes storage health. */ }
        throw error;
      }
      await request.onAutomaticCompaction?.({ operationId, trigger, status: "completed", saved,
        stopped: request.signal?.aborted === true });
      throwIfAborted(request.signal);
      await assertProviderUnchanged();
      const updated = await request.afterAutomaticCompaction?.();
      if (updated) {
        context.input = structuredClone([...updated]);
        context.finalCharacters = estimateCharacters(context.input);
        // Do not resurrect the removed recursive-summary strategy. A new oversized
        // direction is retained by the owner, but cannot dispatch an unsafe request.
        if (estimateRequestTokens({ ...request, input: context.input }, budget.imagePolicy) > budget.compactThreshold) {
          throw new ContextBudgetError("New directions were retained, but the full request still exceeds the context budget after compaction. Shorten the input or explicitly compact again before continuing.");
        }
      }
      throwIfAborted(request.signal);
    };
    await compact(false);
    let overflowCompactionAttempted = false;
    let retriesUsed = 0;
    let actualAttempt = 0;

    for (;;) {
      throwIfAborted(request.signal);
      await assertProviderUnchanged();
      await request.beforeProviderCall?.();
      const attempt = { id: randomUUID(), attempt: ++actualAttempt, purpose: "response" as const };
      await request.onAttempt?.({ ...attempt, phase: "started" });
      throwIfAborted(request.signal);
      let turn: ProviderTurn;
      let callbackFailure: LocalCallbackError | undefined;
      try {
        turn = await providerOperation(() => this.options.provider.respond(
          {
            instructions: request.instructions,
            input: context.input,
            tools: request.tools,
            sessionId: request.sessionId,
            ...(request.signal ? { signal: request.signal } : {}),
          },
          request.onTextDelta ? (delta) => {
            try { request.onTextDelta!(delta); }
            catch (error) { callbackFailure = new LocalCallbackError(error); throw callbackFailure; }
          } : undefined,
        ));
      } catch (error) {
        await request.onAttempt?.({ ...attempt, phase: "failed" });
        if (callbackFailure) throw callbackFailure;
        if (request.signal?.aborted || isAbortError(error)) throw error;

        if (!overflowCompactionAttempted && isContextOverflow(error)) {
          overflowCompactionAttempted = true;
          await compact(true);
          await request.onRetry?.(actualAttempt + 1, "overflow", 0,
            { purpose: "response", attempt: actualAttempt + 1, category: "overflow", delayMs: 0 });
          // Compaction recovery has its own one-attempt guard, independent of transient retries.
          continue;
        }

        const delayMs = retryDelay(error, retriesUsed, this.retry);
        if (delayMs === undefined) throw error;
        await request.beforeProviderCall?.(delayMs);
        const notice: RetryNotice = { purpose: "response", attempt: actualAttempt + 1, category: classifyProviderError(error).category, delayMs };
        await request.onRetry?.(notice.attempt, notice.category, delayMs, notice);
        retriesUsed++;
        await waitForRetry(delayMs, request.signal);
        continue;
      }
      await request.onAttempt?.({ ...attempt, phase: "completed" });
      const inputTokens = usageNumber(turn.usage, "input_tokens", "inputTokens");
      const outputTokens = usageNumber(turn.usage, "output_tokens", "outputTokens");
      const completedHistory = [...context.input, ...turn.outputItems];
      this.usageAnchor = turn.status !== "completed" || inputTokens === undefined || inputTokens <= 0 || outputTokens === undefined ? undefined : {
        signature, sessionId: request.sessionId, count: completedHistory.length,
        hash: contextHash(completedHistory), tokens: inputTokens + outputTokens,
      };
      return { turn, context };
    }

  }

  private async resolveBudget(signal?: AbortSignal): Promise<ContextBudget> {
    const model = this.options.provider.model;
    const limits = await providerOperation(() => this.options.provider.getContextLimits?.(signal));
    if (this.options.provider.model !== model) throw new ContextBudgetError("Model changed while loading context limits; retry with the selected model.");
    const budget = resolveContextBudget(model, limits, this.options.contextBudget);
    // An unidentified custom provider cannot safely reuse a persisted no-op baseline across instances.
    budget.identity ??= this.fallbackIdentity;
    return budget;
  }

  private estimate(request: AgentStepRequest, input: JsonObject[], signature: string, budget: ContextBudget): number {
    const anchor = this.usageAnchor;
    if (!anchor || anchor.signature !== signature || anchor.sessionId !== request.sessionId || input.length < anchor.count
      || contextHash(input.slice(0, anchor.count)) !== anchor.hash) {
      this.usageAnchor = undefined;
      return estimateRequestTokens({ ...request, input }, budget.imagePolicy);
    }
    // A valid server measurement replaces the heuristic for the covered prefix.
    // Only appended messages still need local estimation.
    return anchor.tokens + estimateItemsTokens(input.slice(anchor.count), budget.imagePolicy);
  }
}

function usageNumber(usage: JsonObject | undefined, snake: string, camel: string): number | undefined {
  const value = usage?.[snake] ?? usage?.[camel];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function isRetryableProviderError(error: unknown): boolean {
  return retryDelay(error, 0, retryOptions()) !== undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error(signal.reason === undefined ? "Agent run was aborted." : String(signal.reason));
  error.name = "AbortError";
  throw error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
