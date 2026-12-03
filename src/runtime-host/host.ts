import { createHash, randomUUID } from "node:crypto";
import { ClipStore } from "../context/clip-store.js";
import { imagePolicyForModel } from "../context/image-policy.js";
import { readReplyImage } from "../context/reply-image.js";
import type { UserImage, UserInputPresentation } from "../runtime/types.js";
import { StorageMaintenance } from "../storage/maintenance.js";
import { WorkspaceBackupStore, type BackupMode } from "../backup/store.js";
import { BackupMaintenance } from "../backup/maintenance.js";
import { BackupControl } from "../backup/control.js";
import { StorageControl } from "../storage/control.js";
import { ProviderConnections, type ProviderFactory } from "../providers/connections.js";
import { standardPriceInputLimit } from "../providers/bundled-model-limits.js";
import { isProviderId, SelectableModelProvider, type InteractiveModelProvider, type ProviderId } from "../providers/connected-provider.js";
import { isApiProviderId } from "../providers/provider-presets.js";
import type { ProviderKeyStore } from "../providers/provider-key-store.js";
import type { OpenAiSignIn } from "../auth/openai-sign-in.js";
import { safeDiagnostic } from "../security/log-redaction.js";
import { isUserInputEvent, localTitleRecord } from "../runtime/session-title.js";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { AgentLoop } from "../core/agent-loop.js";
import { compactionNotice } from "../runtime/compaction-status.js";
import type { ToolCall, AgentRunOptions, CompactionEvent } from "../core/types.js";
import { resolveSanchoHome } from "../auth/store.js";
import { getNewSessionDefault, modelPreferenceEffort, SettingsStore, type NewSessionDefault } from "../config/settings-store.js";
import type { ModelCatalog } from "../providers/model-catalog-store.js";
import { FileEventJournal } from "../runtime/event-journal.js";
import type { AgentJournalRecord, AgentRunPhase, AgentSessionState } from "../runtime/types.js";
import { SANCHO_VERSION } from "../version.js";
import { subscriptionNetwork } from "../network/subscription-fetch.js";
import { JsonRpcError } from "./protocol.js";
import { approvalPresentation, isPermissionPreset, isSessionPermissionPreset, type ApprovalContext, type ApprovalRequest, type SessionPermissions } from "../security/approval.js";
import { SessionPermissionPolicy } from "../security/session-permission-policy.js";
import type { TimedAgentActivity } from "../core/types.js";
import { BuiltinTools, type TeamPaneToolName } from "../tools/builtin-tools.js";
import type { NormalizedToolCall } from "../security/types.js";
import { CredentialStore, type CredentialInput } from "../credentials/store.js";
import { CredentialService } from "../credentials/service.js";
import { PermissionRulesStore, validateRules } from "../security/permission-rules.js";
import { withFileLock } from "../storage/files.js";
import { WorkspaceTrustStore } from "../extensions/workspace-trust-store.js";
import { SkillRegistry } from "../skills/registry.js";
import { McpClientManager } from "../mcp/client-manager.js";
import { McpConfigStore, type SaveMcpServerInput } from "../mcp/config-store.js";
import { McpSecretStore, type McpAuthScheme } from "../mcp/secret-store.js";
import type { SessionSyncPoint } from "./session-sync.js";
import { FailedAttemptPreviews } from "./failed-attempt-preview.js";
import type { TeamPaneAttachment } from "./team-pane-bridge.js";
import { TeamSessions, isTeamWorker, type TeamChildRequest } from "./team-sessions.js";

export type RuntimeHostProvider = InteractiveModelProvider;

export interface RuntimeHostOptions {
  emit: (method: string, params?: unknown) => void;
  homeDirectory?: string;
  userHomeDirectory?: string;
  defaultWorkspace?: string;
  settingsStore?: SettingsStore;
  officialAuth?: OpenAiSignIn;
  providerKeys?: ProviderKeyStore;
  mcpSecrets?: McpSecretStore;
  apiFetch?: typeof fetch;
  providerFactory?: ProviderFactory;
  attachTeamPane?: (request: TeamPaneAttachment, signal?: AbortSignal) => Promise<void>;
}

export interface SessionSummary {
  id: string;
  title: string;
  titleIsDefault?: true;
  titleUpdatedAt?: string;
  cwd: string;
  phase: AgentRunPhase;
  createdAt: string;
  updatedAt: string;
  active: boolean;
}

export interface TranscriptItem {
  id: string;
  kind: "user" | "assistant" | "tool" | "status" | "permission" | "notice";
  timestamp: string;
  text?: string;
  englishText?: string;
  images?: UserImage[];
  presentation?: UserInputPresentation;
  callId?: string;
  name?: string;
  ok?: boolean;
  arguments?: unknown;
}

interface OpenSession {
  loop: AgentLoop;
  provider: SelectableModelProvider;
  journal: FileEventJournal;
  streamingText: string;
  titlePublished: boolean;
  permissions: SessionPermissionPolicy;
  activity?: TimedAgentActivity;
}

interface PendingApproval {
  id: string;
  sessionId: string;
  runId: string;
  call: ToolCall;
  description: string;
  presentation: ApprovalRequest["presentation"];
  context: ApprovalContext;
  resolve: (approved: boolean) => void;
}

export class RuntimeHost {
  private readonly runtimeId = randomUUID();
  private readonly syncPoints = new Map<string, SessionSyncPoint>();
  private readonly failedAttemptPreviews = new FailedAttemptPreviews();
  private permissionsUpdating = false;
  private permissionGeneration = 0;
  private readonly emitNotification: RuntimeHostOptions["emit"];
  private readonly homeDirectory: string;
  private readonly settingsStore: SettingsStore;
  private readonly connections: ProviderConnections;
  private readonly sessionsDirectory: string;
  private readonly defaultWorkspace: string;
  private readonly sessions = new Map<string, OpenSession>();
  private readonly openingSessions = new Map<string, Promise<OpenSession>>();
  private readonly approvals = new Map<string, PendingApproval>();
  private readonly runTasks = new Set<Promise<void>>();
  private loginController: AbortController | undefined;
  private closed = false;
  private readonly credentials: CredentialService;
  private readonly storage: StorageControl;
  private readonly backups: WorkspaceBackupStore;
  private readonly backupControl: BackupControl;
  private backupCleaning = false;
  private maintenanceStarted: Promise<void> | undefined;
  private readonly clips: ClipStore;
  private readonly team: TeamSessions | undefined;
  private readonly trustStore: WorkspaceTrustStore;
  private readonly skills: SkillRegistry;
  private readonly mcp: McpClientManager;

