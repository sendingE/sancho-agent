import { localCredentialOperation } from "../runtime/provider-error-summary.js";
import { createHash } from "node:crypto";
import type { ModelProvider, ProviderRequest, ProviderTurn } from "../core/types.js";
import { subscriptionNetwork } from "../network/subscription-fetch.js";
import type { ModelContextLimits } from "../runtime/context-budget.js";
import { parseRetryAfter, ProviderError } from "../runtime/provider-error.js";
import { apiRequestPath, prepareApiRequest, readApiStream } from "./api-wire.js";
import { bundledApiModelLimits, resolveProviderContextLimits, standardPriceInputLimit } from "./bundled-model-limits.js";
import type { ListModelsOptions, ModelCatalog } from "./model-catalog-store.js";
import { apiHeaders, apiProviderPresets, type ApiProviderId, type ProviderPreset, isApiProviderId, listApiModels } from "./provider-presets.js";
import type { ProviderCredential } from "./provider-key-store.js";

export type ProviderId = ApiProviderId | "chatgpt";
export function isProviderId(value: unknown): value is ProviderId {
  return value === "chatgpt" || isApiProviderId(value);
}

export interface InteractiveModelProvider extends ModelProvider {
  readonly providerId?: ProviderId;
  readonly longContext?: boolean;
  model: string;
  reasoningEffort: string | undefined;
  setModel(model: string): void;
  setReasoningEffort(effort: string | undefined): void;
  setLongContext?(enabled: boolean): void;
  listModels(options?: ListModelsOptions): Promise<ModelCatalog>;
}

export class ConnectedApiProvider implements InteractiveModelProvider {
  reasoningEffort: string | undefined;
  private readonly preset: ProviderPreset;
  private readonly activeIdentities = new WeakMap<AbortSignal, string>();
  private metadata?: { identity: string; catalog: ModelCatalog };
  private fullContext = false;
  constructor(
    readonly providerId: ApiProviderId,
    public model: string,
    private readonly credential: () => Promise<ProviderCredential | undefined>,
    private readonly contextWindowByModel: Record<string, number> = {},
    private readonly requestFetch: typeof fetch = subscriptionNetwork.fetch,
  ) { this.preset = apiProviderPresets[providerId]; }

  get longContext(): boolean { return this.fullContext; }
  setModel(model: string): void {
    if (this.model !== model) this.fullContext = false;
    this.model = model;
  }
  setReasoningEffort(effort: string | undefined): void { this.reasoningEffort = effort; }
  setLongContext(enabled: boolean): void {
    this.fullContext = enabled && standardPriceInputLimit(this.providerId, this.model) !== undefined;
  }

  async listModels(options: ListModelsOptions = {}): Promise<ModelCatalog> {
    const credential = await this.requireCredential();
    const catalog = await listApiModels(this.preset, credential.key, { ...options, fetchImplementation: this.requestFetch });
    if ((await localCredentialOperation(() => this.credential()))?.identity !== credential.identity) throw new ProviderError("The API key changed during model discovery.", { code: "configuration_changed" });
    this.metadata = { identity: credential.identity, catalog };
    return catalog;
  }

  async getContextLimits(signal?: AbortSignal): Promise<ModelContextLimits> {
    const credential = await this.requireCredential(signal);
    signal?.throwIfAborted();
    if (this.metadata?.identity !== credential.identity || Date.now() - this.metadata.catalog.fetchedAt > 300_000) {
      await this.listModels(signal ? { signal } : {});
    }
    if (this.metadata?.identity !== credential.identity) throw new ProviderError("The API key changed while opening the connection.", { code: "configuration_changed" });
    const { catalog } = this.metadata;
    const discovered = catalog.models.find((item) => item.id === this.model);
    const bundled = bundledApiModelLimits(this.providerId, this.model);
    const configured = Object.hasOwn(this.contextWindowByModel, this.model) ? this.contextWindowByModel[this.model] : undefined;
    const priceLimit = this.longContext ? undefined : standardPriceInputLimit(this.providerId, this.model);
    const route = this.routeId(credential);
    // Bind queued compaction to the selected price mode while retaining the same history route.
    const identity = this.longContext ? createHash("sha256").update(`${route}:long-context`).digest("hex") : route;
    return {
      ...resolveProviderContextLimits(discovered, bundled, catalog.authority, configured),
      identity,
      ...(priceLimit !== undefined ? { standardPriceInputLimit: priceLimit } : {}),
      ...(discovered?.inputModalities ? { inputModalities: [...discovered.inputModalities] } : {}),
    };
  }

