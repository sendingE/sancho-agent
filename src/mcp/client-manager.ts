import { createHash } from "node:crypto";
import type { FunctionToolDefinition, JsonObject } from "../core/types.js";
import { redact } from "../credentials/store.js";
import type { WorkspaceTrustStatus } from "../extensions/workspace-trust-store.js";
import { isSensitiveLogField, redactLogText, safeDiagnostic } from "../security/log-redaction.js";
import { sanitizeExtensionText } from "../skills/discovery.js";
import { SANCHO_VERSION } from "../version.js";
import {
  McpConfigStore,
  type McpConfigDiagnostic,
  type McpConfigSource,
  type McpScope,
  type McpTransportKind,
  type ResolvedMcpServerConfig,
} from "./config-store.js";
import { McpHttpTransport } from "./http-transport.js";
import { buildSummary, McpSecretStore, type McpSecretSummary } from "./secret-store.js";
import { McpStdioTransport, type McpTransport } from "./stdio-transport.js";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_TOOLS_PER_SERVER = 128;
const MAX_TOOL_SCHEMA_BYTES = 32 * 1024;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface DiscoveredMcpTool {
  qualifiedName: string;
  serverKey: string;
  serverId: string;
  serverScope: McpScope;
  serverTransport: McpTransportKind;
  serverTarget: string;
  originalName: string;
  description: string;
  inputSchema: JsonObject;
  enabled: boolean;
  /** Untrusted server-reported hints — display only, never bypasses approval! */
  annotations?: McpToolAnnotations;
}

export type McpServerStatus = "connected" | "disabled" | "untrusted_locked" | "error" | "disconnected";

export interface McpServerStateView {
  serverKey: string;
  id: string;
  scope: McpScope;
  source: McpConfigSource;
  transport: McpTransportKind;
  activeTransport?: "stdio" | "streamable-http" | "sse";
  targetSummary: string;
  previewTarget?: string;
  command?: string;
  args: string[];
  envKeys: string[];
  cwd?: string;
  url?: string;
  headers: Record<string, string>;
  allowPrivate: boolean;
  enabled: boolean;
  readOnlyConfig: boolean;
  trusted: boolean;
  status: McpServerStatus;
  serverInfo?: { name: string; version: string; protocolVersion?: string };
  secret: McpSecretSummary;
  tools: DiscoveredMcpTool[];
  diagnostics: string[];
  error?: string;
}

export interface McpInspectionResult {
  workspace?: WorkspaceTrustStatus;
  servers: McpServerStateView[];
  diagnostics: McpConfigDiagnostic[];
}

export interface McpTestResult {
  ok: boolean;
  latencyMs: number;
  server: McpServerStateView;
}

interface ActiveConnection {
  serverKey: string;
  configSignature: string;
  config: ResolvedMcpServerConfig;
  transport: McpTransport;
  serverInfo: { name: string; version: string; protocolVersion?: string };
  rawTools: Array<{
    originalName: string;
    description: string;
    inputSchema: JsonObject;
    annotations?: McpToolAnnotations;
  }>;
}

export function qualifyMcpToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 28) || "server";
  const safeTool = toolName.replace(/[^A-Za-z0-9_-]/g, "_") || "tool";
  const candidate = `mcp__${safeServer}__${safeTool}`;
  const unambiguous =
    !serverId.includes("__") &&
    !toolName.includes("__") &&
    candidate.length <= 64 &&
    `mcp__${serverId}__${toolName}` === candidate;
  if (unambiguous) {
    return candidate;
  }
  const hash = createHash("sha256").update(`${serverId}\0${toolName}`).digest("hex").slice(0, 8);
  const prefix = candidate.slice(0, 55).replace(/_+$/, "");
  return `${prefix}_${hash}`;
}

export function isMcpToolName(name: string): boolean {
  return name.startsWith("mcp__");
}

