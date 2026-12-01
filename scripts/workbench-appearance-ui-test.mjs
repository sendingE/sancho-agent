import "./desktop-test-guard.mjs";
// Product windows and IPC with synthetic history, no native clipboard or accounts.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { app, BrowserWindow, ipcMain, nativeTheme, shell } from "electron";

const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-appearance-ui-")));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const home = join(root, "sancho");
const cwd = join(root, "search-demo");
const output = resolve("build/qa/workbench-appearance");
const leftDraft = "Add a regression test that covers the empty search state.";
const rightDraft = "Compare the viewport behavior during resizing.";
const themes = ["light", "dark", "nord", "tokyo-night", "mocha", "gruvbox", "system"];
process.env.SANCHO_HOME = home;
app.setPath("userData", join(root, "electron"));
app.disableHardwareAcceleration();

const deadline = setTimeout(() => {
  console.error("Workbench appearance acceptance timed out.");
  app.exit(1);
}, 75_000);
deadline.unref();
app.once("quit", () => clearTimeout(deadline));

async function waitFor(description, predicate) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

const js = (window, code) => window.webContents.executeJavaScript(code);
const pageReady = (window, selector) => js(window, `Boolean(document.querySelector(${JSON.stringify(selector)}))`).catch(() => false);
const themeOf = window => js(window, "document.documentElement.dataset.theme").catch(() => undefined);
const findWindow = page => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes(`/renderer/${page}`));

