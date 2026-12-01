import type { ModelContextLimits } from "../runtime/context-budget.js";
import type { ModelCatalogAuthority, ModelTokenLimits } from "./model-catalog-store.js";
import type { ApiProviderId } from "./provider-presets.js";

const claude55 = { contextWindow: 1_000_000, maxOutputTokens: 128_000 };
const deepseekV4 = { contextWindow: 1_048_576, maxOutputTokens: 393_216 };
const kimiK3 = { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 };
// Both Qwen modes support at least these limits. Thinking has a lower input ceiling.
const qwenSingapore = { contextWindow: 1_000_000, maxInputTokens: 983_616, maxOutputTokens: 131_072 };
const glm53 = { contextWindow: 1_000_000, maxOutputTokens: 131_072 };
const mimo26 = { contextWindow: 1_048_576, maxOutputTokens: 131_072 };

// Limits apply to the registered API endpoints and exact model IDs. ChatGPT
// sign-in uses its own account catalog and never inherits Platform API limits.
const bundledApiLimits: Readonly<Record<ApiProviderId, Readonly<Record<string, ModelTokenLimits>>>> = {
  openai: {
    // https://developers.openai.com/api/docs/models
    "gpt-6.2-sol": { contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000 },
    "gpt-6.2-astra": { contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000 },
    "gpt-6.1-sol": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
    "gpt-6.1-terra": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
    "gpt-6-luna": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  },
  anthropic: {
    // https://platform.claude.com/docs/en/build-with-claude/context-windows
    "claude-sonnet-5-5": claude55,
    "claude-opus-5-5": claude55,
    "claude-haiku-5-5": claude55,
  },
  google: {
    // https://aistudio.google.com/docs/models/gemini-3.8-flash
    "gemini-3.8-flash": { maxInputTokens: 1_048_576, maxOutputTokens: 65_536 },
    // Synchronous decode on the Gemini Developer API.
    // https://aistudio.google.com/docs/models/gemini-4-hydrogen
    "gemini-4-hydrogen": { contextWindow: 1_048_576, maxOutputTokens: 65_536 },
  },
  deepseek: {
    // https://api-docs.deepseek.com/api/list-models/
    "deepseek-flash": deepseekV4,
    "deepseek-v4-pro": deepseekV4,
  },
  openrouter: {
    // All listed Luna endpoints agree. DeepSeek and GLM upper bounds vary by upstream.
    // https://openrouter.ai/api/v1/models/openai/gpt-6-luna/endpoints
    "openai/gpt-6-luna": { contextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000 },
  },
  kimi: {
    // https://platform.kimi.ai/docs/pricing/chat
    // https://platform.kimi.ai/docs/api/chat#body-max-completion-tokens
    "kimi-k3.1-pro": kimiK3,
    "kimi-k3": kimiK3,
  },
  qwen: {
    // https://docs.qwencloud.com/models/qwen3-8-flash#context-limits
    // https://docs.qwencloud.com/models/qwen3-7-plus#context-limits
    // https://docs.qwencloud.com/developer-guides/getting-started/latest-model
    "qwen3.8-flash": qwenSingapore,
    "qwen3.7-plus": qwenSingapore,
    "qwen4-max": qwenSingapore,
  },
  glm: {
    // Hosted API advertises 1M context. The chat endpoint specifies the exact output ceiling.
    // https://docs.z.ai/guides/llm/glm-5.3
    // https://docs.z.ai/guides/vlm/glm-5.3-flash
    // https://docs.z.ai/api-reference/llm/chat-completion#body-max-tokens
    "glm-5.3": glm53,
    "glm-5.3-flash": glm53,
  },
  xiaomi: {
    // https://mimo.mi.com/docs/en-US/tokenplan/integration/opencode
    "mimo-v2.6-flash": mimo26,
    "mimo-v2.6-pro": mimo26,
  },
};

export function bundledApiModelLimits(provider: ApiProviderId, model: string): ModelTokenLimits | undefined {
  const models = bundledApiLimits[provider];
  return Object.hasOwn(models, model) ? models[model] : undefined;
}

// These are billing thresholds, independent of the model's technical limits.
const standardPriceInputLimits: Readonly<Partial<Record<string, Readonly<Record<string, number>>>>> = {
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  openai: {
    "gpt-6.2-sol": 272_000,
    "gpt-6.2-astra": 272_000,
    "gpt-6.1-sol": 272_000,
    "gpt-6.1-terra": 272_000,
    "gpt-6-luna": 272_000,
  },
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  anthropic: { "claude-haiku-5-5": 100_000 },
  // https://docs.qwencloud.com/models/qwen3-7-plus#pricing
  qwen: { "qwen3.7-plus": 256_000 },
};

export function standardPriceInputLimit(provider: string, model: string): number | undefined {
  const models = Object.hasOwn(standardPriceInputLimits, provider) ? standardPriceInputLimits[provider] : undefined;
  return models && Object.hasOwn(models, model) ? models[model] : undefined;
}

export function resolveProviderContextLimits(
  discovered: ModelTokenLimits | undefined,
  bundled: ModelTokenLimits | undefined,
  authority: ModelCatalogAuthority,
  configured?: number,
): ModelContextLimits {
  const advertised = discovered?.contextWindow ?? bundled?.contextWindow;
  const contextWindow = configured === undefined ? advertised : Math.min(configured, advertised ?? configured);
  const maxInputTokens = discovered?.maxInputTokens ?? bundled?.maxInputTokens;
  const maxOutputTokens = discovered?.maxOutputTokens ?? bundled?.maxOutputTokens;
  const discoveredBudget = discovered?.contextWindow !== undefined || discovered?.maxInputTokens !== undefined;
  let source: ModelContextLimits["source"] = "fallback";
  if (configured !== undefined) source = "configured";
  else if (discoveredBudget && authority !== "bundled_fallback") source = authority;
  else if (contextWindow !== undefined || maxInputTokens !== undefined) source = "bundled";
  return {
    source,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}
