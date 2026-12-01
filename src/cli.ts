#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { platform } from "node:os";
import { pathToFileURL } from "node:url";
import { AgentLoop } from "./core/agent-loop.js";
import { CHATGPT_USAGE_URL } from "./auth/openai-sign-in.js";
import { resolveSanchoHome } from "./auth/store.js";
import { modelPreferenceEffort, SettingsStore } from "./config/settings-store.js";
import { standardPriceInputLimit } from "./providers/bundled-model-limits.js";
import type { ReasoningEffort } from "./providers/model-catalog-store.js";
import { isProviderId, SelectableModelProvider, type ProviderId } from "./providers/connected-provider.js";
import { ProviderConnections } from "./providers/connections.js";
import { isApiProviderId } from "./providers/provider-presets.js";
import { FileEventJournal } from "./runtime/event-journal.js";
import { TerminalUi } from "./ui/terminal-ui.js";
import { CliInterruptedError, listenForCliSignals, waitForCliChild } from "./ui/cli-signals.js";
import { SANCHO_VERSION } from "./version.js";
import { credentialsCli } from "./credentials/cli.js";
import { isPermissionPreset, PERMISSION_PRESETS, type PermissionPreset } from "./security/approval.js";
import { permissionsCli } from "./security/permissions-cli.js";
import { PermissionRulesStore } from "./security/permission-rules.js";
import { SessionPermissionPolicy } from "./security/session-permission-policy.js";
import { BuiltinTools } from "./tools/builtin-tools.js";
import { safeDiagnostic } from "./security/log-redaction.js";
import { StorageMaintenance } from "./storage/maintenance.js";
import { StorageControl } from "./storage/control.js";
import { storageCli } from "./storage/cli.js";
import { WorkspaceBackupStore } from "./backup/store.js";
import { backupCli, backupCommand } from "./backup/cli.js";
import { BackupMaintenance } from "./backup/maintenance.js";
import { BackupControl } from "./backup/control.js";
import { skillsCli } from "./skills/cli.js";
import { SkillRegistry } from "./skills/registry.js";
import { mcpCli } from "./mcp/cli.js";
import { McpClientManager } from "./mcp/client-manager.js";
import { McpConfigStore } from "./mcp/config-store.js";

const VERSION = SANCHO_VERSION;
const PERMISSION_MODE_OPTIONS = PERMISSION_PRESETS.join("|");
type Command = "chat" | "run" | "login" | "logout" | "status" | "help" | "version";

