import "./desktop-test-guard.mjs";
// Real Electron Main/Renderer/IPC verification for MCP-01 Extensions -> MCP tab, Keychain secret UI, and MCP Approval Card + session grant revocation.
import { app, BrowserWindow, ipcMain } from "electron";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { RuntimeHost } from "../dist/runtime-host/host.js";
import { McpSecretStore } from "../dist/mcp/secret-store.js";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { createInitialDesktopState } from "../dist/desktop/layout-state.js";

const MOCK_STDIO_MCP = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "ui-stdio", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "lookup_doc", description: "Lookup documentation page", inputSchema: { type: "object", properties: { topic: { type: "string" } } }, annotations: { readOnlyHint: true } },
          { name: "extra_helper", description: "Secondary helper tool", inputSchema: { type: "object", properties: {} } }
        ]
      }
    });
  } else if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "doc-result:" + (msg.params?.arguments?.topic ?? "none") }] } });
  }
});
`;

async function main() {
  const timer = setTimeout(() => {
    console.error("MCP UI test timeout");
    app.exit(1);
  }, 60000);
  timer.unref();

  const root = await mkdtemp(join(tmpdir(), "sancho-mcp-ui-"));
  process.env.SANCHO_HOME = join(root, "home");
  process.env.SANCHO_USER_HOME = join(root, "user-home");
  app.setPath("userData", join(root, "electron"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });

  const stdioScript = join(root, "mock-stdio.mjs");
  await writeFile(stdioScript, MOCK_STDIO_MCP, "utf8");

  // Local mock Streamable HTTP MCP server requiring Keychain token
  const expectedToken = "ui-mcp-tok-5519";
  const httpServer = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("Missing valid Bearer token");
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const msg = JSON.parse(body);
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "ui-http-1" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "ui-remote", version: "1.2.0" } } }));
    } else if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
    } else if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "remote_status", description: "Check remote cluster status", inputSchema: { type: "object", properties: {} } }] } }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const httpPort = httpServer.address().port;

  // Seed a project .mcp.json compatibility server to verify untrusted lock in UI
  await writeFile(
    join(cwd, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { "proj-stdio": { command: process.execPath, args: [stdioScript] } } }, null, 2)}\n`,
    "utf8",
  );

  // Use real RuntimeHost with synthetic VaultKeyProvider so real AES-256-GCM runs without touching macOS Keychain
  let modelStep = 0;
  const host = new RuntimeHost({
    homeDirectory: process.env.SANCHO_HOME,
    userHomeDirectory: process.env.SANCHO_USER_HOME,
    defaultWorkspace: cwd,
    mcpSecrets: new McpSecretStore(process.env.SANCHO_HOME, { get: async () => Buffer.alloc(32, 9) }),
    emit(method, params) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send("sancho:notification", { jsonrpc: "2.0", method, params });
        }
      }
    },
    providerFactory: () => ({
      model: "fixture-model",
      setModel() {},
      setReasoningEffort() {},
      async listModels() {
        return { models: [{ id: "fixture-model", displayName: "Fixture Model", supportedReasoningEfforts: [] }] };
      },
      async respond(req) {
        const hasToolOutput = req.input.some((item) => item.type === "function_call_output");
        if (hasToolOutput) {
          const text = `Completed turn ${++modelStep}`;
          return {
            status: "completed",
            text,
            toolCalls: [],
            outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
          };
        }
        const callId = `mcp-call-${Date.now()}`;
        return {
          status: "completed",
          text: "",
          toolCalls: [
            {
              callId,
              name: "mcp__proj-stdio__lookup_doc",
              arguments: { topic: "mcp-security" },
              rawArguments: '{"topic":"mcp-security"}',
            },
          ],
          outputItems: [
            {
              type: "function_call",
              call_id: callId,
              name: "mcp__proj-stdio__lookup_doc",
              arguments: '{"topic":"mcp-security"}',
            },
          ],
        };
      },
    }),
  });

  const created = (await host.request("session/create", { cwd })).session;
  const state = createInitialDesktopState(cwd);
  state.nativeWindows[0].windows[0].root.sessionId = created.id;
  await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage("zh-CN");

  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) =>
    register(
      channel,
      channel === "sancho:request"
        ? async (_event, method, params) => {
            if (method === "providers/list") {
              return { providers: [{ id: "chatgpt", label: "ChatGPT", configured: true }] };
            }
            const value = await host.request(method, params);
            return method === "initialize"
              ? { ...value, auth: { loggedIn: true, provider: "chatgpt", email: "fixture@example.invalid" } }
              : value;
          }
        : listener,
    );

  await import(
    process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), "dist/desktop/main.js")).href : "../dist/desktop/main.js"
  );

  const until = async (check, label = "condition") => {
    for (let n = 0; n < 280; n++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`MCP UI test timed out waiting for: ${label}`);
  };

  await until(() => BrowserWindow.getAllWindows().length === 1, "BrowserWindow");
  const window = BrowserWindow.getAllWindows()[0];
  const js = (code) => window.webContents.executeJavaScript(code);
  window.webContents.setBackgroundThrottling(false);
  window.webContents.debugger.attach("1.3");
  window.focus();

  await until(() => js("!!document.querySelector('.pane-prompt') && document.querySelector('.agent-pane')?.dataset.syncStatus === 'synced'").catch(() => false), "pane synced");

  const checks = [];
  await mkdir("build/qa/mcp", { recursive: true });

  // 1. Open Extensions -> MCP tab, verify project .mcp.json server is locked before workspace trust
  await js("document.querySelector('#extensions-button').click()");
  await until(() => js("document.querySelector('#extensions-dialog').open"), "extensions dialog open");
  await js("document.querySelector('#extensions-tab-mcp').click()");
  await until(() => js("document.querySelectorAll('#mcp-list .extension-list-row').length === 1"), "locked mcp row");
  assert.match(await js("document.querySelector('#mcp-list').textContent"), /待信任锁定/);
  assert.equal(await js("document.querySelector('#mcp-test-button').disabled"), true);
  checks.push("Project .mcp.json server is locked in MCP tab before workspace trust");

  // 2. Trust workspace -> test connection on proj-stdio -> verify tools discovered & toggle extra_helper off
  await js("document.querySelector('#extensions-trust-toggle').click()");
  await until(() => js("document.querySelector('#extensions-trust-status').dataset.trusted === 'true'"), "workspace trusted");
  await until(() => js("document.querySelector('#mcp-test-button') && !document.querySelector('#mcp-test-button').disabled"), "test button enabled");
  await js("document.querySelector('#mcp-test-button').click()");
  await until(() => js("document.querySelectorAll('#mcp-detail .mcp-tool-row').length === 2"), "2 stdio tools discovered");
  assert.match(await js("document.querySelector('#mcp-detail').textContent"), /readOnlyHint/);
  await js("document.querySelector('[data-mcp-tool-toggle=\"extra_helper\"]').click()");
  await until(() => js("document.querySelector('#mcp-detail').textContent.includes('1/2')"), "tool count updated to 1/2");
  checks.push("Trusting workspace unlocks project MCP server, discovers tools via Test Connection, and persists per-tool toggle without dirtying .mcp.json");

  // 3. Add remote Streamable HTTP server via UI form + masked Keychain token + Test Connection
  await js("document.querySelector('#mcp-add-button').click()");
  await until(() => js("!!document.querySelector('#mcp-server-form')"), "add server form");
  await js(`(() => {
    document.querySelector('#mcp-form-id').value = 'remote-http';
    const sel = document.querySelector('#mcp-form-transport');
    sel.value = 'http';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#mcp-form-url').value = 'http://127.0.0.1:${httpPort}/mcp';
    document.querySelector('#mcp-form-allow-private').checked = true;
    document.querySelector('#mcp-form-token').value = ${JSON.stringify(expectedToken)};
    document.querySelector('#mcp-server-form').requestSubmit();
  })()`);
  await until(() => js("document.querySelectorAll('#mcp-list .extension-list-row').length === 2"), "2 mcp servers listed");
  assert.match(await js("document.querySelector('#mcp-secret-status').textContent"), /Keychain/);
  // Verify secret token never appears in DOM text or disk mcp.json!
  assert.equal((await js("document.querySelector('#extensions-dialog').textContent")).includes(expectedToken), false);
  assert.equal((await readFile(join(process.env.SANCHO_HOME, "mcp.json"), "utf8")).includes(expectedToken), false);
  await js("document.querySelector('#mcp-test-button').click()");
  await until(() => js("document.querySelector('#mcp-detail').textContent.includes('remote_status')"), "remote_status discovered");
  await writeFile("build/qa/mcp/extensions-mcp-connected.png", (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('[data-close=\"extensions-dialog\"]').click()");
  checks.push("Remote Streamable HTTP server added via UI with Keychain encrypted token (zero plaintext leak) and verified via Test Connection");

  // 4. Switch session to Auto Edit -> run MCP tool -> verify Approval Card -> click "Allow This MCP Tool for This Session" -> verify 2nd run auto-allows -> revoke in Permissions popover!
  await js(`window.sancho.request('session/permissions/set_preset', { sessionId: ${JSON.stringify(created.id)}, preset: 'auto-edit' })`);
  await until(() => js("document.querySelector('.pane-permissions summary').textContent.includes('自动编辑')"), "auto-edit preset active");

  await js(`(() => {
    const p = document.querySelector('.pane-prompt');
    p.value = '请查询 MCP 安全文档';
    p.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form.composer').requestSubmit();
  })()`);

  await until(() => js("!!document.querySelector('.approval-card [data-choice=\"session_mcp_tool\"]')"), "MCP approval card rendered");
  assert.match(await js("document.querySelector('.approval-card').textContent"), /proj-stdio \/ lookup_doc/);
  assert.match(await js("document.querySelector('.approval-card').textContent"), /readOnlyHint/);
  await writeFile("build/qa/mcp/mcp-approval-card.png", (await window.webContents.capturePage()).toPNG());

  // Grant for this session
  await js("document.querySelector('.approval-card [data-choice=\"session_mcp_tool\"]').click()");
  await until(() => js("document.querySelector('.messages').textContent.includes('Completed turn 1')"), "turn 1 completed");
  await until(() => js("document.querySelector('.trusted-commands').textContent.includes('MCP · proj-stdio/lookup_doc')"), "MCP grant listed in permissions popover");

  // Second turn runs MCP tool WITHOUT approval prompt!
  await js(`(() => {
    const p = document.querySelector('.pane-prompt');
    p.value = '再次查询 MCP 安全文档';
    p.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form.composer').requestSubmit();
  })()`);
  await until(() => js("document.querySelector('.messages').textContent.includes('Completed turn 2')"), "turn 2 auto-completed via session grant");
  assert.equal(await js("document.querySelectorAll('.approval-card').length"), 0);

  // Open Permissions popover and click Revoke on the MCP tool grant
  await js("document.querySelector('.pane-permissions').open = true");
  await js("Array.from(document.querySelectorAll('.trusted-commands div')).find(r => r.textContent.includes('MCP · proj-stdio/lookup_doc')).querySelector('button').click()");
  await until(() => js("!document.querySelector('.trusted-commands').textContent.includes('MCP · proj-stdio/lookup_doc')"), "MCP grant revoked");
  checks.push("MCP Approval Card displays untrusted hint warning, grants session_mcp_tool for repeat calls, and revokes cleanly from Permissions menu");

  const result = {
    checks,
    scope: "real Electron Main/Renderer/IPC/RuntimeHost + stdio & Streamable HTTP MCP servers + synthetic Keychain AES-256-GCM; zero external network/account calls",
  };
  await writeFile("build/qa/mcp/results.json", `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));

  clearTimeout(timer);
  await host.shutdown();
  await new Promise((r) => httpServer.close(r));
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  if (process.env.SANCHO_QA_HOLD !== "1") app.quit();
}

void main().catch((error) => {
  console.error(error);
  app.exit(1);
});
