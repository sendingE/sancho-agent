import { safeDiagnostic } from "../security/log-redaction.js";
import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeShell } from "../security/shell-analysis.js";
import { MxcExecutor, shellQuote, type SandboxExecutor, type SandboxNetwork } from "../sandbox/mxc-executor.js";
import type {
  FunctionToolDefinition,
  JsonObject,
  ToolCall,
  ToolExecutionContext,
  ToolExecutionResult,
  ImageGenerationRequest,
} from "../core/types.js";
import { fingerprintToolCall } from "../security/tool-call-fingerprint.js";
import { readWriteTarget } from "../security/approval.js";
import { checkSafetyRules } from "../security/builtin-permission-policy.js";
import { CredentialService } from "../credentials/service.js";
import { CredentialStore, permits, redact } from "../credentials/store.js";
import { githubIssues, githubRequest, type GitHubIssueInput } from "../credentials/github.js";
import { startCredentialProxy } from "../credentials/proxy.js";
import { startEgressProxy, type EgressRoute, type NetworkAuthorization } from "../network/egress-proxy.js";
import { SessionPermissionPolicy } from "../security/session-permission-policy.js";
import { networkTarget, type NetworkTarget } from "../security/permission-rules.js";
import { NetworkPermissions } from "../security/network-permissions.js";
import { ToolOutputStore, OUTPUT_PREVIEW_CHARACTERS } from "../storage/tool-output.js";
import { resolveSanchoHome } from "../auth/store.js";
import { assertId } from "../storage/files.js";
import { storagePolicy } from "../storage/policy.js";
import { SkillRegistry } from "../skills/registry.js";
import { McpClientManager, isMcpToolName } from "../mcp/client-manager.js";
import { McpConfigStore } from "../mcp/config-store.js";
import type {
  NormalizedToolCall,
  PermissionDecision,
  ToolCallNormalizationContext,
  ToolEffects,
} from "../security/types.js";

const MAX_FILE_BYTES = 1024 * 1024;

export type TeamPaneToolName = "team_spawn" | "team_wait" | "team_cancel";
type TeamPaneToolHandler = (name: TeamPaneToolName, call: NormalizedToolCall, signal?: AbortSignal) => Promise<ToolExecutionResult>;

interface RegisteredTool {
  definition: FunctionToolDefinition;
  parallelSafe: boolean;
  normalizeToolCall: (arguments_: JsonObject, cwd: string) => Promise<PreparedToolCall>;
}

interface PreparedToolCall {
  normalizedArgs: JsonObject;
  effects: ToolEffects;
  executable?: NormalizedToolCall["executable"];
  shell?: NormalizedToolCall["shell"];
}

export class BuiltinTools {
  private readonly tools: Map<string, RegisteredTool>;
  readonly sandbox: SandboxExecutor;
  private trustedWorkspace: string | undefined;
  readonly credentials: CredentialService;
  private readonly networkPermissions = new NetworkPermissions();
  private permissions: SessionPermissionPolicy | undefined;
  private readonly home: string;
  private readonly networkAudit: ((event: { origin: string; scope: string; outcome: string; callId: string }) => Promise<void>) | undefined;
  private readonly imageGenerationAvailable: () => boolean;
  private readonly imageGeneration: ((request: ImageGenerationRequest) => Promise<import("../runtime/types.js").UserImage>) | undefined;
  private readonly teamPaneTool: TeamPaneToolHandler | undefined;
  readonly skills: SkillRegistry;
  readonly mcp: McpClientManager;

  constructor(options: { sandbox?: SandboxExecutor; homeDirectory?: string; userHomeDirectory?: string; skills?: SkillRegistry; mcp?: McpClientManager; credentials?: CredentialService; permissions?: SessionPermissionPolicy; imageGenerationAvailable?: () => boolean; imageGeneration?: (request: ImageGenerationRequest) => Promise<import("../runtime/types.js").UserImage>; networkAudit?: (event: { origin: string; scope: string; outcome: string; callId: string }) => Promise<void>; teamPaneTool?: TeamPaneToolHandler } = {}) {
    this.home = options.homeDirectory ?? resolveSanchoHome();
    this.permissions = options.permissions;
    this.networkAudit = options.networkAudit;
    this.teamPaneTool = options.teamPaneTool;
    this.imageGeneration = options.imageGeneration;
    this.imageGenerationAvailable = options.imageGenerationAvailable ?? (() => Boolean(this.imageGeneration));
    this.skills = options.skills ?? new SkillRegistry({
      ...(options.homeDirectory !== undefined ? { homeDirectory: options.homeDirectory } : {}),
      ...(options.userHomeDirectory !== undefined ? { userHomeDirectory: options.userHomeDirectory } : {}),
    });
    this.mcp = options.mcp ?? new McpClientManager({
      configStore: new McpConfigStore({
        homeDirectory: this.home,
        trustStore: this.skills.trustStore,
      }),
      homeDirectory: this.home,
    });
    this.credentials = options.credentials ?? new CredentialService(new CredentialStore(options.homeDirectory));
    this.sandbox = options.sandbox ?? new MxcExecutor(options.homeDirectory, () => this.credentials.store.protectedProxyPaths(), (environment) => this.credentials.store.protectEnvironment(environment));
    const registered = [createReadFileTool(), createListFilesTool(), createWriteFileTool(), createRunCommandTool(this.credentials), createCredentialListTool(), createGitHubTool(this.credentials), createProcessTool("read_process"), createProcessTool("stop_process"), createReadOutputTool(), createLoadSkillTool(this.skills), createReadSkillResourceTool(this.skills)];
    if (this.imageGeneration) registered.push(createImageGenerationTool());
    if (this.teamPaneTool) registered.push(...createTeamPaneTools());
    this.tools = new Map(registered.map((tool) => [tool.definition.name, tool]));
  }