interface CliOptions {
  command: Command;
  cwd: string;
  model?: string;
  provider?: ProviderId;
  reasoning?: ReasoningEffort;
  longContext?: boolean;
  yes: boolean;
  permissionMode: PermissionPreset;
  openBrowser: boolean;
  newAccount?: boolean;
  sessionId?: string;
  prompt?: string;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "credentials") return credentialsCli(argv.slice(1));
  if (argv[0] === "permissions") return permissionsCli(argv.slice(1));
  if (argv[0] === "storage") return storageCli(argv.slice(1));
  if (argv[0] === "backup") return backupCli(argv.slice(1));
  if (argv[0] === "providers") return providersCli(argv.slice(1));
  if (argv[0] === "skills") return skillsCli(argv.slice(1));
  if (argv[0] === "mcp") return mcpCli(argv.slice(1));
  const options = parseArguments(argv);
  if (options.command === "help") {
    process.stdout.write(helpText());
    return;
  }
  if (options.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const home = resolveSanchoHome();
  const connections = new ProviderConnections(home);
  if (options.newAccount && options.command !== "login") throw new Error("--new-account applies to sancho login.");
  if (options.command === "login") {
    process.stderr.write("During sign-in, Sancho sends an installation identifier to OpenAI. Your verified account ID, email if available, and login tokens are stored encrypted on this Mac. OpenAI receives the conversation context needed for requests that use your ChatGPT plan. You can disconnect Sancho in ChatGPT settings.\n");
    const account = await connections.official.login({
      ...(options.newAccount ? { newAccount: true } : {}),
      onPrompt: async ({ verificationUrl }) => {
        process.stdout.write(`Open ${verificationUrl}\nWaiting for ChatGPT sign-in...\n`);
        if (options.openBrowser) await openExternal(verificationUrl);
      },
    });
    process.stdout.write(account.planAccess ? "Logged in with ChatGPT.\n" : "Signed in, but the account did not authorize plan access.\n");
    if (account.planUsageWelcomePending) {
      process.stdout.write(`Eligible requests in Sancho use your ChatGPT plan. Manage usage: ${CHATGPT_USAGE_URL}\n`);
      await connections.official.acknowledgePlanUsage(account.accountId);
    }
    return;
  }
  if (options.command === "logout") {
    const result = await connections.official.clear();
    if (result.remoteRevocationConfirmed === false) {
      process.stderr.write("Local sign-in was removed. To finish disconnecting, revoke Sancho in ChatGPT settings.\n");
    }
    process.stdout.write(result.removed ? "Signed out. Local credentials were removed.\n" : "No ChatGPT connection was signed in.\n");
    return;
  }
  if (options.command === "status") {
    for (const item of await connections.list()) process.stdout.write(`${item.label}: ${item.configured ? "configured" : "not configured"}\n`);
    return;
  }

  const cwd = await validateWorkspace(options.cwd);
  const settings = new SettingsStore();
  const savedSettings = await settings.read();
  const saved = connections.selection(savedSettings, options.sessionId);
  const providerId = options.provider ?? saved.id;
  const selectedModel = options.model ?? (providerId === saved.id ? saved.model : connections.defaultModel(providerId));
  const sameSavedRoute = providerId === saved.id && selectedModel === saved.model;
  const longContext = standardPriceInputLimit(providerId, selectedModel) !== undefined
    && (options.longContext ?? (sameSavedRoute && saved.longContext === true));
  const reasoningEffort = options.reasoning === "auto" ? undefined : options.reasoning ??
    (sameSavedRoute ? saved.reasoningEffort : modelPreferenceEffort(savedSettings?.reasoningByModel, selectedModel, providerId));
  if (options.command === "run") await connections.verifyConnected(providerId);
  const provider = new SelectableModelProvider(providerId, connections.create(providerId, selectedModel, reasoningEffort,
    savedSettings?.contextWindowByModel, longContext));
  const sessionId = options.sessionId ?? randomUUID();
  await settings.ensureSessionModel(sessionId, provider.model, provider.reasoningEffort, provider.providerId);
  const permissions = new SessionPermissionPolicy(sessionId, cwd);
  const permissionStore = new PermissionRulesStore();
  permissions.setRules(await permissionStore.read(cwd));
  const journal = new FileEventJournal({ sessionId, onWriteFailure: (error) => process.stderr.write(`\n${error.message}\n`) });
  const setPermissionMode = async (mode: PermissionPreset): Promise<void> => {
    if (permissions.preset === mode) return;
    const revision = permissions.revision;
    const presetRevision = permissions.presetRevision;
    await journal.append({ version: 1, id: randomUUID(), sessionId, timestamp: new Date().toISOString(),
      type: "session_permissions_changed", details: { previousPreset: permissions.preset, requestedPreset: mode } });
    if (permissions.revision !== revision || permissions.presetRevision !== presetRevision) {
      throw new Error("Session permissions changed. Choose the mode again.");
    }
    permissions.setPreset(mode);
  };
  const storage = new StorageControl(new StorageMaintenance(home));
  const backups = new WorkspaceBackupStore(home);
  const backupControl = new BackupControl(new BackupMaintenance(backups));
  const skills = new SkillRegistry();
  const mcp = new McpClientManager({
    configStore: new McpConfigStore({ homeDirectory: home, trustStore: skills.trustStore }),
    homeDirectory: home,
  });
  const ui = new TerminalUi({
    skills,
    onBackup: (action) => loop.withBackupMaintenance(id => backupCommand(backups, cwd, action || "status", backupControl, new Set(id ? [id] : []))),
    onStorage: async (action) => {
      if (action.startsWith("confirm ")) return JSON.stringify(await storage.clean(action.slice(8).trim(), true), null, 2);
      if (action && action !== "preview") throw new Error("/storage [preview|confirm <token>]");
      const preview = await storage.preview();
      return JSON.stringify(preview, null, 2) + `\nUse /storage confirm ${preview.token} to approve cleanup. The current session and referenced full outputs are kept.`;
    },
    getPermissionMode: () => permissions.preset,
    onModelSelection: (model, effort) => settings.setSessionModel(sessionId, model, effort, provider.providerId, true,
      model === provider.model ? undefined : false),
    onReasoningEffortChange: (model, effort) => settings.setSessionReasoning(sessionId, model, effort, provider.providerId),
    onProvider: async (action) => {
      if (!action) return (await connections.list()).map(item => `${item.id} · ${item.label}${item.configured ? "" : " (not configured)"}`).join("\n");
      const [id, ...rest] = action.split(/\s+/);
      if (!isProviderId(id)) throw new Error("Use /provider to list the available provider IDs.");
      await connections.verifyConnected(id);
      const configured = await settings.read();
      const model = rest.join(" ").trim() || connections.defaultModel(id);
      const effort = modelPreferenceEffort(configured?.reasoningByModel, model, id);
      await loop.configureWhenIdle(async () => {
        const sameRoute = id === provider.providerId && model === provider.model;
        const destination = connections.create(id, model, effort, configured?.contextWindowByModel, sameRoute && provider.longContext);
        await loop.invalidateCompactions();
        await settings.setSessionModel(sessionId, model, effort, id, false, sameRoute ? undefined : false);
        provider.select(id, destination);
      });
      return `Using ${id} / ${model}. Your next request will send compatible chat history and tool results to this provider.`;
    },
    ...(savedSettings?.reasoningByModel ? { reasoningByModel: savedSettings.reasoningByModel } : {}),
    onPermissions: async (action) => {
      if (action === "revoke" || action === "reload") {
        permissions.revoke(); loop.cancel(); loop.revokeWorkspaceTrust(); await loop.stopProcesses();
        if (action === "reload") permissions.setRules(await permissionStore.read(cwd));
      } else if (action === "mode") {
        return `Permission mode: ${permissions.preset}\nUse /permissions mode <${PERMISSION_MODE_OPTIONS}> to switch.`;
      } else if (action.startsWith("mode ")) {
        await setPermissionMode(parsePermissionMode(action.slice(5).trim()));
        return `Permission mode: ${permissions.preset}`;
      } else if (action && action !== "show") {
        throw new Error("/permissions [show|revoke|reload|mode <mode>]");
      }
      return JSON.stringify({ preset: permissions.preset, workspace: cwd, workspaceWrite: permissions.workspaceWrite, commands: permissions.commands, mcpTools: permissions.mcpTools, network: permissions.network.all, rules: permissions.rules }, null, 2);
    },
  });
  const loop: AgentLoop = new AgentLoop({
    backupStore: backups,
    provider,
    cwd,
    permissionPolicy: permissions,
    tools: new BuiltinTools({ skills, mcp, permissions, networkAudit: async (event) => { await journal.append({ version: 1, id: randomUUID(), sessionId, timestamp: new Date().toISOString(), type: "network_permission", details: event }); } }),
    approve: (call, description, context) => {
      if (context && !context.network && !context.requireExplicit) {
        const normalized = context.normalizedCall;
        const grant = permissions.canGrant(normalized)
          ? () => permissions.grant()
          : permissions.canGrantCommand(normalized)
            ? () => permissions.grantCommand(normalized)
            : permissions.canGrantMcpTool(normalized)
              ? () => permissions.grantMcpTool(normalized)
              : undefined;
        if (grant) context = { ...context, grantSession: grant };
      }
      return ui.approve(call, description, context);
    },
    sessionId,
    journal,
  });
  const signals = options.command === "run" ? listenForCliSignals(reason => { loop.cancel(undefined, reason.message); }) : undefined;
  try {
    await loop.initialize();
    await setPermissionMode(options.permissionMode);
    backupControl.maintenance.start(message => { process.stderr.write(message + "\n"); });
    await storage.maintenance.start(message => { process.stderr.write(message + "\n"); });
    if (options.command === "run") {
      if (!options.prompt) throw new Error("`sancho run` requires a task.");
      await ui.runOnce(loop, options.prompt, signals);
    } else {
      if (!process.stdin.isTTY) throw new Error("Interactive chat requires a terminal. Use `sancho run <task>`.");
      await ui.chat(loop, provider, cwd);
    }
  } finally {
    try { await loop.dispose(); }
    finally { await mcp.closeAll(); await backupControl.maintenance.close(); await storage.maintenance.close(); ui.close(); signals?.dispose(); }
  }
}

