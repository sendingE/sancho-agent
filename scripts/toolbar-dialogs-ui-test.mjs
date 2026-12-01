import "./desktop-test-guard.mjs";
// Real Electron Main/Renderer verification of the top-right toolbar dialogs.
// Opens each dialog with representative fixture data (both languages), asserts that it
// fits the window without horizontal overflow, keeps a reachable close control and a
// consistent header/body/footer structure, and writes screenshots to build/qa/toolbar-dialogs/.
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { RuntimeHost } from "../dist/runtime-host/host.js";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { createInitialDesktopState } from "../dist/desktop/layout-state.js";

const language = process.env.SANCHO_QA_LANGUAGE === "en" ? "en" : "zh-CN";
const outDir = resolve("build/qa/toolbar-dialogs");
// Baseline capture of an older build: screenshots only, no structural assertions.
const baseline = process.env.SANCHO_QA_BASELINE === "1";

async function main() {
  const timer = setTimeout(() => { console.error("toolbar dialogs UI test timeout"); app.exit(1); }, 90000);
  timer.unref();
  const root = await mkdtemp(join(tmpdir(), "sancho-toolbar-ui-"));
  process.env.SANCHO_HOME = join(root, "home");
  process.env.SANCHO_USER_HOME = join(root, "user-home");
  app.setPath("userData", join(root, "electron"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });

  const seedHost = new RuntimeHost({
    homeDirectory: process.env.SANCHO_HOME, userHomeDirectory: process.env.SANCHO_USER_HOME, defaultWorkspace: cwd, emit() {},
    providerFactory: () => ({ model: "fixture", setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] }; }, async respond() { throw new Error("Model must not be called"); } }),
  });
  const created = (await seedHost.request("session/create", { cwd })).session;
  await seedHost.request("session/permissions/set_rules", { sessionId: created.id, rules: { version: 1, rules: [
    { id: "r1", resource: "shell_network", target: "https://registry.npmjs.org:443", action: "allow" },
    { id: "r2", resource: "file_write", target: "src/**", action: "allow" },
    { id: "r3", resource: "command", target: "rm -rf build", action: "deny" },
  ] } });
  await seedHost.shutdown();
  const state = createInitialDesktopState(cwd);
  state.nativeWindows[0].windows[0].root.sessionId = created.id;
  await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage(language);

  // Representative read-only fixtures so empty states and populated states are both exercised.
  const fixtures = {
    "credentials/list": { credentials: [
      { id: "github-work", label: "Work repository", workspace: cwd, env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://api.github.com/repos/acme/app/", methods: ["GET", "POST"] },
    ], mitmdump: null, proxyAvailable: true },
    "session/processes": { processes: [
      { id: "proc-1", command: "pnpm dev --port 5173", running: true, output: "VITE v6.0.0  ready in 312 ms\n➜  Local:   http://localhost:5173/" },
      { id: "proc-2", command: "pnpm test --watch", running: false, output: "Test Files  42 passed (42)\nTests  318 passed (318)" },
    ] },
    "backup/list": [
      { id: "snap-2026-11-29-a", sessionId: created.id, runId: "turn-12", createdAt: "2026-11-29T08:12:00.000Z", files: 18, bytes: 48213 },
      { id: "snap-2026-11-28-b", sessionId: created.id, runId: "turn-7", createdAt: "2026-11-28T15:40:00.000Z", files: 6, bytes: 9210 },
    ],
  };
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, channel === "sancho:request" ? async (event, method, params) => {
    if (method === "models/list") return { models: [] };
    if (method === "session/title/generate") return { scheduled: false };
    if (["turn/start", "turn/steer", "turn/queue"].includes(method)) throw new Error("No model turns in this test");
    if (method in fixtures) return fixtures[method];
    const value = await listener(event, method, params);
    return method === "initialize" ? { ...value, auth: { loggedIn: true, email: "fixture@example.invalid" } } : value;
  } : listener);

  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), "dist/desktop/main.js")).href : "../dist/desktop/main.js");
  const until = async (check, label) => {
    for (let n = 0; n < 240; n++) { if (await Promise.resolve().then(check).catch(() => false)) return; await new Promise(r => setTimeout(r, 25)); }
    throw new Error(`toolbar dialogs UI condition not reached: ${label}`);
  };
  await until(() => BrowserWindow.getAllWindows().length >= 1, "window");
  const window = BrowserWindow.getAllWindows()[0];
  const js = code => window.webContents.executeJavaScript(code);
  window.webContents.setBackgroundThrottling(false);
  window.setSize(1280, 820);
  window.focus();
  await until(() => js("!!document.querySelector('.pane-prompt') && !!document.querySelector('.pane-prompt')"), "pane ready");
  await mkdir(outDir, { recursive: true });
  const painted = () => js("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  const checks = [];

  const dialogs = [
    { button: "credentials-button", name: "credentials", ready: "document.querySelector('.credential-row')" },
    { button: "permissions-button", name: "permissions", ready: "document.querySelectorAll('.permission-rule').length === 3" },
    { button: "extensions-button", name: "extensions", ready: "document.querySelector('#extensions-dialog').open" },
    { button: "storage-button", name: "storage", ready: "document.querySelector('.storage-settings .storage-summary')?.textContent.length > 0" },
    { button: "backup-button", name: "backup", ready: "document.querySelectorAll('.backup-settings .storage-entries details').length === 2" },
    { button: "auth-button", name: "connection", ready: "document.querySelector('#connection-dialog').open" },
    { button: "processes-button", name: "processes", ready: "document.querySelectorAll('#processes-list .process-row').length === 2" },
  ];
  for (const sizeName of ["wide", "narrow"]) {
    if (sizeName === "narrow") window.setSize(900, 640);
    await painted();
    for (const item of dialogs) {
      await js(`document.getElementById(${JSON.stringify(item.button)}).click()`);
      await until(() => js(baseline ? "!!document.querySelector('dialog[open]')" : `!!document.querySelector('dialog[open]') && !!(${item.ready})`), `${item.name} ready`);
      if (baseline) await new Promise(r => setTimeout(r, 600));
      await new Promise(r => setTimeout(r, 250));
      await painted();
      const metrics = await js(`(() => {
        const d = document.querySelector('dialog[open]');
        const r = d.getBoundingClientRect();
        const close = d.querySelector('.modal-close, [data-close], .dialog-close');
        const cr = close?.getBoundingClientRect();
        const header = d.querySelector(':scope > .dialog-header, :scope > form > .dialog-header');
        const overflowing = [...d.querySelectorAll('*')].filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && (b.right > r.right + 1 || b.left < r.left - 1) && getComputedStyle(el).position !== 'fixed' && !el.closest('.extensions-list, .extensions-detail, pre, .storage-entries, .process-output'); }).map(el => el.tagName + '.' + el.className).slice(0, 5);
        return { w: innerWidth, h: innerHeight, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, scrollX: d.scrollWidth - d.clientWidth, close: cr ? { x: cr.x, y: cr.y, w: cr.width, h: cr.height } : null, header: !!header, overflowing };
      })()`);
      if (!baseline) {
      assert.ok(metrics.rect.x >= 0 && metrics.rect.y >= 0 && metrics.rect.x + metrics.rect.w <= metrics.w && metrics.rect.y + metrics.rect.h <= metrics.h, `${item.name} fits window ${JSON.stringify(metrics)}`);
      assert.ok(metrics.scrollX <= 1, `${item.name} has no horizontal scroll ${JSON.stringify(metrics)}`);
      assert.deepEqual(metrics.overflowing, [], `${item.name} children stay inside dialog`);
      assert.ok(metrics.close && metrics.close.w >= 24 && metrics.close.h >= 24, `${item.name} close control is reachable ${JSON.stringify(metrics.close)}`);
      assert.ok(metrics.header, `${item.name} uses the shared dialog header`);
      }
      if (process.env.SANCHO_QA_SHOTS === "1") await writeFile(join(outDir, `${baseline ? "before-" : ""}${language}-${sizeName}-${item.name}.png`), (await window.webContents.capturePage()).toPNG());
      checks.push(baseline ? `${sizeName} ${item.name}: ${JSON.stringify(metrics)}` : `${sizeName} ${item.name}: fits ${metrics.rect.w}x${metrics.rect.h} in ${metrics.w}x${metrics.h}, shared header, close reachable`);
      await js("document.querySelector('dialog[open]').close()");
      await until(() => js("!document.querySelector('dialog[open]')"), `${item.name} closed`);
    }
  }
  const result = { language, checks, scope: "real Electron Main/Renderer/IPC; read-only fixtures for credentials, processes and backup history; zero model or network calls" };
  await writeFile(join(outDir, `${language}-results.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  clearTimeout(timer);
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  if (process.env.SANCHO_QA_HOLD !== "1") app.quit();
}

void main().catch(error => { console.error(error); app.exit(1); });
