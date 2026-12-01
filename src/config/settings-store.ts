import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { positiveTokenCount } from "../runtime/context-budget.js";
import { assertId, validId, withFileLock } from "../storage/files.js";
import { isProviderId, type ProviderId } from "../providers/connected-provider.js";
import { apiProviderPresets, isApiProviderId } from "../providers/provider-presets.js";

export interface SessionModelPreference {
  model: string;
  reasoningEffort?: string | null;
  provider?: ProviderId;
  longContext?: boolean;
}

export interface NewSessionDefault {
  provider: ProviderId;
  model: string;
  reasoningEffort: string | null;
}

export interface SanchoSettings {
  version: 2;
  model?: string;
  provider?: ProviderId;
  newSessionDefault?: NewSessionDefault;
  reasoningByModel?: Record<string, string>;
  contextWindowByModel?: Record<string, number>;
  sessionModels?: Record<string, SessionModelPreference>;
}

export const CHATGPT_DEFAULT_MODEL = "gpt-6.2-sol";

const LEGACY_CHATGPT_PROVIDER = "chatgpt-legacy";
type StoredProvider = ProviderId | typeof LEGACY_CHATGPT_PROVIDER;
type StoredSessionPreference = Omit<SessionModelPreference, "provider"> & { provider?: StoredProvider };
type StoredSettings = Omit<SanchoSettings, "provider" | "sessionModels"> & {
  provider?: StoredProvider;
  sessionModels?: Record<string, StoredSessionPreference>;
};

interface LegacySanchoSettings {
  version: 1;
  model?: string;
}

export class SettingsStore {
  readonly filePath: string;

  constructor(readonly directory = resolveSanchoHome()) {
    this.filePath = join(directory, "settings.json");
  }