  constructor(options: RuntimeHostOptions) {
    const homeDirectory = options.homeDirectory ?? resolveSanchoHome();
    this.clips = new ClipStore(homeDirectory);
    this.emitNotification = options.emit;
    this.homeDirectory = homeDirectory;
    this.trustStore = new WorkspaceTrustStore(homeDirectory);
    this.skills = new SkillRegistry({
      ...(options.homeDirectory !== undefined ? { homeDirectory: options.homeDirectory } : {}),
      ...(options.userHomeDirectory !== undefined ? { userHomeDirectory: options.userHomeDirectory } : {}),
      trustStore: this.trustStore,
    });
    this.mcp = new McpClientManager({
      configStore: new McpConfigStore({
        homeDirectory,
        trustStore: this.trustStore,
      }),
      secretStore: options.mcpSecrets ?? new McpSecretStore(homeDirectory),
      ...(options.apiFetch ? { fetchImpl: options.apiFetch } : {}),
      onChanged: () => this.emit("extensions/changed", {}),
    });
    this.storage = new StorageControl(new StorageMaintenance(homeDirectory));
    this.backups = new WorkspaceBackupStore(homeDirectory);
    this.backupControl = new BackupControl(new BackupMaintenance(this.backups));
    this.settingsStore = options.settingsStore ?? new SettingsStore(homeDirectory);
    this.credentials = new CredentialService(new CredentialStore(homeDirectory));
    this.connections = new ProviderConnections(homeDirectory, {
      ...(options.officialAuth ? { officialAuth: options.officialAuth } : {}),
      ...(options.providerKeys ? { keys: options.providerKeys } : {}),
      ...(options.apiFetch ? { apiFetch: options.apiFetch } : {}),
      ...(options.providerFactory ? { providerFactory: options.providerFactory } : {}),
    });
    this.sessionsDirectory = join(homeDirectory, "sessions");
    this.defaultWorkspace = options.defaultWorkspace ?? process.cwd();
    if (options.attachTeamPane) {
      this.team = new TeamSessions({
        journal: sessionId => this.sessions.get(sessionId)?.journal ?? new FileEventJournal({ sessionId, directory: this.sessionsDirectory }),
        prepareChild: request => this.prepareTeamChild(request),
        attachPane: options.attachTeamPane,
        startChild: async (request, signal) => {
          if (this.closed || this.permissionsUpdating || this.backupCleaning) throw new Error("The runtime is not ready to start the delegated task.");
          return this.startTurn({ sessionId: request.childSessionId, message: request.task }, signal);
        },
        isChildRunActive: (sessionId, runId) => this.sessions.get(sessionId)?.loop.activeRunId === runId,
        isChildAwaitingApproval: (sessionId, runId) => [...this.approvals.values()].some(approval => approval.sessionId === sessionId && approval.runId === runId),
        cancelChildRun: (sessionId, runId) => {
          const session = this.sessions.get(sessionId);
          if (session?.loop.activeRunId !== runId || session.loop.state().activeRunId !== runId) return false;
          this.resolveApprovalsForSession(sessionId, false);
          return session.loop.cancel(runId);
        },
      });
    }
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed && method !== "shutdown") throw new JsonRpcError(-32000, "Runtime Host is shutting down.");
    if (this.backupCleaning && ["backup/preview", "backup/clean", "session/create", "session/open", "session/reset", "session/rename", "turn/start", "turn/queue", "turn/steer", "session/compact", "session/queue/resume"].includes(method)) throw new JsonRpcError(-32010, "Backup maintenance is in progress. Try again shortly.");
    if (this.permissionsUpdating && ["session/permissions/set_rules", "session/create", "session/open", "turn/start", "turn/queue", "turn/steer", "session/compact", "session/queue/resume"].includes(method)) throw new JsonRpcError(-32010, "Permission rules are being updated. Try again shortly.");
    if (this.team && ["turn/start", "turn/steer", "turn/queue", "session/reset", "session/compact", "session/queue/resume", "config/set_model", "config/set_effort"].includes(method)
        && this.team.isStarting(String(objectParams(params).sessionId ?? ""))) {
      throw new JsonRpcError(-32010, "Wait for the delegated task to enter the team pane.");
    }
    switch (method) {
      // Compatibility for older clients: naming never starts an auxiliary request.
      case "session/title/generate": this.requiredSession(params); return { scheduled: false };
      case "session/rename": {
        const values=objectParams(params),session=this.requiredSession(params),id=session.loop.sessionId,title=Array.from(requiredString(values.title,"title")).slice(0,80).join("");
        await withFileLock(join(this.sessionsDirectory,`${id}.title`),async()=>{
          await session.journal.append({version:1,id:randomUUID(),sessionId:id,timestamp:new Date().toISOString(),type:"session_title_updated",details:{title,source:"user"}});
          session.titlePublished = true;
        });
        const summary=summaryFromState(session.loop.state(),await session.journal.read());
        this.emit("session/title_updated",{sessionId:id,title:summary.title,titleUpdatedAt:summary.titleUpdatedAt});return summary;
      }
      case "context/list": return this.clips.list(objectParams(params).includeRemoved === true);
      case "context/rename": {
        const values = objectParams(params);
        const clip = await this.clips.rename(requiredString(values.id, "id"), requiredString(values.title, "title"));
        this.emit("context/changed", {}); return clip;
      }
      case "context/get": return this.clips.get(requiredString(objectParams(params).id, "id"));
      case "context/image": {
        const clip = await this.clips.get(requiredString(objectParams(params).id, "id"));
        if (!clip.image) throw new JsonRpcError(-32602, "This Context Tray item is not an image.");
        return { url: await this.clips.imageUrl(clip.image) };
      }
      case "context/asset": return { url: await this.clips.imageUrl(objectParams(params).image as UserImage) };
      case "context/store_image": return this.clips.storeImage(objectParams(params));
      case "context/save": {
        const value = objectParams(params);
        if (value.kind === "image" && value.image) {
          const image = value.image as UserImage, url = await this.clips.imageUrl(image);
          params = { ...value, title: image.name, mimeType: image.mimeType, base64: url.slice(url.indexOf(",") + 1), width: image.width, height: image.height };
        }
        const clip = await this.clips.save(params);
        this.emit("context/changed", {});
        return clip;
      }
      case "context/remove": case "context/restore": {
        await this.clips.remove(requiredString(objectParams(params).id, "id"), method === "context/restore");
        this.emit("context/changed", {}); return { saved: true };
      }
      case "storage/preview": {
        const input = objectParams(params);
        return this.storage.preview({ ...(input.includeReferenced !== undefined ? { includeReferenced: input.includeReferenced as boolean } : {}), ...(input.workspace !== undefined ? { workspace: input.workspace as string } : {}) });
      }
      case "storage/clean": {
        const input = objectParams(params);
        return this.storage.clean(requiredString(input.token, "token"), input.confirmed === true);
      }
      case "storage/configure": return this.storage.configure(objectParams(params).policy);
      case "backup/status": return this.backups.status(this.requiredSession(params).loop.state().cwd);
      case "backup/configure": return this.backups.configure(this.requiredSession(params).loop.state().cwd, requiredString(objectParams(params).mode, "mode") as BackupMode);
      case "backup/list": return this.backups.list(this.requiredSession(params).loop.state().cwd);
      case "backup/inspect": return this.backups.inspect(this.requiredSession(params).loop.state().cwd, requiredString(objectParams(params).id, "id"));
      case "backup/preview": {
        const input = objectParams(params);
        return this.withBackupMaintenance(exempt => this.backupControl.preview((input.action ?? "prune") as "prune" | "clear", optionalString(input.project), exempt));
      }
      case "backup/clean": {
        const input = objectParams(params);
        return this.withBackupMaintenance(exempt => this.backupControl.clean(requiredString(input.token, "token"), input.confirmed === true, exempt));
      }
      case "credentials/list":
        return { credentials: await this.credentials.store.list(optionalString(objectParams(params).workspace)), mitmdump: await this.credentials.store.configuredProxyPath() ?? null, proxyAvailable: !!await this.credentials.store.proxyPath() };
      case "credentials/save": {
        this.credentials.cancelAll();
        return this.credentials.store.save(objectParams(params) as unknown as CredentialInput);
      }
      case "credentials/remove": {
        this.credentials.cancelAll();
        await this.credentials.store.remove(requiredString(objectParams(params).id, "id"));
        return { removed: true };
      }
      case "credentials/proxy": {
        const path = objectParams(params).path;
        if (typeof path !== "string") throw new JsonRpcError(-32602, "path must be a string.");
        this.credentials.cancelAll();
        await this.credentials.store.setProxyPath(path.trim());
        return { configured: true };
      }
      case "credentials/revoke":
        this.credentials.cancelAll();
        return { revoked: true };
      case "extensions/trust_status": {
        const cwd = optionalString(objectParams(params).cwd) ?? this.defaultWorkspace;
        return this.trustStore.status(cwd);
      }
      case "extensions/set_trust": {
        const values = objectParams(params);
        const cwd = requiredString(values.cwd, "cwd");
        if (typeof values.trusted !== "boolean") throw new JsonRpcError(-32602, "trusted must be a boolean.");
        const status = await this.trustStore.setTrusted(cwd, values.trusted);
        if (!status.trusted) {
          await this.mcp.disconnectWorkspace(status.workspace);
          this.revokeMcpGrantsAndApprovals(`project:${status.workspace}:`);
        }
        this.emit("extensions/changed", { cwd: status.workspace, trusted: status.trusted });
        return status;
      }
      case "skills/list": {
        const cwd = optionalString(objectParams(params).cwd) ?? this.defaultWorkspace;
        return this.skills.inspect(cwd);
      }
      case "skills/get": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        const resourcePath = optionalString(values.resourcePath);
        return this.skills.readDetail(id, cwd, resourcePath);
      }
      case "skills/set_enabled": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        if (typeof values.enabled !== "boolean") throw new JsonRpcError(-32602, "enabled must be a boolean.");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        const updated = await this.skills.setEnabled(id, values.enabled, cwd);
        this.emit("extensions/changed", { cwd: updated.workspace?.workspace ?? cwd });
        return updated;
      }
      case "mcp/list": {
        const values = objectParams(params);
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        return this.mcp.inspect(cwd, values.connect === true, values.forceRetry === true);
      }
      case "mcp/save": {
        const values = objectParams(params);
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        const serverInput = asObject(values.server) as unknown as SaveMcpServerInput | undefined;
        if (!serverInput || typeof serverInput.id !== "string") {
          throw new JsonRpcError(-32602, "server configuration is required.");
        }
        let saved;
        try {
          saved = await this.mcp.configStore.saveServer(serverInput, cwd);
          const token = optionalString(values.token);
          if (token) {
            const header = optionalString(values.authHeader) ?? "Authorization";
            const scheme: McpAuthScheme = values.authScheme === "none" ? "none" : "Bearer";
            await this.mcp.secretStore.save(saved.serverKey, token, header, scheme, {
              ...(saved.url ? { targetUrl: saved.url } : {}),
              ...(saved.workspaceIdentity ? { workspaceIdentity: saved.workspaceIdentity } : {}),
            });
          }
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        await this.mcp.disconnect(saved.serverKey);
        this.revokeMcpGrantsAndApprovals(saved.serverKey);
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return { savedKey: saved.serverKey, inspection };
      }
      case "mcp/remove": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        let removed;
        try {
          removed = await this.mcp.configStore.removeServer(id, cwd);
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        await this.mcp.disconnect(removed.serverKey);
        this.revokeMcpGrantsAndApprovals(removed.serverKey);
        await this.mcp.secretStore.remove(removed.serverKey);
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return inspection;
      }
      case "mcp/set_enabled": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        if (typeof values.enabled !== "boolean") throw new JsonRpcError(-32602, "enabled must be a boolean.");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        let updated;
        try {
          updated = await this.mcp.configStore.setServerEnabled(id, values.enabled, cwd);
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        if (!values.enabled) {
          await this.mcp.disconnect(updated.serverKey);
          this.revokeMcpGrantsAndApprovals(updated.serverKey);
        }
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return inspection;
      }
      case "mcp/set_tool_enabled": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const toolName = requiredString(values.toolName, "toolName");
        if (typeof values.enabled !== "boolean") throw new JsonRpcError(-32602, "enabled must be a boolean.");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        let updated;
        try {
          updated = await this.mcp.configStore.setToolEnabled(id, toolName, values.enabled, cwd);
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        if (!values.enabled) {
          this.revokeMcpGrantsAndApprovals(updated.serverKey, toolName);
        }
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return inspection;
      }
      case "mcp/test": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        try {
          const result = await this.mcp.testServer(id, cwd);
          this.emit("extensions/changed", { cwd });
          return result;
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
      }
      case "mcp/save_secret": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const token = requiredString(values.token, "token");
        const header = optionalString(values.header) ?? "Authorization";
        const scheme: McpAuthScheme = values.scheme === "none" ? "none" : "Bearer";
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        let server;
        try {
          server = await this.mcp.configStore.resolveServer(id, cwd);
          await this.mcp.secretStore.save(server.serverKey, token, header, scheme, {
            ...(server.url ? { targetUrl: server.url } : {}),
            ...(server.workspaceIdentity ? { workspaceIdentity: server.workspaceIdentity } : {}),
          });
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        await this.mcp.disconnect(server.serverKey);
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return inspection;
      }
      case "mcp/remove_secret": {
        const values = objectParams(params);
        const id = requiredString(values.id, "id");
        const cwd = optionalString(values.cwd) ?? this.defaultWorkspace;
        let server;
        try {
          server = await this.mcp.configStore.resolveServer(id, cwd);
          await this.mcp.secretStore.remove(server.serverKey);
        } catch (error) {
          throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
        }
        await this.mcp.disconnect(server.serverKey);
        const inspection = await this.mcp.inspect(cwd, false);
        this.emit("extensions/changed", { cwd });
        return inspection;
      }
      case "initialize":
        return this.initialize();
      case "auth/status":
        return this.authStatus();
      case "auth/login":
        return this.login(params);
      case "auth/acknowledge_plan_usage": {
        const accountId = requiredString(objectParams(params).accountId, "accountId");
        await this.connections.official.acknowledgePlanUsage(accountId);
        return { ok: true };
      }
      case "auth/logout":
        return this.logout();
      case "auth/accounts":
        return { accounts: await this.connections.official.accounts() };
      case "auth/select_account": {
        const accountId = requiredString(objectParams(params).accountId, "accountId");
        await this.connections.official.selectAccount(accountId);
        await this.invalidateProvider("chatgpt");
        const status = await this.authStatus();
        this.emit("auth/changed", status);
        return status;
      }
      case "providers/list":
        return { providers: await this.connections.list() };
      case "providers/save_key":
      case "providers/remove_key": {
        const values = objectParams(params);
        const provider = values.provider;
        if (!isApiProviderId(provider)) throw new JsonRpcError(-32602, "Select a valid API provider.");
        const changed = method === "providers/save_key"
          ? await this.connections.keys.save(provider, requiredString(values.key, "API key"))
          : await this.connections.keys.remove(provider);
        if (changed) await this.invalidateProvider(provider);
        return { provider, configured: method === "providers/save_key" };
      }
      case "models/list":
        return this.listModels(params);
      case "connection/check": {
        const route = await subscriptionNetwork.routeLabels();
        const catalog = await this.listModels(params);
        const ok = catalog.authority === "account_live" && !catalog.stale;
        const notice = ok ? {
          message: "账户模型目录可达；生成回复需单独验证。",
          englishMessage: "The account's model catalog is reachable. Receiving a reply is a separate check.",
        } : {
          message: "仅有内置或缓存模型，尚未确认连接。",
          englishMessage: "Only bundled or cached models are available. The connection hasn't been confirmed yet.",
        };
        return { ...route, ok, ...(ok || !catalog.warning ? notice : { message: catalog.warning }), checkedAt: new Date().toISOString(), catalog };
      }
      case "session/list":
        return { sessions: await this.listSessions() };
      case "session/create":
      case "session/open":
        return this.openSession(params);
      case "session/reset":
        return this.resetSession(params);
      case "session/image": {
        const session = this.requiredSession(params);
        return readReplyImage(requiredString(objectParams(params).href, "href"), session.loop.state().cwd, subscriptionNetwork.fetch, this.homeDirectory);
      }
      case "session/compact": {
        const session = this.requiredSession(params);
        const request = await session.loop.compact(optionalString(objectParams(params).focus) ?? "", this.runEvents(session));
        if (session.loop.isRunning) this.trackTask(this.observeQueue(session, session.loop.waitForIdle()));
        return { accepted: true, request, state: session.loop.state() };
      }
      case "session/compact/cancel": {
        const session = this.requiredSession(params);
        await session.loop.cancelCompaction(requiredString(objectParams(params).operationId, "operationId"));
        this.emit("session/updated", await this.describeOpenSession(session));
        return { cancelled: true };
      }
      case "session/queue/resume": {
        const session = this.requiredSession(params);
        if (session.loop.isRunning) throw new JsonRpcError(-32010, "Wait for the active operation to finish.");
        this.trackTask(this.observeQueue(session, session.loop.resumeQueue(this.runEvents(session))));
        return { accepted: true };
      }
      case "config/set_model":
        return this.setModel(params);
      case "config/set_effort":
        return this.setEffort(params);
      case "config/get_default_model":
        return getNewSessionDefault(await this.settingsStore.read());
      case "config/set_default_model":
        return this.setDefaultModel(params);
      case "config/get_model_effort": {
        const { provider, model } = objectParams(params);
        if (!isProviderId(provider)) throw new JsonRpcError(-32602, "Unknown model provider.");
        const selectedModel = requiredString(model, "model");
        const settings = await this.settingsStore.read();
        return { reasoningEffort: modelPreferenceEffort(settings?.reasoningByModel, selectedModel, provider) ?? null };
      }
      case "turn/start":
        return this.startTurn(params);
      case "turn/steer":
        return this.steerTurn(params);
      case "turn/queue":
        return this.queueTurn(params);
      case "turn/cancel":
        return this.cancelTurn(params);
      case "approval/respond":
        return this.respondToApproval(params);
      case "session/permissions/revoke":
        return this.revokePermissions(params);
      case "session/permissions/get":
        return this.permissionsState(this.requiredSession(params));
      case "session/permissions/set_preset":
        return this.setPermissionPreset(params);
      case "session/permissions/set_rules": {
        const session = this.requiredSession(params);
        const rules = validateRules(objectParams(params).rules);
        // Stop every Session in this workspace before replacing persistent rules.
        this.permissionsUpdating = true;
        this.permissionGeneration++;
        try {
          const affected = [...this.sessions.values()].filter((item) => item.permissions.workspace === session.permissions.workspace);
          for (const item of affected) await this.revokePermissions({ sessionId: item.loop.sessionId });
          await new PermissionRulesStore(this.homeDirectory).write(session.permissions.workspace, rules);
          for (const item of affected) {
            item.permissions.setRules(rules);
            this.emit("session/permissions", { sessionId: item.loop.sessionId, ...this.permissionsState(item) });
            await this.recordPermissions(item, false);
          }
          return this.permissionsState(session);
        } finally { this.permissionsUpdating = false; }
      }
      case "session/processes":
        return { processes: this.requiredSession(params).loop.backgroundProcesses() };
      case "session/processes/stop_background":
        return { stopped: await this.requiredSession(params).loop.stopBackgroundProcesses() };
      case "session/processes/stop": {
        const session = this.requiredSession(params);
        await session.loop.stopProcesses(optionalString(objectParams(params).processId));
        return { processes: session.loop.backgroundProcesses() };
      }
      case "shutdown":
        await this.shutdown();
        return { ok: true };
      default:
        throw new JsonRpcError(-32601, `Method not found: ${method}`);
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) { await Promise.allSettled([...this.runTasks]); return; }
    this.closed = true;
    this.credentials.close();
    this.loginController?.abort();
    for (const approval of this.approvals.values()) approval.resolve(false);
    this.approvals.clear();
    const leaseCleanup = Promise.allSettled([...this.sessions.values()].map(session => {
      session.permissions.revoke();
      session.loop.cancel(undefined, "Runtime Host shut down.", "host_shutdown");
      return session.loop.revokeProcessLeases();
    }));
    await this.backupControl.maintenance.close();
    await this.maintenanceStarted;
    await this.storage.maintenance.close();
    await leaseCleanup;
    await Promise.allSettled([...this.runTasks]);
    await Promise.all([...this.sessions.values()].map((session) => session.loop.dispose()));
    await this.mcp.closeAll();
  }

  private async initialize(): Promise<unknown> {
    this.backupControl.maintenance.start(message => this.emitNotification("storage/notice", { message }));
    await (this.maintenanceStarted ??= this.storage.maintenance.start(message => this.emitNotification("storage/notice", { message })));
    const [auth, settings, sessions] = await Promise.all([
      this.authStatus(),
      this.settingsStore.read(),
      this.listSessions(),
    ]);
    return {
      server: { name: "sancho-runtime-host", version: SANCHO_VERSION, protocolVersion: 1, runtimeId: this.runtimeId },
      capabilities: {
        streaming: true,
        approvals: true,
        sandbox: { backend: "mxc-seatbelt", supported: process.platform === "darwin", network: "deny", fallback: false },
        backgroundProcesses: true,
        credentials: { storage: "keychain-aes-gcm", trustedTools: ["github_issues"], proxy: "mitmproxy", approval: "per_call", scope: "enrolled_https_headers" },
        sessionWorkspaceWriteApproval: true,
        steering: true,
        durableSessions: true,
        manualCompaction: { busy: "queue", cancel: true, explicitQueueResume: true },
        accountModelCatalog: true,
      },
      auth,
      settings: settings ?? { version: 2 },
      sessions,
      defaultWorkspace: this.defaultWorkspace,
      sessionPermissions: [...this.sessions.values()].map((session) => ({ sessionId: session.loop.sessionId, ...this.permissionsState(session) })),
      pendingApprovals: [...this.approvals.values()].map(({ id, sessionId, runId, call, description, presentation }) => ({
        approvalId: id, sessionId, runId, call, description, presentation,
      })),
    };
  }

  private async withBackupMaintenance<T>(operation: (exempt: ReadonlySet<string>) => Promise<T>): Promise<T> {
    this.backupCleaning = true;
    try {
      await Promise.allSettled([...this.openingSessions.values()]);
      const loops = [...this.sessions.values()].map(item => item.loop), exempt = new Set<string>();
      const next = (index: number): Promise<T> => {
        const loop = loops[index];
        return loop ? loop.withBackupMaintenance(id => { if (id) exempt.add(id); return next(index + 1); }) : operation(exempt);
      };
      return await next(0);
    } finally { this.backupCleaning = false; }
  }

  private async authStatus(): Promise<Record<string, unknown>> {
    const official = await this.connections.official.read();
    return official?.signedIn
      ? { loggedIn: official.planAccess, email: official.email ?? null, provider: "chatgpt", accountId: official.accountId,
        ...(official.planUsageWelcomePending ? { planUsageWelcomePending: true } : {}) }
      : { loggedIn: false };
  }

  private async invalidateProvider(provider: ProviderId): Promise<void> {
    await Promise.all([...this.sessions.values()].filter(session => session.provider.providerId === provider).map(session => {
      session.loop.cancel(undefined, "Identity changed.", "identity_changed");
      return session.loop.invalidateCompactions();
    }));
  }

  private login(params: unknown): unknown {
    if (this.loginController) return { started: false, reason: "already_running" };
    const values = objectParams(params);
    const controller = new AbortController();
    this.loginController = controller;
    const login = this.connections.official.login({
      signal: controller.signal,
      ...(values.newAccount === true ? { newAccount: true } : {}),
      ...(typeof values.accountId === "string" ? { accountId: values.accountId } : {}),
      onPrompt: ({ verificationUrl }) => { this.emit("auth/device_code", { verificationUrl }); },
    });
    void login.then(async () => {
        await this.invalidateProvider("chatgpt");
        this.emit("auth/changed", await this.authStatus());
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) this.emit("auth/error", { message: safeDiagnostic(formatError(error)) });
      })
      .finally(() => {
        if (this.loginController === controller) this.loginController = undefined;
      });
    return { started: true };
  }

  private async logout(): Promise<unknown> {
    this.loginController?.abort();
    this.loginController = undefined;
    await this.invalidateProvider("chatgpt");
    const result = await this.connections.official.clear();
    const status = await this.authStatus();
    this.emit("auth/changed", status);
    return { ...result, ...status };
  }

  private async listModels(params: unknown): Promise<ModelCatalog & { currentModel: string; provider: ProviderId; reasoningEffort: string | null }> {
    const values = objectParams(params);
    const sessionId = optionalString(values.sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (values.provider !== undefined && !isProviderId(values.provider)) throw new JsonRpcError(-32602, "Unknown model provider.");
    const requested = values.provider as ProviderId | undefined;
    const current = session?.provider ?? await this.createProvider();
    const provider = requested && requested !== current.providerId
      ? this.connections.create(requested, this.connections.defaultModel(requested)) : current;
    const catalog = await provider.listModels();
    return {
      ...catalog,
      ...(catalog.warning ? { warning: safeDiagnostic(catalog.warning) } : {}),
      currentModel: provider.model,
      provider: requested ?? current.providerId,
      reasoningEffort: provider.reasoningEffort ?? null,
    };
  }

  private async openSession(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const requestedId = optionalString(values.sessionId);
    const sessionId = requestedId ?? randomUUID();
    assertSessionId(sessionId);

    let session = this.sessions.get(sessionId);
    if (!session) {
      let opening = this.openingSessions.get(sessionId);
      if (!opening) {
        opening = this.loadSession(sessionId, values);
        this.openingSessions.set(sessionId, opening);
      }
      try { session = await opening; }
      finally { if (this.openingSessions.get(sessionId) === opening) this.openingSessions.delete(sessionId); }
    }
    const requestedCwd = optionalString(values.cwd);
    if (requestedCwd && session.loop.state().cwd !== await resolveWorkspace(requestedCwd)) {
      throw new JsonRpcError(-32602, `Session ${sessionId} belongs to ${session.loop.state().cwd}.`);
    }
    const opened = await this.describeOpenSession(session);
    this.emit("session/opened", opened);
    return opened;
  }

  private async loadSession(sessionId: string, values: Record<string, unknown>): Promise<OpenSession> {
      const permissionGeneration = this.permissionGeneration;
      const journal = new FileEventJournal({ sessionId, directory: this.sessionsDirectory, onWriteFailure: (error) => {
        const session = this.sessions.get(sessionId);
        if (session) {
          this.resolveApprovalsForSession(sessionId, false);
          this.emit("session/persistence_error", { sessionId, message: error.message, state: session.loop.state() });
        }
      } });
      const records = await journal.read();
      const persistedCwd = workspaceFromRecords(records);
      const requestedCwd = optionalString(values.cwd);
      if (persistedCwd && requestedCwd && persistedCwd !== (await resolveWorkspace(requestedCwd))) {
        throw new JsonRpcError(-32602, `Session ${sessionId} belongs to ${persistedCwd}.`);
      }
      const cwd = await resolveWorkspace(persistedCwd ?? requestedCwd ?? this.defaultWorkspace);
      const provider = await this.createProvider(sessionId);
      const permissions = new SessionPermissionPolicy(sessionId, cwd);
      permissions.setRules(await new PermissionRulesStore(this.homeDirectory).read(cwd));
      const offerTeam = Boolean(this.team && !this.team.isStarting(sessionId) && !isTeamWorker(records));
      let loop: AgentLoop;
      loop = new AgentLoop({
        backupStore: this.backups,
        provider,
        cwd,
        sessionId,
        journal,
        permissionPolicy: permissions,
        tools: new BuiltinTools({ homeDirectory: this.homeDirectory, skills: this.skills, mcp: this.mcp, credentials: this.credentials, permissions,
          ...(offerTeam ? { teamPaneTool: (name, call, signal) => this.runTeamTool(name, call, signal) } : {}),
          imageGenerationAvailable: () => Boolean(provider.generateImage),
          imageGeneration: async request => {
            const policy = imagePolicyForModel(provider.model, await provider.getContextLimits?.(request.signal));
            if (policy.imagesSupported === false) throw new Error("The current model does not advertise image support. Select a model that supports images before generating one. No request was sent to the image service.");
            const generated = await provider.generateImage!(request);
            const image = await this.clips.storeImage({ ...generated, title: `Generated image.${generated.mimeType === "image/jpeg" ? "jpg" : generated.mimeType === "image/webp" ? "webp" : "png"}` });
            // Saving an obtained result is independent of cancellation or later input preparation.
            // This records an artifact reference, never a successful Tool Call or model input.
            await journal.append({ version: 1, id: randomUUID(), sessionId, timestamp: new Date().toISOString(),
              type: "generated_image_saved", details: { runId: request.turnId, callId: request.callId, image } });
            this.emit("image/saved", { sessionId, runId: request.turnId, callId: request.callId, image });
            await this.clips.prepareForModel(image, policy, request.signal);
            return image;
          },
          networkAudit: async (event) => { await journal.append({ version: 1, id: randomUUID(), sessionId, timestamp: new Date().toISOString(), type: "network_permission", details: event }); } }),
        approve: (call, description, context) => this.requestApproval(sessionId, loop.activeRunId ?? "unknown", call, description, context),
      });
      await loop.initialize();
      const session: OpenSession = { loop, provider, journal, permissions, streamingText: "",
        titlePublished: records.some(record => isUserInputEvent(record.type) || record.type === "session_title_updated"
          || (record.type === "session_title_generation" && record.details.status === "completed")) };
      if (this.permissionsUpdating) { await loop.dispose(); throw new JsonRpcError(-32010, "Permissions are being updated. Reopen the session."); }
      permissions.setRules(await new PermissionRulesStore(this.homeDirectory).read(cwd));
      if (this.permissionsUpdating || permissionGeneration !== this.permissionGeneration) { await loop.dispose(); throw new JsonRpcError(-32010, "Permissions were updated. Reopen the session."); }
      this.sessions.set(sessionId, session);
      return session;
  }

  private async resetSession(params: unknown): Promise<unknown> {
    const session = this.requiredSession(params);
    if (session.loop.isRunning) throw new JsonRpcError(-32010, "Cannot reset a running session.");
    await this.revokePermissions({ sessionId: session.loop.sessionId });
    await withFileLock(join(this.sessionsDirectory, `${session.loop.sessionId}.title`), async () => {
      await session.loop.reset(); session.titlePublished = false;
    });
    const opened = await this.describeOpenSession(session);
    this.emit("session/updated", opened);
    return opened;
  }

  private async setModel(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    const model = requiredString(values.model, "model");
    if (values.provider !== undefined && !isProviderId(values.provider)) throw new JsonRpcError(-32602, "Unknown model provider.");
    const requestedEffort = values.reasoningEffort;
    if (requestedEffort !== undefined && requestedEffort !== null && typeof requestedEffort !== "string") {
      throw new JsonRpcError(-32602, "reasoningEffort must be a string or null.");
    }
    const requestedLongContext = values.longContext;
    if (requestedLongContext !== undefined && typeof requestedLongContext !== "boolean") throw new JsonRpcError(-32602, "longContext must be a boolean.");
    if (session.loop.isRunning) throw new JsonRpcError(-32010, "Cannot change model during a run.");
    return session.loop.configureWhenIdle(async () => {
      if (session.loop.isRunning) throw new JsonRpcError(-32010, "Cannot change model during a run.");
      const providerId = (values.provider as ProviderId | undefined) ?? session.provider.providerId;
      const connectionChanged = providerId !== session.provider.providerId;
      const modelChanged = connectionChanged || session.provider.model !== model;
      const longContext = standardPriceInputLimit(providerId, model) !== undefined &&
        (requestedLongContext ?? (!modelChanged && session.provider.longContext));
      const settings = await this.settingsStore.read();
      const defaultEffort = modelChanged ? modelPreferenceEffort(settings?.reasoningByModel, model, providerId) : session.provider.reasoningEffort;
      const effort = requestedEffort === undefined ? defaultEffort : optionalString(requestedEffort);
      const changed = modelChanged || session.provider.longContext !== longContext || session.provider.reasoningEffort !== effort;
      if (connectionChanged) await this.connections.verifyConnected(providerId);
      const destination = connectionChanged ? this.connections.create(providerId, model, effort, settings?.contextWindowByModel, longContext) : undefined;
      if (changed) await session.loop.invalidateCompactions();
      await this.settingsStore.setSessionModel(session.loop.sessionId, model, effort, providerId, requestedEffort !== undefined, longContext);
      if (destination) session.provider.select(providerId, destination);
      else {
        session.provider.setModel(model);
        session.provider.setReasoningEffort(effort);
        session.provider.setLongContext(longContext);
      }
      const result = {
        sessionId: session.loop.sessionId,
        provider: providerId,
        model: session.provider.model,
        reasoningEffort: session.provider.reasoningEffort ?? null,
        ...(session.provider.longContext ? { longContext: true } : {}),
        historyReset: false,
      };
      this.emit("config/changed", result);
      if (changed) this.emit("session/updated", await this.describeOpenSession(session));
      return result;
    });
  }

  private async setDefaultModel(params: unknown): Promise<NewSessionDefault> {
    const { provider, model, reasoningEffort } = objectParams(params);
    if (!isProviderId(provider)) throw new JsonRpcError(-32602, "Unknown model provider.");
    if (reasoningEffort !== null && typeof reasoningEffort !== "string") {
      throw new JsonRpcError(-32602, "reasoningEffort must be a string or null.");
    }
    const selectedModel = requiredString(model, "model");
    await this.connections.verifyConnected(provider);
    const saved = await this.settingsStore.setNewSessionDefault({ provider, model: selectedModel, reasoningEffort });
    this.emit("config/default_model_changed", saved);
    return saved;
  }

  private async setEffort(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    if (session.loop.isRunning) throw new JsonRpcError(-32010, "Cannot change effort during a run.");
    return session.loop.configureWhenIdle(async () => {
      if (session.loop.isRunning) throw new JsonRpcError(-32010, "Cannot change effort during a run.");
      const effortValue = values.effort;
      if (effortValue !== null && effortValue !== undefined && typeof effortValue !== "string") {
        throw new JsonRpcError(-32602, "effort must be a string or null.");
      }
      const effort = typeof effortValue === "string" ? effortValue.trim() || undefined : undefined;
      if (session.provider.reasoningEffort !== effort) await session.loop.invalidateCompactions();
      await this.settingsStore.setSessionReasoning(session.loop.sessionId, session.provider.model, effort, session.provider.providerId);
      session.provider.setReasoningEffort(effort);
      const result = {
        sessionId: session.loop.sessionId,
        model: session.provider.model,
        reasoningEffort: effort ?? null,
        ...(session.provider.longContext ? { longContext: true } : {}),
      };
      this.emit("config/changed", result);
      return result;
    });
  }

  private async startTurn(params: unknown, signal?: AbortSignal): Promise<{ accepted: true; sessionId: string; runId: string | null }> {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    const persistenceError = session.loop.state().persistenceError;
    if (persistenceError) throw new JsonRpcError(-32020, persistenceError.message, persistenceError);
    const stillCurrent = session.loop.captureInputAdmission();
    const { message, images, presentation } = await this.contextInput(values, session);
    stillCurrent();
    signal?.throwIfAborted();
    if (session.loop.isRunning) throw new JsonRpcError(-32010, "Session is already running; steer or queue the message.");
    let resolveAdmission!: (runId: string | null) => void;
    let rejectAdmission!: (error: unknown) => void;
    const admitted = new Promise<string | null>((resolve, reject) => { resolveAdmission = resolve; rejectAdmission = reject; });
    const task = this.executeRun(session, message, images, { resolve: resolveAdmission, reject: rejectAdmission }, presentation);
    this.runTasks.add(task);
    void task.then(() => this.runTasks.delete(task), (error) => {
      this.runTasks.delete(task);
      this.emit("runtime/error", { message: formatError(error) });
    });
    const runId = await admitted;
    return {
      accepted: true,
      sessionId: session.loop.sessionId,
      runId,
    };
  }

  private async steerTurn(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    const stillCurrent = session.loop.captureInputAdmission();
    const { message, images, presentation } = await this.contextInput(values, session);
    stillCurrent();
    const runId = requiredString(values.runId, "runId");
    const admission = await session.loop.steer(message, runId, { images, ...(presentation ? { presentation } : {}) });
    this.emit("input/admitted", { sessionId: session.loop.sessionId, message, images, presentation, ...admission });
    this.publishLocalTitle(session);
    return admission;
  }

  private async queueTurn(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    const stillCurrent = session.loop.captureInputAdmission();
    const { message, images, presentation } = await this.contextInput(values, session);
    stillCurrent();
    const admission = await session.loop.enqueue(message, { images, ...(presentation ? { presentation } : {}) });
    this.emit("input/admitted", { sessionId: session.loop.sessionId, message, images, presentation, ...admission });
    this.publishLocalTitle(session);
    if (session.loop.isRunning) this.trackTask(this.observeQueue(session, session.loop.waitForIdle()));
    return admission;
  }

  private cancelTurn(params: unknown): unknown {
    const values = objectParams(params);
    const session = this.requiredSession(values);
    const runId = optionalString(values.runId) ?? session.loop.activeRunId;
    const operationId = session.loop.state().activeCompactionId;
    const alreadyStopping = session.activity?.phase === "stopping";
    const cancelled = session.loop.cancel(runId);
    if (cancelled) this.resolveApprovalsForSession(session.loop.sessionId, false);
    if (cancelled && !alreadyStopping) {
      if (session.loop.isRunning && session.activity?.phase !== "stopping") this.runEvents(session).onActivity?.({ phase: "stopping" });
      if (runId && this.team) this.trackTask(this.team.cancelForParentRun(session.loop.sessionId, runId));
      const observation = session.loop.observeRequestedStop();
      this.trackTask(observation.then(result => {
        this.emit("turn/stop_result", { sessionId: session.loop.sessionId, runId: runId ?? null, operationId, ...result });
      }));
    }
    return { cancelled, runId, status: !cancelled ? "no_active_work" : session.loop.isRunning ? "stopping" : "pausing_queue" };
  }

  private async prepareTeamChild(request: TeamChildRequest): Promise<void> {
    const parent = this.sessions.get(request.parentSessionId);
    if (this.closed || this.backupCleaning || this.permissionsUpdating || !parent
        || parent.loop.activeRunId !== request.parentRunId || parent.loop.state().cwd !== request.cwd
        || parent.permissions.preset === "read-only") throw new Error("The parent turn can no longer delegate this task.");
    const { providerId, model, reasoningEffort } = parent.provider;
    await this.connections.verifyConnected(providerId);
    await this.settingsStore.ensureSessionModel(request.childSessionId, model, reasoningEffort, providerId);
    await this.openSession({ sessionId: request.childSessionId, cwd: request.cwd });
    await this.request("session/rename", { sessionId: request.childSessionId, title: request.title });
  }

  private async runTeamTool(name: TeamPaneToolName, call: NormalizedToolCall, signal?: AbortSignal) {
    if (!this.team) throw new Error("Team panes are unavailable in this session.");
    const { sessionId: parentSessionId, runId: parentRunId, toolCallId: parentCallId } = call.provenance;
    const args = call.normalizedArgs;
    const parent = this.sessions.get(parentSessionId);
    if (parent?.loop.activeRunId !== parentRunId || parent.loop.state().cwd !== call.cwd) throw new Error("The parent turn changed.");
    signal?.throwIfAborted();
    if (name === "team_spawn") {
      const result = await this.team.spawn({ parentSessionId, parentRunId, parentCallId,
        cwd: call.cwd, title: String(args.title), task: String(args.task), direction: args.direction === "rows" ? "rows" : "columns",
        ...(signal ? { signal } : {}) });
      return { ok: result.status !== "not_started", output: JSON.stringify(result) };
    }
    const childSessionId = String(args.child_session_id);
    const result = name === "team_cancel" ? await this.team.cancel({ parentSessionId, childSessionId })
      : await this.team.wait({ parentSessionId, childSessionId, waitMs: Number(args.wait_ms), ...(signal ? { signal } : {}) });
    return { ok: true, output: JSON.stringify(result) };
  }

  private async respondToApproval(params: unknown): Promise<unknown> {
    const values = objectParams(params);
    const approvalId = requiredString(values.approvalId, "approvalId");
    const choice = values.choice ?? (values.approved === true ? "once" : values.approved === false ? "deny" : undefined);
    if (typeof choice !== "string" || !["deny", "once", "session_workspace_write", "session_command", "session_mcp_tool", "session_network"].includes(choice)) throw new JsonRpcError(-32602, "Invalid approval choice.");
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new JsonRpcError(-32011, "Approval is no longer pending.");
    const session = this.sessions.get(approval.sessionId);
    if (!session || session.loop.activeRunId !== approval.runId || approval.context.signal?.aborted) throw new JsonRpcError(-32011, "Approval is no longer active.");
    const { network } = approval.context;
    const networkGrant = choice === "session_network";
    if (networkGrant && !network) throw new JsonRpcError(-32602, "This is not a network approval.");
    if (network && choice !== "deny" && choice !== "once" && !networkGrant) throw new JsonRpcError(-32602, "Network approval cannot grant file or command permissions.");
    if (choice === "session_workspace_write" && (!approval.presentation.sessionWriteAllowed || !session.permissions.canGrant(approval.context.normalizedCall))) {
      throw new JsonRpcError(-32602, "This action cannot receive session-wide approval.");
    }
    if (choice === "session_command" && (!approval.presentation.sessionCommandAllowed || !session.permissions.canGrantCommand(approval.context.normalizedCall))) {
      throw new JsonRpcError(-32602, "This command cannot receive session-wide approval.");
    }
    if (choice === "session_mcp_tool" && (!approval.presentation.sessionMcpToolAllowed || !session.permissions.canGrantMcpTool(approval.context.normalizedCall))) {
      throw new JsonRpcError(-32602, "This MCP tool cannot receive session-wide approval.");
    }
    // Claim once before awaiting disk I/O: two windows cannot answer the same request.
    this.approvals.delete(approvalId);
    const permissionRevision = session.permissions.revision;
    let approved = choice !== "deny";
    try {
      if (networkGrant && network) {
        await session.journal.append({ version: 1, id: randomUUID(), sessionId: approval.sessionId, timestamp: new Date().toISOString(), type: "network_permission",
          details: { origin: network.origin, scope: network.scope, outcome: "grant_session" } });
        if (this.closed || approval.context.signal?.aborted || permissionRevision !== session.permissions.revision) approved = false;
        else { session.permissions.network.grant(network); this.emit("session/permissions", { sessionId: approval.sessionId, ...this.permissionsState(session) }); }
      }
      if (choice === "session_workspace_write" || choice === "session_command" || choice === "session_mcp_tool") {
        const commands = session.permissions.commands;
        const mcpTools = session.permissions.mcpTools;
        if (choice === "session_command") {
          const grant = session.permissions.commandGrant(approval.context.normalizedCall);
          if (!commands.some((item) => item.id === grant.id)) commands.push(grant);
        }
        if (choice === "session_mcp_tool") {
          const grant = session.permissions.mcpToolGrant(approval.context.normalizedCall);
          if (!mcpTools.some((item) => item.id === grant.id)) mcpTools.push(grant);
        }
        await this.recordPermissions(session, choice === "session_workspace_write" || session.permissions.workspaceWrite, approval.call.callId, commands, mcpTools);
        if (this.closed || approval.context.signal?.aborted || permissionRevision !== session.permissions.revision) {
          approved = false;
          await this.recordPermissions(session, session.permissions.workspaceWrite);
        }
        else {
          if (choice === "session_workspace_write") session.permissions.grant();
          else if (choice === "session_command") session.permissions.grantCommand(approval.context.normalizedCall);
          else session.permissions.grantMcpTool(approval.context.normalizedCall);
          this.emit("session/permissions", { sessionId: approval.sessionId, ...this.permissionsState(session) });
        }
      }
    } catch (error) {
      approval.resolve(false);
      this.emit("approval/resolved", { approvalId, sessionId: approval.sessionId, approved: false, choice: "deny" });
      throw error;
    }
    approval.resolve(approved);
    this.emit("approval/resolved", {
      approvalId,
      sessionId: approval.sessionId,
      runId: approval.runId,
      callId: approval.call.callId,
      approved,
      choice: approved ? choice : "deny",
    });
    return { resolved: true };
  }

  private permissionsState(session: OpenSession): SessionPermissions {
    return { preset: session.permissions.preset, workspaceWrite: session.permissions.workspaceWrite, workspace: session.permissions.workspace, commands: session.permissions.commands, mcpTools: session.permissions.mcpTools, network: session.permissions.network.all, rules: session.permissions.rules };
  }

  private async setPermissionPreset(params: unknown): Promise<SessionPermissions> {
    const session = this.requiredSession(params);
    const preset = objectParams(params).preset;
    if (!isSessionPermissionPreset(preset)) {
      throw new JsonRpcError(-32602, "Unknown permission preset.");
    }
    const { loop, permissions, journal } = session;
    const previousPreset = permissions.preset;
    if (previousPreset === preset) return this.permissionsState(session);
    if (this.permissionsUpdating) throw new JsonRpcError(-32010, "Wait for workspace rules to finish updating.");
    // Legacy presets can change the sandbox profile or offer reusable approvals.
    const changesLegacyPreset = !isPermissionPreset(previousPreset) || !isPermissionPreset(preset);
    const legacyChangeBlocked = () => changesLegacyPreset &&
      (loop.isRunning || loop.backgroundProcesses().some(process => process.running));
    if (legacyChangeBlocked()) {
      throw new JsonRpcError(-32010, "Finish the current turn and stop background processes before changing a legacy preset.");
    }
    const revision = permissions.revision;
    const presetRevision = permissions.presetRevision;
    await journal.append({ version: 1, id: randomUUID(), sessionId: loop.sessionId,
      timestamp: new Date().toISOString(), type: "session_permissions_changed",
      details: { previousPreset, requestedPreset: preset } });
    if (this.closed || this.sessions.get(loop.sessionId) !== session || this.permissionsUpdating ||
        permissions.revision !== revision || permissions.presetRevision !== presetRevision || legacyChangeBlocked()) {
      throw new JsonRpcError(-32010, "Session permissions or activity changed. Choose the preset again.");
    }
    permissions.setPreset(preset);
    const state = this.permissionsState(session);
    this.emit("session/permissions", { sessionId: loop.sessionId, ...state });
    return state;
  }

  private async recordPermissions(session: OpenSession, workspaceWrite: boolean, callId?: string, commands = session.permissions.commands, mcpTools = session.permissions.mcpTools): Promise<void> {
    await session.journal.append({ version: 1, id: randomUUID(), sessionId: session.loop.sessionId,
      timestamp: new Date().toISOString(), type: "session_permissions_changed",
      details: { workspaceWrite, commands, mcpTools, network: session.permissions.network.all,
        rulesHash: createHash("sha256").update(JSON.stringify(session.permissions.rules)).digest("hex"),
        rules: session.permissions.rules.rules.map(({ id, resource, action }) => ({ id, resource, action })),
        workspace: session.permissions.workspace, ...(callId ? { callId } : {}), expires: "runtime_restart_or_revocation" } });
  }

  private async revokePermissions(params: unknown): Promise<unknown> {
    const session = this.requiredSession(params);
    const commandId = optionalString(objectParams(params).commandId);
    if (commandId?.startsWith("network-")) session.permissions.revokeNetwork(commandId);
    else if (commandId?.startsWith("mcp-")) session.permissions.revokeMcpTool(commandId);
    else if (commandId) session.permissions.revokeCommand(commandId);
    else session.permissions.revoke();
    if (!commandId) session.loop.revokeWorkspaceTrust();
    this.resolveApprovalsForSession(session.loop.sessionId, false);
    session.loop.cancel(undefined, "Permissions revoked.", "permissions_revoked");
    await session.loop.stopProcesses();
    this.emit("session/permissions", { sessionId: session.loop.sessionId, ...this.permissionsState(session) });
    await this.recordPermissions(session, session.permissions.workspaceWrite);
    return this.permissionsState(session);
  }

  private runEvents(session: OpenSession, onRunId?: (id: string | undefined) => void): AgentRunOptions {
    const sessionId = session.loop.sessionId;
    return {
        onBackup: (result, recordId) => this.emit("turn/backup", { sessionId, runId: session.loop.activeRunId, recordId, ...result }),
        onRunStart: (message, images, presentation) => { this.failedAttemptPreviews.clear(sessionId); onRunId?.(session.loop.activeRunId); this.emit("turn/started", { sessionId, runId: session.loop.activeRunId, message, images, presentation }); this.publishLocalTitle(session); },
        onModelAttempt: (attempt) => {
          const runId = session.loop.activeRunId;
          const failedAttempt = runId && attempt.purpose === "response" && attempt.phase === "failed"
            ? this.failedAttemptPreviews.capture(sessionId, runId, attempt.id, session.streamingText) : undefined;
          if (attempt.purpose === "response" && attempt.phase !== "completed") session.streamingText = "";
          this.emit("turn/model_attempt", { sessionId, runId, ...attempt, ...(failedAttempt ? { failedAttempt } : {}) });
        },
        onCompaction: (event) => {
          const activeCompactionId = session.loop.state().activeCompactionId;
          const ownsActivity = activeCompactionId ? activeCompactionId === event.operationId
            : !session.loop.activeRunId || event.runId === session.loop.activeRunId;
          if (ownsActivity && ["completed", "noop", "failed", "cancelled"].includes(event.status) && session.activity?.phase !== "stopping") delete session.activity;
          this.emit("session/compaction", { sessionId, runId: session.loop.activeRunId ?? null,
            ...event, ...(event.message ? { message: safeDiagnostic(event.message) } : {}), notice: compactionNotice(event), state: session.loop.state() });
        },
        onContextBudget: (budget, recordId) => {
          const { zh, en } = contextBudgetWarnings(budget);
          this.emit("turn/context_budget", { sessionId, recordId, budget: { ...budget,
            ...(budget.warning ? { warning: zh ?? safeDiagnostic(budget.warning) } : {}) },
            ...(en ? { englishWarning: en } : {}) });
        },
        onActivity: (activity) => {
          if (activity.phase === "waiting_model") session.streamingText = "";
          const samePhase = session.activity?.phase === activity.phase && session.activity?.purpose === activity.purpose;
          session.activity = { ...activity, startedAt: samePhase ? session.activity!.startedAt : Date.now(), updatedAt: Date.now() };
          this.emit("turn/activity", { sessionId, runId: session.loop.activeRunId ?? null, operationId: session.loop.state().activeCompactionId, activity: session.activity });
        },
        onTextDelta: (delta) => {
          session.activity = { phase: "responding", startedAt: session.activity?.startedAt ?? Date.now(), updatedAt: Date.now() };
          session.streamingText += delta;
          this.emit("turn/text_delta", {
            sessionId,
            runId: session.loop.activeRunId,
            delta,
          });
        },
        onToolCall: (call) => {
          session.streamingText = "";
          this.emit("tool/call", { sessionId, runId: session.loop.activeRunId, call });
        },
        onToolResult: (call, result) => {
          this.emit("tool/result", { sessionId, runId: session.loop.activeRunId, call, result });
        },
        onFollowUpStart: (followUp, inputId, images, presentation) => {
          this.failedAttemptPreviews.clear(sessionId);
          onRunId?.(session.loop.activeRunId);
          session.streamingText = "";
          session.activity = { phase: "waiting_model", startedAt: Date.now(), updatedAt: Date.now() };
          this.emit("turn/follow_up_started", {
            sessionId,
            runId: session.loop.activeRunId,
            message: followUp,
            images,
            presentation,
            inputId,
          });
        },
      };
  }

  private trackTask(task: Promise<void>): void {
    this.runTasks.add(task);
    void task.then(() => this.runTasks.delete(task), (error) => {
      this.runTasks.delete(task);
      this.emit("runtime/error", { message: formatError(error) });
    });
  }

  private async observeQueue(session: OpenSession, operation: Promise<unknown>): Promise<void> {
    try { await operation; }
    catch (error) { this.emit("session/operation_error", { sessionId: session.loop.sessionId, message: formatError(error), state: session.loop.state() }); }
    finally {
      if (!session.loop.isRunning) { session.streamingText = ""; this.failedAttemptPreviews.clear(session.loop.sessionId); delete session.activity; }
      this.emit("session/updated", await this.describeOpenSession(session));
    }
  }

  private async executeRun(session: OpenSession, message: string, images: UserImage[] = [], admission?: { resolve: (runId: string | null) => void; reject: (error: unknown) => void }, presentation?: UserInputPresentation): Promise<void> {
    const sessionId = session.loop.sessionId;
    let lastRunId: string | undefined;
    this.failedAttemptPreviews.clear(sessionId);
    session.streamingText = "";
    session.activity = { phase: "waiting_model", startedAt: Date.now(), updatedAt: Date.now() };
    try {
      const runPromise = session.loop.run(message, { ...this.runEvents(session, id => { lastRunId = id; }), images, ...(presentation ? { presentation } : {}),
        onInputAdmitted: ({ runId }) => { admission?.resolve(runId); this.publishLocalTitle(session); } });
      const result = await runPromise;
      this.emit("turn/completed", { sessionId, runId: lastRunId ?? null, result, state: session.loop.state() });
    } catch (error) {
      admission?.reject(error);
      const state = session.loop.state();
      const event = state.phase === "completed" && !state.activeRunId && !state.persistenceError ? "session/operation_error"
        : state.phase === "aborted" ? "turn/aborted" : "turn/failed";
      this.emit(event, {
        sessionId,
        runId: lastRunId ?? state.activeRunId,
        message: formatError(error),
        state,
      });
    } finally {
      if (!session.loop.isRunning) {
        this.resolveApprovalsForSession(sessionId, false);
        this.failedAttemptPreviews.clear(sessionId);
        session.streamingText = "";
        delete session.activity;
      }
      try { this.emit("session/updated", await this.describeOpenSession(session)); }
      catch (error) {
        // A damaged/unreadable journal must not mask the original storage fault
        // or remove the live transcript already on screen.
        const state = session.loop.state();
        if (!state.persistenceError) throw error;
        this.emit("session/persistence_error", { sessionId, message: state.persistenceError.message, state });
      }
    }
  }

  private async requestApproval(
    sessionId: string,
    runId: string,
    call: ToolCall,
    description: string,
    context?: ApprovalContext,
  ): Promise<boolean> {
    if (!context) throw new Error("Normalized approval context required.");
    const session = this.sessions.get(sessionId);
    if (!session || context.signal?.aborted || this.closed) return false;
    const presentation: ApprovalRequest["presentation"] = context.network ? {
      title: "允许访问这个网络目标？", workspace: context.normalizedCall.cwd, workspaceName: basename(context.normalizedCall.cwd), sessionWriteAllowed: false,
      network: context.network, ...(context.networkViaSystemProxy === undefined ? {} : { networkViaSystemProxy: context.networkViaSystemProxy }),
      english: {
        title: "Allow access to this network destination?",
        warning: `Network access for ${context.network.scope === "shell_network" ? "this command and its child processes" : "this built-in tool"}. This permission covers the protocol, host, and port. Direct connections to private addresses need a separate rule. An upstream proxy chooses the destination IP. An approved site can still receive uploaded data.`,
      },
      command: context.network.origin, warning: `${context.network.scope === "shell_network" ? "命令及其子进程" : "内置工具"}的网络授权，限此协议、主机和端口。直连私网地址需要单独的规则。走上游代理时，由代理决定目标 IP。允许的网站仍可能接收上传数据。` }
      : call.name === "team_spawn" ? {
        title: "允许启动这个团队分屏？", workspace: context.normalizedCall.cwd,
        workspaceName: basename(context.normalizedCall.cwd), sessionWriteAllowed: false,
        command: `${String(context.normalizedCall.normalizedArgs.title)}\n\n${String(context.normalizedCall.normalizedArgs.task)}`,
        warning: `将使用 ${session.provider.providerId} · ${session.provider.model} 单独发起一次任务。子会话收到上面这段任务，工具权限单独审批。`,
        english: {
          title: "Start this team pane?",
          warning: `This starts a separate model turn using ${session.provider.providerId} · ${session.provider.model}. The teammate receives the assignment above and has its own tool approvals.`,
        },
      } : await approvalPresentation(call, context.normalizedCall,
        session.permissions.preset === "review" && session.permissions.canGrant(context.normalizedCall),
        !isPermissionPreset(session.permissions.preset) && session.permissions.canGrantCommand(context.normalizedCall),
        session.permissions.preset === "full-allow",
        session.permissions.preset !== "manual" && session.permissions.preset !== "read-only" && session.permissions.canGrantMcpTool(context.normalizedCall));
    if (!context.network && !context.workspaceTrustRequired && call.name === "run_command") {
      if (context.reasonCode === "listener_requires_approval") {
        presentation.title = "允许这条命令监听端口？";
        presentation.english = { ...presentation.english, title: "Allow this command to listen on a port?" };
      } else if (context.reasonCode === "model_review_required") {
        presentation.title = "自动评审需要你确认这条命令";
        presentation.english = { ...presentation.english, title: "The automatic review needs your confirmation" };
      }
    } else if (!context.network && context.normalizedCall.mcp && context.reasonCode === "model_review_required") {
      presentation.title = `自动评审需要你确认 MCP 工具 ${context.normalizedCall.mcp.serverId} / ${context.normalizedCall.mcp.originalTool}`;
      presentation.english = {
        ...presentation.english,
        title: `The automatic review needs your confirmation for MCP tool ${context.normalizedCall.mcp.serverId} / ${context.normalizedCall.mcp.originalTool}`,
      };
    }
    if (context.workspaceTrustRequired) presentation.workspaceTrustRequired = true;
    if (context.signal?.aborted || this.closed) return false;
    const approvalId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const abort = () => {
        this.approvals.delete(approvalId);
        finish(false);
        this.emit("approval/resolved", { approvalId, sessionId, runId, callId: call.callId, approved: false, choice: "deny" });
      };
      const finish = (approved: boolean) => { context.signal?.removeEventListener("abort", abort); resolve(approved); };
      context.signal?.addEventListener("abort", abort, { once: true });
      this.approvals.set(approvalId, { id: approvalId, sessionId, runId, call, description, presentation, context, resolve: finish });
      this.emit("approval/requested", { approvalId, sessionId, runId, call, description, presentation });
    });
  }

  private resolveApprovalsForSession(sessionId: string, approved: boolean): void {
    for (const [approvalId, approval] of this.approvals) {
      if (approval.sessionId !== sessionId) continue;
      this.approvals.delete(approvalId);
      approval.resolve(approved);
      this.emit("approval/resolved", {
        approvalId,
        sessionId,
        runId: approval.runId,
        callId: approval.call.callId,
        approved,
      });
    }
  }

  private revokeMcpGrantsAndApprovals(serverKeyOrPrefix: string, toolName?: string): void {
    for (const [approvalId, approval] of this.approvals) {
      const mcp = approval.context.normalizedCall.mcp;
      if (!mcp) continue;
      const matchesServer =
        mcp.serverKey === serverKeyOrPrefix || mcp.serverKey.startsWith(serverKeyOrPrefix);
      const matchesTool = !toolName || mcp.originalTool === toolName;
      if (!matchesServer || !matchesTool) continue;
      this.approvals.delete(approvalId);
      approval.resolve(false);
      this.emit("approval/resolved", {
        approvalId,
        sessionId: approval.sessionId,
        runId: approval.runId,
        callId: approval.call.callId,
        approved: false,
        choice: "deny",
      });
    }
    for (const session of this.sessions.values()) {
      let changed = false;
      if (toolName) {
        for (const grant of session.permissions.mcpTools) {
          if (grant.serverKey === serverKeyOrPrefix && grant.toolName === toolName) {
            session.permissions.revokeMcpTool(grant.id);
            changed = true;
          }
        }
      } else {
        changed = session.permissions.revokeMcpServer(serverKeyOrPrefix);
      }
      if (changed) {
        this.emit("session/permissions", {
          sessionId: session.loop.sessionId,
          ...this.permissionsState(session),
        });
      }
    }
  }

  private async createProvider(sessionId?: string): Promise<SelectableModelProvider> {
    const settings = sessionId ? await this.settingsStore.ensureSessionModel(sessionId) : await this.settingsStore.read();
    const selected = this.connections.selection(settings, sessionId);
    const provider = new SelectableModelProvider(selected.id,
      this.connections.create(selected.id, selected.model, selected.reasoningEffort, settings?.contextWindowByModel, selected.longContext));
    const respond = provider.respond.bind(provider);
    provider.respond = async (request, onDelta) => {
      const managed = request.input.some(item => {
        const blocks = Array.isArray(item.content) ? item.content : item.type === "function_call_output" && Array.isArray(item.output) ? item.output : [];
        return blocks.some(block => block && typeof block === "object" && (block as { type?: unknown; image_url?: unknown }).type === "input_image"
          && typeof (block as { image_url?: unknown }).image_url === "string" && String((block as { image_url: string }).image_url).startsWith("sancho-asset://"));
      });
      if (!managed) return respond(request, onDelta);
      const model = provider.model;
      const limits = await provider.getContextLimits?.(request.signal);
      const policy = imagePolicyForModel(model, limits);
      const input = await this.clips.materialize(request.input, policy, request.signal);
      const latest = await provider.getContextLimits?.(request.signal);
      if (provider.model !== model || limits?.identity !== latest?.identity) throw new Error("The model or account changed while processing the image. The request was not sent and the context item was kept.");
      return respond({ ...request, input }, onDelta);
    };
    return provider;
  }

  private publishLocalTitle(session: OpenSession): void {
    if (session.titlePublished) return;
    session.titlePublished = true;
    const id = session.loop.sessionId;
    // Manual rename/reset share this lock. Only persisted global provenance may
    // decide a notification: another Host's first input/manual title wins too.
    const task = withFileLock(join(this.sessionsDirectory, `${id}.title`), async () => {
      if (this.closed || this.sessions.get(id) !== session) return;
      const records = await session.journal.read(), first = localTitleRecord(records);
      if (!first || records.some(record => record.type === "session_title_updated"
        || (record.type === "session_title_generation" && record.details.status === "completed"))) return;
      const title = (first.details.sessionTitle as { title: string | null }).title;
      if (title) this.emit("session/title_updated", { sessionId: id, title, titleUpdatedAt: first.timestamp });
    }).catch(error => {
      const detail = safeDiagnostic(formatError(error));
      if (!this.closed) this.emit("runtime/notice", { message: `会话标题未更新：${detail}`, englishMessage: `The session title could not be updated: ${detail}` });
    });
    this.runTasks.add(task);
    void task.finally(() => this.runTasks.delete(task));
  }

  private async contextInput(values: Record<string, unknown>, session: OpenSession): Promise<{ message: string; images: UserImage[]; presentation?: UserInputPresentation }> {
    await session.loop.waitForConfiguration();
    let message = typeof values.message === "string" ? values.message : "";
    const presentation: UserInputPresentation = { text: message, contextClipIds: [] };
    try {
      const skillInvocation = await this.skills.expandSlashCommand(message, session.loop.state().cwd);
      if (skillInvocation.invoked) {
        message = skillInvocation.expandedMessage;
      }
    } catch (error) {
      throw new JsonRpcError(-32602, error instanceof Error ? error.message : String(error));
    }
    const images: UserImage[] = [];
    if (values.contextClipIds !== undefined && !Array.isArray(values.contextClipIds)) throw new JsonRpcError(-32602, "Invalid Context Tray reference.");
    if (values.contextOriginalImageIds !== undefined && (!Array.isArray(values.contextOriginalImageIds) || values.contextOriginalImageIds.some(id => typeof id !== "string"))) throw new JsonRpcError(-32602, "Invalid image send mode.");
    const originals = new Set((values.contextOriginalImageIds ?? []) as string[]);
    for (const id of originals) if (!(values.contextClipIds as string[] | undefined)?.includes(id)) throw new JsonRpcError(-32602, "Original-image mode applies only to attached images.");
    for (const id of (values.contextClipIds ?? []) as unknown[]) {
      if (typeof id !== "string") throw new JsonRpcError(-32602, "Invalid Context Tray reference.");
      const clip = await this.clips.get(id);
      if (clip.image) {
        images.push({ ...structuredClone(clip.image), ...(originals.has(id) ? { sendOriginal: true } : {}) });
      } else if (clip.text !== undefined) {
        presentation.contextClipIds.push(id);
        if (originals.has(id)) throw new JsonRpcError(-32602, "Text context items do not have an image send mode.");
        const source = clip.source?.sessionId ? `; source session ${clip.source.sessionId}` : "";
        message += `${message ? "\n\n" : ""}[Context reference: ${clip.title}${source}]\n${clip.text}`;
      }
    }
    if (images.length) {
      const model = session.provider.model, limits = await session.provider.getContextLimits?.();
      const policy = imagePolicyForModel(model, limits);
      for (const image of images) {
        const prepared = await this.clips.prepareForModel(image, policy);
        image.width = prepared.sourceWidth; image.height = prepared.sourceHeight;
      }
      const latest = await session.provider.getContextLimits?.();
      if (session.provider.model !== model || limits?.identity !== latest?.identity) throw new JsonRpcError(-32010, "The model or account changed while processing the image. The message was not accepted and the draft was kept. Try again.");
    }
    if (!message.trim() && !images.length) throw new JsonRpcError(-32602, "Message cannot be empty.");
    return { message, images, presentation };
  }

  private requiredSession(params: unknown): OpenSession {
    const values = objectParams(params);
    const sessionId = requiredString(values.sessionId, "sessionId");
    const session = this.sessions.get(sessionId);
    if (!session) throw new JsonRpcError(-32004, `Session is not open: ${sessionId}`);
    return session;
  }

  private async describeOpenSession(session: OpenSession): Promise<unknown> {
    // Capture journal, committed controller state, and Host-owned live fields in
    // one synchronous callback. Legacy reference decoration below may await I/O,
    // but it only edits this detached snapshot, never re-reads live fields.
    let opened;
    try { opened = await session.loop.capture((records, state) => {
      const sessionId = session.loop.sessionId;
      const sync = { ...this.sessionSync(sessionId) };
      sync.snapshot++;
      this.syncPoints.set(sessionId, sync);
      const transcript = transcriptFromRecords(records);
      const failedAttempt = !state.persistenceError ? this.failedAttemptPreviews.get(sessionId, state.activeRunId) : undefined;
      if (state.persistenceError) transcript.push({ id: `storage-${state.persistenceError.recordId}`, timestamp: state.persistenceError.occurredAt, kind: "status", text: state.persistenceError.message });
      return structuredClone({
        session: summaryFromState(state, records), state, transcript, sync,
        // Once assistant_turn is committed its text belongs to transcript; a
        // callback clearing the old live buffer may not have run yet.
        streamingText: state.phase === "sampling" && state.activeRunId ? session.streamingText : "",
        ...(failedAttempt ? { failedAttempt } : {}),
        ...(session.activity && (state.activeRunId || state.activeCompactionId) ? { activity: session.activity } : {}),
        permissions: this.permissionsState(session),
        pendingApprovals: [...this.approvals.values()].filter(approval => approval.sessionId === sessionId)
          .map(({ id, sessionId, runId, call, description, presentation }) => ({ approvalId: id, sessionId, runId, call, description, presentation })),
        config: {
          provider: session.provider.providerId,
          model: session.provider.model,
          reasoningEffort: session.provider.reasoningEffort ?? null,
          ...(session.provider.longContext ? { longContext: true } : {}),
        },
      });
    }); }
    catch (error) {
      const failure = session.loop.state().persistenceError;
      if (failure) throw new JsonRpcError(-32020, failure.message, failure);
      throw error;
    }
    const { transcript } = opened;
    // Legacy records have no display metadata. Only project exact stored blocks;
    // never rewrite the journal or heuristically remove arbitrary user text.
    if (transcript.some(item => item.kind === "user" && !item.presentation && item.text?.includes("[引用资料："))) {
      try {
      const clips = await this.clips.list(true);
      for (const item of transcript) {
        if (item.kind !== "user" || item.presentation || !item.text?.includes("[引用资料：")) continue;
        let text = item.text; const ids: string[] = [];
        for (;;) {
          const candidates = clips.filter(clip => {
            if (clip.text === undefined || ids.includes(clip.id)) return false;
            const block = `[引用资料：${clip.title}${clip.source?.sessionId ? `；来源会话 ${clip.source.sessionId}` : ""}]\n${clip.text}`;
            return text === block || text.endsWith(`\n\n${block}`);
          });
          if (candidates.length !== 1) break;
          const clip = candidates[0]!;
          const block = `[引用资料：${clip.title}${clip.source?.sessionId ? `；来源会话 ${clip.source.sessionId}` : ""}]\n${clip.text}`;
          text = text === block ? "" : text.slice(0, -(block.length + 2)); ids.unshift(clip.id);
        }
        if (ids.length) item.presentation = { text, contextClipIds: ids, originalText: item.text };
      }
      } catch (error) {
        const detail = safeDiagnostic(formatError(error));
        transcript.push({ id: "legacy-reference-unavailable", kind: "notice", timestamp: new Date().toISOString(),
          text: `资料来源暂时无法读取，已保留原始消息：${detail}`,
          englishText: `The context source could not be read. The original message is kept. ${detail}` });
      }
    }
    return opened;
  }

  private async listSessions(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.sessionsDirectory);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      throw error;
    }
    const summaries = await Promise.all(
      names
        .filter((name) => name.endsWith(".jsonl"))
        .map(async (name): Promise<SessionSummary | undefined> => {
          const sessionId = name.slice(0, -".jsonl".length);
          try {
            const open = this.sessions.get(sessionId);
            if (open) {
              const state = open.loop.state();
              try { return summaryFromState(state, await open.journal.read()); }
              catch (error) {
                // Keep a known faulty live session visible; do not pretend its
                // damaged history has been repaired or loaded successfully.
                if (state.persistenceError) return summaryFromState(state, []);
                throw error;
              }
            }
            const journal = new FileEventJournal({ sessionId, directory: this.sessionsDirectory });
            const records = await journal.read();
            return summaryFromRecords(sessionId, records);
          } catch {
            return undefined;
          }
        }),
    );
    return summaries
      .filter((summary): summary is SessionSummary => summary !== undefined)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  private emit(method: string, params?: unknown): void {
    const values = asObject(params);
    const sessionId = typeof values?.sessionId === "string" ? values.sessionId : undefined;
    if (sessionId) {
      const sync = { ...this.sessionSync(sessionId) };
      sync.sequence++;
      this.syncPoints.set(sessionId, sync);
      this.emitNotification(method, { ...values, sync });
    } else {
      // Full snapshots retain their capture point, even if decoration/read
      // completion delayed their delivery behind newer notifications.
      this.emitNotification(method, params);
    }
  }

  private sessionSync(sessionId: string): SessionSyncPoint {
    return this.syncPoints.get(sessionId) ?? { runtimeId: this.runtimeId, sequence: 0, snapshot: 0 };
  }
}

