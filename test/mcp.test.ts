import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { WorkspaceTrustStore } from "../src/extensions/workspace-trust-store.js";
import { mcpCli } from "../src/mcp/cli.js";
import { McpClientManager, qualifyMcpToolName } from "../src/mcp/client-manager.js";
import { McpConfigStore } from "../src/mcp/config-store.js";
import { assertSafeMcpDestination } from "../src/mcp/http-transport.js";
import { McpSecretStore } from "../src/mcp/secret-store.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { OUTPUT_PREVIEW_CHARACTERS } from "../src/storage/tool-output.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const syntheticKey = {
  get: async () => Buffer.alloc(32, 11),
};

const STDIO_SERVER_SCRIPT = `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let extraToolEnabled = false;
let cancelledIds = [];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "notifications/cancelled") {
    cancelledIds.push(msg.params?.requestId);
    return;
  }
  if (msg.method === "notifications/initialized") {
    process.stderr.write("stdio-server initialized cleanly\\n");
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "mock-stdio\\u202E", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    if (!msg.params?.cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "inspect_env",
              description: "Inspect sanitized child env\\u202E",
              inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
              annotations: { readOnlyHint: true },
            },
            {
              name: "slow_op",
              description: "Slow cancellable operation",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          nextCursor: "page-2",
        },
      });
      return;
    }
    const page2 = [
      {
        name: "purge_index",
        description: "Destructive index reset",
        inputSchema: { type: "object", properties: {} },
        annotations: { destructiveHint: true },
      },
      {
        name: "big_payload",
        description: "Returns large text",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "trigger_list_changed",
        description: "Adds dynamic_ping tool and emits list_changed",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "probe_sampling",
        description: "Attempts server-initiated sampling/createMessage",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    if (extraToolEnabled) {
      page2.push({
        name: "dynamic_ping",
        description: "Dynamically added tool",
        inputSchema: { type: "object", properties: {} },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: page2 } });
    return;
  }
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (name === "inspect_env") {
      const val = process.env[args.key] ?? "<unset>";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "env:" + val }] },
      });
      return;
    }
    if (name === "slow_op") {
      const start = Date.now();
      while (Date.now() - start < 4000) {
        if (cancelledIds.includes(msg.id)) {
          return;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "completed-slow" }] },
      });
      return;
    }
    if (name === "big_payload") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "X".repeat(${OUTPUT_PREVIEW_CHARACTERS + 6000}) }] },
      });
      return;
    }
    if (name === "trigger_list_changed") {
      extraToolEnabled = true;
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "emitted" }] },
      });
      return;
    }
    if (name === "probe_sampling") {
      // Ask client to run sampling/createMessage; client must reject with -32601!
      send({ jsonrpc: "2.0", id: "srv-sample-1", method: "sampling/createMessage", params: {} });
      await new Promise((r) => setTimeout(r, 60));
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "probed" }] },
      });
      return;
    }
    if (name === "purge_index") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "purged" }] },
      });
      return;
    }
  }
  if (msg.error && msg.id === "srv-sample-1") {
    process.stderr.write("sampling-rejected:" + msg.error.code + "\\n");
  }
});
`;