async function click(window, selector) {
  await waitFor(selector, () => pageReady(window, selector));
  await js(window, `document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function paint(window) {
  await js(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
}

async function capture(window, name) {
  await paint(window);
  const image = await window.webContents.capturePage();
  assert.equal(image.isEmpty(), false, `Capture ${name} has pixels`);
  await writeFile(join(output, `${name}.png`), image.toPNG());
}

async function seedScene() {
  const { RuntimeHost } = await import("../dist/runtime-host/host.js");
  const { SettingsStore } = await import("../dist/config/settings-store.js");
  const { DesktopLayoutStore } = await import("../dist/desktop/layout-store.js");
  const { createInitialDesktopState, createPane } = await import("../dist/desktop/layout-state.js");
  const completed = new Set();
  const settings = new SettingsStore(home);
  const host = new RuntimeHost({
    homeDirectory: home,
    defaultWorkspace: cwd,
    settingsStore: settings,
    emit(method, params) { if (method === "turn/completed") completed.add(params.sessionId); },
    providerFactory: options => ({
      model: options.model ?? "fixture-model",
      setModel(value) { this.model = value; },
      setReasoningEffort() {},
      async listModels() { return { models: [] }; },
      async respond(request) {
        const text = JSON.stringify(request).includes("reproduce the failing test")
          ? "The component renders an empty container when no rows match. The regression test can assert the fallback text.\n\n```text\nExpected: No results found\nReceived: empty container\n```"
          : "The search page now shows **No results found** when a query has no matches. Existing search results still render in the same list.";
        return { text, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] };
      },
    }),
  });
  const layout = new DesktopLayoutStore(home);
  try {
    const left = (await host.request("session/create", { cwd })).session.id;
    const right = (await host.request("session/create", { cwd })).session.id;
    const leftTitle = "Improve empty search results while keeping the existing results layout stable";
    const rightTitle = "Investigate the failing empty-query regression under a narrow split pane";
    await host.request("session/rename", { sessionId: left, title: leftTitle });
    await host.request("session/rename", { sessionId: right, title: rightTitle });
    const model = `sample-provider/${"long-model-route-".repeat(7)}v1`;
    await settings.setSessionModel(left, model, "high", "chatgpt");
    await host.request("turn/start", { sessionId: left, message: "Make the empty search state clearer." });
    await host.request("turn/start", { sessionId: right, message: "Please reproduce the failing test." });
    await waitFor("the two synthetic turns to finish", () => completed.has(left) && completed.has(right));

    const rightSession = await host.request("session/open", { sessionId: right });
    const source = { sessionId: right, messageId: rightSession.transcript.find(item => item.kind === "assistant").id, workspace: cwd };
    const clip = await host.request("context/save", { kind: "text", title: "Failing empty-state test", text: "Expected: No results found\nReceived: empty container", source });
    const bytes = await readFile("build/icon.png");
    await host.request("context/save", { kind: "image", title: "Fixture reference image.png", mimeType: "image/png", base64: bytes.toString("base64") });

    const state = createInitialDesktopState(cwd);
    const tab = state.nativeWindows[0].windows[0];
    const leftPane = tab.root;
    const rightPane = createPane(cwd, right);
    leftPane.sessionId = left;
    leftPane.draft = leftDraft;
    leftPane.contextClipIds = [clip.id];
    rightPane.draft = rightDraft;
    tab.name = "Search improvement";
    tab.root = { type: "split", id: "appearance-split", direction: "columns", ratio: 0.5, first: leftPane, second: rightPane };
    state.contextTray = { open: true };
    await layout.save(state);
    await layout.saveLanguage("en");
    return model;
  } finally {
    await host.shutdown();
  }
}

function guardProviderRequests() {
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, channel === "sancho:request" ? (event, method, params) => {
    if (method === "models/list") return { models: [] };
    if (["turn/start", "turn/steer", "turn/queue", "connection/check", "auth/login"].includes(method)) {
      throw new Error("Model and sign-in requests are disabled in appearance acceptance.");
    }
    return listener(event, method, params);
  } : listener);
  shell.openExternal = async () => { throw new Error("Opening external URLs is disabled in appearance acceptance."); };
}

async function assertCompactPanes(window, model, sidebarExpanded) {
  const result = await js(window, `(() => {
    const panes = [...document.querySelectorAll('.agent-pane')];
    const fits = (control, boundary) => {
      const rect = control?.getBoundingClientRect();
      return !!rect && rect.width > 0 && rect.height > 0 && rect.left >= boundary.left - 1 && rect.right <= boundary.right + 1
        && rect.top >= boundary.top - 1 && rect.bottom <= boundary.bottom + 1;
    };
    const row = panes.map(pane => {
      const frame = pane.getBoundingClientRect();
      const send = pane.querySelector('.send-button');
      const route = pane.querySelector('.composer-model');
      const title = pane.querySelector('.pane-title');
      const header = pane.querySelector('.pane-header').getBoundingClientRect();
      const controls = [...pane.querySelectorAll('.pane-controls button')];
      const attachment = pane.querySelector('.context-import-image');
      const labelRange = document.createRange();
      labelRange.selectNodeContents(attachment);
      const labelLines = new Set([...labelRange.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top)));
      return {
        send: fits(send, frame) && !send.disabled,
        route: fits(route, frame) && route.getBoundingClientRect().right <= send.getBoundingClientRect().left + 1,
        controls: controls.length === 5 && controls.every(control => fits(control, frame) && fits(control, header)),
        attachment: fits(attachment, frame) && labelLines.size === 1,
        routeLabel: route.getAttribute('aria-label'),
        title: title.textContent,
        draft: pane.querySelector('.pane-prompt').value,
      };
    });
    return {
      row,
      sidebar: document.querySelector('#sidebar-toggle').getAttribute('aria-expanded'),
      appearance: fits(document.querySelector('#appearance-button'), { left: 0, top: 0, right: innerWidth, bottom: innerHeight }),
      pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
    };
  })()`);
  assert.equal(result.pageFits, true, "No page overflow at the minimum main-window dimensions");
  assert.equal(result.sidebar, String(sidebarExpanded));
  assert.equal(result.appearance, true, "Appearance remains visible in the compact window");
  assert.equal(result.row.length, 2);
  assert.ok(result.row.every(pane => pane.route && pane.send), "Each split retains its model and Send controls at minimum dimensions");
  assert.ok(result.row.every(pane => pane.controls), "Every split retains all five pane controls within its header");
  assert.ok(result.row.every(pane => pane.attachment), "Each split's attachment button fits and its label stays on one line");
  assert.ok(result.row.some(pane => pane.routeLabel.includes(model)), "The long model route retains its accessible label");
  assert.ok(result.row.every(pane => pane.title.length > 50), "Both sample titles retain their full text in the DOM");
  assert.deepEqual(new Set(result.row.map(pane => pane.draft)), new Set([leftDraft, rightDraft]));
}

async function assertCompactTray(window) {
  const tray = await js(window, `(() => {
    const selectors = ['#context-pin', '#context-paste', '#import-images', '#context-search', '#context-filter'];
    return { actual: [innerWidth, innerHeight], pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
      actionsFit: selectors.every(selector => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1;
      }), cards: document.querySelectorAll('.context-clip').length };
  })()`);
  assert.equal(tray.pageFits, true);
  assert.equal(tray.actionsFit, true, `Tray actions fit the ${tray.actual.join("×")} content area`);
  assert.equal(tray.cards, 2);
}

async function main() {
  await mkdir(cwd);
  await mkdir(output, { recursive: true });
  app.setPath("documents", cwd);
  const model = await seedScene();
  guardProviderRequests();
  await import("../dist/desktop/main.js");
  const workspace = await waitFor("the workbench window", () => findWindow("index.html"));
  const tray = await waitFor("the Context Tray window", () => findWindow("context-tray.html"));
  const trayId = tray.id;
  for (const window of [workspace, tray]) window.webContents.setBackgroundThrottling(false);
  await waitFor("both panes to sync", () => js(workspace, "document.querySelectorAll('.agent-pane[data-sync-status=synced]').length === 2").catch(() => false));
  await waitFor("the sample inputs", () => js(workspace, "document.querySelectorAll('.message.assistant').length === 2").catch(() => false));
  await waitFor("the sample Context Tray cards", () => js(tray, "document.querySelectorAll('.context-clip').length === 2").catch(() => false));

  const appearance = () => js(workspace, "window.sancho.desktopCommand('appearance_get')");
  const color = (window, selector) => js(window, `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundColor`);
  const viewTheme = async expected => await themeOf(workspace) === expected && await themeOf(tray) === expected;
  const preferencePath = join(home, "ui", "appearance.json");
  const readPreference = async () => JSON.parse(await readFile(preferencePath, "utf8")).preference;
  assert.equal((await appearance()).preference, "system", "A new profile starts with System appearance");
  const palettes = {};
  workspace.setSize(1280, 800);

  for (const preference of themes) {
    if (!(await pageReady(workspace, "#appearance-dialog[open]"))) await click(workspace, "#appearance-button");
    const option = `#appearance-dialog[open] [data-appearance-option="${preference}"]`;
    await click(workspace, option);
    const selected = await waitFor(`${preference} selection`, async () => {
      const state = await appearance();
      return state.preference === preference && state;
    });
    await waitFor(`${preference} in both windows`, () => viewTheme(selected.effective));
    assert.equal(await readPreference(), preference, "Appearance saved before being acknowledged");
    if (preference === "system") {
      assert.equal(selected.dark, nativeTheme.shouldUseDarkColors);
      assert.equal(selected.effective, selected.dark ? "dark" : "light");
    } else {
      assert.equal(selected.effective, preference);
    }
    if (!(await pageReady(workspace, "#appearance-dialog[open]"))) await click(workspace, "#appearance-button");
    await waitFor(`${preference} choice to be indicated`, () => pageReady(workspace, `${option}[aria-pressed="true"]`));
    if (preference === "dark") await capture(workspace, "appearance-options");
    await js(workspace, "document.querySelector('#appearance-dialog').close()");
    palettes[preference] = { pane: await color(workspace, ".agent-pane"), tray: await color(tray, "body") };
    if (preference !== "system") await capture(workspace, `${preference}-wide`);
  }
  assert.notEqual(palettes.light.pane, palettes.dark.pane, "Dark and light change the workbench paint");
  assert.notEqual(palettes.light.tray, palettes.dark.tray, "Dark and light change the Context Tray paint");
  assert.ok(new Set(themes.filter(theme => theme !== "system").map(theme => palettes[theme].pane)).size >= 5,
    "Named palettes produce distinct pane surfaces");

  const selectMocha = '#appearance-dialog[open] [data-appearance-option="mocha"]';
  await click(workspace, "#appearance-button");
  await click(workspace, selectMocha);
  await waitFor("Mocha again in both windows", () => viewTheme("mocha"));
  if (await pageReady(workspace, "#appearance-dialog[open]")) await js(workspace, "document.querySelector('#appearance-dialog').close()");

  workspace.setSize(920, 640);
  tray.setSize(300, 350);
  await paint(workspace);
  await paint(tray);
  assert.deepEqual(workspace.getSize(), [920, 640]);
  assert.deepEqual(tray.getSize(), [300, 350]);
  const sidebarExpanded = await js(workspace, "document.querySelector('#sidebar-toggle').getAttribute('aria-expanded') === 'true'");
  await assertCompactPanes(workspace, model, sidebarExpanded);
  await assertCompactTray(tray);
  await capture(workspace, "mocha-compact");
  await capture(tray, "mocha-tray-minimum");

  await click(workspace, "#sidebar-toggle");
  await waitFor("the sidebar toggle to settle", () => js(workspace, `document.querySelector('#sidebar-toggle').getAttribute('aria-expanded') === '${!sidebarExpanded}'`));
  await paint(workspace);
  await assertCompactPanes(workspace, model, !sidebarExpanded);
  await capture(workspace, sidebarExpanded ? "mocha-compact-sidebar-hidden" : "mocha-compact-sidebar-expanded");

  tray.close();
  await waitFor("the tray to hide", () => !tray.isVisible());
  await click(workspace, "#appearance-button");
  await click(workspace, '#appearance-dialog[open] [data-appearance-option="nord"]');
  await waitFor("Nord in the main window while the tray is hidden", async () => await themeOf(workspace) === "nord");
  assert.equal(tray.isVisible(), false);
  if (await pageReady(workspace, "#appearance-dialog[open]")) await js(workspace, "document.querySelector('#appearance-dialog').close()");
  await click(workspace, "#context-button");
  await waitFor("the existing reopened tray renderer to use Nord", async () => tray.isVisible() && await themeOf(tray) === "nord");
  assert.equal(findWindow("context-tray.html").id, trayId);
  assert.equal(await color(tray, "body"), palettes.nord.tray);
  await assertCompactTray(tray);
  await capture(tray, "nord-tray-reopened");
  assert.equal(await readPreference(), "nord");
  tray.destroy();
  await waitFor("the old tray renderer to close", () => !findWindow("context-tray.html"));
  await click(workspace, "#context-button");
  const reopened = await waitFor("a fresh tray renderer", () => findWindow("context-tray.html"));
  reopened.webContents.setBackgroundThrottling(false);
  await waitFor("the fresh tray to paint Nord and its saved cards", async () => await themeOf(reopened) === "nord"
    && await js(reopened, "document.querySelectorAll('.context-clip').length === 2").catch(() => false));
  assert.notEqual(reopened.id, trayId);
  assert.equal(await color(reopened, "body"), palettes.nord.tray);
  await writeFile(join(output, "results.json"), JSON.stringify({
    passed: ["all appearance choices", "both renderer surfaces update", "System follows native theme", "durable preference", "minimum split, header controls, and attachment", "minimum tray", "sidebar toggle preserves drafts", "theme changed while tray hidden survives reopening and a fresh tray renderer"],
    palettes,
    scope: "Actual product windows, renderer, IPC and file storage with synthetic content and a local fixture provider.",
  }, null, 2) + "\n");
  console.log("Workbench appearance acceptance passed for main window and Context Tray.");
  app.quit();
}

void main().catch(error => { console.error(error); app.exit(1); });