function summaryFromState(state: AgentSessionState, records: readonly AgentJournalRecord[]): SessionSummary {
  return {
    id: state.sessionId,
    ...titleFromRecords(records),
    ...titleMetadata(records),
    cwd: state.cwd,
    phase: state.phase,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    active: state.activeRunId !== null || Boolean(state.activeCompactionId),
  };
}

function summaryFromRecords(sessionId: string, records: readonly AgentJournalRecord[]): SessionSummary | undefined {
  const first = records[0];
  const last = records.at(-1);
  const cwd = workspaceFromRecords(records);
  if (!first || !last || !cwd) return undefined;
  const phase = phaseFromRecords(records);
  return {
    id: sessionId,
    ...titleFromRecords(records),
    ...titleMetadata(records),
    cwd,
    phase,
    createdAt: first.timestamp,
    updatedAt: last.timestamp,
    active: phase === "sampling" || phase === "awaiting_approval" || phase === "executing_tools",
  };
}

function titleMetadata(records: readonly AgentJournalRecord[]): { titleUpdatedAt?: string } {
  const record = records.findLast(record => record.type === "session_title_updated" || (record.type === "session_title_generation" && record.details.status === "completed"));
  if (record) return { titleUpdatedAt: String(record.details.titleUpdatedAt ?? record.timestamp) };
  const local = localTitleRecord(records);
  return local && (local.details.sessionTitle as { title: string | null }).title ? { titleUpdatedAt: local.timestamp } : {};
}