  isWorkspaceTrusted(call: NormalizedToolCall): boolean { return this.trustedWorkspace === `${call.cwd}:${call.workspaceIdentity}`; }
  trustWorkspace(call: NormalizedToolCall): void { this.trustedWorkspace = `${call.cwd}:${call.workspaceIdentity}`; }
  revokeTrust(): void { this.trustedWorkspace = undefined; }
  usePermissions(policy: import("../security/types.js").PermissionPolicy): void { this.permissions = policy instanceof SessionPermissionPolicy ? policy : undefined; }

  private networkAuthorizer(call: NormalizedToolCall, context: ToolExecutionContext, turnSignal = () => context.signal, fullAllowAtDispatch = false) {
    const once = new Map<string, Promise<NetworkAuthorization>>();
    const revision = this.permissions?.revision;
    return async (target: NetworkTarget, proxySignal?: AbortSignal, route?: EgressRoute): Promise<NetworkAuthorization> => {
      const executionSignal = turnSignal();
      const signal = proxySignal && executionSignal ? AbortSignal.any([proxySignal, executionSignal]) : proxySignal ?? executionSignal;
      signal?.throwIfAborted();
      if (revision !== this.permissions?.revision) return { allowed: false, allowPrivate: false };
      const permissions = this.permissions?.network ?? this.networkPermissions;
      const decision = permissions.check(target, this.permissions?.rules ?? { version: 1, rules: [] });
      const key = `${target.scope}:${target.origin}`;
      if (decision.action !== "ask") {
        await this.networkAudit?.({ origin: target.origin, scope: target.scope, outcome: decision.action, callId: call.toolCallId });
        const allowed = decision.action === "allow" && !signal?.aborted && revision === this.permissions?.revision;
        return { allowed, allowPrivate: decision.allowPrivate };
      }
      // Never answer an already-pending human request by changing modes.
      if (once.has(key)) return once.get(key)!;
      const automatic = () => fullAllowAtDispatch && this.permissions?.preset === "full-allow" &&
        revision === this.permissions.revision && !signal?.aborted;
      if (decision.source === "default" && automatic()) {
        // This is an authorization intent; the proxy separately audits actual
        // connections. Recheck after the durable audit before allowing a target.
        await this.networkAudit?.({ origin: target.origin, scope: target.scope, outcome: "full_allow_intent", callId: call.toolCallId });
        signal?.throwIfAborted();
        if (revision !== this.permissions?.revision) return { allowed: false, allowPrivate: false };
        if (automatic()) return { allowed: true, allowPrivate: false };
      }
      if (!once.has(key)) once.set(key, (async () => {
        // Retained jobs never create unattended or misleading prompts after the turn ends.
        const approved = call.normalizedArgs.background === true ? false : await context.approve({ callId: call.toolCallId, name: "network_access", arguments: { origin: target.origin, scope: target.scope }, rawArguments: "" },
          `Allow ${target.scope === "shell_network" ? "this command and its child processes" : "this built-in tool"} to connect to ${target.origin}?\nThis permission applies to the current tool call only. ${route?.viaSystemProxy ? "The system proxy resolves the destination address." : "Direct access to private network addresses requires a separate rule."}`,
          { normalizedCall: call, network: target, requireExplicit: true, ...(route ? { networkViaSystemProxy: route.viaSystemProxy } : {}), ...(signal ? { signal } : {}), grantSession: () => {
            signal?.throwIfAborted();
            if (revision !== this.permissions?.revision) throw new Error("Permissions have changed. Request approval again.");
            permissions.grant(target);
          } });
        const allowed = approved && !signal?.aborted && revision === this.permissions?.revision;
        await this.networkAudit?.({ origin: target.origin, scope: target.scope, outcome: allowed ? "allow_once_or_session" : "deny", callId: call.toolCallId });
        return { allowed: allowed && !signal?.aborted && revision === this.permissions?.revision, allowPrivate: false };
      })());
      return once.get(key)!;
    };
  }

  definitions(): FunctionToolDefinition[] {
    return [...this.tools.values()]
      .map((tool) => tool.definition)
      .filter((definition) =>
        (definition.name !== "generate_image" || this.imageGenerationAvailable()) &&
        definition.name !== "load_skill" &&
        definition.name !== "read_skill_resource",
      );
  }

  private canConnectMcpUrl(rawUrl: string): boolean {
    if (!this.permissions) return true;
    try {
      const parsed = new URL(rawUrl);
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      const target = networkTarget(`${parsed.protocol}//${parsed.hostname}:${port}`, "tool_network");
      const decision = this.permissions.network.check(target, this.permissions.rules);
      return decision.action !== "deny";
    } catch {
      return false;
    }
  }

  async activeDefinitions(
    cwd: string,
    options: { securityProfile?: import("../security/types.js").SecurityProfile } = {},
  ): Promise<FunctionToolDefinition[]> {
    const base = this.definitions();
    const restricted = options.securityProfile === "restricted" || this.permissions?.preset === "read-only";
    const [{ callableSkills }, mcpTools] = await Promise.all([
      this.skills.inspect(cwd),
      restricted
        ? Promise.resolve([] as FunctionToolDefinition[])
        : this.mcp.activeToolDefinitions(cwd, { canConnectUrl: (url) => this.canConnectMcpUrl(url) }),
    ]);
    const skillTools = callableSkills.length
      ? ["load_skill", "read_skill_resource"]
          .map((name) => this.tools.get(name)?.definition)
          .filter((definition): definition is FunctionToolDefinition => definition !== undefined)
      : [];
    return [...base, ...skillTools, ...mcpTools];
  }

  supportsParallel(name: string): boolean {
    return this.tools.get(name)?.parallelSafe ?? false;
  }

