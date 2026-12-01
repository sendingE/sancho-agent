import { createHash } from "node:crypto";
import type { JsonObject, ProviderRequest } from "../core/types.js";
import { classifyProviderError } from "./provider-error.js";
import { estimateImageTokens, imagePolicyForModel, type ImageInputPolicy } from "../context/image-policy.js";

export const CONTEXT_ESTIMATOR = "utf8-bytes4-vision-v3" as const;

export interface ModelContextLimits {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  standardPriceInputLimit?: number;
  autoCompactTokenLimit?: number;
  effectiveContextWindowPercent?: number;
  source: "account_live" | "account_cache" | "bundled" | "configured" | "fallback";
  /** Stable opaque provider/account/endpoint/config identity; never a credential.
   * Required for account-change guards and cross-instance compaction no-op reuse.
   * Omit only for identity-less providers: Sancho then limits reuse to one stepper instance. */
  identity?: string;
  warning?: string;
  inputModalities?: string[];
  supportsImageDetailOriginal?: boolean;
}

export interface ContextBudgetOptions {
  contextWindow?: number;
  outputReserveTokens?: number;
  safetyMarginTokens?: number;
  keepRecentTokens?: number;
  /** Total attempts, including the initial call. May lower, never raise, the four-call ceiling. */
  maxSummaryCalls?: number;
}

export interface ContextBudget {
  model: string;
  source: ModelContextLimits["source"];
  /** Window used for planning. When only an input ceiling is known, this is that ceiling. */
  contextWindow: number;
  maxInputTokens?: number;
  standardPriceInputLimit?: number;
  outputReserveTokens: number;
  safetyMarginTokens: number;
  inputLimit: number;
  compactThreshold: number;
  keepRecentTokens: number;
  maxSummaryCalls: number;
  estimator: typeof CONTEXT_ESTIMATOR;
  warning?: string;
  identity?: string;
  imagePolicy?: ImageInputPolicy;
}

export class ContextBudgetError extends Error {
  constructor(message: string) { super(message); this.name = "ContextBudgetError"; }
}

export function positiveTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 16_777_216;
}