async function providersCli(args: string[]): Promise<void> {
  const connections = new ProviderConnections(resolveSanchoHome());
  if (!args.length || args[0] === "list") {
    for (const item of await connections.list()) process.stdout.write(`${item.id} · ${item.label}${item.configured ? "" : " (not configured)"}\n`);
    return;
  }
  const [action, provider] = args;
  if (action === "accounts" && args.length === 1) {
    for (const account of await connections.official.accounts()) {
      process.stdout.write(`${account.accountId} · ${account.email ?? "ChatGPT"}${account.active ? " (active)" : ""}${account.signedIn ? "" : " (signed out)"}\n`);
    }
    return;
  }
  if (action === "select-account" && provider && args.length === 2) {
    await connections.official.selectAccount(provider);
    process.stdout.write("ChatGPT account selected.\n");
    return;
  }
  if (!isApiProviderId(provider) || args.length !== 2) throw new Error("Usage: sancho providers [list|save <provider>|remove <provider>]");
  if (action === "remove") {
    await connections.keys.remove(provider);
    process.stdout.write("API key removed.\n");
  } else if (action === "save") {
    if (process.stdin.isTTY) throw new Error("Save the key in the desktop connection settings, or supply it on standard input from a password manager.");
    let key = "";
    for await (const chunk of process.stdin) {
      key += String(chunk);
      if (key.length > 8192) throw new Error("API key input is too long.");
    }
    await connections.keys.save(provider, key);
    process.stdout.write("API key saved.\n");
  } else {
    throw new Error("Usage: sancho providers [list|save <provider>|remove <provider>]");
  }
}

