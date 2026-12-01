import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { MacKeychainKey, type VaultKeyProvider } from "../credentials/store.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";

export type McpAuthScheme = "Bearer" | "none";

export interface StoredMcpSecret {
  token: string;
  header: string;
  scheme: McpAuthScheme;
  updatedAt: string;
  allowedOrigin?: string;
  workspaceIdentity?: string;
}

export interface McpSecretSummary {
  configured: boolean;
  header?: string;
  scheme?: McpAuthScheme;
  updatedAt?: string;
  allowedOrigin?: string;
  originMismatch?: boolean;
}

export interface McpSecretBinding {
  targetUrl?: string;
  workspaceIdentity?: string;
}

type SecretMap = Record<string, StoredMcpSecret>;

/**
 * Encrypts remote MCP authentication tokens at rest using AES-256-GCM with the
 * master key stored in macOS Keychain. Secrets are bound to target origin and
 * workspace identity so URL edits or directory swaps never exfiltrate tokens.
 */
export class McpSecretStore {
  private readonly file: string;
  private readonly masterKey: VaultKeyProvider;
  private cachedMap: SecretMap | undefined;
  private inflightRead: Promise<SecretMap> | undefined;

  constructor(
    readonly homeDirectory = resolveSanchoHome(),
    masterKey?: VaultKeyProvider,
  ) {
    this.file = join(this.homeDirectory, "mcp-secrets.json");
    this.masterKey = masterKey ?? new MacKeychainKey(this.homeDirectory);
  }

  async summary(serverKey: string, context?: McpSecretBinding): Promise<McpSecretSummary> {
    const entries = await this.readSafe();
    const found = entries[serverKey];
    if (!found) return { configured: false };
    return buildSummary(found, context);
  }

  async summaries(): Promise<Record<string, StoredMcpSecret>> {
    return this.readSafe();
  }

  async resolveAuthHeader(
    serverKey: string,
    context?: McpSecretBinding,
  ): Promise<{ header: string; value: string; rawToken: string } | undefined> {
    const entries = await this.readCached();
    const found = entries[serverKey];
    if (!found) return undefined;
    if (found.workspaceIdentity && context?.workspaceIdentity && found.workspaceIdentity !== context.workspaceIdentity) {
      throw new Error(
        "Workspace directory identity changed since this MCP token was saved. Re-save the token in Keychain to authorize this directory.",
      );
    }
    if (found.allowedOrigin && context?.targetUrl) {
      const targetOrigin = safeOrigin(context.targetUrl);
      if (!targetOrigin || targetOrigin !== found.allowedOrigin) {
        throw new Error(
          `Saved Keychain token is bound to ${found.allowedOrigin} and will not be sent to ${targetOrigin ?? "an invalid URL"}. Re-save the token if you intentionally changed the MCP server URL.`,
        );
      }
    }
    const value = found.scheme === "Bearer" ? `Bearer ${found.token}` : found.token;
    return { header: found.header, value, rawToken: found.token };
  }

  async allSecretValues(): Promise<string[]> {
    const entries = await this.readSafe();
    const values: string[] = [];
    for (const item of Object.values(entries)) {
      if (item.token && item.token.length >= 8) values.push(item.token);
    }
    return values;
  }

