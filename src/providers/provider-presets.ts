import { subscriptionNetwork } from "../network/subscription-fetch.js";
import { positiveTokenCount } from "../runtime/context-budget.js";
import { ProviderError } from "../runtime/provider-error.js";
import type { ModelCatalog, SubscriptionModel } from "./model-catalog-store.js";

export type ProviderProtocol = "responses" | "chat-completions" | "anthropic-messages" | "gemini";
export type ApiProviderId = "openai" | "anthropic" | "google" | "deepseek" | "openrouter" | "kimi" | "qwen" | "glm" | "xiaomi";

export interface ProviderPreset {
  readonly id: ApiProviderId;
  readonly displayName: string;
  readonly protocol: ProviderProtocol;
  readonly baseUrl: string;
  readonly inferenceUrl: string;
  readonly modelsUrl?: string;
  readonly defaultModel: string;
  readonly bundledModels: SubscriptionModel[];
}

// Model IDs and endpoints checked against the provider documentation on 2026-11-24.
// A bundled ID is a suggestion. A successful account catalog controls the discovered list.
export const apiProviderPresets: Readonly<Record<ApiProviderId, ProviderPreset>> = {
  // https://developers.openai.com/api/docs/models
  openai: {
    id: "openai", displayName: "OpenAI", protocol: "responses",
    baseUrl: "https://api.openai.com/v1", inferenceUrl: "https://api.openai.com/v1/responses",
    modelsUrl: "https://api.openai.com/v1/models",
    defaultModel: "gpt-6.2-sol", bundledModels: bundledModels("gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"),
  },
  // https://platform.claude.com/docs/en/models/overview
  anthropic: {
    id: "anthropic", displayName: "Anthropic", protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1", inferenceUrl: "https://api.anthropic.com/v1/messages",
    modelsUrl: "https://api.anthropic.com/v1/models",
    defaultModel: "claude-sonnet-5-5", bundledModels: bundledModels("claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"),
  },
  // https://aistudio.google.com/docs/models and https://aistudio.google.com/api-reference/models/list-models
  google: {
    id: "google", displayName: "Google Gemini", protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    inferenceUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    modelsUrl: "https://generativelanguage.googleapis.com/v1beta/models",
    defaultModel: "gemini-3.8-flash", bundledModels: bundledModels("gemini-3.8-flash", "gemini-4-hydrogen"),
  },
  // https://api-docs.deepseek.com/ and https://api-docs.deepseek.com/api/list-models/
  deepseek: {
    id: "deepseek", displayName: "DeepSeek", protocol: "chat-completions",
    baseUrl: "https://api.deepseek.com", inferenceUrl: "https://api.deepseek.com/chat/completions",
    modelsUrl: "https://api.deepseek.com/models",
    defaultModel: "deepseek-flash", bundledModels: bundledModels("deepseek-flash", "deepseek-v4-pro"),
  },
  // https://openrouter.ai/docs/api/api-reference/models/list-models-filtered-by-user-provider-preferences-privacy-settings-and-guardrails
  openrouter: {
    id: "openrouter", displayName: "OpenRouter", protocol: "chat-completions",
    baseUrl: "https://openrouter.ai/api/v1", inferenceUrl: "https://openrouter.ai/api/v1/chat/completions",
    modelsUrl: "https://openrouter.ai/api/v1/models/user",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    bundledModels: bundledModels("deepseek/deepseek-v4.1-flash", "openai/gpt-6-luna", "z-ai/glm-5.3-flash"),
  },
  // https://platform.kimi.ai/docs/get-your-api-key and https://platform.kimi.ai/docs/api/list-models
  kimi: {
    id: "kimi", displayName: "Kimi (Moonshot)", protocol: "chat-completions",
    baseUrl: "https://api.moonshot.ai/v1", inferenceUrl: "https://api.moonshot.ai/v1/chat/completions",
    modelsUrl: "https://api.moonshot.ai/v1/models",
    defaultModel: "kimi-k3.1-pro", bundledModels: bundledModels("kimi-k3.1-pro", "kimi-k3"),
  },
  // https://docs.modelstudio.console.alibabacloud.com/en/model-studio/text-generation-model
  // https://www.alibabacloud.com/help/en/model-studio/list-models
  // Singapore's catalog requires a workspace ID; this preset uses the shared inference endpoint.
  qwen: {
    id: "qwen", displayName: "Qwen (Alibaba Cloud)", protocol: "chat-completions",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    inferenceUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
    defaultModel: "qwen3.8-flash", bundledModels: bundledModels("qwen3.8-flash", "qwen3.7-plus", "qwen4-max"),
  },
  // https://docs.z.ai/api-reference/introduction and https://docs.z.ai/guides/llm/glm-5.3
  // GLM-5.4 is initially restricted to the Coding Plan, which uses a separate endpoint.
  // The standard Model API reference does not provide a List Models endpoint for this connection.
  glm: {
    id: "glm", displayName: "GLM (Z.AI)", protocol: "chat-completions",
    baseUrl: "https://api.z.ai/api/paas/v4", inferenceUrl: "https://api.z.ai/api/paas/v4/chat/completions",
    defaultModel: "glm-5.3", bundledModels: bundledModels("glm-5.3", "glm-5.3-flash"),
  },
  // https://mimo.mi.com/docs/en-US/quick-start/model and https://mimo.mi.com/docs/en-US/api/model/list-models-get
  xiaomi: {
    id: "xiaomi", displayName: "Xiaomi MiMo", protocol: "chat-completions",
    baseUrl: "https://api.xiaomimimo.com/v1", inferenceUrl: "https://api.xiaomimimo.com/v1/chat/completions",
    modelsUrl: "https://api.xiaomimimo.com/v1/models",
    defaultModel: "mimo-v2.6-flash", bundledModels: bundledModels("mimo-v2.6-flash", "mimo-v2.6-pro"),
  },
};