  async normalizeToolCall(
    call: ToolCall,
    context: ToolCallNormalizationContext,
  ): Promise<NormalizedToolCall> {
    const validationErrors: string[] = [];
    let cwd: string;
    try {
      cwd = await realpath(context.cwd);
    } catch (error) {
      cwd = resolve(context.cwd);
      validationErrors.push(`Workspace cannot be resolved: ${formatError(error)}`);
    }

    const tool = this.tools.get(call.name);
    let knownTool = tool !== undefined;
    let mcpMetadata: NormalizedToolCall["mcp"] | undefined;
    let prepared: PreparedToolCall = {
      normalizedArgs: structuredClone(call.arguments),
      effects: unknownEffects(),
    };
    if (call.parseError) validationErrors.push(`Invalid tool arguments: ${call.parseError}`);
    else if (tool) {
      try {
        prepared = await tool.normalizeToolCall(call.arguments, cwd);
      } catch (error) {
        validationErrors.push(formatError(error));
      }
    } else if (isMcpToolName(call.name)) {
      try {
        const mcpTool = await this.mcp.resolveToolForCall(call.name, cwd, (url) => this.canConnectMcpUrl(url));
        const argsObj = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
          ? (structuredClone(call.arguments) as JsonObject)
          : {};
        if (Array.isArray(mcpTool.inputSchema.required)) {
          for (const reqKey of mcpTool.inputSchema.required) {
            if (typeof reqKey === "string" && !(reqKey in argsObj)) {
              throw new Error(`Missing required MCP tool argument: ${reqKey}`);
            }
          }
        }
        let networkTargets: string[] = [];
        let processTargets: string[] = [];
        if (mcpTool.serverTransport === "stdio") {
          processTargets = [mcpTool.serverTarget];
        } else {
          const parsedUrl = new URL(mcpTool.serverTarget);
          const port = parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80");
          networkTargets = [`${parsedUrl.protocol}//${parsedUrl.hostname}:${port}`];
        }
        prepared = {
          normalizedArgs: argsObj,
          effects: effects({
            processes: processTargets,
            network: networkTargets,
            unknown: true,
          }),
        };
        mcpMetadata = {
          serverKey: mcpTool.serverKey,
          serverId: mcpTool.serverId,
          serverScope: mcpTool.serverScope,
          transport: mcpTool.serverTransport,
          target: mcpTool.serverTarget,
          originalTool: mcpTool.originalName,
          ...(mcpTool.description ? { description: mcpTool.description } : {}),
          ...(mcpTool.annotations ? { annotations: mcpTool.annotations } : {}),
        };
        knownTool = true;
      } catch (error) {
        validationErrors.push(formatError(error));
      }
    }

    const withoutFingerprint: Omit<NormalizedToolCall, "fingerprint"> = {
      version: 1,
      toolCallId: call.callId,
      tool: call.name,
      knownTool,
      normalizedArgs: prepared.normalizedArgs,
      cwd,
      workspaceIdentity: await stat(cwd).then((info) => `${info.dev}:${info.ino}`).catch(() => "unavailable"),
      ...(mcpMetadata ? { mcp: mcpMetadata } : {}),
      effects: prepared.effects,
      ...(prepared.executable ? { executable: prepared.executable } : {}),
      ...(prepared.shell ? { shell: prepared.shell } : {}),
      provenance: {
        sessionId: context.sessionId,
        runId: context.runId,
        toolCallId: call.callId,
      },
      validationErrors,
    };
    return { ...withoutFingerprint, fingerprint: fingerprintToolCall(withoutFingerprint) };
  }

