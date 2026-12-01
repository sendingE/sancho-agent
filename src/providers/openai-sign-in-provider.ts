import { localCredentialOperation } from "../runtime/provider-error-summary.js";
import { createHash } from "node:crypto";
import { OpenAiSignInChangedError, type OpenAiSignIn, type OpenAiSignInCredentials, type OpenAiSignInCredentialsOptions } from "../auth/openai-sign-in.js";
import type { JsonObject, ProviderRequest, ProviderTurn } from "../core/types.js";
import { subscriptionNetwork } from "../network/subscription-fetch.js";
import { positiveTokenCount, type ModelContextLimits } from "../runtime/context-budget.js";
import { parseRetryAfter, ProviderError } from "../runtime/provider-error.js";
import { prepareApiRequest, readApiStream } from "./api-wire.js";
import { resolveProviderContextLimits } from "./bundled-model-limits.js";
import type { InteractiveModelProvider } from "./connected-provider.js";
import type { ListModelsOptions, ModelCatalog, SubscriptionModel } from "./model-catalog-store.js";

const API = "https://api.openai.com/v1";
const TOOL_NAMESPACE = "sancho";
const CONTEXT_METADATA_MAX_AGE_MS = 300_000;
// The subscription catalog can advertise Codex-only levels (for example ultra)
// that the public Responses endpoint rejects.
const PUBLIC_RESPONSES_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SOL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const BUNDLED_MODELS: SubscriptionModel[] = [
  { id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", priority: 0, supportedReasoningEfforts: [...SOL_EFFORTS] },
  { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", priority: 1, supportedReasoningEfforts: [...SOL_EFFORTS] },
];
const KNOWN_SIGN_IN_CODES = new Set([
  "subscription_sharing_user_not_eligible", "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable", "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported", "subscription_sharing_invalid_user",
  "subscription_sharing_user_unavailable", "chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
]);

export interface OpenAiSignInProviderOptions {
  auth: Pick<OpenAiSignIn, "getValidCredentials">;
  model: string;
  reasoningEffort?: string;
  contextWindowByModel?: Record<string, number>;
  fetchImplementation?: typeof fetch;
  fallbackModels?: SubscriptionModel[];
}

export class OpenAiSignInProvider implements InteractiveModelProvider {
  model: string;
  reasoningEffort: string | undefined;
  private readonly fetchImplementation: typeof fetch;
  private readonly auth: OpenAiSignInProviderOptions["auth"];
  private readonly fallbackModels: SubscriptionModel[];
  private readonly contextWindowByModel: Record<string, number>;
  private readonly activeIdentities = new WeakMap<AbortSignal, Pick<OpenAiSignInCredentials, "accountId" | "generation">>();
  private contextCatalog: { accountId: string; generation: number; catalog: ModelCatalog } | undefined;

  constructor(options: OpenAiSignInProviderOptions) {
    this.model = normalizeModel(options.model);
    this.reasoningEffort = options.reasoningEffort?.trim() || undefined;
    this.auth = options.auth;
    this.fetchImplementation = options.fetchImplementation ?? subscriptionNetwork.fetch;
    this.fallbackModels = structuredClone(options.fallbackModels ?? BUNDLED_MODELS);
    this.contextWindowByModel = { ...options.contextWindowByModel };
    if (Object.values(this.contextWindowByModel).some((value) => !positiveTokenCount(value))) {
      throw new Error("Invalid contextWindowByModel setting.");
    }
  }

  setModel(model: string): void {
    this.model = normalizeModel(model);
  }

  setReasoningEffort(effort: string | undefined): void {
    this.reasoningEffort = effort?.trim() || undefined;
  }

  async getContextLimits(signal?: AbortSignal): Promise<ModelContextLimits> {
    const model = this.model;
    const reasoningEffort = this.reasoningEffort;
    const credentials = await this.requireTurnCredentials(signal);
    if (this.contextCatalog?.accountId !== credentials.accountId || this.contextCatalog.generation !== credentials.generation ||
        Date.now() - this.contextCatalog.catalog.fetchedAt > CONTEXT_METADATA_MAX_AGE_MS) {
      await this.loadCatalog(credentials, signal);
    }
    signal?.throwIfAborted();
    if (this.model !== model || this.reasoningEffort !== reasoningEffort ||
        this.contextCatalog?.accountId !== credentials.accountId || this.contextCatalog.generation !== credentials.generation) {
      throw new ProviderError("ChatGPT model configuration changed while opening the connection.", { code: "configuration_changed" });
    }
    const catalog = this.contextCatalog.catalog;
    const offered = catalog.models.find((item) => item.id === model);
    const bundled = this.fallbackModels.find((item) => item.id === model);
    const configured = Object.hasOwn(this.contextWindowByModel, model) ? this.contextWindowByModel[model] : undefined;
    return {
      ...resolveProviderContextLimits(offered, bundled, catalog.authority, configured),
      identity: routeIdentity(credentials.accountId, model),
      ...(offered?.inputModalities ? { inputModalities: [...offered.inputModalities] } : {}),
      ...(catalog.warning ? { warning: catalog.warning } : {}),
    };
  }

  async listModels(options: ListModelsOptions = {}): Promise<ModelCatalog> {
    const credentials = await localCredentialOperation(() => this.auth.getValidCredentials(options.signal ? { signal: options.signal } : {}));
    return this.loadCatalog(credentials, options.signal);
  }

  async respond(request: ProviderRequest, onTextDelta?: (delta: string) => void): Promise<ProviderTurn> {
    const model = this.model;
    const reasoningEffort = this.reasoningEffort;
    const { signal } = request;
    signal?.throwIfAborted();
    const credentials = await this.requireTurnCredentials(signal);
    const routeId = routeIdentity(credentials.accountId, model);
    const wireOptions = { routeId, ...(reasoningEffort ? { reasoningEffort } : {}) };
    const body = prepareApiRequest("responses", model, request, wireOptions);
    // The public ChatGPT plan route requires local functions to be namespaced.
    if (request.tools.length) {
      body.tools = [{ type: "namespace", name: TOOL_NAMESPACE, description: "Local tools available in Sancho.", tools: request.tools }];
    }
    if (Array.isArray(body.input)) {
      body.input = body.input.map((value: unknown) => {
        const entry = asRecord(value);
        return entry?.type === "function_call" && entry.namespace === undefined
          ? { ...entry, namespace: TOOL_NAMESPACE } : value;
      });
    }
    const serialized = JSON.stringify(body);
    const response = await this.withCredentials(credentials, signal, (current) => {
      if (this.model !== model || this.reasoningEffort !== reasoningEffort) {
        throw new ProviderError("ChatGPT model or effort changed before the request.", { code: "configuration_changed" });
      }
      return this.fetchApi("responses", current, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: serialized,
      }, signal);
    });
    if (!response.ok) throw await responseError(response);
    if (!response.body) throw new ProviderError("ChatGPT returned an empty Responses event stream.");
    return readApiStream("responses", response.body, onTextDelta, wireOptions);
  }

  private async requireTurnCredentials(signal?: AbortSignal): Promise<OpenAiSignInCredentials> {
    if (!signal) return this.validCredentials({});
    signal.throwIfAborted();
    const pinned = this.activeIdentities.get(signal);
    const current = await this.validCredentials({
      signal, ...(pinned ? { expectedAccountId: pinned.accountId, expectedGeneration: pinned.generation } : {}),
    });
    signal.throwIfAborted();
    const existing = this.activeIdentities.get(signal);
    if (existing && (current.accountId !== existing.accountId || current.generation !== existing.generation)) {
      throw turnIdentityChanged();
    }
    if (!existing) this.activeIdentities.set(signal, { accountId: current.accountId, generation: current.generation });
    return current;
  }

  private async validCredentials(options: OpenAiSignInCredentialsOptions): Promise<OpenAiSignInCredentials> {
    try {
      return await localCredentialOperation(() => this.auth.getValidCredentials(options));
    } catch (error) {
      if (error instanceof OpenAiSignInChangedError) throw turnIdentityChanged();
      throw error;
    }
  }

  private async loadCatalog(credentials: OpenAiSignInCredentials, signal?: AbortSignal): Promise<ModelCatalog> {
    const timeout = AbortSignal.timeout(10_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let catalog: ModelCatalog;
    try {
      const response = await this.withCredentials(credentials, requestSignal, (current) => this.fetchApi("models", current, {
        method: "GET", headers: { accept: "application/json" },
      }, requestSignal));
      if (!response.ok) throw await responseError(response);
      let models: SubscriptionModel[];
      try {
        models = parseCatalog(await response.json(), this.fallbackModels);
      } catch {
        throw new ProviderError("OpenAI returned an invalid ChatGPT model catalog.", { code: "invalid_model_catalog" });
      }
      catalog = { models, authority: "account_live", fetchedAt: Date.now(), stale: false };
    } catch (error) {
      signal?.throwIfAborted();
      if (!canUseFixedModels(error) && !(timeout.aborted && error === timeout.reason)) throw error;
      catalog = {
        models: structuredClone(this.fallbackModels),
        authority: "bundled_fallback",
        fetchedAt: Date.now(),
        stale: true,
        warning: "Live ChatGPT model discovery is unavailable. These bundled choices have not been verified for your account.",
      };
    }
    await this.validCredentials({
      expectedAccountId: credentials.accountId, expectedGeneration: credentials.generation, ...(signal ? { signal } : {}),
    });
    this.contextCatalog = { accountId: credentials.accountId, generation: credentials.generation, catalog };
    return catalog;
  }

  private async withCredentials(
    credentials: OpenAiSignInCredentials,
    signal: AbortSignal | undefined,
    send: (current: OpenAiSignInCredentials) => Promise<Response>,
  ): Promise<Response> {
    signal?.throwIfAborted();
    const response = await send(credentials);
    if (response.status !== 401) return response;
    // Expired/rejected credentials can recover once with the same selected account.
    await response.body?.cancel().catch(() => undefined);
    const refreshed = await this.validCredentials({
      forceRefresh: true, expectedAccountId: credentials.accountId, expectedGeneration: credentials.generation,
      rejectedAccessToken: credentials.accessToken,
      ...(signal ? { signal } : {}),
    });
    if (refreshed.accountId !== credentials.accountId || refreshed.generation !== credentials.generation) {
      throw turnIdentityChanged();
    }
    signal?.throwIfAborted();
    return send(refreshed);
  }

  private async fetchApi(
    path: "models" | "responses",
    credentials: OpenAiSignInCredentials,
    options: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set("authorization", `Bearer ${credentials.accessToken}`);
    try {
      return await this.fetchImplementation(`${API}/${path}`, {
        ...options, headers, redirect: "error", ...(signal ? { signal } : {}),
      });
    } catch {
      signal?.throwIfAborted();
      throw new ProviderError("Could not reach the public OpenAI endpoint for ChatGPT.", { network: true });
    }
  }
}

function turnIdentityChanged(): ProviderError {
  return new ProviderError("The ChatGPT account changed during this turn. Start a new turn with the selected account.", { code: "configuration_changed" });
}

function normalizeModel(model: string): string {
  const value = model.trim();
  if (!value) throw new Error("Choose a ChatGPT model.");
  return value;
}

function routeIdentity(accountId: string, model: string): string {
  return createHash("sha256").update(JSON.stringify(["openai-sign-in", API, accountId, model])).digest("hex");
}

function asRecord(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function parseCatalog(value: unknown, fallbackModels: readonly SubscriptionModel[]): SubscriptionModel[] {
  const payload = asRecord(value);
  if (!Array.isArray(payload?.models)) throw new Error("Missing models array.");
  const models = new Map<string, SubscriptionModel>();
  for (const item of payload.models) {
    const entry = asRecord(item);
    if (!entry || typeof entry.visibility !== "string" || typeof entry.slug !== "string" || !entry.slug.trim()) {
      throw new Error("Invalid model entry.");
    }
    if (entry.visibility !== "list" || models.has(entry.slug)) continue;
    const contextWindow = positiveTokenCount(entry.context_window) ? entry.context_window : undefined;
    const maxInputTokens = positiveTokenCount(entry.max_input_tokens) ? entry.max_input_tokens : undefined;
    const maxOutputTokens = positiveTokenCount(entry.max_output_tokens) ? entry.max_output_tokens : undefined;
    const efforts = new Set<string>();
    if (Array.isArray(entry.supported_reasoning_levels)) {
      for (const level of entry.supported_reasoning_levels) {
        const effort = asRecord(level)?.effort;
        if (typeof effort === "string" && PUBLIC_RESPONSES_EFFORTS.has(effort)) efforts.add(effort);
      }
    }
    const bundledEfforts = entry.supported_reasoning_levels === undefined
      ? fallbackModels.find(model => model.id === entry.slug)?.supportedReasoningEfforts : undefined;
    models.set(entry.slug, {
      id: entry.slug,
      displayName: typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name : entry.slug,
      priority: models.size,
      supportedReasoningEfforts: [...(bundledEfforts ?? efforts)],
      ...(contextWindow ? { contextWindow } : {}),
      ...(maxInputTokens ? { maxInputTokens } : {}),
      ...(maxOutputTokens ? { maxOutputTokens } : {}),
    });
  }
  return [...models.values()];
}

function canUseFixedModels(error: unknown): boolean {
  return error instanceof ProviderError && Boolean(error.facts.network ||
    error.facts.code === "invalid_model_catalog" || error.facts.status === 408 ||
    (error.facts.status !== undefined && error.facts.status >= 500));
}

async function responseError(response: Response): Promise<ProviderError> {
  const payload = asRecord(await response.json().catch(() => undefined));
  const error = asRecord(payload?.error);
  const code = safeErrorField(error?.code);
  const type = safeErrorField(error?.type);
  const parameter = code === "subscription_sharing_unsupported_capability" ? safeErrorField(error?.param) : undefined;
  const requestId = response.headers.get("x-request-id");
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  const quotaReached = code === "subscription_sharing_usage_limit_exceeded";
  const message = code === "subscription_sharing_user_not_eligible"
    ? "ChatGPT plan usage is unavailable for the selected account or workspace."
    : quotaReached
      ? "The ChatGPT plan limit for Sancho has been reached. Check your usage at https://chatgpt.com/settings/usage."
      : response.status === 403
        ? "OpenAI did not allow this ChatGPT plan request for the selected account, workspace, or region."
        : `OpenAI's ChatGPT request failed (HTTP ${response.status}).`;
  const details = [
    code && KNOWN_SIGN_IN_CODES.has(code) ? code : undefined,
    parameter && /^(?:input|tools|model|service_tier|reasoning|include)(?:$|[.\[])/.test(parameter) ? parameter : undefined,
    requestId && /^req_[a-zA-Z0-9]{1,128}$/.test(requestId) ? `request ${requestId}` : undefined,
  ].filter(Boolean).join(", ");
  return new ProviderError(details ? `${message} (${details})` : message, {
    status: response.status,
        ...(response.headers.get("x-request-id") ? { requestId: response.headers.get("x-request-id")! } : {}),
    ...(code ? { code } : {}),
    ...(quotaReached ? { type: "insufficient_quota" } : type ? { type } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

function safeErrorField(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_.\[\]-]{1,128}$/.test(value) ? value : undefined;
}