export class McpClientManager {
  readonly configStore: McpConfigStore;
  readonly secretStore: McpSecretStore;
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly connecting = new Map<
    string,
    { promise: Promise<ActiveConnection>; abort: AbortController; workspace?: string }
  >();
  private readonly lastErrors = new Map<
    string,
    { signature: string; error: string; diagnostics: string[]; failedAt: number }
  >();
  private readonly onChanged: (() => void) | undefined;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(
    options: {
      configStore?: McpConfigStore;
      secretStore?: McpSecretStore;
      homeDirectory?: string;
      fetchImpl?: typeof fetch;
      onChanged?: () => void;
    } = {},
  ) {
    this.configStore =
      options.configStore ??
      new McpConfigStore(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {});
    this.secretStore = options.secretStore ?? new McpSecretStore(this.configStore.homeDirectory);
    this.fetchImpl = options.fetchImpl;
    this.onChanged = options.onChanged;
  }

  async inspect(
    cwd?: string,
    connectEnabled = false,
    forceRetry = false,
    canConnectUrl?: (url: string) => boolean,
  ): Promise<McpInspectionResult> {
    const [{ workspace, servers, diagnostics }, rawSecrets] = await Promise.all([
      this.configStore.list(cwd),
      this.secretStore.summaries(),
    ]);

    const secretSummaries: Record<string, McpSecretSummary> = {};
    for (const srv of servers) {
      secretSummaries[srv.serverKey] = buildSummary(rawSecrets[srv.serverKey], {
        ...(srv.url ? { targetUrl: srv.url } : {}),
        ...(srv.workspaceIdentity ? { workspaceIdentity: srv.workspaceIdentity } : {}),
      });
    }

    // Disconnect any cached connection whose server was removed, disabled, lost workspace trust, or violated network rules
    const validKeys = new Set(servers.filter((s) => s.enabled && s.trusted).map((s) => s.serverKey));
    for (const [key, conn] of this.connections) {
      const matching = servers.find((s) => s.serverKey === key);
      if (
        matching &&
        (!matching.enabled ||
          !matching.trusted ||
          (matching.url && canConnectUrl && !canConnectUrl(matching.url)) ||
          configSignature(matching, secretSummaries[key]) !== conn.configSignature)
      ) {
        await this.disconnect(key);
      } else if (!validKeys.has(key) && (!cwd || conn.config.workspace === workspace?.workspace)) {
        if (matching) await this.disconnect(key);
      }
    }

    if (connectEnabled) {
      await Promise.allSettled(
        servers
          .filter((s) => s.enabled && s.trusted && (!s.url || !canConnectUrl || canConnectUrl(s.url)))
          .map((s) => this.ensureConnected(s, secretSummaries[s.serverKey], forceRetry)),
      );
    }

    const views = servers.map((server) =>
      this.buildServerView(server, secretSummaries[server.serverKey] ?? { configured: false }),
    );
    return {
      ...(workspace ? { workspace } : {}),
      servers: views,
      diagnostics,
    };
  }

  async activeToolDefinitions(
    cwd: string,
    options: { canConnectUrl?: (url: string) => boolean } = {},
  ): Promise<FunctionToolDefinition[]> {
    const { servers } = await this.inspect(cwd, true, false, options.canConnectUrl);
    const definitions: FunctionToolDefinition[] = [];
    const seenNames = new Set<string>();
    // servers are already ordered project-first (.sancho > .mcp.json > global:.sancho),
    // so seenNames ensures project servers cleanly shadow same-named global tools without API 400 collisions.
    for (const server of servers) {
      if (server.status !== "connected" || !server.enabled || !server.trusted) continue;
      if (server.url && options.canConnectUrl && !options.canConnectUrl(server.url)) continue;
      for (const tool of server.tools) {
        if (!tool.enabled || seenNames.has(tool.qualifiedName)) continue;
        seenNames.add(tool.qualifiedName);
        const prefix = `[MCP ${server.id}] `;
        const desc = tool.description
          ? `${prefix}${tool.description}`
          : `${prefix}Invoke ${tool.originalName} on MCP server ${server.id}.`;
        definitions.push({
          type: "function",
          name: tool.qualifiedName,
          description: desc.slice(0, 2048),
          parameters: tool.inputSchema,
          strict: false,
        });
      }
    }
    return definitions;
  }