  async save(
    serverKey: string,
    token: string,
    header = "Authorization",
    scheme: McpAuthScheme = "Bearer",
    binding?: McpSecretBinding,
  ): Promise<McpSecretSummary> {
    const trimmedToken = token.trim();
    if (trimmedToken.length < 8 || trimmedToken.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmedToken)) {
      throw new Error("Enter a valid single-line authentication token (8-4096 printable characters).");
    }
    const trimmedHeader = header.trim() || "Authorization";
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/.test(trimmedHeader)) {
      throw new Error("Invalid HTTP header name.");
    }
    if (scheme !== "Bearer" && scheme !== "none") {
      throw new Error("Authentication scheme must be Bearer or none.");
    }
    const allowedOrigin = binding?.targetUrl ? safeOrigin(binding.targetUrl) : undefined;
    if (binding?.targetUrl && !allowedOrigin) {
      throw new Error("Cannot bind MCP token to an invalid server URL.");
    }
    const updatedAt = new Date().toISOString();
    await this.change((entries) => {
      entries[serverKey] = {
        token: trimmedToken,
        header: trimmedHeader,
        scheme,
        updatedAt,
        ...(allowedOrigin ? { allowedOrigin } : {}),
        ...(binding?.workspaceIdentity && binding.workspaceIdentity !== "unavailable"
          ? { workspaceIdentity: binding.workspaceIdentity }
          : {}),
      };
      return true;
    });
    return {
      configured: true,
      header: trimmedHeader,
      scheme,
      updatedAt,
      ...(allowedOrigin ? { allowedOrigin } : {}),
    };
  }

  async remove(serverKey: string): Promise<boolean> {
    return this.change((entries) => {
      if (!entries[serverKey]) return false;
      delete entries[serverKey];
      return true;
    });
  }

  private async change(mutator: (entries: SecretMap) => boolean): Promise<boolean> {
    return withFileLock(this.file, async () => {
      const entries = await this.readFromDisk();
      if (!mutator(entries)) return false;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", await this.masterKey.get(true), iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
      await atomicWrite(
        this.homeDirectory,
        this.file,
        `${JSON.stringify({
          version: 1,
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
          data: encrypted.toString("base64"),
        })}\n`,
      );
      this.cachedMap = structuredClone(entries);
      return true;
    });
  }

  private async readSafe(): Promise<SecretMap> {
    try {
      return await this.readCached();
    } catch {
      return {};
    }
  }

  private async readCached(): Promise<SecretMap> {
    if (this.cachedMap) return structuredClone(this.cachedMap);
    if (this.inflightRead) return structuredClone(await this.inflightRead);
    const promise = this.readFromDisk().then((map) => {
      this.cachedMap = map;
      return map;
    });
    this.inflightRead = promise;
    try {
      return structuredClone(await promise);
    } finally {
      if (this.inflightRead === promise) {
        this.inflightRead = undefined;
      }
    }
  }

  private async readFromDisk(): Promise<SecretMap> {
    let raw: Buffer;
    try {
      raw = await readRegular(this.homeDirectory, this.file);
    } catch (error) {
      if (missing(error)) return {};
      throw error;
    }
    try {
      const envelope = JSON.parse(raw.toString("utf8")) as {
        version?: unknown;
        iv?: unknown;
        tag?: unknown;
        data?: unknown;
      };
      if (
        envelope.version !== 1 ||
        typeof envelope.iv !== "string" ||
        typeof envelope.tag !== "string" ||
        typeof envelope.data !== "string"
      ) {
        throw new Error("Unsupported MCP secret store format.");
      }
      const decipher = createDecipheriv(
        "aes-256-gcm",
        await this.masterKey.get(false),
        Buffer.from(envelope.iv, "base64"),
      );
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const parsed = JSON.parse(
        Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid MCP secret map.");
      }
      const out: SecretMap = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const rec = value as Partial<StoredMcpSecret>;
        if (
          typeof rec.token === "string" &&
          typeof rec.header === "string" &&
          (rec.scheme === "Bearer" || rec.scheme === "none") &&
          typeof rec.updatedAt === "string"
        ) {
          out[key] = {
            token: rec.token,
            header: rec.header,
            scheme: rec.scheme,
            updatedAt: rec.updatedAt,
            ...(typeof rec.allowedOrigin === "string" ? { allowedOrigin: rec.allowedOrigin } : {}),
            ...(typeof rec.workspaceIdentity === "string" ? { workspaceIdentity: rec.workspaceIdentity } : {}),
          };
        }
      }
      return out;
    } catch {
      throw new Error("Unable to read MCP secrets. Check that macOS Keychain is unlocked.");
    }
  }
}

export function buildSummary(found: StoredMcpSecret | undefined, context?: McpSecretBinding): McpSecretSummary {
  if (!found) return { configured: false };
  const currentOrigin = context?.targetUrl ? safeOrigin(context.targetUrl) : undefined;
  const originMismatch = Boolean(
    (found.allowedOrigin && currentOrigin && found.allowedOrigin !== currentOrigin) ||
      (found.workspaceIdentity && context?.workspaceIdentity && found.workspaceIdentity !== context.workspaceIdentity),
  );
  return {
    configured: true,
    header: found.header,
    scheme: found.scheme,
    updatedAt: found.updatedAt,
    ...(found.allowedOrigin ? { allowedOrigin: found.allowedOrigin } : {}),
    ...(originMismatch ? { originMismatch: true } : {}),
  };
}

function safeOrigin(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}
