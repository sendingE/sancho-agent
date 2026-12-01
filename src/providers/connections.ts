import { providerOperation } from "../runtime/provider-error-summary.js";
import { OpenAiSignIn } from "../auth/openai-sign-in.js";
import { defaultModelForProvider, getNewSessionDefault, type SanchoSettings, modelPreferenceEffort } from "../config/settings-store.js";
import { standardPriceInputLimit } from "./bundled-model-limits.js";
import { ConnectedApiProvider, type InteractiveModelProvider, type ProviderId } from "./connected-provider.js";
import { OpenAiSignInProvider } from "./openai-sign-in-provider.js";
import { ProviderKeyStore } from "./provider-key-store.js";
import { apiProviderPresets, isApiProviderId } from "./provider-presets.js";

export type ProviderFactory = (options: {
  id: ProviderId;
  model: string;
  reasoningEffort?: string;
  contextWindowByModel?: Record<string, number>;
  longContext?: boolean;
}) => InteractiveModelProvider;

interface ProviderConnectionOptions {
  keys?: ProviderKeyStore;
  officialAuth?: OpenAiSignIn;
  apiFetch?: typeof fetch;
  providerFactory?: ProviderFactory;
}

export class ProviderConnections {
  readonly keys: ProviderKeyStore;
  readonly official: OpenAiSignIn;
  constructor(home: string, private readonly options: ProviderConnectionOptions = {}) {
    this.official = options.officialAuth ?? new OpenAiSignIn({ homeDirectory: home });
    this.keys = options.keys ?? new ProviderKeyStore(home);
  }

  async list(): Promise<{ id: ProviderId; label: string; configured: boolean }[]> {
    const [keys, account] = await Promise.all([this.keys.configured(), this.official.read()]);
    return [
      { id: "chatgpt", label: "ChatGPT", configured: account?.signedIn === true && account.planAccess },
      ...Object.values(apiProviderPresets).map(preset => ({ id: preset.id, label: preset.displayName, configured: keys.includes(preset.id) })),
    ];
  }

  async verifyConnected(id: ProviderId): Promise<void> {
    if (isApiProviderId(id)) {
      if (!(await this.keys.get(id))) throw new Error(`Configure an API key for ${apiProviderPresets[id].displayName}.`);
      return;
    }
    const account = await this.official.read();
    if (!account?.signedIn || !account.planAccess) throw new Error("Connect an eligible ChatGPT account first.");
  }

  selection(settings: SanchoSettings | undefined, sessionId?: string): { id: ProviderId; model: string; reasoningEffort?: string; longContext?: boolean } {
    const selected = sessionId ? settings?.sessionModels?.[sessionId] : undefined;
    if (!selected) {
      const { provider, model, reasoningEffort } = getNewSessionDefault(settings);
      return { id: provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
    }
    const id = selected.provider ?? "chatgpt";
    const model = selected.model;
    const effort = Object.hasOwn(selected, "reasoningEffort")
      ? selected.reasoningEffort ?? undefined
      : modelPreferenceEffort(settings?.reasoningByModel, model, id);
    const longContext = selected.longContext && standardPriceInputLimit(id, model) !== undefined;
    return { id, model, ...(effort ? { reasoningEffort: effort } : {}), ...(longContext ? { longContext } : {}) };
  }

  defaultModel(id: ProviderId): string {
    return defaultModelForProvider(id);
  }

  create(id: ProviderId, model: string, reasoningEffort?: string, contextWindowByModel?: Record<string, number>, longContext = false): InteractiveModelProvider {
    const options = {
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextWindowByModel ? { contextWindowByModel } : {}),
      ...(longContext && standardPriceInputLimit(id, model) !== undefined ? { longContext } : {}),
    };
    if (this.options.providerFactory) return withProviderDiagnostics(this.options.providerFactory({ id, ...options }));
    if (id === "chatgpt") return withProviderDiagnostics(new OpenAiSignInProvider({ ...options, auth: this.official }));
    const provider = new ConnectedApiProvider(id, model, () => this.keys.get(id), contextWindowByModel, this.options.apiFetch);
    provider.setReasoningEffort(reasoningEffort);
    provider.setLongContext(longContext);
    return withProviderDiagnostics(provider);
  }
}

/** Observe failures without changing provider state, original errors or retry policy. */
export function withProviderDiagnostics<T extends InteractiveModelProvider>(provider: T): T {
  const methods = new Map<PropertyKey, { original: Function; observed: Function }>();
  const operations = new Set(["respond", "getContextLimits", "listModels", "generateImage"]);
  return new Proxy(provider, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const existing = methods.get(property);
      if (existing?.original === value) return existing.observed;
      const observed = operations.has(String(property))
        ? (...args: unknown[]) => providerOperation(() => value.apply(target, args))
        : value.bind(target);
      methods.set(property, { original: value, observed });
      return observed;
    },
    set: (target, property, value) => Reflect.set(target, property, value, target),
  });
}
