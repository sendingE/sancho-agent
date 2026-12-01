import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { MacKeychainKey, type VaultKeyProvider } from "../credentials/store.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";
import { type ApiProviderId, isApiProviderId } from "./provider-presets.js";

export interface ProviderCredential {
  readonly key: string;
  readonly identity: string;
}

type ProviderKeys = Partial<Record<ApiProviderId, ProviderCredential>>;

/** Model API keys are isolated from credentials that may be delegated to tools. */
export class ProviderKeyStore {
  private readonly file: string;
  constructor(readonly home: string, private readonly masterKey: VaultKeyProvider = new MacKeychainKey(home)) {
    this.file = join(home, "model-provider-keys.json");
  }

  async configured(): Promise<ApiProviderId[]> {
    return Object.keys(await this.read()).filter(isApiProviderId);
  }

  async get(provider: ApiProviderId): Promise<ProviderCredential | undefined> {
    return (await this.read())[provider];
  }

  async save(provider: ApiProviderId, key: string): Promise<boolean> {
    const value = key.trim();
    if (!/^[\x21-\x7e]{1,4096}$/.test(value)) throw new Error("Enter a valid single-line API key.");
    return this.change((entries) => {
      if (entries[provider]?.key === value) return false;
      entries[provider] = { key: value, identity: randomUUID() };
      return true;
    });
  }

  async remove(provider: ApiProviderId): Promise<boolean> {
    return this.change((entries) => {
      if (!entries[provider]) return false;
      delete entries[provider];
      return true;
    });
  }

  private async change(update: (entries: ProviderKeys) => boolean): Promise<boolean> {
    return withFileLock(this.file, async () => {
      const entries = await this.read();
      if (!update(entries)) return false;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", await this.masterKey.get(true), iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
      await atomicWrite(this.home, this.file, JSON.stringify({
        version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"),
      }));
      return true;
    });
  }

  private async read(): Promise<ProviderKeys> {
    let raw: Buffer;
    try { raw = await readRegular(this.home, this.file); }
    catch (error) { if (missing(error)) return {}; throw error; }
    try {
      const envelope = JSON.parse(raw.toString());
      if (envelope.version !== 1) throw new Error("Unknown key store version.");
      const decipher = createDecipheriv("aes-256-gcm", await this.masterKey.get(false), Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const entries: ProviderKeys = JSON.parse(Buffer.concat([
        decipher.update(Buffer.from(envelope.data, "base64")), decipher.final(),
      ]).toString());
      if (!entries || Array.isArray(entries) || typeof entries !== "object" || !Object.entries(entries).every(
        ([id, value]) => isApiProviderId(id) && typeof value?.key === "string" && typeof value.identity === "string",
      )) throw new Error("Invalid model provider key store.");
      return entries;
    } catch {
      throw new Error("Unable to read model provider keys. Check that your Keychain is unlocked.");
    }
  }
}
