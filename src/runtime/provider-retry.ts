import { setTimeout as sleep } from "node:timers/promises";
import { classifyProviderError, type ProviderErrorCategory } from "./provider-error.js";

export interface RetryOptions {
  /** Additional attempts. Zero disables transient retry. */
  maxRetries?: number;
  initialDelayMs?: number;
  maxServerDelayMs?: number;
}
export interface RetryNotice {
  purpose: "response" | "summary";
  attempt: number;
  category: ProviderErrorCategory;
  delayMs: number;
}
export function retryOptions(options: RetryOptions = {}): Required<RetryOptions> {
  const value = { maxRetries: options.maxRetries ?? 2, initialDelayMs: options.initialDelayMs ?? 250,
    maxServerDelayMs: options.maxServerDelayMs ?? 60_000 };
  for (const [name, number] of Object.entries(value)) {
    const maximum = name === "maxRetries" ? 100 : name === "initialDelayMs" ? 2000 : 60_000;
    if (!Number.isSafeInteger(number) || number < 0 || number > maximum) throw new Error(`Invalid retry option: ${name}.`);
  }
  return value;
}
export function retryDelay(error: unknown, retriesUsed: number, options: Required<RetryOptions>): number | undefined {
  if (retriesUsed >= options.maxRetries) return undefined;
  const decision = classifyProviderError(error);
  if (decision.category !== "transient" && decision.category !== "rate_limit") return undefined;
  // An unexplained 429 must not become a rapid retry loop.
  if (decision.category === "rate_limit" && decision.retryAfterMs === undefined && !decision.shortTerm) return undefined;
  if (decision.retryAfterMs !== undefined && (!Number.isFinite(decision.retryAfterMs) || decision.retryAfterMs < 0 || decision.retryAfterMs > options.maxServerDelayMs)) return undefined;
  const local = Math.min(2000, options.initialDelayMs * 2 ** retriesUsed * (1 + Math.random() * 0.2));
  return Math.ceil(Math.max(local, decision.retryAfterMs ?? 0));
}
export async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await sleep(delayMs, undefined, signal ? { signal } : undefined);
}