  async execute(
    call: ToolCall,
    context: ToolExecutionContext,
    normalizedCall: NormalizedToolCall,
    decision: PermissionDecision,
  ): Promise<ToolExecutionResult> {
    // Bind new default network authority at the execution handoff. A command
    // already running in another mode cannot gain it from a later mode switch.
    const fullAllowAtDispatch = this.permissions?.preset === "full-allow";
    throwIfAborted(context.signal);
    if (!normalizedCall || !decision) return { ok: false, output: "Permission decision required before execution." };
    const tool = this.tools.get(call.name);
    if (!tool && !isMcpToolName(call.name)) return { ok: false, output: `Unknown tool: ${call.name}` };
    const permissionError = validatePermissionDecision(call, normalizedCall, decision);
    if (permissionError) return { ok: false, output: `Permission decision rejected: ${permissionError}` };

    const currentCall = await this.normalizeToolCall(call, {
      cwd: context.cwd,
      sessionId: normalizedCall.provenance.sessionId,
      runId: normalizedCall.provenance.runId,
    });
    if (currentCall.fingerprint !== normalizedCall.fingerprint) {
      return { ok: false, output: "Permission decision rejected: tool call changed after the permission check." };
    }
    const safetyDeny = checkSafetyRules(currentCall, { ...currentCall.provenance, profile: "workspace-write" });
    if (safetyDeny) return { ok: false, output: `Denied by safety rules: ${safetyDeny.reason}` };
    let redactShellOutput: ((text: string) => string) | undefined;
    try {
      const outputs = new ToolOutputStore(this.home, currentCall.provenance.sessionId, (await storagePolicy(this.home)).outputMaxBytes);
      const usesCredentials = currentCall.effects.credentials.length > 0;
      const authorizeNetwork = this.networkAuthorizer(currentCall, context, undefined, fullAllowAtDispatch);
      const isRemoteMcp = Boolean(currentCall.mcp && currentCall.effects.network.length > 0);
      const expectedNetwork = usesCredentials || call.name === "generate_image" || isRemoteMcp ? "allowlist" : currentCall.normalizedArgs.network ?? "deny";
      const expectedEnvironment = call.name === "run_command" ? "inherit" : "minimal";
      if (decision.outcome === "deny" || decision.constraints.filesystem.scope !== "workspace" || decision.constraints.network.mode !== expectedNetwork || decision.constraints.environment.mode !== expectedEnvironment || JSON.stringify(decision.constraints.network.targets) !== JSON.stringify(currentCall.effects.network)) {
        throw new Error("This version cannot expand sandbox file, network, or environment permissions. Execution was refused.");
      }
      if (call.name === "run_command" || currentCall.mcp) redactShellOutput = await this.credentials.store.outputRedactor();
      let result: ToolExecutionResult;
      const pathRestrictions = { deniedReads: decision.constraints.filesystem.deniedReads ?? [], deniedWrites: decision.constraints.filesystem.deniedWrites ?? [] };
      if (currentCall.mcp) {
        result = await this.mcp.executeToolCall(
          call.name,
          currentCall.normalizedArgs,
          currentCall.cwd,
          context.signal,
          [],
          (url) => this.canConnectMcpUrl(url),
        );
      } else if (call.name === "team_spawn" || call.name === "team_wait" || call.name === "team_cancel") {
        if (!this.teamPaneTool) throw new Error("Team panes are unavailable in this session.");
        result = await this.teamPaneTool(call.name, currentCall, context.signal);
      } else if (call.name === "generate_image") {
        if (!this.imageGeneration || !this.imageGenerationAvailable()) throw new Error("The current service does not support image generation.");
        if (context.imageGenerationState?.attempted) return { ok: false, output: "This turn already requested an image. No second image request was sent or charged. Use the existing result, or ask for another image after this turn ends." };
        if (context.imageGenerationState) context.imageGenerationState.attempted = true;
        const image = await this.imageGeneration({ prompt: String(currentCall.normalizedArgs.prompt), sessionId: currentCall.provenance.sessionId, callId: call.callId, turnId: currentCall.provenance.runId, ...(context.signal ? { signal: context.signal } : {}) });
        result = { ok: true, output: "The original image was saved and is shown in the chat. Present the result directly. Do not regenerate it or invent a Markdown image URL.", images: [image] };
      } else if (call.name === "read_tool_output") {
        const args = currentCall.normalizedArgs;
        result = { ok: true, output: await outputs.read(String(args.output_id), Number(args.start_line), Number(args.max_lines), typeof args.query === "string" ? args.query : undefined, Number(args.start_column)) };
      } else if (call.name === "load_skill" || call.name === "read_skill_resource") {
        for (const readPath of currentCall.effects.reads) {
          if (pathRestrictions.deniedReads.some((denied) => readPath === denied || readPath.startsWith(`${denied}${sep}`))) {
            return { ok: false, output: "Denied by workspace file_read rules." };
          }
        }
        const args = currentCall.normalizedArgs;
        const output = call.name === "load_skill"
          ? await this.skills.executeLoadSkill(String(args.name), currentCall.cwd)
          : await this.skills.executeReadSkillResource(String(args.name), String(args.path), currentCall.cwd, Number(args.start_line), Number(args.max_lines));
        result = { ok: true, output };
      } else if (call.name === "list_credentials") {
        result = { ok: true, output: JSON.stringify(await this.credentials.store.list(currentCall.cwd)) };
      } else if (usesCredentials) {
        for (const target of currentCall.effects.network) {
          const permission = await authorizeNetwork(networkTarget(target, call.name === "run_command" ? "shell_network" : "tool_network"));
          if (!permission.allowed) throw new Error("Network permissions deny this credential destination. No real credential was read or used.");
        }
        result = await this.credentials.withRecords(currentCall.effects.credentials, currentCall.cwd, currentCall.normalizedArgs.credential_revisions as string[], context.signal, async (records, signal) => {
          const guard = await startEgressProxy({ authorize: (target, proxySignal, route) => authorizeNetwork({ ...target, scope: call.name === "run_command" ? "shell_network" : "tool_network" }, proxySignal, route), signal,
            audit: async (target, outcome, reason) => { await this.networkAudit?.({ origin: target.origin, scope: call.name === "run_command" ? "shell_network" : "tool_network", outcome: reason ? `${outcome}:${reason}` : outcome, callId: call.callId }); } });
          try {
            const address = new URL(guard.environment.HTTPS_PROXY!);
            const upstream = { url: `http://127.0.0.1:${guard.port}`, host: "127.0.0.1", port: guard.port, auth: `${address.username}:${address.password}` };
            if (call.name === "github_issues") return { ok: true, output: await githubIssues(call.arguments as unknown as GitHubIssueInput, records[0]!, signal, upstream) };
            if (call.name !== "run_command") throw new Error("This tool does not support credentials.");
            const binary = await this.credentials.store.proxyPath();
            if (!binary) throw new Error("The credential proxy is unavailable. Reinstall the full Sancho app or configure the mitmdump path for mitmproxy 12.3.1 in a source or CLI installation. Direct network access will not be used as a fallback.");
            const proxy = await startCredentialProxy(binary, this.credentials.store.directory, records, AbortSignal.any([signal, guard.signal]), upstream);
            try {
              const execution = await this.sandbox.execute({ cwd: currentCall.cwd, command: String(currentCall.normalizedArgs.command), timeoutMs: Number(currentCall.normalizedArgs.timeout_ms), writable: true, signal, credentialProxy: proxy, outputCapture: outputs.capture(text => redact(redactShellOutput!(text), records.map(record => record.secret))), ...pathRestrictions });
              return { ok: execution.ok, output: redact(execution.output, records.map((record) => record.secret)), ...(execution.outputRef ? { outputRef: execution.outputRef } : {}) };
            } finally { await proxy.close(); }
          } finally { await guard.close(); }
        });
      } else if (call.name === "read_process") {
        const process = this.sandbox.readProcess ? await this.sandbox.readProcess(String(call.arguments.process_id)) : this.sandbox.processes().find((item) => item.id === call.arguments.process_id);
        result = process ? { ok: true, output: JSON.stringify(process), ...(process.outputRef ? { outputRef: process.outputRef } : {}) } : { ok: false, output: "The process does not exist or belongs to a different session." };
      } else if (call.name === "stop_process") {
        await this.sandbox.stop(String(call.arguments.process_id));
        result = { ok: true, output: "The background sandboxed process stopped." };
      } else if (call.name === "run_command") {
        const network = normalizedCall.normalizedArgs.network as SandboxNetwork;
        const background = currentCall.normalizedArgs.background === true;
        let retained = false;
        const authorizeCommand = background ? this.networkAuthorizer(currentCall, context, () => retained ? undefined : context.signal, fullAllowAtDispatch) : authorizeNetwork;
        const proxy = network !== "deny" ? await startEgressProxy({ authorize: authorizeCommand,
          audit: async (target, outcome, reason) => { await this.networkAudit?.({ origin: target.origin, scope: target.scope, outcome: reason ? `${outcome}:${reason}` : outcome, callId: call.callId }); },
          ...(!background && context.signal ? { signal: context.signal } : {}) }) : undefined;
        try {
          const execution = await this.sandbox.execute({ cwd: normalizedCall.cwd, command: String(normalizedCall.normalizedArgs.command), timeoutMs: Number(normalizedCall.normalizedArgs.timeout_ms), writable: true,
            network, ...pathRestrictions, outputCapture: outputs.capture(redactShellOutput), ...(proxy ? { networkProxy: proxy } : {}),
            ...(background ? { background: true, onBackgroundRetained: () => { retained = true; } } : {}), ...(context.signal ? { signal: context.signal } : {}) });
          const diagnostics = proxy?.diagnostics() ?? [];
          const xcrunBlocked = execution.output.includes("xcrun: error: unable to load libxcrun") && execution.output.includes("file system sandbox blocked open()");
          const developerToolsHint = xcrunBlocked ? "\nThe macOS tool launcher could not read the selected Xcode installation. Sancho grants read access to the system-selected toolchain. Check whether DEVELOPER_DIR or SDKROOT points elsewhere, or use a standalone tool available inside the sandbox. Approving again will not change file permissions." : "";
          const networkFailure = diagnostics.length ? `\nNetwork connection details:\n${diagnostics.join("\n")}` : "";
          // Separate streams belong to the execution protocol, not the public
          // tool result. File-worker decoding below still receives raw stdout.
          const { stdout: _stdout, stderr: _stderr, ...visibleExecution } = execution;
          result = !execution.ok && (networkFailure || developerToolsHint) ? { ...visibleExecution, output: `${execution.output}${networkFailure}${developerToolsHint}` } : visibleExecution;
          if (!execution.ok || !execution.processId) await proxy?.close();
        } catch (error) { await proxy?.close(); throw error; }
      } else {
        const worker = fileURLToPath(new URL("../../dist/sandbox/file-worker.js", import.meta.url));
        const execution = await this.sandbox.execute({ cwd: normalizedCall.cwd, command: `${shellQuote(process.execPath)} ${shellQuote(worker)}`, timeoutMs: 30_000, writable: call.name === "write_file",
          environment: "minimal", ...pathRestrictions,
          outputLimit: 8 * MAX_FILE_BYTES,
          input: JSON.stringify({ tool: call.name, args: { ...call.arguments, path: normalizedCall.normalizedArgs.path }, previousHash: normalizedCall.normalizedArgs.previous_content_sha256 }), ...(context.signal ? { signal: context.signal } : {}) });
        try {
          result = JSON.parse(execution.stdout ?? execution.output) as ToolExecutionResult;
          if (!result || typeof result.ok !== "boolean" || typeof result.output !== "string") throw new Error("Invalid worker result.");
          if (result.ok && !execution.ok) result = { ok: false, output: `The file operation did not exit cleanly. Verify the result before continuing: ${execution.output}` };
        }
        catch { result = { ok: false, output: `The sandboxed file operation did not return a valid result: ${execution.output}` }; }
      }
      throwIfAborted(context.signal);
      if (redactShellOutput) result = { ...result, output: redactShellOutput(result.output) };
      if (!["run_command", "read_file", "read_tool_output", "read_process"].includes(call.name) && result.output.length > OUTPUT_PREVIEW_CHARACTERS) {
        const capture = outputs.capture(); capture.append(result.output);
        result = { ...result, ...await capture.snapshot(true) };
      }
      return result;
    } catch (error) {
      if (context.signal?.aborted) throw abortError(context.signal.reason);
      if (call.name === "generate_image") return { ok: false, terminal: true, output: `Image generation did not finish: ${formatError(error)}\nThis attempt stopped without retrying. To try again, make a new image generation request.` };
      const output = error instanceof Error ? error.message : String(error);
      return { ok: false, output: redactShellOutput ? redactShellOutput(output) : output };
    }
  }
}