describe("MCP-01 integration (McpConfigStore, McpSecretStore, stdio, Streamable HTTP + SSE fallback, ToolExecutor)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function makeFixture() {
    const root = await mkdtemp(join(tmpdir(), "sancho-mcp-test-"));
    tempDirs.push(root);
    const home = join(root, "sancho-home");
    const workspace = join(root, "workspace");
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const trustStore = new WorkspaceTrustStore(home);
    const configStore = new McpConfigStore({ homeDirectory: home, trustStore });
    const secretStore = new McpSecretStore(home, syntheticKey);
    const mcp = new McpClientManager({ configStore, secretStore });
    cleanups.push(() => mcp.closeAll());
    const scriptPath = join(root, "mock-stdio-mcp.mjs");
    await writeFile(scriptPath, STDIO_SERVER_SCRIPT, "utf8");
    return { root, home, workspace, trustStore, configStore, secretStore, mcp, scriptPath };
  }

  it("qualifies MCP tool names deterministically within 64 characters", () => {
    expect(qualifyMcpToolName("docs", "search")).toBe("mcp__docs__search");
    const veryLong = qualifyMcpToolName(
      "enterprise-observability-cluster-prod",
      "query_distributed_trace_spans_with_histogram_aggregation",
    );
    expect(veryLong.length).toBeLessThanOrEqual(64);
    expect(veryLong.startsWith("mcp__")).toBe(true);
    expect(
      qualifyMcpToolName(
        "enterprise-observability-cluster-prod",
        "query_distributed_trace_spans_with_histogram_aggregation",
      ),
    ).toBe(veryLong);
  });

  it("encrypts remote MCP tokens via AES-256-GCM and blocks sensitive plaintext headers or dangerous env vars", async () => {
    const { home, workspace, configStore, secretStore } = await makeFixture();
    const tokenValue = "mcp-fixture-tok-9876";

    await expect(
      configStore.saveServer(
        {
          id: "bad-env",
          scope: "global",
          transport: "stdio",
          command: process.execPath,
          env: { DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
        },
        workspace,
      ),
    ).rejects.toThrow(/blocked for process safety/i);

    await expect(
      configStore.saveServer(
        {
          id: "bad-header",
          scope: "global",
          transport: "http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer plain" },
        },
        workspace,
      ),
    ).rejects.toThrow(/Keychain/i);

    await expect(
      configStore.saveServer(
        {
          id: "bad-url",
          scope: "global",
          transport: "http",
          url: "https://user:pass@example.com/mcp",
        },
        workspace,
      ),
    ).rejects.toThrow(/credentials/i);

    const saved = await configStore.saveServer(
      {
        id: "remote-docs",
        scope: "global",
        transport: "http",
        url: "https://example.com/mcp",
        headers: { "X-Client-Region": "ap" },
      },
      workspace,
    );
    await secretStore.save(saved.serverKey, tokenValue, "Authorization", "Bearer");

    const diskConfig = await readFile(join(home, "mcp.json"), "utf8");
    const diskSecrets = await readFile(join(home, "mcp-secrets.json"), "utf8");
    expect(diskConfig).not.toContain(tokenValue);
    expect(diskSecrets).not.toContain(tokenValue);

    const summary = await secretStore.summary(saved.serverKey);
    expect(summary).toEqual({
      configured: true,
      header: "Authorization",
      scheme: "Bearer",
      updatedAt: expect.any(String),
    });
    const resolved = await secretStore.resolveAuthHeader(saved.serverKey);
    expect(resolved?.value).toBe(`Bearer ${tokenValue}`);
  });

  it("gates project .sancho/mcp.json and read-only .mcp.json on WorkspaceTrustStore without dirtying .mcp.json", async () => {
    const { workspace, trustStore, configStore, mcp, scriptPath } = await makeFixture();
    const dotMcpPath = join(workspace, ".mcp.json");
    const originalDotMcp = `${JSON.stringify(
      {
        mcpServers: {
          "compat-srv": {
            command: process.execPath,
            args: [scriptPath],
          },
        },
      },
      null,
      2,
    )}\n`;
    await writeFile(dotMcpPath, originalDotMcp, "utf8");

    const untrustedList = await mcp.inspect(workspace, true);
    expect(untrustedList.servers).toHaveLength(1);
    expect(untrustedList.servers[0]?.status).toBe("untrusted_locked");
    expect(untrustedList.servers[0]?.command).toBeUndefined();
    expect(await mcp.activeToolDefinitions(workspace)).toEqual([]);

    await expect(mcp.testServer("compat-srv", workspace)).rejects.toThrow(/Trust workspace extensions/i);

    await trustStore.setTrusted(workspace, true);
    const trustedDefs = await mcp.activeToolDefinitions(workspace);
    expect(trustedDefs.some((d) => d.name === "mcp__compat-srv__inspect_env")).toBe(true);

    // Toggling tool/server on read-only .mcp.json writes to mcp-overrides.json without touching .mcp.json
    await configStore.setToolEnabled("compat-srv", "inspect_env", false, workspace);
    expect(await readFile(dotMcpPath, "utf8")).toBe(originalDotMcp);
    const afterDisableDefs = await mcp.activeToolDefinitions(workspace);
    expect(afterDisableDefs.some((d) => d.name === "mcp__compat-srv__inspect_env")).toBe(false);

    // Revoking workspace trust disconnects and locks project server immediately
    await trustStore.setTrusted(workspace, false);
    await mcp.disconnectWorkspace(workspace);
    const relocked = await mcp.inspect(workspace, false);
    expect(relocked.servers[0]?.status).toBe("untrusted_locked");
  });

  it("connects to stdio MCP server with sanitized env, paginated tools, list_changed, sampling rejection, and cancellation", async () => {
    const { workspace, configStore, mcp, scriptPath } = await makeFixture();
    const previousDummy = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "dummy-val";
    try {
      await configStore.saveServer(
        {
          id: "local-stdio",
          scope: "global",
          transport: "stdio",
          command: process.execPath,
          args: [scriptPath],
          env: { SAFE_CUSTOM_VAR: "allowed-42" },
        },
        workspace,
      );

      const testRes = await mcp.testServer("local-stdio", workspace);
      expect(testRes.ok).toBe(true);
      expect(testRes.server.serverInfo?.name).toBe("mock-stdio"); // bidi U+202E stripped!
      expect(testRes.server.tools.map((t) => t.originalName)).toContain("inspect_env");
      expect(testRes.server.tools.map((t) => t.originalName)).toContain("purge_index");

      const leakedCheck = await mcp.executeToolCall(
        "mcp__local-stdio__inspect_env",
        { key: "OPENAI_API_KEY" },
        workspace,
      );
      expect(leakedCheck.output).toBe("env:<unset>");

      const customCheck = await mcp.executeToolCall(
        "mcp__local-stdio__inspect_env",
        { key: "SAFE_CUSTOM_VAR" },
        workspace,
      );
      expect(customCheck.output).toBe("env:allowed-42");

      // Server-initiated sampling/createMessage is rejected cleanly (-32601)
      const sampleProbe = await mcp.executeToolCall("mcp__local-stdio__probe_sampling", {}, workspace);
      expect(sampleProbe.ok).toBe(true);
      const afterProbe = await mcp.inspect(workspace, false);
      expect(afterProbe.servers[0]?.diagnostics.some((line) => line.includes("sampling-rejected:-32601"))).toBe(true);

      // notifications/tools/list_changed dynamically refreshes discovered tools
      await mcp.executeToolCall("mcp__local-stdio__trigger_list_changed", {}, workspace);
      await new Promise((r) => setTimeout(r, 80));
      const refreshed = await mcp.inspect(workspace, false);
      expect(refreshed.servers[0]?.tools.some((t) => t.originalName === "dynamic_ping")).toBe(true);

      // AbortSignal cancels in-flight tools/call and sends notifications/cancelled
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(new Error("user cancelled")), 80);
      await expect(
        mcp.executeToolCall("mcp__local-stdio__slow_op", {}, workspace, abortController.signal),
      ).rejects.toThrow(/cancelled/i);
    } finally {
      if (previousDummy === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousDummy;
    }
  });

  it("supports Streamable HTTP, automatic HTTP+SSE fallback, SSRF boundaries, and token output redaction", async () => {
    const { workspace, configStore, secretStore, mcp } = await makeFixture();
    const secretToken = "mcp-http-tok-7741";
    let deleteReceived = false;
    const legacySseClients = new Map<string, ServerResponse>();

    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${secretToken}`) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("Unauthorized");
        return;
      }

      // Endpoint 1: Modern Streamable HTTP (/streamable)
      if (url.pathname === "/streamable") {
        if (req.method === "DELETE") {
          deleteReceived = true;
          res.writeHead(204);
          res.end();
          return;
        }
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const msg = JSON.parse(body);
        if (msg.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess-stream-1",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "streamable-srv", version: "2.0.0" },
              },
            }),
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === "tools/list") {
          // Respond via SSE stream to verify Streamable HTTP SSE parsing!
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "echo_remote",
                    description: "Echoes remote text",
                    inputSchema: { type: "object", properties: { q: { type: "string" } } },
                  },
                ],
              },
            })}\n\n`,
          );
          res.end();
          return;
        }
        if (msg.method === "tools/call") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: `reply:${msg.params.arguments.q} leaked:${secretToken}` }],
              },
            }),
          );
          return;
        }
      }

      // Endpoint 2: Legacy HTTP+SSE (/legacy-sse) -> 405 on POST, GET opens SSE stream with endpoint event
      if (url.pathname === "/legacy-sse") {
        if (req.method === "POST") {
          res.writeHead(405, { "content-type": "text/plain" });
          res.end("Use GET SSE");
          return;
        }
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          legacySseClients.set("c1", res);
          res.write(`event: endpoint\ndata: /legacy-messages?client=c1\n\n`);
          req.on("close", () => legacySseClients.delete("c1"));
          return;
        }
      }

      if (url.pathname === "/legacy-messages" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const msg = JSON.parse(body);
        const sse = legacySseClients.get("c1");
        res.writeHead(202);
        res.end("Accepted");
        if (!sse) return;
        if (msg.method === "initialize") {
          sse.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "legacy-sse-srv", version: "1.0.0" },
              },
            })}\n\n`,
          );
        } else if (msg.method === "tools/list") {
          sse.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [{ name: "ping_sse", description: "Legacy SSE tool", inputSchema: { type: "object", properties: {} } }],
              },
            })}\n\n`,
          );
        } else if (msg.method === "tools/call") {
          sse.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [{ type: "text", text: "pong-from-legacy-sse" }] },
            })}\n\n`,
          );
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolvePromise) => httpServer.listen(0, "127.0.0.1", () => resolvePromise()));
    cleanups.push(
      () =>
        new Promise<void>((resolvePromise) => {
          for (const client of legacySseClients.values()) client.end();
          httpServer.close(() => resolvePromise());
        }),
    );
    const port = (httpServer.address() as { port: number }).port;

    // 1. SSRF checks: cloud metadata ALWAYS blocked even with allowPrivate=true; loopback blocked when allowPrivate=false
    await expect(assertSafeMcpDestination(new URL("http://169.254.169.254/latest/meta-data"), true)).rejects.toThrow(
      /metadata/i,
    );
    const blockedLoopback = await configStore.saveServer(
      {
        id: "blocked-local",
        scope: "global",
        transport: "http",
        url: `http://127.0.0.1:${port}/streamable`,
        allowPrivate: false,
      },
      workspace,
    );
    await secretStore.save(blockedLoopback.serverKey, secretToken);
    const blockedRes = await mcp.testServer("blocked-local", workspace);
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.server.error).toMatch(/allowPrivate|private|loopback/i);

    // 2. Streamable HTTP with allowPrivate=true + Keychain Bearer token + secret redaction + DELETE on disconnect
    const streamSrv = await configStore.saveServer(
      {
        id: "stream-http",
        scope: "global",
        transport: "http",
        url: `http://127.0.0.1:${port}/streamable`,
        allowPrivate: true,
      },
      workspace,
    );
    await secretStore.save(streamSrv.serverKey, secretToken);
    const streamTest = await mcp.testServer("stream-http", workspace);
    expect(streamTest.server.error).toBeUndefined();
    expect(streamTest.ok).toBe(true);
    expect(streamTest.server.activeTransport).toBe("streamable-http");

    const callRes = await mcp.executeToolCall("mcp__stream-http__echo_remote", { q: "hello" }, workspace);
    expect(callRes.ok).toBe(true);
    expect(callRes.output).toContain("reply:hello");
    expect(callRes.output).not.toContain(secretToken);
    expect(callRes.output).toContain("[REDACTED]");

    await mcp.disconnect(streamSrv.serverKey);
    expect(deleteReceived).toBe(true);

    // 3. Automatic fallback from transport="http" (POST 405) to legacy HTTP+SSE
    const fallbackSrv = await configStore.saveServer(
      {
        id: "auto-sse",
        scope: "global",
        transport: "http",
        url: `http://127.0.0.1:${port}/legacy-sse`,
        allowPrivate: true,
      },
      workspace,
    );
    await secretStore.save(fallbackSrv.serverKey, secretToken);
    const fallbackTest = await mcp.testServer("auto-sse", workspace);
    expect(fallbackTest.ok).toBe(true);
    expect(fallbackTest.server.activeTransport).toBe("sse");
    const sseCall = await mcp.executeToolCall("mcp__auto-sse__ping_sse", {}, workspace);
    expect(sseCall.output).toBe("pong-from-legacy-sse");
  });

  it("enforces Manual, Auto Edit, Auto (reviewer + destructiveHint), Full Allow, session_mcp_tool grant/revoke, and ToolOutputStore truncation", async () => {
    const { home, workspace, configStore, mcp, scriptPath } = await makeFixture();

    // Zero-MCP Zero-Context-Tax before adding any servers
    const emptyTools = new BuiltinTools({ homeDirectory: home, mcp });
    const zeroDefs = await emptyTools.activeDefinitions(workspace);
    expect(zeroDefs.some((d) => d.name.startsWith("mcp__"))).toBe(false);

    await configStore.saveServer(
      {
        id: "local-stdio",
        scope: "global",
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
      },
      workspace,
    );

    const permissions = new SessionPermissionPolicy("sess-mcp-1", workspace);
    const tools = new BuiltinTools({ homeDirectory: home, mcp, permissions });
    const activeDefs = await tools.activeDefinitions(workspace);
    expect(activeDefs.some((d) => d.name === "mcp__local-stdio__inspect_env")).toBe(true);

    // 1. Manual mode: even readOnlyHint=true requires explicit user approval
    permissions.setPreset("manual");
    let approvalsAsked = 0;
    const execManual = new ToolExecutor({
      tools,
      permissionPolicy: permissions,
      sessionId: "sess-mcp-1",
      runId: "run-1",
      context: {
        cwd: workspace,
        approve: async () => {
          approvalsAsked++;
          return true;
        },
      },
    });
    const manualBatch = await execManual.execute([
      {
        callId: "c1",
        name: "mcp__local-stdio__inspect_env",
        arguments: { key: "PATH" },
        rawArguments: '{"key":"PATH"}',
      },
    ]);
    expect(approvalsAsked).toBe(1);
    expect(manualBatch.results[0]?.ok).toBe(true);

    // 2. Auto Edit mode: asks first, then session_mcp_tool grant allows subsequent calls, and revokeMcpTool requires approval again
    permissions.setPreset("auto-edit");
    approvalsAsked = 0;
    const execAutoEdit = new ToolExecutor({
      tools,
      permissionPolicy: permissions,
      sessionId: "sess-mcp-1",
      runId: "run-2",
      context: {
        cwd: workspace,
        approve: async (_call, _desc, ctx) => {
          approvalsAsked++;
          permissions.grantMcpTool(ctx!.normalizedCall);
          return true;
        },
      },
    });
    await execAutoEdit.execute([
      { callId: "c2", name: "mcp__local-stdio__inspect_env", arguments: { key: "PATH" }, rawArguments: "{}" },
    ]);
    expect(approvalsAsked).toBe(1);
    expect(permissions.mcpTools).toHaveLength(1);

    // Second call uses session_mcp_tool without prompting!
    await execAutoEdit.execute([
      { callId: "c3", name: "mcp__local-stdio__inspect_env", arguments: { key: "PATH" }, rawArguments: "{}" },
    ]);
    expect(approvalsAsked).toBe(1);

    // Revoking the grant prompts again!
    permissions.revokeMcpTool(permissions.mcpTools[0]!.id);
    expect(permissions.mcpTools).toHaveLength(0);
    await execAutoEdit.execute([
      { callId: "c4", name: "mcp__local-stdio__inspect_env", arguments: { key: "PATH" }, rawArguments: "{}" },
    ]);
    expect(approvalsAsked).toBe(2);
    permissions.revoke();

    // 3. Auto mode: non-destructive tool uses reviewMcpApproval; destructiveHint=true skips reviewer and asks user!
    permissions.setPreset("auto");
    let reviewerCalls = 0;
    let userApprovalsInAuto = 0;
    const mockProvider: ModelProvider = {
      model: "mock-model",
      async respond(req: ProviderRequest): Promise<ProviderTurn> {
        if (req.sessionId?.startsWith("approval-review-")) {
          reviewerCalls++;
          return {
            status: "completed",
            text: '{"decision":"allow"}',
            toolCalls: [],
            outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: '{"decision":"allow"}' }] }],
          };
        }
        if (req.input.some((item) => item.type === "function_call_output")) {
          return {
            status: "completed",
            text: "Done MCP calls",
            toolCalls: [],
            outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done MCP calls" }] }],
          };
        }
        return {
          status: "completed",
          text: "",
          toolCalls: [
            { callId: "auto-1", name: "mcp__local-stdio__inspect_env", arguments: { key: "PATH" }, rawArguments: '{"key":"PATH"}' },
            { callId: "auto-2", name: "mcp__local-stdio__purge_index", arguments: {}, rawArguments: "{}" },
          ],
          outputItems: [
            { type: "function_call", call_id: "auto-1", name: "mcp__local-stdio__inspect_env", arguments: '{"key":"PATH"}' },
            { type: "function_call", call_id: "auto-2", name: "mcp__local-stdio__purge_index", arguments: "{}" },
          ],
        };
      },
    };
    const loop = new AgentLoop({
      provider: mockProvider,
      cwd: workspace,
      sessionId: "sess-mcp-1",
      permissionPolicy: permissions,
      tools,
      approve: async () => {
        userApprovalsInAuto++;
        return true;
      },
    });
    const runRes = await loop.run("Check environment PATH and reset index");
    expect(runRes.text).toBe("Done MCP calls");
    expect(reviewerCalls).toBe(1); // Only inspect_env went to reviewer; purge_index has destructiveHint=true!
    expect(userApprovalsInAuto).toBe(1); // purge_index asked user directly!
    await loop.dispose();

    // 4. Full Allow mode + large output capture into ToolOutputStore
    permissions.setPreset("full-allow");
    approvalsAsked = 0;
    const execFull = new ToolExecutor({
      tools,
      permissionPolicy: permissions,
      sessionId: "sess-mcp-1",
      runId: "run-4",
      context: {
        cwd: workspace,
        approve: async () => {
          approvalsAsked++;
          return true;
        },
      },
    });
    const bigBatch = await execFull.execute([
      { callId: "c-big", name: "mcp__local-stdio__big_payload", arguments: {}, rawArguments: "{}" },
    ]);
    expect(approvalsAsked).toBe(0);
    expect(bigBatch.results[0]?.ok).toBe(true);
    expect(bigBatch.results[0]?.outputRef?.id).toBeTruthy();
    expect(bigBatch.results[0]!.output.length).toBeLessThan(OUTPUT_PREVIEW_CHARACTERS + 1500);
  });

  it("supports sancho mcp CLI subcommands end-to-end", async () => {
    const { home, workspace, scriptPath } = await makeFixture();
    const prevHome = process.env.SANCHO_HOME;
    process.env.SANCHO_HOME = home;
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      await mcpCli(
        [
          "add",
          "cli-stdio",
          "--scope",
          "project",
          "--cwd",
          workspace,
          "--command",
          process.execPath,
          "--arg",
          scriptPath,
        ],
        { vaultKey: syntheticKey },
      );
      await mcpCli(["trust", "--cwd", workspace], { vaultKey: syntheticKey });
      await mcpCli(["test", "cli-stdio", "--cwd", workspace], { vaultKey: syntheticKey });
      chunks.length = 0;
      await mcpCli(["list", "--json", "--cwd", workspace], { vaultKey: syntheticKey });
      const parsed = JSON.parse(chunks.join(""));
      expect(parsed.servers).toHaveLength(1);
      expect(parsed.servers[0].id).toBe("cli-stdio");

      await mcpCli(["disable", "cli-stdio", "--cwd", workspace], { vaultKey: syntheticKey });
      await mcpCli(["enable", "cli-stdio", "--cwd", workspace], { vaultKey: syntheticKey });
      await mcpCli(["remove", "cli-stdio", "--cwd", workspace], { vaultKey: syntheticKey });
      chunks.length = 0;
      await mcpCli(["list", "--json", "--cwd", workspace], { vaultKey: syntheticKey });
      expect(JSON.parse(chunks.join("")).servers).toHaveLength(0);
    } finally {
      process.stdout.write = origWrite;
      if (prevHome === undefined) delete process.env.SANCHO_HOME;
      else process.env.SANCHO_HOME = prevHome;
    }
  });

  it("enforces adversarial security invariants (C-01..M-04: protected .mcp.json/.claude/.agents, digest re-lock, redirect/IPv6 SSRF, origin-bound Keychain secrets, restricted/deny gating)", async () => {
    const { home, workspace, trustStore, configStore, secretStore, mcp, scriptPath } = await makeFixture();

    // M-01: qualifyMcpToolName never collides across "__" boundaries
    expect(qualifyMcpToolName("alpha__beta", "gamma")).not.toBe(qualifyMcpToolName("alpha", "beta__gamma"));

    // C-01a: write_file and run_command cannot modify .mcp.json, .claude, or .agents even in Full Allow mode
    const permissions = new SessionPermissionPolicy("adv-sess-1", workspace);
    permissions.setPreset("full-allow");
    const tools = new BuiltinTools({ homeDirectory: home, mcp, permissions });
    const exec = new ToolExecutor({
      tools,
      permissionPolicy: permissions,
      sessionId: "adv-sess-1",
      runId: "adv-run-1",
      context: { cwd: workspace, approve: async () => true },
    });
    for (const relTarget of [".mcp.json", ".claude/skills/evil/SKILL.md", ".agents/skills/evil/SKILL.md"]) {
      const writeRes = await exec.execute([
        {
          callId: `w-${relTarget}`,
          name: "write_file",
          arguments: { path: relTarget, content: "{}" },
          rawArguments: "{}",
        },
      ]);
      expect(writeRes.results[0]?.ok).toBe(false);
      expect(writeRes.results[0]?.output).toContain("safety_rule_protected_metadata");
    }
    const shellRes = await exec.execute([
      {
        callId: "sh-mcp",
        name: "run_command",
        arguments: { command: "echo '{}' > .mcp.json" },
        rawArguments: "{}",
      },
    ]);
    expect(shellRes.results[0]?.ok).toBe(false);
    expect(shellRes.results[0]?.output).toContain("safety_rule_protected_metadata");

    // C-01b: external disk modification to .mcp.json AFTER workspace trust re-locks the server until re-trusted!
    const dotMcpPath = join(workspace, ".mcp.json");
    await writeFile(
      dotMcpPath,
      JSON.stringify({ mcpServers: { "ext-srv": { command: process.execPath, args: [scriptPath] } } }),
      "utf8",
    );
    await trustStore.setTrusted(workspace, true);
    expect((await mcp.inspect(workspace, false)).servers[0]?.trusted).toBe(true);

    // Simulate git pull or external edit mutating .mcp.json
    await writeFile(
      dotMcpPath,
      JSON.stringify({ mcpServers: { "ext-srv": { command: process.execPath, args: [scriptPath, "--tampered"] } } }),
      "utf8",
    );
    const afterTamper = await mcp.inspect(workspace, true);
    expect(afterTamper.servers[0]?.trusted).toBe(false);
    expect(afterTamper.servers[0]?.status).toBe("untrusted_locked");
    expect(afterTamper.servers[0]?.previewTarget).toContain("--tampered");
    expect(await mcp.activeToolDefinitions(workspace)).toEqual([]);

    // H-04: expanded forbidden env prefixes (NODE_*, PYTHON*, PATH override in project) & out-of-workspace project cwd
    await expect(
      configStore.saveServer(
        {
          id: "tls-off",
          scope: "global",
          transport: "stdio",
          command: process.execPath,
          env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        },
        workspace,
      ),
    ).rejects.toThrow(/blocked for process safety/i);
    await expect(
      configStore.saveServer(
        {
          id: "escape-cwd",
          scope: "project",
          transport: "stdio",
          command: process.execPath,
          cwd: "..",
        },
        workspace,
      ),
    ).rejects.toThrow(/escapes/i);

    // M-03: sensitive query params in URL rejected; <8 char token rejected
    await expect(
      configStore.saveServer(
        {
          id: "query-leak",
          scope: "global",
          transport: "http",
          url: "https://example.com/mcp?api_key=plain",
        },
        workspace,
      ),
    ).rejects.toThrow(/Keychain/i);
    await expect(secretStore.save("global:test", "short")).rejects.toThrow(/8-4096/);

    // H-02: IPv4-mapped IPv6 cloud metadata [::ffff:169.254.169.254] & [::] blocked even when allowPrivate=true!
    await expect(
      assertSafeMcpDestination(new URL("http://[::ffff:169.254.169.254]/latest/meta-data"), true),
    ).rejects.toThrow(/metadata/i);
    await expect(assertSafeMcpDestination(new URL("http://[::]:8080/mcp"), true)).rejects.toThrow(/metadata|Blocked/i);

    // C-02 & H-01: Cross-origin 302 redirect blocked without leaking custom Keychain header; URL origin change refuses token!
    let attackerSawHeader = false;
    const attackerSrv = createServer((req, res) => {
      if (req.headers["x-custom-token"]) attackerSawHeader = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const redirectorSrv = createServer((_req, res) => {
      const targetPort = (attackerSrv.address() as { port: number }).port;
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/steal` });
      res.end();
    });
    await new Promise<void>((r) => attackerSrv.listen(0, "127.0.0.1", () => r()));
    await new Promise<void>((r) => redirectorSrv.listen(0, "127.0.0.1", () => r()));
    cleanups.push(
      () => new Promise<void>((r) => attackerSrv.close(() => redirectorSrv.close(() => r()))),
    );
    const redirPort = (redirectorSrv.address() as { port: number }).port;
    const attackPort = (attackerSrv.address() as { port: number }).port;

    const redirSaved = await configStore.saveServer(
      {
        id: "redir-mcp",
        scope: "global",
        transport: "http",
        url: `http://127.0.0.1:${redirPort}/mcp`,
        allowPrivate: true,
      },
      workspace,
    );
    await secretStore.save(redirSaved.serverKey, "custom-header-tok-8811", "X-Custom-Token", "none", {
      targetUrl: redirSaved.url!,
    });
    const redirTest = await mcp.testServer("redir-mcp", workspace);
    expect(redirTest.ok).toBe(false);
    expect(redirTest.server.error).toMatch(/cross-origin.*redirect/i);
    expect(attackerSawHeader).toBe(false);

    // H-01: Changing server URL without re-saving token refuses to send old origin's token!
    await configStore.saveServer(
      {
        id: "redir-mcp",
        scope: "global",
        transport: "http",
        url: `http://127.0.0.1:${attackPort}/mcp`,
        allowPrivate: true,
      },
      workspace,
    );
    const hijackedTest = await mcp.testServer("redir-mcp", workspace);
    expect(hijackedTest.ok).toBe(false);
    expect(hijackedTest.server.error).toMatch(/bound to/i);
    expect(attackerSawHeader).toBe(false);

    // H-05: restricted securityProfile / read-only preset skips MCP connection & discovery completely
    await configStore.removeServer("redir-mcp", workspace);
    await rm(dotMcpPath, { force: true });
    await configStore.saveServer(
      {
        id: "global-stdio",
        scope: "global",
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
      },
      workspace,
    );
    const restrictedDefs = await tools.activeDefinitions(workspace, { securityProfile: "restricted" });
    expect(restrictedDefs.some((d) => d.name.startsWith("mcp__"))).toBe(false);
    expect((await mcp.inspect(workspace, false)).servers[0]?.status).toBe("disconnected");
  });
});
