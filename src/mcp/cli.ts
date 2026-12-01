import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import type { VaultKeyProvider } from "../credentials/store.js";
import { McpClientManager } from "./client-manager.js";
import { McpConfigStore, type McpScope, type McpTransportKind } from "./config-store.js";
import { McpSecretStore } from "./secret-store.js";

export async function mcpCli(
  argv: string[],
  options: {
    homeDirectory?: string;
    vaultKey?: VaultKeyProvider;
    fetchImpl?: typeof fetch;
    output?: (text: string) => void;
    stdinToken?: string;
  } = {},
): Promise<void> {
  const write = options.output ?? ((text: string) => process.stdout.write(text));
  const home = options.homeDirectory ?? resolveSanchoHome();
  const configStore = new McpConfigStore({ homeDirectory: home });
  const secretStore = new McpSecretStore(home, options.vaultKey);
  const manager = new McpClientManager({
    configStore,
    secretStore,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  try {
    const parsed = parseMcpCliArgs(argv);
    const cwd = await realpath(resolve(parsed.cwd)).catch(() => resolve(parsed.cwd));

    switch (parsed.action) {
      case "list": {
        const inspection = await manager.inspect(cwd, false);
        if (parsed.json) {
          write(`${JSON.stringify(inspection, null, 2)}\n`);
          return;
        }
        const trustLabel = inspection.workspace?.trusted ? "trusted" : "untrusted (project MCP locked)";
        write(`Workspace: ${inspection.workspace?.workspace ?? cwd} [${trustLabel}]\n`);
        if (!inspection.servers.length) {
          write("No MCP servers configured.\n");
          return;
        }
        for (const server of inspection.servers) {
          const authNote = server.secret.configured ? ` · auth:${server.secret.header ?? "Authorization"}(Keychain)` : "";
          write(
            `- ${server.id} [${server.status} · ${server.source} · ${server.transport}${authNote}] (${server.serverKey})\n  Target: ${server.targetSummary || "(locked)"}\n`,
          );
        }
        return;
      }
      case "add": {
        if (!parsed.id) {
          throw new Error(
            "Usage: sancho mcp add <id> (--command <cmd> [--arg <val>...] [--env KEY=VAL...] | --url <http(s)://...> [--sse] [--allow-private] [--header KEY=VAL...]) [--scope global|project] [--cwd <dir>]",
          );
        }
        const transport: McpTransportKind = parsed.url ? (parsed.sse ? "sse" : "http") : "stdio";
        if (transport === "stdio" && !parsed.command) {
          throw new Error("Specify either --command <executable> for stdio or --url <endpoint> for HTTP/SSE.");
        }
        const saved = await configStore.saveServer(
          {
            id: parsed.id,
            scope: parsed.scope,
            transport,
            ...(parsed.command ? { command: parsed.command } : {}),
            ...(parsed.args.length ? { args: parsed.args } : {}),
            ...(Object.keys(parsed.env).length ? { env: parsed.env } : {}),
            ...(parsed.url ? { url: parsed.url } : {}),
            ...(Object.keys(parsed.headers).length ? { headers: parsed.headers } : {}),
            ...(parsed.allowPrivate ? { allowPrivate: true } : {}),
          },
          cwd,
        );
        if (parsed.tokenStdin) {
          const token = options.stdinToken ?? (await readTokenFromStdin());
          await secretStore.save(saved.serverKey, token, parsed.authHeader, parsed.authScheme, {
            ...(saved.url ? { targetUrl: saved.url } : {}),
            ...(saved.workspaceIdentity ? { workspaceIdentity: saved.workspaceIdentity } : {}),
          });
        }
        write(`Saved MCP server ${saved.id} (${saved.serverKey}, transport=${saved.transport}).\n`);
        return;
      }
      case "remove": {
        if (!parsed.id) throw new Error("Usage: sancho mcp remove <id|serverKey> [--cwd <dir>]");
        const removed = await configStore.removeServer(parsed.id, cwd);
        await secretStore.remove(removed.serverKey).catch(() => false);
        write(`Removed MCP server ${removed.id} (${removed.serverKey}).\n`);
        return;
      }
      case "enable":
      case "disable": {
        if (!parsed.id) throw new Error(`Usage: sancho mcp ${parsed.action} <id|serverKey> [--cwd <dir>]`);
        const updated = await configStore.setServerEnabled(parsed.id, parsed.action === "enable", cwd);
        write(`${parsed.action === "enable" ? "Enabled" : "Disabled"} MCP server ${updated.id} (${updated.serverKey}).\n`);
        return;
      }
      case "test": {
        if (!parsed.id) throw new Error("Usage: sancho mcp test <id|serverKey> [--cwd <dir>]");
        const result = await manager.testServer(parsed.id, cwd);
        if (!result.ok) {
          throw new Error(`MCP test failed for ${result.server.id}: ${result.server.error ?? "Connection failed"}`);
        }
        write(
          `Connected to ${result.server.id} via ${result.server.activeTransport ?? result.server.transport} in ${result.latencyMs}ms · ${result.server.tools.length} tool(s): ${result.server.tools.map((t) => t.originalName).join(", ") || "none"}\n`,
        );
        return;
      }
      case "trust": {
        const status = await configStore.trustStore.setTrusted(cwd, !parsed.revoke);
        write(
          status.trusted
            ? `Trusted workspace extensions for ${status.workspace}.\n`
            : `Revoked workspace extension trust for ${status.workspace}.\n`,
        );
        return;
      }
    }
  } finally {
    await manager.closeAll();
  }
}

async function readTokenFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("Supply the token via standard input (`--token-stdin`) or save it in Desktop -> Extensions -> MCP.");
  }
  let token = "";
  for await (const chunk of process.stdin) {
    token += String(chunk);
    if (token.length > 8192) throw new Error("Token input is too long.");
  }
  return token.trim();
}