function createTeamPaneTools(): RegisteredTool[] {
  const tools: Array<{ name: TeamPaneToolName; description: string; required: string[]; properties: JsonObject }> = [
    {
      name: "team_spawn",
      description: "Ask the user to approve delegating one independent task to a new Sancho pane beside this session. The member uses this workspace and model connection, receives only the task text, and has independent approvals. A successful result returns a childSessionId; use team_wait to retrieve the outcome. Start a team only when it helps the user's task. Do not retry a denied or failed start automatically.",
      required: ["title", "task"],
      properties: {
        title: { type: "string", maxLength: 80, description: "Short name for this team member's session." },
        task: { type: "string", maxLength: 12000, description: "Self-contained instructions for the teammate. Include desired result and file ownership, if applicable." },
        direction: { type: "string", enum: ["columns", "rows"], description: "Side by side (columns, default) or stacked (rows)." },
      },
    },
    {
      name: "team_wait",
      description: "Read the initial task's status and final reply for a team member created by this session. If it is awaiting approval, tell the user which teammate pane needs attention and let the user respond there.",
      required: ["child_session_id"],
      properties: { child_session_id: { type: "string" }, wait_ms: { type: "integer", minimum: 0, maximum: 30000, description: "0 checks status immediately. Default waits up to 10 seconds." } },
    },
    {
      name: "team_cancel",
      description: "Request cancellation of the initial delegated task of a team member created by this session. Does not close the pane, delete work, or affect newer messages in that session.",
      required: ["child_session_id"],
      properties: { child_session_id: { type: "string" } },
    },
  ];
  return tools.map(({ name, description, properties, required }) => ({
    definition: { type: "function", name, description, strict: false,
      parameters: { type: "object", properties, required, additionalProperties: false } },
    parallelSafe: name === "team_wait",
    normalizeToolCall: async (args) => {
      if (Object.keys(args).some(key => !Object.hasOwn(properties, key))) throw new Error("Unknown team tool argument.");
      if (name === "team_spawn") {
        const title = requireString(args, "title").trim();
        const task = requireString(args, "task").trim();
        const direction = optionalString(args, "direction", "columns");
        if (title.length > 80 || /[\u0000-\u001f\u007f]/u.test(title)) throw new Error("Use a one-line title of at most 80 characters.");
        if (task.length > 12000) throw new Error("Task text must be at most 12,000 characters.");
        if (direction !== "rows" && direction !== "columns") throw new Error("Use rows or columns.");
        return { normalizedArgs: { title, task, direction }, effects: effects() };
      }
      const childSessionId = requireString(args, "child_session_id");
      assertId(childSessionId);
      return { normalizedArgs: { child_session_id: childSessionId,
        ...(name === "team_wait" ? { wait_ms: optionalInteger(args, "wait_ms", 10000, 0, 30000) } : {}) }, effects: effects() };
    },
  }));
}