  async read(): Promise<SanchoSettings | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(this.filePath, "utf8"));
      if (isSettings(value)) return normalizeSettings(value);
      if (isLegacySettings(value)) {
        return normalizeSettings({ version: 2, ...(value.model ? { model: value.model } : {}) });
      }
      throw new Error(`Invalid Sancho settings file: ${this.filePath}`);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async setModel(model: string, provider?: ProviderId): Promise<void> {
    const normalized = model.trim();
    if (!normalized) throw new Error("Model name cannot be empty.");
    await this.change(current => ({ ...current, model: normalized, ...(provider ? { provider } : {}) }));
  }

  async setReasoningForModel(model: string, reasoningEffort: string | undefined): Promise<void> {
    const normalizedModel = model.trim();
    if (!normalizedModel) throw new Error("Model name cannot be empty.");
    const normalizedEffort = reasoningEffort?.trim();
    await this.change(current => withReasoning(current, normalizedModel, normalizedEffort));
  }

  async setNewSessionDefault(selection: NewSessionDefault): Promise<NewSessionDefault> {
    const model = selection.model.trim();
    if (!model) throw new Error("Model name cannot be empty.");
    const saved = { provider: selection.provider, model, reasoningEffort: selection.reasoningEffort?.trim() || null };
    await this.change(current => ({ ...current, newSessionDefault: saved }));
    return saved;
  }

  async ensureSessionModel(sessionId: string, model?: string, reasoningEffort?: string, provider?: ProviderId): Promise<SanchoSettings> {
    assertId(sessionId);
    return this.change(current => {
      if (Object.hasOwn(current.sessionModels ?? {}, sessionId)) return;
      const selected = model === undefined ? getNewSessionDefault(current) : preference(model, reasoningEffort, provider);
      return { ...current, sessionModels: { ...current.sessionModels, [sessionId]: selected } };
    });
  }

  async setSessionModel(sessionId: string, model: string, reasoningEffort: string | undefined, provider?: ProviderId, rememberEffort = false, longContext?: boolean): Promise<void> {
    assertId(sessionId); const selected = preference(model, reasoningEffort, provider);
    await this.change(current => ({
      ...(rememberEffort ? withReasoning(current, selected.model, selected.reasoningEffort ?? undefined, provider) : current),
      newSessionDefault: getNewSessionDefault(current),
      sessionModels: { ...current.sessionModels, [sessionId]: withLongContext(current.sessionModels?.[sessionId], selected, longContext) },
    }));
  }

  async setSessionReasoning(sessionId: string, model: string, reasoningEffort: string | undefined, provider?: ProviderId): Promise<void> {
    assertId(sessionId); const selected = preference(model, reasoningEffort, provider);
    await this.change(current => ({
      ...withReasoning(current, selected.model, selected.reasoningEffort ?? undefined, provider),
      newSessionDefault: getNewSessionDefault(current),
      sessionModels: { ...current.sessionModels, [sessionId]: withLongContext(current.sessionModels?.[sessionId], selected) },
    }));
  }

  private async change(update: (current: SanchoSettings) => SanchoSettings | undefined): Promise<SanchoSettings> {
    return withFileLock(this.filePath, async () => {
      const current = (await this.read()) ?? { version: 2 };
      const next = update(current);
      if (next) await this.write(next);
      return next ?? current;
    });
  }

  private async write(settings: SanchoSettings): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const temporaryPath = join(dirname(this.filePath), `.settings-${process.pid}-${crypto.randomUUID()}.tmp`);
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      try {
        await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`, "utf8");
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

function normalizeSettings(settings: StoredSettings): SanchoSettings {
  const { provider, model, sessionModels, ...other } = settings;
  const sessions = sessionModels && Object.fromEntries(Object.entries(sessionModels).map(([id, stored]) => {
    const { provider, longContext, ...selection } = stored;
    const model = currentModel(selection.model, provider);
    return [id, {
      ...selection,
      model,
      ...(provider ? { provider: currentProvider(provider) } : {}),
      ...(model !== selection.model ? { reasoningEffort: null } : {}),
      ...(longContext === true && provider !== LEGACY_CHATGPT_PROVIDER && model === selection.model ? { longContext } : {}),
    }];
  }));
  return {
    ...other,
    ...(provider ? { provider: currentProvider(provider) } : {}),
    ...(model !== undefined ? { model: currentModel(model, provider) } : {}),
    ...(sessions ? { sessionModels: sessions } : {}),
  };
}

function currentModel(model: string, provider: StoredProvider | undefined): string {
  // The old automatic default is unavailable on the current ChatGPT route.
  return (!provider || provider === LEGACY_CHATGPT_PROVIDER) && model === "gpt-5.4" ? CHATGPT_DEFAULT_MODEL : model;
}

function currentProvider(provider: StoredProvider): ProviderId {
  return provider === LEGACY_CHATGPT_PROVIDER ? "chatgpt" : provider;
}

function isStoredProvider(value: unknown): value is StoredProvider {
  return value === LEGACY_CHATGPT_PROVIDER || isProviderId(value);
}

function isSettings(value: unknown): value is StoredSettings {
  if (!value || typeof value !== "object") return false;
  const settings = value as Partial<StoredSettings>;
  return (
    settings.version === 2 &&
    (settings.model === undefined || typeof settings.model === "string") &&
    (settings.provider === undefined || isStoredProvider(settings.provider)) &&
    (settings.newSessionDefault === undefined || isNewSessionDefault(settings.newSessionDefault)) &&
    (settings.reasoningByModel === undefined || isReasoningPreferences(settings.reasoningByModel)) &&
    (settings.sessionModels === undefined || (settings.sessionModels !== null && typeof settings.sessionModels === "object" && !Array.isArray(settings.sessionModels)
      && Object.entries(settings.sessionModels).every(([id, pref]) => validId(id) && pref && typeof pref.model === "string" && Boolean(pref.model.trim())
        && (pref.provider === undefined || isStoredProvider(pref.provider))
        && (pref.longContext === undefined || typeof pref.longContext === "boolean")
        && (pref.reasoningEffort === undefined || pref.reasoningEffort === null || (typeof pref.reasoningEffort === "string" && Boolean(pref.reasoningEffort.trim())))))) &&
    (settings.contextWindowByModel === undefined || (settings.contextWindowByModel !== null
      && typeof settings.contextWindowByModel === "object" && !Array.isArray(settings.contextWindowByModel)
      && Object.entries(settings.contextWindowByModel).every(([model, window]) => Boolean(model.trim()) && positiveTokenCount(window) && window >= 4096)))
  );
}

function isNewSessionDefault(value: unknown): value is NewSessionDefault {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const selection = value as Partial<NewSessionDefault>;
  return isProviderId(selection.provider) && typeof selection.model === "string" && Boolean(selection.model.trim()) &&
    (selection.reasoningEffort === null || (typeof selection.reasoningEffort === "string" && Boolean(selection.reasoningEffort.trim())));
}

function isLegacySettings(value: unknown): value is LegacySanchoSettings {
  if (!value || typeof value !== "object") return false;
  const settings = value as Partial<LegacySanchoSettings>;
  return settings.version === 1 && (settings.model === undefined || typeof settings.model === "string");
}

function isReasoningPreferences(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.entries(value).every(([model, effort]) => Boolean(model.trim()) && typeof effort === "string" && Boolean(effort.trim()))
  );
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function modelPreferenceKey(model: string, provider?: ProviderId): string {
  return provider ? `${provider}/${model}` : model;
}

export function modelPreferenceEffort(preferences: Readonly<Record<string, string>> | undefined, model: string, provider?: ProviderId): string | undefined {
  const key = modelPreferenceKey(model, provider);
  if (preferences && Object.hasOwn(preferences, key)) return preferences[key];
  return preferences && hasLegacyEffortKey(model, provider) && Object.hasOwn(preferences, model) ? preferences[model] : undefined;
}

export function defaultModelForProvider(provider: ProviderId): string {
  return isApiProviderId(provider) ? apiProviderPresets[provider].defaultModel : CHATGPT_DEFAULT_MODEL;
}

export function getNewSessionDefault(settings: SanchoSettings | undefined): NewSessionDefault {
  if (settings?.newSessionDefault) return settings.newSessionDefault;
  const provider = settings?.provider ?? "chatgpt";
  const model = settings?.model?.trim() || defaultModelForProvider(provider);
  return { provider, model, reasoningEffort: modelPreferenceEffort(settings?.reasoningByModel, model, provider) ?? null };
}

export function updateModelPreferenceEffort(preferences: Record<string, string>, model: string, effort: string | undefined, provider?: ProviderId): void {
  const key = modelPreferenceKey(model, provider);
  if (effort) preferences[key] = effort;
  else {
    delete preferences[key];
    if (hasLegacyEffortKey(model, provider)) delete preferences[model];
  }
}

function hasLegacyEffortKey(model: string, provider?: ProviderId): boolean {
  // Do not mistake another provider's scoped key for an old unscoped model.
  return provider === "chatgpt" && (!model.includes("/") || !isProviderId(model.split("/")[0]));
}

function preference(model: string, reasoningEffort: string | undefined, provider?: ProviderId): SessionModelPreference {
  const normalized = model.trim(); if (!normalized) throw new Error("Model name cannot be empty.");
  return { model: normalized, reasoningEffort: reasoningEffort?.trim() || null, ...(provider ? { provider } : {}) };
}

function withLongContext(previous: SessionModelPreference | undefined, selected: SessionModelPreference, requested?: boolean): SessionModelPreference {
  const sameModel = previous?.model === selected.model && (previous.provider ?? "chatgpt") === (selected.provider ?? "chatgpt");
  const enabled = requested ?? (sameModel && previous?.longContext === true);
  return enabled ? { ...selected, longContext: true } : selected;
}

function withReasoning(current: SanchoSettings, model: string, effort: string | undefined, provider?: ProviderId): SanchoSettings {
  const reasoningByModel = { ...current.reasoningByModel };
  updateModelPreferenceEffort(reasoningByModel, model, effort, provider);
  const { reasoningByModel: _previous, ...rest } = current;
  return { ...rest, ...(Object.keys(reasoningByModel).length ? { reasoningByModel } : {}) };
}