  async resolveToolForCall(
    qualifiedName: string,
    cwd: string,
    canConnectUrl?: (url: string) => boolean,
  ): Promise<DiscoveredMcpTool> {
    // Resolve deterministically against `cwd`'s server hierarchy (never a global cross-workspace map)
    let inspection = await this.inspect(cwd, false, false, canConnectUrl);
    let resolved = findWinningToolInViews(inspection.servers, qualifiedName);
    if (!resolved) {
      inspection = await this.inspect(cwd, true, false, canConnectUrl);
      resolved = findWinningToolInViews(inspection.servers, qualifiedName);
    }
    if (!resolved) {
      throw new Error(`Unknown or disconnected MCP tool: ${qualifiedName}`);
    }
    const { server, tool } = resolved;
    if (!server.trusted) {
      throw new Error(`MCP server "${server.id}" belongs to an untrusted workspace (${cwd}).`);
    }
    if (!server.enabled) {
      throw new Error(`MCP server "${server.id}" is disabled.`);
    }
    if (!tool.enabled) {
      throw new Error(`MCP tool "${tool.originalName}" on server "${server.id}" is disabled.`);
    }
    if (server.url && canConnectUrl && !canConnectUrl(server.url)) {
      throw new Error(`Workspace network rules block MCP server "${server.id}" (${server.url}).`);
    }
    return tool;
  }

  async executeToolCall(
    qualifiedName: string,
    args: JsonObject,
    cwd: string,
    signal?: AbortSignal,
    extraSecrets: readonly string[] = [],
    canConnectUrl?: (url: string) => boolean,
  ): Promise<{ ok: boolean; output: string }> {
    const tool = await this.resolveToolForCall(qualifiedName, cwd, canConnectUrl);
    const { servers } = await this.configStore.list(cwd);
    const serverConfig = servers.find((item) => item.serverKey === tool.serverKey);
    if (!serverConfig || !serverConfig.trusted || !serverConfig.enabled) {
      throw new Error(`MCP server "${tool.serverId}" is no longer enabled or trusted.`);
    }
    const secretSummary = await this.secretStore.summary(serverConfig.serverKey, {
      ...(serverConfig.url ? { targetUrl: serverConfig.url } : {}),
      ...(serverConfig.workspaceIdentity ? { workspaceIdentity: serverConfig.workspaceIdentity } : {}),
    });
    const conn = await this.ensureConnected(serverConfig, secretSummary, false);

    const rawResult = (await conn.transport.request(
      "tools/call",
      { name: tool.originalName, arguments: args },
      signal,
      60_000,
    )) as { content?: unknown; structuredContent?: unknown; isError?: unknown } | undefined;

    const mcpSecrets = await this.secretStore.allSecretValues();
    const envSecrets = Object.entries(serverConfig.env)
      .filter(([key, val]) => isSensitiveLogField(key) && val.length >= 8)
      .map(([, val]) => val);
    const allSecrets = [...mcpSecrets, ...envSecrets, ...extraSecrets];
    const formatted = formatMcpToolResult(rawResult);
    const redacted = redactLogText(redact(formatted, allSecrets));
    const isError = Boolean(rawResult && typeof rawResult === "object" && rawResult.isError === true);
    return {
      ok: !isError,
      output: redacted,
    };
  }

