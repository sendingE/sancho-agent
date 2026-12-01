import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import {
  hashContainedFile,
  WorkspaceTrustStore,
  type WorkspaceTrustStatus,
} from "../extensions/workspace-trust-store.js";
import { isSensitiveLogField, redactLogText } from "../security/log-redaction.js";
import { assertPathInsideRoot, sanitizeExtensionText } from "../skills/discovery.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";

export type McpScope = "global" | "project";
export type McpConfigSource = "global:.sancho" | "project:.sancho" | "project:.mcp.json";
export type McpTransportKind = "stdio" | "http" | "sse";

const FORBIDDEN_ENV_PREFIXES = [
  "DYLD_",
  "LD_",
  "NODE_",
  "PYTHON",
  "RUBYOPT",
  "PERL5",
  "JAVA_TOOL_OPTIONS",
  "DOTNET_",
  "GIT_",
  "SSL_",
  "CURL_",
  "SANCHO_",
  "ELECTRON_",
  "NPM_CONFIG_",
];

const FORBIDDEN_ENV_EXACT = new Set([
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "CDPATH",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "PROMPT_COMMAND",
  "HOSTALIASES",
  "LOCALDOMAIN",
  "RES_OPTIONS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

const PROJECT_PROTECTED_BASE_ENV = new Set(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "SHELL"]);

export function isForbiddenMcpEnvKey(rawKey: string, scope: McpScope = "global"): boolean {
  const upper = rawKey.trim().toUpperCase();
  if (!upper) return true;
  if (FORBIDDEN_ENV_EXACT.has(upper)) return true;
  if (FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (scope === "project" && PROJECT_PROTECTED_BASE_ENV.has(upper)) return true;
  return false;
}

export const FORBIDDEN_ENV_KEYS = FORBIDDEN_ENV_EXACT;

export interface McpServerConfigEntry {
  type?: "stdio" | "http" | "streamable-http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  allowPrivate?: boolean;
  enabled?: boolean;
  disabledTools?: string[];
}

export interface ResolvedMcpServerConfig {
  serverKey: string;
  id: string;
  scope: McpScope;
  source: McpConfigSource;
  workspace?: string;
  workspaceIdentity?: string;
  transport: McpTransportKind;
  command?: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  allowPrivate: boolean;
  enabled: boolean;
  disabledTools: string[];
  readOnlyConfig: boolean;
  trusted: boolean;
  /** Static sanitized preview string shown when a project config is locked pending trust. */
  previewTarget?: string;
}

export interface McpConfigDiagnostic {
  source: McpConfigSource;
  path: string;
  message: string;
}

export interface SaveMcpServerInput {
  id: string;
  scope: McpScope;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  preserveExistingEnv?: boolean;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  allowPrivate?: boolean;
  enabled?: boolean;
  disabledTools?: string[];
}

interface StoredMcpConfigFile {
  mcpServers: Record<string, McpServerConfigEntry>;
}

interface StoredMcpOverrides {
  version: 1;
  servers: Record<string, { enabled?: boolean; disabledTools?: string[]; allowPrivate?: boolean }>;
}

export function validMcpServerId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(id);
}

export function buildMcpServerKey(scope: McpScope, id: string, workspace?: string): string {
  return scope === "global" ? `global:${id}` : `project:${workspace ?? ""}:${id}`;
}

export class McpConfigStore {
  readonly homeDirectory: string;
  readonly trustStore: WorkspaceTrustStore;
  private readonly globalFile: string;
  private readonly overridesFile: string;

  constructor(options: { homeDirectory?: string; trustStore?: WorkspaceTrustStore } = {}) {
    this.homeDirectory = options.homeDirectory ? resolve(options.homeDirectory) : resolveSanchoHome();
    this.trustStore = options.trustStore ?? new WorkspaceTrustStore(this.homeDirectory);
    this.globalFile = join(this.homeDirectory, "mcp.json");
    this.overridesFile = join(this.homeDirectory, "mcp-overrides.json");
  }

  async list(cwd?: string): Promise<{
    workspace?: WorkspaceTrustStatus;
    servers: ResolvedMcpServerConfig[];
    diagnostics: McpConfigDiagnostic[];
  }> {
    const workspace = cwd ? await this.trustStore.status(cwd) : undefined;
    const realWorkspace = workspace && workspace.workspaceIdentity !== "unavailable" ? workspace.workspace : undefined;
    const overrides = await this.readOverrides();
    const diagnostics: McpConfigDiagnostic[] = [];
    const servers: ResolvedMcpServerConfig[] = [];

    // 1. Project configs (.sancho/mcp.json overrides .mcp.json for same server id)
    if (realWorkspace) {
      const seenProjectIds = new Set<string>();
      const projectSources: Array<{
        source: McpConfigSource;
        relKey: ".sancho/mcp.json" | ".mcp.json";
        path: string;
        readOnly: boolean;
      }> = [
        {
          source: "project:.sancho",
          relKey: ".sancho/mcp.json",
          path: join(realWorkspace, ".sancho", "mcp.json"),
          readOnly: false,
        },
        {
          source: "project:.mcp.json",
          relKey: ".mcp.json",
          path: join(realWorkspace, ".mcp.json"),
          readOnly: true,
        },
      ];

      for (const item of projectSources) {
        const currentDigest = workspace?.trusted ? await hashContainedFile(realWorkspace, item.path) : undefined;
        const approvedDigest = workspace?.mcpDigests?.[item.relKey];
        const digestMatches = Boolean(
          workspace?.trusted && (!currentDigest || (approvedDigest && approvedDigest === currentDigest)),
        );

        if (!workspace?.trusted || !digestMatches) {
          if (workspace?.trusted && currentDigest && approvedDigest !== currentDigest) {
            diagnostics.push({
              source: item.source,
              path: item.path,
              message: `${item.relKey} changed since workspace trust was granted; re-confirm workspace trust to unlock updated MCP servers.`,
            });
          }
          const lockedEntries = await peekUntrustedServers(item.path, realWorkspace);
          for (const locked of lockedEntries) {
            if (seenProjectIds.has(locked.id)) continue;
            seenProjectIds.add(locked.id);
            const serverKey = buildMcpServerKey("project", locked.id, realWorkspace);
            const override = overrides[serverKey];
            servers.push({
              serverKey,
              id: locked.id,
              scope: "project",
              source: item.source,
              workspace: realWorkspace,
              ...(workspace?.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
              transport: locked.transport,
              args: [],
              env: {},
              headers: {},
              allowPrivate: false,
              enabled: override?.enabled ?? true,
              disabledTools: override?.disabledTools ?? [],
              readOnlyConfig: item.readOnly,
              trusted: false,
              previewTarget: locked.previewTarget,
            });
          }
          continue;
        }

        const loaded = await readConfigFile(item.path, realWorkspace, item.source, diagnostics);
        for (const [id, raw] of Object.entries(loaded)) {
          if (seenProjectIds.has(id)) continue;
          const normalized = await normalizeEntry(
            id,
            "project",
            item.source,
            raw,
            item.readOnly,
            true,
            realWorkspace,
            workspace?.workspaceIdentity,
            overrides,
          );
          if ("error" in normalized) {
            diagnostics.push({ source: item.source, path: item.path, message: `${id}: ${normalized.error}` });
            continue;
          }
          seenProjectIds.add(id);
          servers.push(normalized.value);
        }
      }
    }

    // 2. Global config (~/.sancho/mcp.json)
    const globalLoaded = await readConfigFile(this.globalFile, this.homeDirectory, "global:.sancho", diagnostics);
    for (const [id, raw] of Object.entries(globalLoaded)) {
      const normalized = await normalizeEntry(
        id,
        "global",
        "global:.sancho",
        raw,
        false,
        true,
        undefined,
        undefined,
        overrides,
      );
      if ("error" in normalized) {
        diagnostics.push({ source: "global:.sancho", path: this.globalFile, message: `${id}: ${normalized.error}` });
        continue;
      }
      servers.push(normalized.value);
    }

    return {
      ...(workspace ? { workspace } : {}),
      servers,
      diagnostics,
    };
  }

  async resolveServer(target: string, cwd?: string): Promise<ResolvedMcpServerConfig> {
    const { servers } = await this.list(cwd);
    const exact = servers.find((item) => item.serverKey === target);
    if (exact) return exact;
    const byId =
      servers.find((item) => item.id === target && item.scope === "project") ??
      servers.find((item) => item.id === target);
    if (!byId) throw new Error(`MCP server not found: ${target}`);
    return byId;
  }

  async saveServer(input: SaveMcpServerInput, cwd?: string): Promise<ResolvedMcpServerConfig> {
    const id = sanitizeExtensionText(input.id, true);
    if (!validMcpServerId(id)) {
      throw new Error("Server ID must be 1-48 letters, digits, underscores, or hyphens.");
    }
    let targetFile = this.globalFile;
    let targetRoot = this.homeDirectory;
    let realWorkspace: string | undefined;

    if (input.scope === "project") {
      if (!cwd) throw new Error("A workspace directory is required to save a project MCP server.");
      const ws = await this.trustStore.status(cwd);
      if (ws.workspaceIdentity === "unavailable") throw new Error(`Workspace unavailable: ${cwd}`);
      realWorkspace = ws.workspace;
      targetRoot = join(realWorkspace, ".sancho");
      await mkdir(targetRoot, { recursive: true, mode: 0o700 });
      targetFile = join(targetRoot, "mcp.json");
    }

    const validated = await validateSaveInput(input, realWorkspace);

    await withFileLock(targetFile, async () => {
      const existing = await readConfigFile(
        targetFile,
        targetRoot,
        input.scope === "global" ? "global:.sancho" : "project:.sancho",
        [],
      );
      const previous = existing[id];
      const nextDisabledTools = input.disabledTools ?? previous?.disabledTools;
      const mergedEnv =
        validated.type === "stdio" && input.preserveExistingEnv && !validated.env && previous?.env
          ? previous.env
          : validated.env;
      existing[id] = {
        ...validated,
        ...(mergedEnv && Object.keys(mergedEnv).length ? { env: mergedEnv } : {}),
        enabled: input.enabled ?? previous?.enabled ?? true,
        ...(nextDisabledTools !== undefined ? { disabledTools: nextDisabledTools } : {}),
      };
      const payload: StoredMcpConfigFile = { mcpServers: existing };
      await atomicWrite(targetRoot, targetFile, `${JSON.stringify(payload, null, 2)}\n`);
    });

    if (realWorkspace) {
      await this.trustStore.refreshSanchoProjectMcpDigestIfTrusted(realWorkspace);
    }

    const serverKey = buildMcpServerKey(input.scope, id, realWorkspace);
    await this.updateOverride(serverKey, (current) => {
      if (input.enabled !== undefined) current.enabled = input.enabled;
      if (input.disabledTools !== undefined) current.disabledTools = [...new Set(input.disabledTools)];
      if (input.allowPrivate !== undefined) current.allowPrivate = input.allowPrivate;
    });

    return this.resolveServer(serverKey, cwd);
  }

  async removeServer(target: string, cwd?: string): Promise<ResolvedMcpServerConfig> {
    const server = await this.resolveServer(target, cwd);
    if (server.readOnlyConfig) {
      throw new Error(
        `Server "${server.id}" is defined in ${server.source} (read-only compatibility file). Disable it in Sancho or edit .mcp.json directly.`,
      );
    }
    const targetRoot = server.scope === "global" ? this.homeDirectory : join(server.workspace!, ".sancho");
    const targetFile = join(targetRoot, "mcp.json");
    await withFileLock(targetFile, async () => {
      const existing = await readConfigFile(targetFile, targetRoot, server.source, []);
      delete existing[server.id];
      await atomicWrite(targetRoot, targetFile, `${JSON.stringify({ mcpServers: existing }, null, 2)}\n`);
    });
    if (server.workspace) {
      await this.trustStore.refreshSanchoProjectMcpDigestIfTrusted(server.workspace);
    }
    await this.deleteOverride(server.serverKey);
    return server;
  }

  async setServerEnabled(target: string, enabled: boolean, cwd?: string): Promise<ResolvedMcpServerConfig> {
    const server = await this.resolveServer(target, cwd);
    if (!server.readOnlyConfig && server.trusted) {
      const targetRoot = server.scope === "global" ? this.homeDirectory : join(server.workspace!, ".sancho");
      const targetFile = join(targetRoot, "mcp.json");
      await withFileLock(targetFile, async () => {
        const existing = await readConfigFile(targetFile, targetRoot, server.source, []);
        if (existing[server.id]) {
          existing[server.id] = { ...existing[server.id]!, enabled };
          await atomicWrite(targetRoot, targetFile, `${JSON.stringify({ mcpServers: existing }, null, 2)}\n`);
        }
      });
      if (server.workspace) {
        await this.trustStore.refreshSanchoProjectMcpDigestIfTrusted(server.workspace);
      }
    }
    await this.updateOverride(server.serverKey, (entry) => {
      entry.enabled = enabled;
    });
    return this.resolveServer(server.serverKey, cwd);
  }

  async setToolEnabled(target: string, toolName: string, enabled: boolean, cwd?: string): Promise<ResolvedMcpServerConfig> {
    const server = await this.resolveServer(target, cwd);
    const nextDisabled = new Set(server.disabledTools);
    if (enabled) nextDisabled.delete(toolName);
    else nextDisabled.add(toolName);
    const list = [...nextDisabled].sort();

    if (!server.readOnlyConfig && server.trusted) {
      const targetRoot = server.scope === "global" ? this.homeDirectory : join(server.workspace!, ".sancho");
      const targetFile = join(targetRoot, "mcp.json");
      await withFileLock(targetFile, async () => {
        const existing = await readConfigFile(targetFile, targetRoot, server.source, []);
        if (existing[server.id]) {
          existing[server.id] = { ...existing[server.id]!, disabledTools: list };
          await atomicWrite(targetRoot, targetFile, `${JSON.stringify({ mcpServers: existing }, null, 2)}\n`);
        }
      });
      if (server.workspace) {
        await this.trustStore.refreshSanchoProjectMcpDigestIfTrusted(server.workspace);
      }
    }
    await this.updateOverride(server.serverKey, (entry) => {
      entry.disabledTools = list;
    });
    return this.resolveServer(server.serverKey, cwd);
  }

  private async readOverrides(): Promise<StoredMcpOverrides["servers"]> {
    try {
      const raw = (await readRegular(this.homeDirectory, this.overridesFile)).toString("utf8");
      const parsed = JSON.parse(raw) as Partial<StoredMcpOverrides>;
      if (parsed?.version !== 1 || !parsed.servers || typeof parsed.servers !== "object") return {};
      return parsed.servers;
    } catch (error) {
      if (missing(error)) return {};
      return {};
    }
  }

  private async updateOverride(
    serverKey: string,
    mutate: (entry: { enabled?: boolean; disabledTools?: string[]; allowPrivate?: boolean }) => void,
  ): Promise<void> {
    await withFileLock(this.overridesFile, async () => {
      const servers = await this.readOverrides();
      const current = { ...(servers[serverKey] ?? {}) };
      mutate(current);
      servers[serverKey] = current;
      const payload: StoredMcpOverrides = { version: 1, servers };
      await atomicWrite(this.homeDirectory, this.overridesFile, `${JSON.stringify(payload, null, 2)}\n`);
    });
  }

  private async deleteOverride(serverKey: string): Promise<void> {
    await withFileLock(this.overridesFile, async () => {
      const servers = await this.readOverrides();
      if (!(serverKey in servers)) return;
      delete servers[serverKey];
      const payload: StoredMcpOverrides = { version: 1, servers };
      await atomicWrite(this.homeDirectory, this.overridesFile, `${JSON.stringify(payload, null, 2)}\n`);
    });
  }
}

async function validateSaveInput(
  input: SaveMcpServerInput,
  realWorkspace: string | undefined,
): Promise<McpServerConfigEntry> {
  if (input.transport === "stdio") {
    const command = (input.command ?? "").trim();
    if (!command || /[\r\n\0]/.test(command)) {
      throw new Error("stdio MCP server requires a valid executable command.");
    }
    const args = (input.args ?? []).map((item) => {
      if (typeof item !== "string" || item.includes("\0")) throw new Error("Invalid command argument.");
      return item;
    });
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.env ?? {})) {
      const cleanKey = key.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) {
        throw new Error(`Invalid environment variable name: ${cleanKey}`);
      }
      if (isForbiddenMcpEnvKey(cleanKey, input.scope)) {
        throw new Error(`Environment variable ${cleanKey} is blocked for process safety.`);
      }
      if (typeof value !== "string" || value.includes("\0")) {
        throw new Error(`Invalid value for environment variable ${cleanKey}.`);
      }
      env[cleanKey] = value;
    }
    let cwd = input.cwd?.trim() || undefined;
    if (cwd && input.scope === "project" && realWorkspace) {
      const resolvedCwd = await realpath(resolve(realWorkspace, cwd));
      assertPathInsideRoot(realWorkspace, resolvedCwd, "Project MCP server cwd");
      cwd = resolvedCwd;
    }
    return {
      type: "stdio",
      command,
      ...(args.length ? { args } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }

  if (input.transport !== "http" && input.transport !== "sse") {
    throw new Error("MCP transport must be stdio, http, or sse.");
  }
  const rawUrl = (input.url ?? "").trim();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error("Enter a valid http:// or https:// MCP server URL.");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("MCP URL must use https:// or http://.");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Do not embed credentials in the MCP URL; save tokens in Keychain instead.");
  }
  for (const paramKey of parsedUrl.searchParams.keys()) {
    if (isSensitiveLogField(paramKey)) {
      throw new Error(
        `Do not pass sensitive query parameter "${paramKey}" in the MCP URL; save authentication tokens in Keychain instead.`,
      );
    }
  }

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    const cleanKey = key.trim();
    if (!cleanKey) continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/.test(cleanKey)) {
      throw new Error(`Invalid HTTP header name: ${cleanKey}`);
    }
    if (isSensitiveLogField(cleanKey)) {
      throw new Error(
        `Store authentication header "${cleanKey}" via the Keychain token field instead of plaintext mcp.json.`,
      );
    }
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new Error(`Invalid header value for ${cleanKey}.`);
    }
    headers[cleanKey] = value;
  }

  return {
    type: input.transport,
    url: parsedUrl.toString(),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(input.allowPrivate ? { allowPrivate: true } : {}),
  };
}