export function isApiProviderId(value: unknown): value is ApiProviderId {
  return typeof value === "string" && Object.hasOwn(apiProviderPresets, value);
}

export function apiHeaders(preset: ProviderPreset, key: string): Record<string, string> {
  const token = key.trim();
  if (preset.id === "google") return { "x-goog-api-key": token };
  if (preset.id === "anthropic") return { "x-api-key": token, "anthropic-version": "2023-06-01" };
  if (preset.id === "xiaomi") return { "api-key": token };
  return { Authorization: `Bearer ${token}` };
}

export async function listApiModels(
  preset: ProviderPreset,
  key: string,
  options: { signal?: AbortSignal; fetchImplementation?: typeof fetch } = {},
): Promise<ModelCatalog> {
  if (!isApiProviderId(preset.id)) throw new ProviderError("Unknown model catalog provider.");
  const registered = apiProviderPresets[preset.id];
  const { signal, fetchImplementation = subscriptionNetwork.fetch } = options;
  checkCancellation(signal);
  if (!key.trim()) throw new ProviderError("An API key is required to list models.", { status: 401 });
  if (!registered.modelsUrl) {
    const warning = registered.id === "qwen"
      ? "Live Qwen discovery requires a Singapore workspace ID. These are bundled model suggestions."
      : "This connection uses bundled model suggestions.";
    return bundledCatalog(registered, warning);
  }

  const timeout = AbortSignal.timeout(10_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const seenPages = new Set<string>();
  const models = new Map<string, SubscriptionModel>();
  const url = new URL(registered.modelsUrl);
  for (;;) {
    let response: Response;
    try {
      response = await fetchImplementation(url.href, {
        method: "GET", headers: { Accept: "application/json", ...apiHeaders(registered, key) },
        redirect: "error", signal: requestSignal,
      });
    } catch (error) {
      checkCancellation(signal);
      if (error instanceof Error && error.name === "AbortError" && !timeout.aborted) {
        throw new DOMException("Model discovery was cancelled.", "AbortError");
      }
      if (isRedirectError(error)) throw new ProviderError("The model catalog returned an unexpected redirect.");
      return bundledCatalog(registered, "The live model catalog is currently unreachable.");
    }
    checkCancellation(signal);
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError("The model catalog returned an unexpected redirect.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        return bundledCatalog(registered, "Model discovery is unavailable on this endpoint.");
      }
      if (response.status === 408 || response.status >= 500) {
        return bundledCatalog(registered, "The live model catalog is currently unreachable.");
      }
      throw new ProviderError("The provider rejected the model catalog request.", { status: response.status });
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch {
      checkCancellation(signal);
      if (timeout.aborted) return bundledCatalog(registered, "The live model catalog is currently unreachable.");
      throw new ProviderError("The provider returned an invalid model catalog.");
    }
    checkCancellation(signal);
    const page = record(value);
    const rows = registered.id === "google" ? page?.models : page?.data;
    if (!Array.isArray(rows)) throw new ProviderError("The provider returned an invalid model catalog.");
    for (const row of rows) {
      const model = catalogModel(registered, row);
      if (model && !models.has(model.id)) models.set(model.id, model);
    }

    const next = nextPage(registered.id, page);
    if (!next) break;
    if (seenPages.has(next.token) || seenPages.size >= 100) {
      throw new ProviderError("The provider returned an incomplete paginated model catalog.");
    }
    seenPages.add(next.token);
    url.searchParams.set(next.parameter, next.token);
  }

  return { models: [...models.values()].sort((a, b) => a.priority - b.priority), authority: "account_live", fetchedAt: Date.now(), stale: false };
}

function bundledCatalog(preset: ProviderPreset, warning: string): ModelCatalog {
  return {
    models: preset.bundledModels.map(model => ({ ...model, supportedReasoningEfforts: [...model.supportedReasoningEfforts] })),
    authority: "bundled_fallback", fetchedAt: Date.now(), stale: true, warning,
  };
}

function bundledModels(...ids: string[]): SubscriptionModel[] {
  return ids.map((id, priority) => ({ id, displayName: id, supportedReasoningEfforts: [], priority }));
}

function catalogModel(preset: ProviderPreset, value: unknown): SubscriptionModel | undefined {
  const item = record(value);
  if (!item) return undefined;
  const google = preset.id === "google";
  const id = google ? text(item.name)?.replace(/^models\//, "") : text(item.id);
  if (!id || !/^[a-z\d_][\w./:@+-]*$/i.test(id) || excludedModelId(preset.id, id)) return undefined;
  if (google && !strings(item.supportedGenerationMethods)?.includes("generateContent")) return undefined;
  if (preset.id === "anthropic" && item.lifecycle === "retired") return undefined;

  const architecture = record(item.architecture);
  const output = strings(architecture?.output_modalities ?? item.output_modalities);
  if (output && !output.includes("text")) return undefined;
  if (preset.id === "openrouter") {
    const endpoints = strings(item.endpoints);
    const parameters = strings(item.supported_parameters);
    if (endpoints && !endpoints.includes("/api/v1/chat/completions")) return undefined;
    if (parameters && !parameters.includes("tools")) return undefined;
    const expires = typeof item.expiration_date === "string" ? Date.parse(item.expiration_date) : NaN;
    if (expires <= Date.now()) return undefined;
  }

  const idPriority = preset.bundledModels.findIndex(model => model.id === id);
  const capabilities = record(item.capabilities);
  const imageInput = record(capabilities?.image_input)?.supported;
  const inputModalities = strings(architecture?.input_modalities ?? item.input_modalities) ??
    (typeof imageInput === "boolean" ? (imageInput ? ["text", "image"] : ["text"]) : undefined);
  const contextWindow = item.context_length ?? item.context_window;
  const maxInputTokens = google ? item.inputTokenLimit : item.max_input_tokens;
  const maxOutputTokens = item.max_output_tokens ?? item.outputTokenLimit ??
    (preset.id === "anthropic" ? item.max_tokens : record(item.top_provider)?.max_completion_tokens);
  const effort = record(item.effort);
  const supportedReasoningEfforts = strings(effort?.supported_levels) ?? strings(item.supported_effort_levels) ?? [];
  const defaultReasoningEffort = text(effort?.default_level);
  const name = text(item.display_name) ?? text(item.displayName) ?? (google ? undefined : text(item.name));
  return {
    id, displayName: name ?? id,
    priority: idPriority < 0 ? preset.bundledModels.length : idPriority,
    supportedReasoningEfforts,
    ...(defaultReasoningEffort && supportedReasoningEfforts.includes(defaultReasoningEffort) ? { defaultReasoningEffort } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(positiveTokenCount(contextWindow) ? { contextWindow } : {}),
    ...(positiveTokenCount(maxInputTokens) ? { maxInputTokens } : {}),
    ...(positiveTokenCount(maxOutputTokens) ? { maxOutputTokens } : {}),
  };
}

function excludedModelId(provider: ApiProviderId, id: string): boolean {
  if (/(?:^|[\/_-])(?:asr|tts|whisper|embeddings?|rerank|moderation|realtime|transcribe|transcription|speech|imagen|veo)(?=$|[\/_-])/i.test(id)) return true;
  if (provider === "openai") {
    return /^(?:dall-e|sora|babbage|davinci|gpt-image)(?:-|$)/i.test(id) || /-(?:instruct|audio|search)(?:-|$)/i.test(id);
  }
  if (provider === "google") return /-(?:image|live|robotics)(?:-|$)/i.test(id);
  if (provider === "xiaomi") return /^mimo-v2\.5(?:-pro)?$/i.test(id);
  return false;
}

function nextPage(id: ApiProviderId, page: Record<string, unknown> | undefined) {
  if (id === "google") {
    const token = text(page?.nextPageToken);
    return token ? { parameter: "pageToken", token } : undefined;
  }
  if (id === "anthropic" && page?.has_more === true) {
    const token = text(page.last_id);
    if (!token) throw new ProviderError("The provider returned an incomplete paginated model catalog.");
    return { parameter: "after_id", token };
  }
  return undefined;
}

function checkCancellation(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("Model discovery was cancelled.", "AbortError");
}

function isRedirectError(error: unknown): boolean {
  return error instanceof Error && error.cause instanceof Error && error.cause.message === "unexpected redirect";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === "string") ? value : undefined;
}
