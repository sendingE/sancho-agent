import type { ProviderTurn, ToolExecutionResult } from "../core/types.js";
import type { AgentSessionState, TokenUsage } from "./types.js";

export interface CompletionGuardContext {
  turn: ProviderTurn;
  state: Readonly<AgentSessionState>;
}

export type CompletionGuardResult = boolean | { stop: boolean; feedback?: string };
export type CompletionGuard = (context: CompletionGuardContext) => CompletionGuardResult | Promise<CompletionGuardResult>;

export interface StopPolicyOptions {
  maxTurns?: number;
  maxElapsedMs?: number;
  maxTotalTokens?: number;
  completionGuard?: CompletionGuard;
}

export type StopDecision = { kind: "complete" } | { kind: "continue"; feedback: string };

export class AgentLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentLimitError";
  }
}

export class StopPolicy {
  readonly maxTurns: number;
  readonly maxElapsedMs: number;
  readonly maxTotalTokens: number;
  private readonly completionGuard: CompletionGuard | undefined;

  constructor(options: StopPolicyOptions = {}) {
    this.maxTurns = options.maxTurns ?? 100;
    this.maxElapsedMs = options.maxElapsedMs ?? 60 * 60_000;
    this.maxTotalTokens = options.maxTotalTokens ?? 500_000;
    this.completionGuard = options.completionGuard;
    if (this.maxTurns < 1) throw new Error("maxTurns must be at least 1.");
    if (this.maxElapsedMs < 1_000) throw new Error("maxElapsedMs must be at least 1000.");
    if (this.maxTotalTokens < 1) throw new Error("maxTotalTokens must be at least 1.");
  }

  assertCanStartTurn(iteration: number, startedAt: number, usage: TokenUsage, signal?: AbortSignal, elapsedMs = Date.now() - startedAt): void {
    if (signal?.aborted) throw abortError(signal.reason);
    if (iteration > this.maxTurns) throw new AgentLimitError(`Agent loop exceeded ${this.maxTurns} model turns.`);
    if (elapsedMs >= this.maxElapsedMs) {
      throw new AgentLimitError(`Agent loop exceeded ${this.maxElapsedMs}ms.`);
    }
    if (usage.totalTokens >= this.maxTotalTokens) {
      throw new AgentLimitError(`Agent loop exceeded ${this.maxTotalTokens} total tokens.`);
    }
  }

  async afterModelTurn(turn: ProviderTurn, state: Readonly<AgentSessionState>): Promise<StopDecision> {
    if (turn.toolCalls.length > 0) return { kind: "continue", feedback: "" };
    if (!this.completionGuard) return { kind: "complete" };
    const result = await this.completionGuard({ turn, state });
    if (typeof result === "boolean") {
      return result ? { kind: "complete" } : { kind: "continue", feedback: defaultFeedback() };
    }
    if (result.stop) return { kind: "complete" };
    return { kind: "continue", feedback: result.feedback?.trim() || defaultFeedback() };
  }

  afterToolResults(results: readonly ToolExecutionResult[]): StopDecision | undefined {
    return results.some((result) => result.terminal) ? { kind: "complete" } : undefined;
  }
}

/** Per-run monotonic clock. Overlapping approval waits are excluded only once. */
export class ActiveRunClock {
  private readonly startedAt: number;
  private pausedAt = 0;
  private pausedMs = 0;
  private waiters = 0;

  constructor(private readonly now: () => number = () => performance.now()) {
    this.startedAt = now();
  }

  get elapsedMs(): number {
    return Math.max(0, (this.waiters > 0 ? this.pausedAt : this.now()) - this.startedAt - this.pausedMs);
  }

  async excludeWait<T>(wait: () => Promise<T>): Promise<T> {
    if (this.waiters++ === 0) this.pausedAt = this.now();
    try {
      return await wait();
    } finally {
      if (--this.waiters === 0) this.pausedMs += this.now() - this.pausedAt;
    }
  }
}

function defaultFeedback(): string {
  return "The completion guard determined that the task is not finished. Continue and verify the remaining work.";
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? "Agent run was aborted." : String(reason));
  error.name = "AbortError";
  return error;
}