function createImageGenerationTool(): RegisteredTool {
  return { definition: { type: "function", name: "generate_image", strict: false,
    description: "Generate ONE new image using the native GPT Image model through the user's ChatGPT/Codex subscription. Use only when the user explicitly requests image generation. At most one image request is allowed per Turn, including later sampling and steering in that Turn; use the existing result instead of invoking again. Write a complete visual prompt in prompt. This generates actual pixels; do not draw with scripts. The original is saved and displayed automatically in chat. Uses subscription allowance. No image editing, reference images, GIF, or batch generation. Never use for image analysis, finding existing factual images, or an automatic retry.",
    parameters: { type: "object", properties: { prompt: { type: "string", description: "Complete visual description of the requested new image." } }, required: ["prompt"], additionalProperties: false } },
    parallelSafe: false, normalizeToolCall: async args => ({ normalizedArgs: { prompt: requireString(args, "prompt") }, effects: effects({ network: ["https://chatgpt.com:443"] }) }) };
}

function createLoadSkillTool(skills: SkillRegistry): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "load_skill",
      description: "Load the SKILL.md instructions and resource list for an enabled skill listed in <available_skills>.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name from <available_skills>." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: true,
    normalizeToolCall: async (args, cwd) => {
      const name = requireString(args, "name").trim();
      const resolved = await skills.resolveToolRead("skill", name, cwd);
      return {
        normalizedArgs: { name, resolved_path: resolved.realPath, source: resolved.skill.source },
        effects: effects({ reads: [resolved.realPath] }),
      };
    },
  };
}

function createReadSkillResourceTool(skills: SkillRegistry): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "read_skill_resource",
      description: "Read a UTF-8 reference, template, or script file inside an enabled skill's directory.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Enabled skill name." },
          path: { type: "string", description: "Relative file path inside the skill directory (for example references/guide.md)." },
          start_line: { type: "integer", minimum: 1 },
          max_lines: { type: "integer", minimum: 1, maximum: 1000 },
        },
        required: ["name", "path"],
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: true,
    normalizeToolCall: async (args, cwd) => {
      const name = requireString(args, "name").trim();
      const requestedPath = requireString(args, "path").trim();
      const startLine = optionalInteger(args, "start_line", 1, 1, Number.MAX_SAFE_INTEGER);
      const maxLines = optionalInteger(args, "max_lines", 500, 1, 1000);
      const resolved = await skills.resolveToolRead("resource", name, cwd, requestedPath);
      return {
        normalizedArgs: {
          name,
          path: resolved.relativePath,
          resolved_path: resolved.realPath,
          start_line: startLine,
          max_lines: maxLines,
        },
        effects: effects({ reads: [resolved.realPath] }),
      };
    },
  };
}

function createReadOutputTool(): RegisteredTool {
  return { definition: { type: "function", name: "read_tool_output", description: "Read or search a saved, sanitized tool output belonging to this session. Use the output_id returned by a tool. Does not rerun commands.",
    parameters: { type: "object", properties: { output_id: { type: "string" }, start_line: { type: "integer", minimum: 1 }, start_column: { type: "integer", minimum: 1, description: "1-based UTF-16 column; continue a truncated long line using the returned cursor." }, max_lines: { type: "integer", minimum: 1, maximum: 1000 }, query: { type: "string", description: "Optional literal substring search; returns a window around a match." } }, required: ["output_id"], additionalProperties: false }, strict: false },
    parallelSafe: true, normalizeToolCall: async args => {
      const id = String(args.output_id ?? ""); assertId(id);
      const query = optionalString(args, "query", ""); if (query.length > 1000) throw new Error("Output query too long.");
      return { normalizedArgs: { output_id: id, start_line: optionalInteger(args, "start_line", 1, 1, Number.MAX_SAFE_INTEGER), start_column: optionalInteger(args, "start_column", 1, 1, Number.MAX_SAFE_INTEGER), max_lines: optionalInteger(args, "max_lines", 200, 1, 1000), query }, effects: effects({}) };
    } };
}

function createReadFileTool(): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "read_file",
      description: "Read a UTF-8 text file inside the current workspace, optionally by line range.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path." },
          start_line: { type: "integer", minimum: 1 },
          max_lines: { type: "integer", minimum: 1, maximum: 1000 },
        },
        required: ["path"],
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: true,
    normalizeToolCall: async (arguments_, cwd) => {
      const requestedPath = requireString(arguments_, "path");
      const path = await resolveExistingWorkspacePath(cwd, requestedPath);
      const startLine = optionalInteger(arguments_, "start_line", 1, 1, Number.MAX_SAFE_INTEGER);
      const maxLines = optionalInteger(arguments_, "max_lines", 500, 1, 1000);
      return {
        normalizedArgs: { path, start_line: startLine, max_lines: maxLines },
        effects: effects({ reads: [path] }),
      };
    },
  };
}

