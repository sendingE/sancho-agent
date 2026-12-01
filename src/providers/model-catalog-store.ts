import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicWrite, readRegular, withFileLock } from "../storage/files.js";
import { resolveSanchoHome } from "../auth/store.js";
import { positiveTokenCount } from "../runtime/context-budget.js";

// Keep efforts open-ended so newly advertised levels do not require a release.
export type ReasoningEffort = string;

export interface ListModelsOptions {
  signal?: AbortSignal;
}

export interface ModelTokenLimits {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface SubscriptionModel extends ModelTokenLimits {
  id: string;
  displayName: string;
  description?: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts: string[];
  priority: number;
  autoCompactTokenLimit?: number;
  effectiveContextWindowPercent?: number;
  inputModalities?: string[];
  supportsImageDetailOriginal?: boolean;
}

export type ModelCatalogAuthority = "account_live" | "account_cache" | "bundled_fallback";

export interface ModelCatalog {
  models: SubscriptionModel[];
  authority: ModelCatalogAuthority;
  fetchedAt: number;
  stale: boolean;
  warning?: string;
}

export interface ModelCatalogIdentity {
  provider: "chatgpt_subscription";
  authSource: "chatgpt_oauth";
  accountId: string;
  endpoint: string;
  clientVersion: string;
}

export interface StoredModelCatalog extends ModelCatalogIdentity {
  version: 1;
  fetchedAt: number;
  models: SubscriptionModel[];
}

export class ModelCatalogStore {
  constructor(readonly directory = join(resolveSanchoHome(), "model-catalogs")) {}

  filePath(identity: ModelCatalogIdentity): string {
    const key = JSON.stringify([
      identity.provider,
      identity.authSource,
      identity.accountId,
      identity.endpoint,
      identity.clientVersion,
    ]);
    return join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`);
  }

  async read(identity: ModelCatalogIdentity): Promise<StoredModelCatalog | undefined> {
    return withFileLock(join(this.directory, "index"), async () => {
    const path = this.filePath(identity);
    await atomicWrite(this.directory, join(this.directory, ".current.json"), JSON.stringify({ accountId: identity.accountId }));
    try {
      const value: unknown = JSON.parse((await readRegular(this.directory, path)).toString());
      if (!isStoredModelCatalog(value) || !sameIdentity(value, identity)) {
        throw new Error(`Invalid or mismatched Sancho model catalog: ${path}`);
      }
      await this.touch(identity);
      return value;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      throw error;
    }
    });
  }

  async write(identity: ModelCatalogIdentity, models: SubscriptionModel[], fetchedAt: number): Promise<void> {
    await withFileLock(join(this.directory, "index"), async () => {
    const path = this.filePath(identity);
    const value: StoredModelCatalog = { version: 1, ...identity, fetchedAt, models };
    await atomicWrite(this.directory, path, `${JSON.stringify(value, null, 2)}\n`);
    await this.touch(identity);
    });
  }
  private async touch(identity: ModelCatalogIdentity): Promise<void> {
    await atomicWrite(this.directory, join(this.directory, `.use-${basename(this.filePath(identity))}`), JSON.stringify({ lastUsedAt: Date.now() }));
    await atomicWrite(this.directory, join(this.directory, ".current.json"), JSON.stringify({ accountId: identity.accountId }));
  }
}

function sameIdentity(stored: StoredModelCatalog, identity: ModelCatalogIdentity): boolean {
  return (
    stored.provider === identity.provider &&
    stored.authSource === identity.authSource &&
    stored.accountId === identity.accountId &&
    stored.endpoint === identity.endpoint &&
    stored.clientVersion === identity.clientVersion
  );
}

function isStoredModelCatalog(value: unknown): value is StoredModelCatalog {
  if (!value || typeof value !== "object") return false;
  const catalog = value as Partial<StoredModelCatalog>;
  return (
    catalog.version === 1 &&
    catalog.provider === "chatgpt_subscription" &&
    catalog.authSource === "chatgpt_oauth" &&
    typeof catalog.accountId === "string" &&
    typeof catalog.endpoint === "string" &&
    typeof catalog.clientVersion === "string" &&
    typeof catalog.fetchedAt === "number" &&
    Array.isArray(catalog.models) &&
    catalog.models.every(isSubscriptionModel)
  );
}

function isSubscriptionModel(value: unknown): value is SubscriptionModel {
  if (!value || typeof value !== "object") return false;
  const model = value as Partial<SubscriptionModel>;
  return (
    typeof model.id === "string" &&
    typeof model.displayName === "string" &&
    typeof model.priority === "number" &&
    (model.contextWindow === undefined || positiveTokenCount(model.contextWindow)) &&
    (model.maxInputTokens === undefined || positiveTokenCount(model.maxInputTokens)) &&
    (model.maxOutputTokens === undefined || positiveTokenCount(model.maxOutputTokens)) &&
    (model.inputModalities === undefined || (Array.isArray(model.inputModalities) && model.inputModalities.every(value => typeof value === "string"))) &&
    (model.supportsImageDetailOriginal === undefined || typeof model.supportsImageDetailOriginal === "boolean") &&
    (model.autoCompactTokenLimit === undefined || positiveTokenCount(model.autoCompactTokenLimit)) &&
    (model.effectiveContextWindowPercent === undefined || (Number.isFinite(model.effectiveContextWindowPercent) && model.effectiveContextWindowPercent > 0 && model.effectiveContextWindowPercent <= 100)) &&
    Array.isArray(model.supportedReasoningEfforts) &&
    model.supportedReasoningEfforts.every((effort) => typeof effort === "string") &&
    (model.description === undefined || typeof model.description === "string") &&
    (model.defaultReasoningEffort === undefined || typeof model.defaultReasoningEffort === "string")
  );
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