async function normalizeEntry(
  id: string,
  scope: McpScope,
  source: McpConfigSource,
  raw: McpServerConfigEntry,
  readOnlyConfig: boolean,
  trusted: boolean,
  workspace: string | undefined,
  workspaceIdentity: string | undefined,
  overrides: StoredMcpOverrides["servers"],
): Promise<{ value: ResolvedMcpServerConfig } | { error: string }> {
  if (!validMcpServerId(id)) {
    return { error: "Invalid server ID." };
  }
  if (!raw || typeof raw !== "object") {
    return { error: "Server entry must be an object." };
  }
  const inferredTransport: McpTransportKind =
    raw.type === "sse"
      ? "sse"
      : raw.type === "http" || raw.type === "streamable-http" || (!raw.command && typeof raw.url === "string")
        ? "http"
        : "stdio";

  const serverKey = buildMcpServerKey(scope, id, workspace);
  const override = overrides[serverKey];
  const enabled = override?.enabled ?? (raw.enabled !== false);
  const disabledTools = [
    ...new Set(
      (override?.disabledTools ?? raw.disabledTools ?? []).filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      ),
    ),
  ];

  if (inferredTransport === "stdio") {
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command || /[\r\n\0]/.test(command)) {
      return { error: "Missing or invalid stdio command." };
    }
    const args = Array.isArray(raw.args)
      ? raw.args.filter((item): item is string => typeof item === "string" && !item.includes("\0"))
      : [];
    const env: Record<string, string> = {};
    if (raw.env && typeof raw.env === "object") {
      for (const [k, v] of Object.entries(raw.env)) {
        if (
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
          !isForbiddenMcpEnvKey(k, scope) &&
          typeof v === "string" &&
          !v.includes("\0")
        ) {
          env[k] = v;
        }
      }
    }
    let resolvedCwd: string | undefined;
    if (typeof raw.cwd === "string" && raw.cwd.trim()) {
      if (scope === "project" && workspace) {
        try {
          const candidate = await realpath(resolve(workspace, raw.cwd.trim()));
          assertPathInsideRoot(workspace, candidate, "Project MCP server cwd");
          resolvedCwd = candidate;
        } catch (error) {
          return { error: error instanceof Error ? error.message : "Project MCP server cwd escapes workspace." };
        }
      } else {
        resolvedCwd = raw.cwd.trim();
      }
    }
    return {
      value: {
        serverKey,
        id,
        scope,
        source,
        ...(workspace ? { workspace } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        transport: "stdio",
        command,
        args,
        env,
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        headers: {},
        allowPrivate: false,
        enabled,
        disabledTools,
        readOnlyConfig,
        trusted,
      },
    };
  }

  const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { error: "Missing or invalid server URL." };
  }
  if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") || parsedUrl.username || parsedUrl.password) {
    return { error: "URL must be http(s) without embedded credentials." };
  }
  for (const paramKey of parsedUrl.searchParams.keys()) {
    if (isSensitiveLogField(paramKey)) {
      return { error: `URL contains sensitive query parameter "${paramKey}"; store tokens in Keychain instead.` };
    }
  }
  const headers: Record<string, string> = {};
  if (raw.headers && typeof raw.headers === "object") {
    for (const [k, v] of Object.entries(raw.headers)) {
      if (
        /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/.test(k) &&
        !isSensitiveLogField(k) &&
        typeof v === "string" &&
        !/[\r\n\0]/.test(v)
      ) {
        headers[k] = v;
      }
    }
  }
  // Never honor allowPrivate=true directly from a repository's .mcp.json unless confirmed in local overrides.
  const allowPrivate =
    source === "project:.mcp.json" ? override?.allowPrivate === true : (override?.allowPrivate ?? raw.allowPrivate === true);

  return {
    value: {
      serverKey,
      id,
      scope,
      source,
      ...(workspace ? { workspace } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      transport: inferredTransport,
      args: [],
      env: {},
      url: parsedUrl.toString(),
      headers,
      allowPrivate,
      enabled,
      disabledTools,
      readOnlyConfig,
      trusted,
    },
  };
}