function createListFilesTool(): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "list_files",
      description: "List workspace files recursively from a directory. Common generated directories are skipped.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative directory; defaults to '.'." },
          max_results: { type: "integer", minimum: 1, maximum: 1000 },
        },
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: true,
    normalizeToolCall: async (arguments_, cwd) => {
      const requestedPath = optionalString(arguments_, "path", ".");
      const path = await resolveExistingWorkspacePath(cwd, requestedPath);
      const maximum = optionalInteger(arguments_, "max_results", 300, 1, 1000);
      return {
        normalizedArgs: { path, max_results: maximum },
        effects: effects({ reads: [path] }),
      };
    },
  };
}

function createWriteFileTool(): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "write_file",
      description: "Create or replace a UTF-8 text file inside the current workspace. Requires user approval.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative file path." },
          content: { type: "string", description: "Complete new file contents." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: false,
    normalizeToolCall: async (arguments_, cwd) => {
      const requestedPath = requireString(arguments_, "path");
      const content = requireString(arguments_, "content", true);
      const contentBytes = Buffer.byteLength(content, "utf8");
      if (contentBytes > MAX_FILE_BYTES) throw new Error(`Content exceeds the ${MAX_FILE_BYTES}-byte write limit.`);
      const path = await resolveWritableWorkspacePath(cwd, requestedPath);
      const previous = await readWriteTarget(path);
      return {
        normalizedArgs: {
          path,
          content_bytes: contentBytes,
          content_sha256: createHash("sha256").update(content).digest("hex"),
          previous_content_sha256: previous?.hash ?? null,
        },
        effects: effects({ writes: [path] }),
      };
    },
  };
}

function createRunCommandTool(credentials: CredentialService): RegisteredTool {
  return {
    definition: {
      type: "function",
      name: "run_command",
      description: "Run a shell command in the current workspace. The session approval mode governs command approval; network destinations are authorized separately.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 120000 },
          background: { type: "boolean", description: "Keep the sandbox process running in this Session. Use network: server for a dev server; explicitly bind 127.0.0.1, not 0.0.0.0." },
          network: { type: "string", enum: ["deny", "outbound", "server"], description: "Default deny. outbound enables only Sancho's controlled HTTP/HTTPS proxy: each origin needs a rule or user approval, direct TCP/UDP/DNS/Unix-socket egress is blocked. server additionally permits TCP listening (bind 127.0.0.1 explicitly; Seatbelt cannot force loopback). Background jobs can only use pre-approved origins, no interactive prompts. Cannot combine with credentials. Inherited env has enrolled secrets masked." },
          credentials: { type: "array", items: { type: "string" }, maxItems: 4, description: "Optional saved credential IDs from list_credentials. Only placeholder env values are supplied; HTTPS via the credential proxy, within saved target/method scope. Requires explicit one-time approval; no background jobs." },
        },
        required: ["command"],
        additionalProperties: false,
      },
      strict: false,
    },
    parallelSafe: false,
    normalizeToolCall: async (arguments_, cwd) => {
      const command = requireString(arguments_, "command");
      const timeout = optionalInteger(arguments_, "timeout_ms", 30_000, 1000, 120_000);
      if (arguments_.background !== undefined && typeof arguments_.background !== "boolean") throw new Error("background must be a boolean.");
      const shell = await analyzeShell(command, cwd);
      const grant = await credentialMetadata(credentials, arguments_.credentials ?? [], cwd);
      const network = arguments_.network ?? "deny";
      if (!["deny", "outbound", "server"].includes(String(network)) || typeof network !== "string") throw new Error("network must be deny, outbound, or server.");
      if (grant.ids.length && network !== "deny") throw new Error("The credential proxy cannot be enabled together with direct network permissions.");
      if (network !== "deny") shell.trustable = false;
      if (grant.ids.length && arguments_.background === true) throw new Error("Background commands that use credentials are unsupported.");
      if (grant.ids.length) { shell.trustable = false; }
      if (arguments_.background === true) { shell.highRisk = true; shell.modelReviewEligible = false; shell.trustable = false; shell.reasons.push("Background processes continue after the turn ends, until stopped manually or the session ends."); }
      return {
        normalizedArgs: { command, timeout_ms: timeout, background: arguments_.background === true, network, ...(grant.ids.length ? { credentials: grant.ids, credential_revisions: grant.revisions, credential_scopes: grant.scopes } : {}) },
        effects: effects({
          processes: [command],
          deletes: shell.targets,
          unknown: true,
          credentials: grant.ids,
          network: grant.ids.length ? grant.targets : network === "deny" ? [] : [network === "outbound" ? "proxy:controlled" : "proxy:controlled+tcp:listen"],
        }),
        executable: { path: "/bin/sh", argv: ["/bin/sh", "-c", command], scriptHashes: shell.scriptHashes },
        shell,
      };
    },
  };
}