  async testServer(target: string, cwd?: string): Promise<McpTestResult> {
    const started = performance.now();
    const server = await this.configStore.resolveServer(target, cwd);
    if (!server.trusted) {
      throw new Error("Trust workspace extensions first before connecting to a project-scoped MCP server.");
    }
    await this.disconnect(server.serverKey);
    const secret = await this.secretStore.summary(server.serverKey, {
      ...(server.url ? { targetUrl: server.url } : {}),
      ...(server.workspaceIdentity ? { workspaceIdentity: server.workspaceIdentity } : {}),
    });
    try {
      const abort = new AbortController();
      await this.connectFresh(server, secret, abort.signal);
      const inspection = await this.inspect(cwd, false);
      const view = inspection.servers.find((s) => s.serverKey === server.serverKey)!;
      return {
        ok: true,
        latencyMs: Math.round(performance.now() - started),
        server: view,
      };
    } catch (error) {
      const inspection = await this.inspect(cwd, false);
      const view = inspection.servers.find((s) => s.serverKey === server.serverKey)!;
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        server: {
          ...view,
          status: "error",
          error: safeDiagnostic(error),
        },
      };
    }
  }

  async disconnect(serverKey: string): Promise<void> {
    this.lastErrors.delete(serverKey);
    const inflight = this.connecting.get(serverKey);
    if (inflight) {
      this.connecting.delete(serverKey);
      inflight.abort.abort(new Error("MCP server disconnected during handshake."));
    }
    const active = this.connections.get(serverKey);
    this.connections.delete(serverKey);
    if (active) {
      await active.transport.close().catch(() => undefined);
    }
  }

  async disconnectWorkspace(workspace: string): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const [key, inflight] of this.connecting) {
      if (inflight.workspace === workspace) {
        this.connecting.delete(key);
        inflight.abort.abort(new Error("Workspace trust revoked during MCP handshake."));
      }
    }
    for (const [key, conn] of this.connections) {
      if (conn.config.workspace === workspace) {
        tasks.push(this.disconnect(key));
      }
    }
    await Promise.allSettled(tasks);
  }

  async closeAll(): Promise<void> {
    for (const [, inflight] of this.connecting) {
      inflight.abort.abort(new Error("MCP client manager shutting down."));
    }
    this.connecting.clear();
    const keys = [...this.connections.keys()];
    await Promise.allSettled(keys.map((key) => this.disconnect(key)));
  }

  private async ensureConnected(
    server: ResolvedMcpServerConfig,
    secret: McpSecretSummary | undefined,
    forceRetry = false,
  ): Promise<ActiveConnection> {
    const sig = configSignature(server, secret);
    const existing = this.connections.get(server.serverKey);
    if (existing && existing.configSignature === sig) {
      return existing;
    }
    const inflight = this.connecting.get(server.serverKey);
    if (inflight) return inflight.promise;
    if (!forceRetry) {
      const priorError = this.lastErrors.get(server.serverKey);
      if (priorError && priorError.signature === sig && Date.now() - priorError.failedAt < 10_000) {
        throw new Error(priorError.error);
      }
    }
    const abort = new AbortController();
    const promise = this.connectFresh(server, secret, abort.signal);
    this.connecting.set(server.serverKey, {
      promise,
      abort,
      ...(server.workspace ? { workspace: server.workspace } : {}),
    });
    try {
      return await promise;
    } finally {
      if (this.connecting.get(server.serverKey)?.promise === promise) {
        this.connecting.delete(server.serverKey);
      }
    }
  }

  private async connectFresh(
    server: ResolvedMcpServerConfig,
    secret: McpSecretSummary | undefined,
    signal: AbortSignal,
  ): Promise<ActiveConnection> {
    const existing = this.connections.get(server.serverKey);
    if (existing) {
      this.connections.delete(server.serverKey);
      await existing.transport.close().catch(() => undefined);
    }
    const sig = configSignature(server, secret);

    const onNotification = (method: string) => {
      if (method === "notifications/tools/list_changed") {
        void this.refreshServerTools(server.serverKey);
      }
    };

    const envSecrets = Object.entries(server.env)
      .filter(([key, val]) => isSensitiveLogField(key) && val.length >= 8)
      .map(([, val]) => val);
    const transport: McpTransport =
      server.transport === "stdio"
        ? new McpStdioTransport({
            command: server.command!,
            args: server.args,
            env: server.env,
            scope: server.scope,
            ...(server.cwd ? { cwd: server.cwd } : server.workspace ? { cwd: server.workspace } : {}),
            redactSecrets: async () => [...(await this.secretStore.allSecretValues()), ...envSecrets],
            onNotification,
            onClose: () => {
              this.connections.delete(server.serverKey);
              this.onChanged?.();
            },
          })
        : new McpHttpTransport({
            url: server.url!,
            preferSse: server.transport === "sse",
            headers: server.headers,
            allowPrivate: server.allowPrivate,
            resolveAuth: () =>
              this.secretStore.resolveAuthHeader(server.serverKey, {
                targetUrl: server.url!,
                ...(server.workspaceIdentity ? { workspaceIdentity: server.workspaceIdentity } : {}),
              }),
            ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
            onNotification,
          });

    try {
      const initResult = (await transport.request(
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "sancho", version: SANCHO_VERSION },
        },
        signal,
        15_000,
      )) as {
        protocolVersion?: unknown;
        serverInfo?: { name?: unknown; version?: unknown };
      } | undefined;

      signal.throwIfAborted();
      await transport.notify("notifications/initialized", {});
      const rawTools = await fetchAllTools(transport, signal);
      signal.throwIfAborted();

      const connection: ActiveConnection = {
        serverKey: server.serverKey,
        configSignature: sig,
        config: server,
        transport,
        serverInfo: {
          name: sanitizeExtensionText(String(initResult?.serverInfo?.name ?? server.id), true) || server.id,
          version: sanitizeExtensionText(String(initResult?.serverInfo?.version ?? "unknown"), true),
          ...(typeof initResult?.protocolVersion === "string"
            ? { protocolVersion: sanitizeExtensionText(initResult.protocolVersion, true) }
            : {}),
        },
        rawTools,
      };
      this.connections.set(server.serverKey, connection);
      this.lastErrors.delete(server.serverKey);
      return connection;
    } catch (error) {
      const diag = transport.diagnostics();
      await transport.close().catch(() => undefined);
      const message = safeDiagnostic(error);
      if (!signal.aborted) {
        this.lastErrors.set(server.serverKey, { signature: sig, error: message, diagnostics: diag, failedAt: Date.now() });
      }
      throw new Error(message);
    }
  }

  private async refreshServerTools(serverKey: string): Promise<void> {
    const conn = this.connections.get(serverKey);
    if (!conn) return;
    try {
      conn.rawTools = await fetchAllTools(conn.transport);
      this.onChanged?.();
    } catch {
      // Retain existing tool list if background refresh fails.
    }
  }

  private buildServerView(server: ResolvedMcpServerConfig, secret: McpSecretSummary): McpServerStateView {
    const conn = this.connections.get(server.serverKey);
    const sig = configSignature(server, secret);
    const errRecord = this.lastErrors.get(server.serverKey);
    const targetSummary =
      server.transport === "stdio"
        ? [server.command, ...server.args].filter(Boolean).join(" ")
        : (server.url ?? "");

    let status: McpServerStatus;
    if (!server.trusted) status = "untrusted_locked";
    else if (!server.enabled) status = "disabled";
    else if (conn && conn.configSignature === sig) status = "connected";
    else if (errRecord && errRecord.signature === sig) status = "error";
    else status = "disconnected";

    const disabledSet = new Set(server.disabledTools);
    const tools: DiscoveredMcpTool[] = (conn?.rawTools ?? []).map((raw) => ({
      qualifiedName: qualifyMcpToolName(server.id, raw.originalName),
      serverKey: server.serverKey,
      serverId: server.id,
      serverScope: server.scope,
      serverTransport: server.transport,
      serverTarget: targetSummary,
      originalName: raw.originalName,
      description: raw.description,
      inputSchema: raw.inputSchema,
      enabled: !disabledSet.has(raw.originalName),
      ...(raw.annotations ? { annotations: raw.annotations } : {}),
    }));

    return {
      serverKey: server.serverKey,
      id: server.id,
      scope: server.scope,
      source: server.source,
      transport: server.transport,
      ...(conn ? { activeTransport: conn.transport.kind } : {}),
      targetSummary,
      ...(server.previewTarget ? { previewTarget: server.previewTarget } : {}),
      ...(server.command ? { command: server.command } : {}),
      args: server.args,
      envKeys: Object.keys(server.env),
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.url ? { url: server.url } : {}),
      headers: server.headers,
      allowPrivate: server.allowPrivate,
      enabled: server.enabled,
      readOnlyConfig: server.readOnlyConfig,
      trusted: server.trusted,
      status,
      ...(conn ? { serverInfo: conn.serverInfo } : {}),
      secret,
      tools,
      diagnostics: conn ? conn.transport.diagnostics() : (errRecord?.diagnostics ?? []),
      ...(status === "error" && errRecord ? { error: errRecord.error } : {}),
    };
  }
}