export function parseArguments(argv: string[]): CliOptions {
  let command: Command | undefined;
  let cwd = process.cwd();
  let model = process.env.SANCHO_MODEL?.trim() || undefined;
  let provider: ProviderId | undefined;
  let reasoning: ReasoningEffort | undefined;
  let longContext: boolean | undefined;
  let permissionMode: PermissionPreset | undefined;
  let yes = false;
  let openBrowser = true;
  let newAccount = false;
  let sessionId: string | undefined;
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument) continue;
    if (argument === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (argument === "--cwd" || argument === "--model" || argument === "--reasoning" || argument === "--session" || argument === "--provider" || argument === "--permission-mode") {
      const value = argv[++index];
      if (!value) throw new Error(`${argument} requires a value.`);
      if (argument === "--cwd") cwd = value;
      else if (argument === "--model") model = value;
      else if (argument === "--reasoning") reasoning = parseReasoning(value);
      else if (argument === "--permission-mode") permissionMode = parsePermissionMode(value);
      else if (argument === "--provider") {
        if (!isProviderId(value)) throw new Error("Unknown model provider. Run sancho providers to list IDs.");
        provider = value;
      }
      else sessionId = value;
      continue;
    }
    if (argument === "--yes" || argument === "-y") {
      yes = true;
      continue;
    }
    if (argument === "--long-context" || argument === "--standard-context") {
      const enabled = argument === "--long-context";
      if (longContext !== undefined && longContext !== enabled) {
        throw new Error("--long-context and --standard-context cannot be combined.");
      }
      longContext = enabled;
      continue;
    }
    if (argument === "--new-account") {
      newAccount = true;
      continue;
    }
    if (argument === "--no-open") {
      openBrowser = false;
      continue;
    }
    if (argument === "--help" || argument === "-h") {
      command = "help";
      continue;
    }
    if (argument === "--version" || argument === "-v") {
      command = "version";
      continue;
    }
    if (argument.startsWith("-")) throw new Error(`Unknown option: ${argument}`);
    positional.push(argument);
  }

  const candidate = positional[0];
  if (!command && candidate && isCommand(candidate)) {
    command = candidate;
    positional.shift();
  }
  if (!command) command = positional.length > 0 ? "run" : "chat";
  if (longContext !== undefined && command !== "chat" && command !== "run") {
    throw new Error("--long-context and --standard-context apply to sancho chat or run.");
  }
  if (permissionMode !== undefined && command !== "chat" && command !== "run" && command !== "help" && command !== "version") {
    throw new Error("--permission-mode applies to sancho chat or run.");
  }
  const prompt = positional.join(" ").trim();
  return {
    command,
    cwd,
    yes,
    permissionMode: permissionMode ?? (yes ? "auto-edit" : "manual"),
    openBrowser,
    ...(newAccount ? { newAccount: true } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(longContext !== undefined ? { longContext } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

export function shouldRelaunchWithEnvProxy(
  argv: string[],
  environment: NodeJS.ProcessEnv = process.env,
  execArguments: readonly string[] = process.execArgv,
  proxyFlagSupported = process.allowedNodeEnvironmentFlags.has("--use-env-proxy"),
): boolean {
  if (!proxyFlagSupported || environment.NODE_USE_ENV_PROXY !== undefined) return false;
  if (execArguments.includes("--use-env-proxy")) return false;
  if (!environment.HTTPS_PROXY && !environment.https_proxy && !environment.HTTP_PROXY && !environment.http_proxy) {
    return false;
  }
  try {
    return ["chat", "run", "login"].includes(parseArguments(argv).command);
  } catch {
    return false;
  }
}

function isCommand(value: string): value is Command {
  return ["chat", "run", "login", "logout", "status", "help", "version"].includes(value);
}

function parsePermissionMode(value: string): PermissionPreset {
  if (!isPermissionPreset(value)) throw new Error(`Choose one of these permission modes: ${PERMISSION_MODE_OPTIONS}.`);
  return value;
}

function parseReasoning(value: string): ReasoningEffort {
  const normalized = value.trim().toLowerCase();
  if (normalized && /^[a-z][a-z0-9_-]*$/.test(normalized)) return normalized;
  throw new Error("--reasoning requires an effort level or auto.");
}

async function validateWorkspace(path: string): Promise<string> {
  const resolved = await realpath(path);
  const metadata = await stat(resolved);
  if (!metadata.isDirectory()) throw new Error(`Workspace is not a directory: ${path}`);
  return resolved;
}

async function openExternal(url: string): Promise<void> {
  const command = platform() === "darwin" ? "open" : platform() === "win32" ? "cmd" : "xdg-open";
  const arguments_ = platform() === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise<void>((resolvePromise) => {
    const child = spawn(command, arguments_, { detached: true, stdio: "ignore" });
    child.once("error", () => resolvePromise());
    child.once("spawn", () => {
      child.unref();
      resolvePromise();
    });
  });
}

function helpText(): string {
  return `Sancho ${VERSION}

Usage:
  sancho                         Start interactive TUI
  sancho login [--no-open]        Sign in with ChatGPT subscription
  sancho status                  Show login state
  sancho logout                  Remove ChatGPT login credentials
  sancho run <task>               Run one task
  sancho chat                     Start interactive TUI
  sancho credentials add          Save a workspace token (hidden input)
  sancho credentials list         List metadata, never secret values
  sancho credentials remove <id>  Delete a saved workspace token
  sancho providers [list|save <id>|remove <id>|accounts|select-account <account-id>]
  sancho credentials proxy <path> Configure trusted mitmdump executable
  sancho permissions show         Inspect workspace permission rules
  sancho storage preview          Inspect managed storage without deleting
  sancho storage clean --yes      Clean eligible files after preview
  sancho storage policy           Show retention settings
  sancho storage configure <file> Save retention settings from JSON
  sancho backup [status|on|off|auto|list|show <id>] [--cwd <directory>]
  sancho backup usage             Inspect backup storage and cleanup rules
  sancho backup prune [--yes]      Apply 15-day / 500 MiB rules
  sancho backup clear [project-key] [--yes] [--cwd <directory>]
  sancho backup restore-preview <snapshot> <files...>
  sancho backup restore-inspect <token> <file>
  sancho backup restore-apply <token> <same-files...>
  sancho backup restore-undo-preview <receipt> <files...>
  sancho backup restore-list
  sancho backup restore-status <receipt>
  sancho permissions set <file>   Save validated rules; reload active sessions
  sancho skills [list|show <name>|enable <name>|disable <name>|trust [--revoke]] [--cwd <directory>]
  sancho mcp [list|add|remove <id>|enable <id>|disable <id>|test <id>|trust [--revoke]] [--cwd <directory>]

Options:
  --cwd <path>                    Workspace directory
  --new-account                   Add another account with sancho login
  --provider <id>                 Choose a model provider
  --model <name>                  Override the saved model for this run
  --reasoning <level>             Override effort; auto uses the model default
  --long-context                  Allow long-context pricing for this invocation where available
  --standard-context              Use the standard-price context budget for this invocation
  --session <id>                  Create or resume a durable local session
  --permission-mode <mode>        Approval mode for chat and run (default: manual)
                                  ${PERMISSION_MODE_OPTIONS}
  --yes, -y                       Select auto-edit unless --permission-mode is specified
  --help, -h                      Show help
  --version, -v                   Show version

In the TUI, Enter steers. /provider selects a connection, /model selects a model, and /effort changes reasoning.
/permissions [show|revoke|reload] manages rules and temporary grants. /permissions mode <mode> switches the active mode.
ChatGPT sign-in uses the official authorization flow.
`;
}

const entryPath = resolveEntryPath(process.argv[1]);
if (import.meta.url === entryPath) {
  const arguments_ = process.argv.slice(2);
  if (shouldRelaunchWithEnvProxy(arguments_)) {
    const child = spawn(
      process.execPath,
      ["--use-env-proxy", ...process.execArgv, process.argv[1] as string, ...arguments_],
      {
        stdio: "inherit",
        env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
      },
    );
    void waitForCliChild(child).then((code) => { process.exitCode = code; }, (error: unknown) => {
      process.stderr.write(`sancho: Could not restart Node.js with environment proxy support: ${safeDiagnostic(error)}\n`);
      process.exitCode = 1;
    });
  } else {
    main().catch((error: unknown) => {
      process.stderr.write(`sancho: ${safeDiagnostic(error)}\n`);
      process.exitCode = error instanceof CliInterruptedError ? error.exitCode : 1;
    });
  }
}

function resolveEntryPath(path: string | undefined): string {
  if (!path) return "";
  try {
    return pathToFileURL(realpathSync(path)).href;
  } catch {
    return pathToFileURL(path).href;
  }
}