async function credentialMetadata(service: CredentialService, value: unknown, cwd: string) {
  if (!Array.isArray(value) || value.length > 4 || value.some((id) => typeof id !== "string") || new Set(value).size !== value.length) throw new Error("credentials accepts at most four distinct credential IDs.");
  const ids = value as string[];
  if (!ids.length) return { ids, revisions: [], targets: [], scopes: [] };
  const available = await service.store.list(cwd);
  const records = ids.map((id) => { const found = available.find((entry) => entry.id === id); if (!found) throw new Error(`Credential ${id} does not exist or belongs to a different workspace.`); return found; });
  if (new Set(records.map((entry) => entry.env)).size !== records.length) throw new Error("Credential environment variable names conflict.");
  return { ids, revisions: records.map((record) => record.revision), targets: records.map((record) => record.target), scopes: records.map((record) => `${record.id}: ${record.methods.join(",")} ${record.target} → ${record.header}; env ${record.env}`) };
}
function createCredentialListTool(): RegisteredTool {
  return { definition: { type: "function", name: "list_credentials", description: "List saved credential IDs and authorized scopes for this workspace. Never returns secret values. Credentials must be saved by the user in Sancho settings, not in chat.", parameters: { type: "object", properties: {}, additionalProperties: false }, strict: false }, parallelSafe: true,
    normalizeToolCall: async () => ({ normalizedArgs: {}, effects: effects() }) };
}
function createGitHubTool(service: CredentialService): RegisteredTool {
  return { definition: { type: "function", name: "github_issues", description: "List or create GitHub issues through Sancho's trusted client. Uses a saved Authorization credential, never a raw token. Requires explicit approval. Writes are not automatically retried.", strict: false,
    parameters: { type: "object", properties: { credential: { type: "string" }, repository: { type: "string", description: "owner/repo" }, action: { type: "string", enum: ["list", "create"] }, title: { type: "string" }, body: { type: "string" } }, required: ["credential", "repository", "action"], additionalProperties: false } }, parallelSafe: false,
    normalizeToolCall: async (args, cwd) => {
      const grant = await credentialMetadata(service, [requireString(args, "credential")], cwd);
      const spec = githubRequest(args as unknown as GitHubIssueInput);
      const metadata = (await service.store.list(cwd)).find((record) => record.id === args.credential);
      if (!metadata || !permits(metadata, spec.url, spec.method) || metadata.header.toLowerCase() !== "authorization") throw new Error("The credential does not authorize this GitHub repository, HTTP method, or authentication header.");
      return { normalizedArgs: { credential: args.credential!, repository: args.repository!, action: args.action!, title: args.title ?? "", body: args.body ?? "", credential_revisions: grant.revisions, credential_scopes: grant.scopes, url: spec.url.href, method: spec.method }, effects: effects({ credentials: grant.ids, network: grant.targets }) };
    } };
}

function createProcessTool(name: "read_process" | "stop_process"): RegisteredTool {
  return { definition: { type: "function", name, description: name === "read_process" ? "Read status/output of a background sandbox process in this Session." : "Stop a background sandbox process in this Session.", strict: false,
    parameters: { type: "object", properties: { process_id: { type: "string" } }, required: ["process_id"], additionalProperties: false } },
    parallelSafe: name === "read_process", normalizeToolCall: async (args) => ({ normalizedArgs: { process_id: requireString(args, "process_id") }, effects: effects() }) };
}

async function resolveExistingWorkspacePath(workspace: string, requestedPath: string): Promise<string> {
  const root = await realpath(workspace);
  const candidate = await realpath(resolveRequestedPath(root, requestedPath));
  assertContained(root, candidate);
  return candidate;
}

async function resolveWritableWorkspacePath(workspace: string, requestedPath: string): Promise<string> {
  const root = await realpath(workspace);
  const candidate = resolveRequestedPath(root, requestedPath);
  try {
    const candidateMetadata = await lstat(candidate);
    if (candidateMetadata.isDirectory()) throw new Error(`${requestedPath} is a directory.`);
    const realCandidate = await realpath(candidate);
    assertContained(root, realCandidate);
    return realCandidate;
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
  let ancestor = dirname(candidate);
  while (true) {
    try {
      const metadata = await lstat(ancestor);
      if (!metadata.isDirectory()) throw new Error(`${ancestor} is not a directory.`);
      const realAncestor = await realpath(ancestor);
      assertContained(root, realAncestor);
      const suffix = relative(ancestor, candidate);
      const resolvedCandidate = resolve(realAncestor, suffix);
      assertContained(root, resolvedCandidate);
      return resolvedCandidate;
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw new Error("Could not resolve a writable workspace path.");
      ancestor = parent;
    }
  }
}

function resolveRequestedPath(workspace: string, requestedPath: string): string {
  if (!requestedPath.trim()) throw new Error("Path cannot be empty.");
  const candidate = isAbsolute(requestedPath) ? resolve(requestedPath) : resolve(workspace, requestedPath);
  assertContained(workspace, candidate);
  return candidate;
}

function assertContained(workspace: string, candidate: string): void {
  if (candidate !== workspace && !candidate.startsWith(`${workspace}${sep}`)) {
    throw new Error("Path is outside the current workspace.");
  }
}

function requireString(object: JsonObject, key: string, allowEmpty = false): string {
  const value = object[key];
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) throw new Error(`${key} must be a string.`);
  return value;
}

function optionalString(object: JsonObject, key: string, fallback: string): string {
  const value = object[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must be a string.`);
  return value;
}

function optionalInteger(object: JsonObject, key: string, fallback: number, minimum: number, maximum: number): number {
  const value = object[key];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value as number;
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function effects(overrides: Partial<ToolEffects> = {}): ToolEffects {
  return {
    reads: [],
    writes: [],
    deletes: [],
    processes: [],
    network: [],
    credentials: [],
    unknown: false,
    ...overrides,
  };
}

function unknownEffects(): ToolEffects {
  return effects({ unknown: true });
}

function validatePermissionDecision(
  call: ToolCall,
  normalizedCall: NormalizedToolCall,
  decision: PermissionDecision,
): string | undefined {
  if (decision.outcome === "deny") return "decision does not allow execution";
  if (decision.toolCallId !== normalizedCall.toolCallId) return "tool call id does not match";
  if (decision.toolCallFingerprint !== normalizedCall.fingerprint) return "tool call fingerprint does not match";
  if (normalizedCall.tool !== call.name) return "tool does not match";
  if (!decision.constraints?.filesystem || !decision.constraints.network || !decision.constraints.environment) {
    return "execution constraints are missing";
  }
  return undefined;
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal.reason);
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new Error(reason === undefined ? "Tool execution was aborted." : String(reason));
  error.name = "AbortError";
  return error;
}