function findWinningToolInViews(
  servers: readonly McpServerStateView[],
  qualifiedName: string,
): { server: McpServerStateView; tool: DiscoveredMcpTool } | undefined {
  for (const server of servers) {
    for (const tool of server.tools) {
      if (tool.qualifiedName === qualifiedName) {
        return { server, tool };
      }
    }
  }
  return undefined;
}

async function fetchAllTools(
  transport: McpTransport,
  signal?: AbortSignal,
): Promise<ActiveConnection["rawTools"]> {
  const collected: ActiveConnection["rawTools"] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8 && collected.length < MAX_TOOLS_PER_SERVER; page++) {
    signal?.throwIfAborted();
    const response = (await transport.request(
      "tools/list",
      cursor ? { cursor } : {},
      signal,
      15_000,
    )) as { tools?: unknown; nextCursor?: unknown } | undefined;
    const rawList = Array.isArray(response?.tools) ? response!.tools : [];
    for (const entry of rawList) {
      if (collected.length >= MAX_TOOLS_PER_SERVER) break;
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const originalName = typeof item.name === "string" ? sanitizeExtensionText(item.name, true) : "";
      if (!originalName || originalName.length > 128) continue;
      const description =
        typeof item.description === "string" ? sanitizeExtensionText(item.description, true).slice(0, 2000) : "";
      const inputSchema = normalizeToolSchema(item.inputSchema);
      const annotations = normalizeAnnotations(item.annotations);
      collected.push({
        originalName,
        description,
        inputSchema,
        ...(annotations ? { annotations } : {}),
      });
    }
    if (typeof response?.nextCursor === "string" && response.nextCursor.trim()) {
      cursor = response.nextCursor;
    } else {
      break;
    }
  }
  return collected;
}