function titleFromRecords(records: readonly AgentJournalRecord[]): Pick<SessionSummary, "title" | "titleIsDefault"> {
  const generated = records.findLast(record => (record.type === "session_title_updated" || (record.type === "session_title_generation" && record.details.status === "completed")) && typeof record.details.title === "string");
  if (generated) return { title: String(generated.details.title) };
  const local = localTitleRecord(records);
  if (local) {
    const title = (local.details.sessionTitle as { title: string | null }).title;
    return title ? { title } : { title: "New session", titleIsDefault: true };
  }
  const firstMessage = records.find((record) => record.type === "run_started")?.details.message;
  if (typeof firstMessage === "string" && firstMessage.trim()) {
    const compact = firstMessage.trim().replace(/\s+/g, " ");
    return { title: compact.length > 42 ? `${compact.slice(0, 41)}…` : compact };
  }
  return { title: "New session", titleIsDefault: true };
}

function phaseFromRecords(records: readonly AgentJournalRecord[]): AgentRunPhase {
  let phase: AgentRunPhase = "idle";
  for (const record of records) {
    if (record.type === "sampling_started") phase = "sampling";
    else if (record.type === "approval_requested") phase = "awaiting_approval";
    else if (
      record.type === "tool_batch_planned" ||
      record.type === "tool_execution_started" ||
      record.type === "approval_resolved"
    ) {
      phase = "executing_tools";
    } else if (record.type === "run_completed") phase = "completed";
    else if (record.type === "run_failed") phase = "failed";
    else if (record.type === "run_aborted") phase = "aborted";
    else if (record.type === "session_started" || record.type === "session_reset" || record.type === "session_recovered") {
      phase = "idle";
    }
  }
  return phase;
}