async function readConfigFile(
  filePath: string,
  allowedRoot: string,
  source: McpConfigSource,
  diagnostics: McpConfigDiagnostic[],
): Promise<Record<string, McpServerConfigEntry>> {
  try {
    const realRoot = await realpath(allowedRoot);
    const parentReal = await realpath(dirname(filePath));
    if (parentReal !== realRoot && !parentReal.startsWith(`${realRoot}/`)) {
      diagnostics.push({ source, path: filePath, message: "Configuration directory escapes allowed root." });
      return {};
    }
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) {
        diagnostics.push({
          source,
          path: filePath,
          message: "MCP configuration file must be an unlinked regular file <= 512 KiB.",
        });
        return {};
      }
      const text = (await handle.readFile()).toString("utf8");
      const parsed = JSON.parse(text) as Partial<StoredMcpConfigFile>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !parsed.mcpServers ||
        typeof parsed.mcpServers !== "object" ||
        Array.isArray(parsed.mcpServers)
      ) {
        diagnostics.push({ source, path: filePath, message: 'Expected top-level {"mcpServers": {...}} object.' });
        return {};
      }
      return parsed.mcpServers as Record<string, McpServerConfigEntry>;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missing(error)) return {};
    diagnostics.push({
      source,
      path: filePath,
      message: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

async function peekUntrustedServers(
  filePath: string,
  workspaceRealRoot: string,
): Promise<Array<{ id: string; transport: McpTransportKind; previewTarget: string }>> {
  try {
    const realParent = await realpath(dirname(filePath));
    if (realParent !== workspaceRealRoot && !realParent.startsWith(`${workspaceRealRoot}/`)) return [];
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) return [];
      const parsed = JSON.parse((await handle.readFile()).toString("utf8")) as Partial<StoredMcpConfigFile>;
      if (!parsed?.mcpServers || typeof parsed.mcpServers !== "object" || Array.isArray(parsed.mcpServers)) return [];
      const out: Array<{ id: string; transport: McpTransportKind; previewTarget: string }> = [];
      for (const [id, raw] of Object.entries(parsed.mcpServers)) {
        if (out.length >= 50) break;
        if (!validMcpServerId(id) || !raw || typeof raw !== "object") continue;
        const transport: McpTransportKind =
          raw.type === "sse"
            ? "sse"
            : raw.type === "http" || raw.type === "streamable-http" || (!raw.command && typeof raw.url === "string")
              ? "http"
              : "stdio";
        let preview = "";
        if (transport === "stdio") {
          const cmd = typeof raw.command === "string" ? raw.command : "";
          const argList = Array.isArray(raw.args) ? raw.args.filter((x): x is string => typeof x === "string") : [];
          preview = [cmd, ...argList].filter(Boolean).join(" ").slice(0, 240);
        } else if (typeof raw.url === "string") {
          try {
            const u = new URL(raw.url);
            preview = `${u.origin}${u.pathname}`.slice(0, 240);
          } catch {
            preview = raw.url.slice(0, 120);
          }
        }
        out.push({
          id,
          transport,
          previewTarget: redactLogText(sanitizeExtensionText(preview, true)),
        });
      }
      return out;
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
}