function parseMcpCliArgs(argv: string[]) {
  let cwd = process.cwd();
  let scope: McpScope = "global";
  let command: string | undefined;
  let url: string | undefined;
  let sse = false;
  let allowPrivate = false;
  let revoke = false;
  let json = false;
  let tokenStdin = false;
  let authHeader = "Authorization";
  let authScheme: "Bearer" | "none" = "Bearer";
  const args: string[] = [];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]!;
    if (item === "--cwd") {
      const val = argv[++i];
      if (!val) throw new Error("--cwd requires a directory.");
      cwd = val;
    } else if (item === "--scope") {
      const val = argv[++i];
      if (val !== "global" && val !== "project") throw new Error("--scope must be global or project.");
      scope = val;
    } else if (item === "--command") {
      const val = argv[++i];
      if (!val) throw new Error("--command requires an executable.");
      command = val;
    } else if (item === "--arg") {
      const val = argv[++i];
      if (val === undefined) throw new Error("--arg requires a value.");
      args.push(val);
    } else if (item === "--env") {
      const pair = argv[++i];
      const eq = pair?.indexOf("=") ?? -1;
      if (!pair || eq <= 0) throw new Error("--env requires KEY=VALUE.");
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (item === "--url") {
      const val = argv[++i];
      if (!val) throw new Error("--url requires an endpoint URL.");
      url = val;
    } else if (item === "--header") {
      const pair = argv[++i];
      const eq = pair?.indexOf("=") ?? -1;
      if (!pair || eq <= 0) throw new Error("--header requires KEY=VALUE.");
      headers[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (item === "--sse") {
      sse = true;
    } else if (item === "--allow-private") {
      allowPrivate = true;
    } else if (item === "--revoke") {
      revoke = true;
    } else if (item === "--json") {
      json = true;
    } else if (item === "--token-stdin") {
      tokenStdin = true;
    } else if (item === "--auth-header") {
      const val = argv[++i];
      if (!val) throw new Error("--auth-header requires a header name.");
      authHeader = val;
    } else if (item === "--auth-scheme") {
      const val = argv[++i];
      if (val !== "Bearer" && val !== "none") throw new Error("--auth-scheme must be Bearer or none.");
      authScheme = val;
    } else if (item.startsWith("-")) {
      throw new Error(`Unknown mcp option: ${item}`);
    } else {
      positional.push(item);
    }
  }

  const rawAction = positional[0] ?? "list";
  if (!["list", "add", "remove", "enable", "disable", "test", "trust"].includes(rawAction)) {
    throw new Error(`Unknown mcp subcommand: ${rawAction}. Expected list, add, remove, enable, disable, test, or trust.`);
  }
  return {
    action: rawAction as "list" | "add" | "remove" | "enable" | "disable" | "test" | "trust",
    id: positional[1],
    cwd,
    scope,
    command,
    args,
    env,
    url,
    headers,
    sse,
    allowPrivate,
    revoke,
    json,
    tokenStdin,
    authHeader,
    authScheme,
  };
}