export function resolveContextBudget(model: string, limits?: ModelContextLimits, options: ContextBudgetOptions = {}): ContextBudget {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !positiveTokenCount(value)) throw new ContextBudgetError(`Invalid context budget option: ${key}.`);
  }
  const advertised = limits?.contextWindow;
  if (advertised !== undefined && !positiveTokenCount(advertised)) throw new ContextBudgetError("Provider returned an invalid context window.");
  const maxInputTokens = limits?.maxInputTokens;
  if (maxInputTokens !== undefined && !positiveTokenCount(maxInputTokens)) throw new ContextBudgetError("Provider returned an invalid input token limit.");
  const standardPriceInputLimit = limits?.standardPriceInputLimit;
  if (standardPriceInputLimit !== undefined && !positiveTokenCount(standardPriceInputLimit)) {
    throw new ContextBudgetError("Invalid standard-price input limit.");
  }
  const totalWindow = options.contextWindow === undefined
    ? advertised : Math.min(options.contextWindow, advertised ?? options.contextWindow);
  const contextWindow = totalWindow ?? maxInputTokens ?? 32_768;
  if (contextWindow < 4_096) throw new ContextBudgetError("Context window is too small for a safe summary request (minimum 4096).");
  const source = options.contextWindow !== undefined ? "configured"
    : advertised !== undefined || maxInputTokens !== undefined ? limits!.source : "fallback";
  const outputReserveTokens = Math.min(options.outputReserveTokens ?? Math.min(16_384, Math.floor(contextWindow / 4)),
    positiveTokenCount(limits?.maxOutputTokens) ? limits.maxOutputTokens : contextWindow);
  const effectivePercent = limits?.effectiveContextWindowPercent;
  const metadataMargin = typeof effectivePercent === "number" && effectivePercent > 0 && effectivePercent <= 100
    ? Math.ceil(contextWindow * (100 - effectivePercent) / 100) : 0;
  const defaultSafetyMargin = (tokens: number) => Math.max(512, Math.ceil(tokens * 0.05));
  const safetyMarginTokens = Math.max(options.safetyMarginTokens ?? defaultSafetyMargin(contextWindow), metadataMargin);
  // An input-only ceiling already excludes output. Reserve output against a total window or the unknown fallback.
  const usableWindow = totalWindow === undefined && maxInputTokens !== undefined ? maxInputTokens : contextWindow - outputReserveTokens;
  const technicalInputLimit = Math.min(usableWindow, maxInputTokens ?? usableWindow) - safetyMarginTokens;
  const inputLimit = standardPriceInputLimit === undefined ? technicalInputLimit : Math.min(
    technicalInputLimit,
    standardPriceInputLimit - Math.max(defaultSafetyMargin(standardPriceInputLimit), options.safetyMarginTokens ?? 0),
  );
  if (inputLimit < 2_048) throw new ContextBudgetError("Output reserve and safety margin leave insufficient context for summarization.");
  const compactThreshold = Math.min(inputLimit, positiveTokenCount(limits?.autoCompactTokenLimit) ? limits.autoCompactTokenLimit : inputLimit);
  // Keep the existing option readable, but no longer allow it to enable a multi-summary loop.
  const maxSummaryCalls = Math.min(options.maxSummaryCalls ?? 4, 4);
  if ((options.maxSummaryCalls ?? 4) > 256) throw new ContextBudgetError("maxSummaryCalls cannot exceed 256.");
  return { model, source, contextWindow, outputReserveTokens, safetyMarginTokens, inputLimit, compactThreshold,
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(standardPriceInputLimit !== undefined ? { standardPriceInputLimit } : {}),
    keepRecentTokens: Math.min(options.keepRecentTokens ?? 20_000, Math.floor(inputLimit * 0.3)),
    maxSummaryCalls, estimator: CONTEXT_ESTIMATOR,
    imagePolicy: imagePolicyForModel(model, limits),
    ...(limits?.identity ? { identity: limits.identity } : {}),
    ...(source === "fallback" ? { warning: `The context window for ${model} could not be verified. Using a conservative budget of 32,768 tokens. Set contextWindowByModel in settings.json to override it.` }
      : limits?.warning ? { warning: limits.warning } : {}) };
}

/** Codex-style text heuristic: UTF-8 bytes / 4, rounded up. Not an exact tokenizer or a guaranteed upper bound. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

export function estimateItemsTokens(input: readonly JsonObject[], imagePolicy = imagePolicyForModel("unknown")): number {
  return input.reduce((sum, item) => {
    let imageTokens = 0;
    const field = Array.isArray(item.content) ? "content" : item.type === "function_call_output" && Array.isArray(item.output) ? "output" : undefined;
    if (field) {
      const content = (item[field] as unknown[]).map((part: unknown) => {
        if (!part || typeof part !== "object") return part;
        const block = part as JsonObject;
        if (block.type !== "input_image") return part;
        const image = block.sanchoImage as import("./types.js").UserImage | undefined;
        imageTokens += estimateImageTokens(image ?? {}, imagePolicy);
        // Pixel transport is not tokenized as text. Internal asset metadata is
        // also absent from the actual request; count only a small framing stub.
        return { type: "input_image", image_url: "[image]", detail: image?.sendOriginal ? "original" : "high" };
      });
      return sum + 16 + estimateTextTokens(JSON.stringify({ ...item, [field]: content })) + imageTokens;
    }
    return sum + 16 + estimateTextTokens(JSON.stringify(item));
  }, 0);
}

export function estimateRequestTokens(request: Pick<ProviderRequest, "instructions" | "tools" | "input">, imagePolicy?: ImageInputPolicy): number {
  return 256 + estimateTextTokens(request.instructions) + estimateTextTokens(JSON.stringify(request.tools)) + estimateItemsTokens(request.input, imagePolicy);
}

export function budgetSignature(request: Pick<ProviderRequest, "instructions" | "tools">, budget: ContextBudget): string {
  return createHash("sha256").update(JSON.stringify([budget.model, budget.identity, budget.contextWindow,
    budget.inputLimit, budget.compactThreshold, budget.estimator, budget.imagePolicy, request.instructions, request.tools])).digest("hex");
}

export function isContextOverflow(error: unknown): boolean {
  return classifyProviderError(error).category === "overflow";
}