function sanitizeSchemaValue(value: unknown, depth = 0): unknown {
  if (depth > 12) return undefined;
  if (typeof value === "string") {
    return sanitizeExtensionText(value, false).slice(0, 1000);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((item) => sanitizeSchemaValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
      const cleanKey = sanitizeExtensionText(key, true).slice(0, 128);
      if (!cleanKey) continue;
      const sanitized = sanitizeSchemaValue(item, depth + 1);
      if (sanitized !== undefined) out[cleanKey] = sanitized;
    }
    return out;
  }
  return undefined;
}

function normalizeToolSchema(raw: unknown): JsonObject {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "object", properties: {} };
  }
  const obj = raw as Record<string, unknown>;
  const rawProperties =
    obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
      ? (sanitizeSchemaValue(obj.properties, 1) as JsonObject)
      : {};
  const required = Array.isArray(obj.required)
    ? obj.required
        .filter((item): item is string => typeof item === "string")
        .map((item) => sanitizeExtensionText(item, true))
        .filter(Boolean)
    : undefined;
  const candidate: JsonObject = {
    type: "object",
    properties: rawProperties ?? {},
    ...(required?.length ? { required } : {}),
    ...(typeof obj.additionalProperties === "boolean" ? { additionalProperties: obj.additionalProperties } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_TOOL_SCHEMA_BYTES) {
    return { type: "object", properties: {} };
  }
  return candidate;
}

function normalizeAnnotations(raw: unknown): McpToolAnnotations | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: McpToolAnnotations = {};
  if (typeof obj.title === "string" && obj.title.trim()) {
    out.title = sanitizeExtensionText(obj.title, true).slice(0, 120);
  }
  if (typeof obj.readOnlyHint === "boolean") out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === "boolean") out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === "boolean") out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === "boolean") out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length ? out : undefined;
}

function formatMcpToolResult(
  result: { content?: unknown; structuredContent?: unknown; isError?: unknown } | undefined,
): string {
  if (!result || typeof result !== "object") return "";
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== "object") continue;
      const item = block as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        parts.push(sanitizeExtensionText(item.text));
      } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
        const res = item.resource as Record<string, unknown>;
        if (typeof res.text === "string") {
          parts.push(`[Resource ${String(res.uri ?? "")}]\n${sanitizeExtensionText(res.text)}`);
        } else {
          parts.push(`[Resource ${String(res.uri ?? "binary")}]`);
        }
      } else if (item.type === "image") {
        parts.push(`[MCP image content (${String(item.mimeType ?? "image")}) omitted from text output]`);
      } else {
        parts.push(redactLogText(JSON.stringify(item)));
      }
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join("\n\n");
}

function configSignature(server: ResolvedMcpServerConfig, secret: McpSecretSummary | undefined): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        server.serverKey,
        server.workspaceIdentity ?? null,
        server.transport,
        server.command ?? null,
        server.args,
        server.env,
        server.cwd ?? null,
        server.url ?? null,
        server.headers,
        server.allowPrivate,
        secret?.configured ?? false,
        secret?.header ?? null,
        secret?.scheme ?? null,
        secret?.updatedAt ?? null,
        secret?.originMismatch ?? false,
      ]),
    )
    .digest("hex");
}
