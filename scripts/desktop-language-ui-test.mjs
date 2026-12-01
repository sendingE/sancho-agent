import "./desktop-test-guard.mjs";
// Run with Electron after pnpm build. Uses an isolated home and no live model calls.
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { ClipStore } from "../dist/context/clip-store.js";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { createInitialDesktopState } from "../dist/desktop/layout-state.js";
import { FileEventJournal } from "../dist/runtime/event-journal.js";
import { SessionController } from "../dist/runtime/session-controller.js";

async function until(check, description) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (await Promise.resolve().then(check).catch(() => false)) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function main() {
  const restoring = process.argv[2] === "--restore";
  const root = restoring ? process.argv[3] : await mkdtemp(join(tmpdir(), "sancho-language-ui-"));
  const appBundleIndex = process.argv.indexOf("--app");
  const appBundle = appBundleIndex > 0 ? process.argv[appBundleIndex + 1] : undefined;
  assert.ok(root);
  process.env.SANCHO_HOME = join(root, "home");
  app.setPath("userData", join(root, "electron"));
  const store = new DesktopLayoutStore();

  if (!restoring) {
    const path = join(root, "workspace");
    await mkdir(path);
    const cwd = await realpath(path);
    const sessionId = "language-fixture";
    await new SessionController({
      sessionId,
      cwd,
      journal: new FileEventJournal({ sessionId, directory: join(process.env.SANCHO_HOME, "sessions") }),
    }).initialize();
    const item = await new ClipStore(process.env.SANCHO_HOME).save({ kind: "text", text: "引用原文 · Shared reference" });
    const layout = createInitialDesktopState(cwd);
    const pane = layout.nativeWindows[0].windows[0].root;
    pane.sessionId = sessionId;
    pane.contextClipIds = [item.id];
    await store.save(layout);
  }

  const failures = [];
  dialog.showErrorBox = (title, detail) => failures.push({ title, detail });
  const externalLinks = [];
  shell.openExternal = async url => { externalLinks.push(url); };

  let admit;
  let signInRequests = 0;
  let planAccess = true;
  const acknowledged = [];
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => register(channel, channel === "sancho:request" ? async (event, method, params) => {
    if (method === "turn/start") return new Promise(resolve => { admit = resolve; });
    if (method === "models/list") return { models: [] };
    if (method === "providers/list") return { providers: [{ id: "chatgpt", label: "ChatGPT", configured: planAccess }] };
    if (method === "auth/login") { signInRequests++; return { started: true }; }
    if (method === "auth/acknowledge_plan_usage") { acknowledged.push(params.accountId); return { ok: true }; }
    const result = await handler(event, method, params);
    return method === "initialize" ? { ...result, auth: { loggedIn: true, email: "fixture@example.invalid" } } : result;
  } : handler);

  await import(appBundle ? pathToFileURL(resolve(appBundle, "dist/desktop/main.js")).href : "../dist/desktop/main.js");
  await until(() => BrowserWindow.getAllWindows().some(window => window.webContents.getURL().includes("index.html")), "workbench window");
  const workbench = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes("index.html"));
  const js = (code) => workbench.webContents.executeJavaScript(code);
  const lang = (window) => window.webContents.executeJavaScript("document.documentElement.lang");
  const choose = (language) => Menu.getApplicationMenu().getMenuItemById(`language-${language}`).click();
  const type = (text) => js(`(() => {
    const field = document.querySelector(".pane-prompt");
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  async function checkSignInNotice(language, startSignIn = false) {
    const before = signInRequests;
    await js("document.getElementById('auth-button').click()");
    await until(() => js("document.getElementById('chatgpt-privacy-notice').getClientRects().length > 0"), "visible sign-in notice");
    const notice = await js("document.getElementById('chatgpt-privacy-notice').textContent");
    assert.match(notice, language === "zh-CN"
      ? /安装的标识符.*加密保存.*会话上下文.*断开 Sancho/
      : /installation identifier.*stored encrypted.*conversation context.*disconnect Sancho/);
    assert.deepEqual(await js(`["account-login", "account-add", "connection-account"].map(id =>
      document.getElementById(id).getAttribute("aria-describedby"))`), Array(3).fill("chatgpt-privacy-notice"));
    assert.equal(signInRequests, before);
    if (startSignIn) {
      await until(() => js("!document.getElementById('account-login').disabled"), "enabled sign-in button");
      await js("document.getElementById('account-login').click()");
      await until(() => signInRequests === before + 1, "synthetic sign-in request after confirmation button");
      const signInResult = result => {
        planAccess = result.loggedIn;
        workbench.webContents.send("sancho:notification", {
          method: "auth/changed", params: { provider: "chatgpt", accountId: "fixture-account", ...result },
        });
      };
      signInResult({ loggedIn: false });
      await until(() => js("document.getElementById('connection-dialog').open"), "identity-only sign-in result");
      assert.equal(await js("document.getElementById('chatgpt-plan-welcome-dialog').open"), false);
      assert.equal(await js("document.querySelector('.chatgpt-plan-usage').classList.contains('hidden')"), true);

      await js("document.getElementById('account-login').click()");
      await until(() => signInRequests === before + 2, "first eligible sign-in request");
      await js("document.getElementById('login-dialog').close()");
      signInResult({ loggedIn: true, planUsageWelcomePending: true });
      await until(() => js("document.getElementById('chatgpt-plan-welcome-dialog').open"), "first plan usage welcome");
      assert.match(await js("document.getElementById('chatgpt-plan-welcome-heading').textContent"), /using your ChatGPT plan/);
      await js("document.getElementById('chatgpt-plan-welcome-usage').click()");
      await until(() => externalLinks.length === 1, "welcome usage link opened");
      await js("document.querySelector('[data-close=chatgpt-plan-welcome-dialog]').click()");
      await until(() => acknowledged.length === 1, "welcome dismissal saved");
      assert.deepEqual(acknowledged, ["fixture-account"]);

      await js("document.getElementById('auth-button').click()");
      await until(() => js("document.getElementById('connection-dialog').open"), "reopen model connections");
      await js("document.getElementById('account-login').click()");
      await until(() => signInRequests === before + 3, "returning sign-in request");
      signInResult({ loggedIn: true });
      await until(() => js("document.getElementById('connection-dialog').open"), "return to model connections without a second welcome");
      assert.equal(await js("document.getElementById('chatgpt-plan-welcome-dialog').open"), false);
      await js("document.getElementById('connection-dialog').close()");
      await until(() => js("document.querySelector('.chatgpt-plan-usage').getClientRects().length > 0"), "plan usage beside the composer");
      await js("document.querySelector('.chatgpt-plan-usage button').click()");
      await until(() => externalLinks.length === 2, "composer usage link opened");
      assert.deepEqual(externalLinks, Array(2).fill("https://chatgpt.com/settings/usage"));
    } else {
      await js("document.getElementById('connection-dialog').close()");
    }
  }

  const expected = restoring ? "zh-CN" : "en";
  const title = restoring ? "新会话" : "New session";
  await until(async () => await lang(workbench) === expected && await js(`document.querySelector('.pane-title')?.textContent === ${JSON.stringify(title)}`), "localized workbench and restored session");
  assert.equal(Menu.getApplicationMenu().getMenuItemById("language").label, restoring ? "语言" : "Language");
  assert.equal(await js("document.querySelector('#permissions-button').getAttribute('aria-label')"), restoring ? "权限" : "Permissions");
  assert.equal(await js("document.getElementById('connection-remove-key').textContent"), restoring ? "从本设备移除 API Key" : "Remove API Key from This Device");
  assert.match(await js("document.getElementById('connection-key-removal-note').textContent"), restoring ? /供应商控制台/ : /provider dashboard/);
  await checkSignInNotice(expected, !restoring);

  await js("window.sancho.desktopCommand('context_show')");
  await until(() => BrowserWindow.getAllWindows().some(window => window.webContents.getURL().includes("context-tray.html")), "Context Tray window");
  const tray = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes("context-tray.html"));
  const trayJS = (code) => tray.webContents.executeJavaScript(code);
  await until(async () => await lang(tray) === expected && await trayJS("document.querySelector('.context-clip') !== null"), "localized Context Tray");
  assert.equal(await trayJS("document.querySelector('h1').textContent"), restoring ? "暂存区" : "Context Tray");
  assert.match(await trayJS("document.querySelector('.context-clip').textContent"), /引用原文 · Shared reference/);

  if (restoring) {
    assert.equal(await store.readLanguage(), "zh-CN");
    assert.equal(await js("document.querySelector('.pane-prompt').value"), "更新后的 unsent draft");
    console.log("PASS persisted Chinese and the unsent draft after a fresh Electron launch");
    app.quit();
    return;
  }

  assert.equal(await store.readLanguage(), undefined);
  const runtimeId = () => js("window.sancho.request('initialize').then(value => value.server.runtimeId)");
  const previousRuntime = await runtimeId();

  // A directory at the destination makes the real atomic rename fail.
  const settingPath = join(process.env.SANCHO_HOME, "ui", "language.json");
  await mkdir(settingPath);
  choose("zh-CN");
  await until(() => failures.length === 1, "native save error");
  assert.equal(failures[0].title, "Could not change the interface language");
  assert.equal(await lang(workbench), "en");
  assert.equal(await lang(tray), "en");
  assert.equal(Menu.getApplicationMenu().getMenuItemById("language-en").checked, true);
  await rmdir(settingPath);

  await type("admitting old draft");
  await until(() => js("!document.querySelector('.send-button').disabled"), "enabled composer");
  await js("document.querySelector('.composer').requestSubmit()");
  await until(() => typeof admit === "function", "delayed admission");
  choose("zh-CN");
  await delay(100);
  assert.equal(await lang(workbench), "en");
  assert.equal(await store.readLanguage(), undefined);
  await type("更新后的 unsent draft");
  admit({ accepted: true });

  await until(async () => await lang(workbench) === "zh-CN" && await js("document.querySelector('.pane-prompt')?.value === '更新后的 unsent draft'"), "Chinese workbench and preserved newer draft");
  await until(async () => await lang(tray) === "zh-CN" && await trayJS("document.querySelector('.context-clip') !== null"), "Chinese Context Tray");
  assert.equal(await store.readLanguage(), "zh-CN");
  assert.equal(Menu.getApplicationMenu().getMenuItemById("language").label, "语言");
  assert.equal(await js("document.querySelector('#permissions-button').getAttribute('aria-label')"), "权限");
  assert.equal(await js("document.getElementById('connection-remove-key').textContent"), "从本设备移除 API Key");
  assert.match(await js("document.getElementById('connection-key-removal-note').textContent"), /供应商控制台/);
  assert.equal(await js("document.querySelector('.context-reference') !== null"), true);
  assert.equal(await trayJS("document.querySelector('h1').textContent"), "暂存区");
  assert.equal(await runtimeId(), previousRuntime);
  await checkSignInNotice("zh-CN");

  choose("en");
  await until(async () => await lang(workbench) === "en" && await lang(tray) === "en", "switch back to English");
  assert.equal(await store.readLanguage(), "en");
  choose("zh-CN");
  await until(async () => await lang(workbench) === "zh-CN" && await js("document.querySelector('.pane-prompt')?.value === '更新后的 unsent draft'"), "reselect Chinese");
  console.log(`PASS English default, Chinese switch in both windows, failed save, pending admission, unchanged runtime and reverse switch\nRESTORE_ROOT=${root}`);
  app.quit();
}

const deadline = setTimeout(() => { console.error("Desktop language test timed out"); app.exit(1); }, 45000);
deadline.unref();
void main().catch(error => { console.error(error); app.exit(1); });