  async respond(request: ProviderRequest, onTextDelta?: (delta: string) => void): Promise<ProviderTurn> {
    const credential = await this.requireCredential(request.signal);
    request.signal?.throwIfAborted();
    const model = this.model;
    const options = {
      routeId: this.routeId(credential),
      special: this.providerId,
      ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
    };
    const url = this.preset.protocol === "gemini" ? `${this.preset.baseUrl.replace(/\/$/, "")}/${apiRequestPath("gemini", model)}` : this.preset.inferenceUrl;
    const body = JSON.stringify(prepareApiRequest(this.preset.protocol, model, request, options));
    let response: Response;
    try {
      response = await this.requestFetch(url, {
        method: "POST",
        headers: { ...apiHeaders(this.preset, credential.key), "content-type": "application/json", accept: "text/event-stream" },
        body,
        redirect: "error",
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      request.signal?.throwIfAborted();
      throw new ProviderError(`${this.preset.displayName} request could not reach the inference endpoint.`, { network: true, cause: error });
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined);
      const value = payload?.error?.code ?? payload?.error?.type;
      const code = typeof value === "string" && /^[a-z_][a-z0-9_-]{0,79}$/i.test(value) && !value.includes(credential.key) ? value : undefined;
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      throw new ProviderError(`${this.preset.displayName} returned HTTP ${response.status}.`, {
        status: response.status,
        ...(response.headers.get("x-request-id") ? { requestId: response.headers.get("x-request-id")! } : {}),
        ...(code ? { code } : {}),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    if (!response.body) throw new ProviderError(`${this.preset.displayName} returned no response stream.`);
    return readApiStream(this.preset.protocol, response.body, onTextDelta, options);
  }

  private async requireCredential(signal?: AbortSignal): Promise<ProviderCredential> {
    const credential = await localCredentialOperation(() => this.credential());
    if (!credential) throw new ProviderError(`Configure an API key for ${this.preset.displayName}.`, { status: 401 });
    if (signal) {
      const previous = this.activeIdentities.get(signal);
      if (previous !== undefined && previous !== credential.identity) {
        throw new ProviderError("The API key changed during this turn. Start a new turn with the selected connection.", { code: "configuration_changed" });
      }
      this.activeIdentities.set(signal, credential.identity);
    }
    return credential;
  }

  private routeId(credential: ProviderCredential): string {
    return createHash("sha256").update(JSON.stringify([
      this.providerId, this.preset.inferenceUrl, this.preset.protocol, credential.identity, this.model,
    ])).digest("hex");
  }
}

/** Stable owner of the active connection for an existing AgentLoop and its journal. */
export class SelectableModelProvider implements InteractiveModelProvider {
  constructor(public providerId: ProviderId, private current: InteractiveModelProvider) {}
  get model(): string { return this.current.model; }
  get reasoningEffort(): string | undefined { return this.current.reasoningEffort; }
  get longContext(): boolean { return this.current.longContext === true; }
  get generateImage(): ModelProvider["generateImage"] { return this.current.generateImage?.bind(this.current); }
  select(providerId: ProviderId, provider: InteractiveModelProvider): void {
    this.current = provider;
    this.providerId = providerId;
  }
  setModel(model: string): void { this.current.setModel(model); }
  setReasoningEffort(effort: string | undefined): void { this.current.setReasoningEffort(effort); }
  setLongContext(enabled: boolean): void { this.current.setLongContext?.(enabled); }
  listModels(options?: ListModelsOptions): Promise<ModelCatalog> { return this.current.listModels(options); }
  async getContextLimits(signal?: AbortSignal): Promise<ModelContextLimits> {
    return (await this.current.getContextLimits?.(signal)) ?? { source: "fallback" };
  }
  async respond(request: ProviderRequest, onTextDelta?: (delta: string) => void): Promise<ProviderTurn> {
    const provider = this.providerId;
    const current = this.current;
    const model = current.model;
    const turn = await current.respond(request, onTextDelta);
    return { ...turn, provider, model };
  }
}