function presentationFrom(value: unknown): UserInputPresentation | undefined {
  const item = asObject(value);
  if (!item || typeof item.text !== "string" || !Array.isArray(item.contextClipIds) || !item.contextClipIds.every(id => typeof id === "string")) return undefined;
  return { text: item.text, contextClipIds: item.contextClipIds as string[] };
}

function contextBudgetWarnings(budget: { source?: unknown; model?: unknown; contextWindow?: unknown }): { zh?: string; en?: string } {
  if (budget.source !== "fallback" || typeof budget.model !== "string" || typeof budget.contextWindow !== "number") return {};
  const window = new Intl.NumberFormat("en").format(budget.contextWindow);
  return {
    zh: safeDiagnostic(`未取得 ${budget.model} 的模型窗口；暂按 ${budget.contextWindow} token 保守预算（非已确认上限），可在 settings.json 的 contextWindowByModel 配置。`),
    en: safeDiagnostic(`Sancho could not confirm the context window for ${budget.model}. It is using a conservative budget of ${window} tokens. You can set contextWindowByModel in settings.json.`),
  };
}

function transcriptFromRecords(records: readonly AgentJournalRecord[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const admitted = new Set<string>();
  const generated = new Set<string>();
  for (const record of records) {
    if (record.type === "workspace_backup") {
      const backup = record.details, snapshot = asObject(backup.snapshot);
      if (backup.status === "failed") {
        const message = String(backup.message);
        items.push({ id: record.id, kind: "notice", timestamp: record.timestamp, text: message,
          englishText: message.startsWith("No backup is available for this turn:")
            ? message : `No backup is available for this run. ${message}` });
      } else if (backup.status === "saved" && snapshot) items.push({ id: record.id, kind: "notice", timestamp: record.timestamp,
        text: `已备份 ${snapshot.files} 个文件 · ${snapshot.id}`,
        englishText: `Backed up ${snapshot.files} ${snapshot.files === 1 ? "file" : "files"} · ${snapshot.id}` });
    } else if (record.type === "context_compaction" || record.type === "compaction_finished") {
      const details = record.details;
      const event = { ...details, trigger: details.trigger ?? "manual",
        status: details.status === "completed" && details.reason === "unchanged" ? "noop" : details.status,
      } as unknown as CompactionEvent;
      if (typeof event.operationId === "string") {
        const notice = compactionNotice(event, record.timestamp);
        if (notice) items.push(notice);
      }
    } else if (record.type === "session_permissions_changed") {
      if (record.details.requestedPreset !== undefined) continue;
      const commandCount = Array.isArray(record.details.commands) ? record.details.commands.length : 0;
      const mcpCount = Array.isArray(record.details.mcpTools) ? record.details.mcpTools.length : 0;
      const workspaceName = record.details.workspaceWrite === true ? basename(String(record.details.workspace)) : undefined;
      const scopes = [workspaceName !== undefined ? `${workspaceName} 项目编辑` : "", commandCount ? `${commandCount} 条命令` : "", mcpCount ? `${mcpCount} 个 MCP 工具` : ""].filter(Boolean);
      const englishScopes = [workspaceName !== undefined ? `edits in ${workspaceName}` : "", commandCount ? `${commandCount} ${commandCount === 1 ? "command" : "commands"}` : "", mcpCount ? `${mcpCount} MCP ${mcpCount === 1 ? "tool" : "tools"}` : ""].filter(Boolean);
      items.push({ id: record.id, kind: "permission", timestamp: record.timestamp,
        text: scopes.length ? `历史授权：${scopes.join("、")} · 当前授权以顶部权限菜单为准` : "已撤销本会话授权",
        englishText: englishScopes.length ? `Previous grants: ${englishScopes.join(", ")}. See Permissions for current grants.` : "Permissions for this session were revoked." });
    } else if (record.type === "context_budget") {
      const budget = asObject(record.details.budget);
      if (typeof budget?.warning === "string") {
        const { zh, en } = contextBudgetWarnings(budget);
        items.push({ id: record.id, kind: "notice", timestamp: record.timestamp, text: zh ?? budget.warning, ...(en ? { englishText: en } : {}) });
      }
    } else if (record.type === "input_admitted") {
      const input = asObject(record.details.input);
      if (typeof input?.id === "string" && typeof input.text === "string" && !admitted.has(input.id)) {
        admitted.add(input.id);
        items.push({ id: `input-${input.id}`, kind: "user", timestamp: record.timestamp, text: input.text, ...(presentationFrom(input.presentation) ? { presentation: presentationFrom(input.presentation)! } : {}), ...(Array.isArray(input.images) ? { images: input.images as UserImage[] } : {}) });
      }
    } else if (record.type === "session_recovered" && Array.isArray(record.details.outputs)) {
      const outcomes = record.details.outputs.map(asObject);
      if (outcomes.some(output => ["unknown", "reported_success", "background_started"].includes(String(output?.outcome)))) {
        items.push({ id: record.id, kind: "notice", timestamp: record.timestamp,
          text: "上次执行有未完整记录的工具结果。请先核对实际结果，再决定是否重试。",
          englishText: "Some tool results from the previous run were not fully recorded. Check the actual results before retrying." });
      }
    } else if (record.type === "input_cancelled") {
      items.push({ id: record.id, kind: "notice", timestamp: record.timestamp, text: "一条排队输入已取消，未继续执行。", englishText: "A queued message was cancelled and did not run." });
    } else if (record.type === "user_message") {
      // Legacy and embedded writers can use this event instead of the input
      // inbox. Replay already includes it in model context; display it too.
      const text = optionalString(record.details.message);
      if (text) items.push({ id: record.id, kind: "user", timestamp: record.timestamp, text });
    } else if (record.type === "run_started") {
      if (typeof record.details.inputId === "string" && admitted.has(record.details.inputId)) continue;
      const text = optionalString(record.details.message);
      if (text || Array.isArray(record.details.images)) items.push({ id: record.id, kind: "user", timestamp: record.timestamp, text: text ?? "", ...(presentationFrom(record.details.presentation) ? { presentation: presentationFrom(record.details.presentation)! } : {}), ...(Array.isArray(record.details.images) ? { images: record.details.images as UserImage[] } : {}) });
    } else if (record.type === "assistant_turn") {
      const text = optionalString(record.details.text);
      if (text) items.push({ id: record.id, kind: "assistant", timestamp: record.timestamp, text });
    } else if (record.type === "tool_batch_planned") {
      if (!Array.isArray(record.details.calls)) continue;
      for (const [index, value] of record.details.calls.entries()) {
        const call = asObject(value);
        if (!call || typeof call.callId !== "string" || typeof call.name !== "string") continue;
        items.push({
          id: `${record.id}:${index}`,
          kind: "tool",
          timestamp: record.timestamp,
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
        });
      }
    } else if (record.type === "generated_image_saved") {
      const callId = optionalString(record.details.callId), image = asObject(record.details.image);
      if (callId && typeof image?.assetId === "string" && !generated.has(callId)) {
        generated.add(callId);
        items.push({ id: `generated-${callId}`, kind: "assistant", timestamp: record.timestamp, text: "", images: [image as unknown as UserImage] });
      }
    } else if (record.type === "tool_execution_completed") {
      const callId = optionalString(record.details.callId);
      const result = asObject(record.details.result);
      const existing = callId
        ? [...items].reverse().find((item) => item.kind === "tool" && item.callId === callId)
        : undefined;
      if (existing) {
        existing.ok = record.details.ok === true;
        if (typeof result?.output === "string") existing.text = result.output;
      }
      if (record.details.ok === true && Array.isArray(result?.images) && result.images.length && !generated.has(callId ?? "")) {
        if (callId) generated.add(callId);
        items.push({
        id: `generated-${callId}`, kind: "assistant", timestamp: record.timestamp, text: "", images: result.images as UserImage[],
        });
      }
      if (record.details.name === "generate_image" && record.details.ok === false && result?.terminal === true) items.push({
        id: `${generated.has(callId ?? "") ? "generated-error" : "generated"}-${callId}`, kind: "notice", timestamp: record.timestamp, text: String(result.output ?? "Image generation did not finish."),
      });
    } else if (record.type === "run_failed" || record.type === "run_aborted") {
      const text = optionalString(record.details.error) ?? optionalString(record.details.reason);
      if (text) items.push({ id: record.id, kind: "status", timestamp: record.timestamp, text });
    }
  }
  return items;
}

function workspaceFromRecords(records: readonly AgentJournalRecord[]): string | undefined {
  for (const record of records) {
    if (record.type !== "session_started" && record.type !== "session_reset") continue;
    const cwd = optionalString(record.details.cwd);
    if (cwd) return cwd;
  }
  return undefined;
}

async function resolveWorkspace(path: string): Promise<string> {
  try {
    const resolved = await realpath(path);
    const metadata = await stat(resolved);
    if (!metadata.isDirectory()) throw new Error("not a directory");
    return resolved;
  } catch (error) {
    throw new JsonRpcError(-32602, `Workspace is not an accessible directory: ${path}`, formatError(error));
  }
}

function objectParams(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new JsonRpcError(-32602, "Params must be an object.");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new JsonRpcError(-32602, `${name} is required.`);
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function assertSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    throw new JsonRpcError(-32602, "Invalid sessionId.");
  }
}

function formatError(error: unknown): string { return safeDiagnostic(error); }

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
