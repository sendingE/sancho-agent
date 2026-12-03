import "./desktop-test-guard.mjs";
// Full desktop flow with a local protocol fixture and disposable files.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";

const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-external-ui-")));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const home = join(root, "sancho");
const cwd = join(root, "workspace");
const fixtureDirectory = join(root, "fake-bin");
const executable = join(fixtureDirectory, "fixture-codex");
const testPrompt = "Show that this prompt went to the external Codex fixture.";
const reply = "Response from the external Codex fixture.";
process.env.SANCHO_HOME = home;
app.setPath("userData", join(root, "electron"));
app.disableHardwareAcceleration();

const deadline = setTimeout(() => {
  console.error("External-agent desktop acceptance timed out.");
  app.exit(1);
}, 60_000);
deadline.unref();
app.once("quit", () => clearTimeout(deadline));

async function waitFor(description, predicate, diagnostics) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const details = diagnostics ? await diagnostics().catch(error => String(error)) : undefined;
  throw new Error(`Timed out waiting for ${description}.${details ? ` ${JSON.stringify(details)}` : ""}`);
}

async function main() {
  await mkdir(cwd);
  await mkdir(fixtureDirectory);
  await copyFile(new URL("./fixtures/workbench-external-codex.cjs", import.meta.url), executable);
  await chmod(executable, 0o700);
  app.setPath("documents", cwd);
  const { DesktopLayoutStore } = await import("../dist/desktop/layout-store.js");
  const { createInitialDesktopState } = await import("../dist/desktop/layout-state.js");
  const layout = new DesktopLayoutStore(home);
  await layout.save(createInitialDesktopState(cwd));
  await layout.saveLanguage("en");

  await import("../dist/desktop/main.js");
  const window = await waitFor("the workbench window", () =>
    BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes("/renderer/index.html")));
  const js = code => window.webContents.executeJavaScript(code);
  const diagnostics = () => js(`({
    dialogs: [...document.querySelectorAll('dialog[open]')].map(dialog => dialog.id || dialog.querySelector('strong')?.textContent),
    toast: document.querySelector('#toast:not(.hidden)')?.textContent,
    pane: document.querySelector('.pane-title')?.textContent,
    sync: document.querySelector('.agent-pane')?.dataset.syncStatus,
  })`);
  const exists = selector => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`).catch(() => false);
  const click = async (selector, description) => {
    await waitFor(description, () => exists(selector), diagnostics);
    await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
  };

  await waitFor("the initial pane to finish opening", () => exists('.agent-pane[data-sync-status="synced"]'), diagnostics);
  const auth = await js("window.sancho.request('auth/status')");
  assert.equal(auth.loggedIn, false, "The native provider must be signed out for this regression");
  await js(`(() => {
    const dialog = document.querySelector('#connection-dialog');
    window.fixtureSawNativeSignIn = dialog.open;
    new MutationObserver(records => {
      if (dialog.open || records.some(record => record.oldValue !== null)) window.fixtureSawNativeSignIn = true;
    }).observe(dialog, { attributes: true, attributeOldValue: true, attributeFilter: ['open'] });
  })()`);

  await click("#new-task", "New session");
  await click('#new-session-dialog[open] [data-id="external"]', "External agent…");
  await click('dialog[open] [data-id="codex"]', "Codex");
  await click('dialog[open] [data-id="current"]', "Current workspace");
  await waitFor("the executable-path prompt", () => exists('dialog.command-dialog[open] input[aria-label^="Executable path"]'), diagnostics);
  await js(`(() => {
    const input = document.querySelector('dialog.command-dialog[open] input');
    input.value = ${JSON.stringify(executable)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.form.requestSubmit();
  })()`);

  await waitFor("the synchronized external Codex pane", () => js(
    `document.querySelector('.agent-pane[data-sync-status="synced"] .pane-title')?.textContent.includes('Codex')`), diagnostics);
  const localId = await js(`window.sancho.desktopState().then(({ state, nativeWindowId }) => {
    const native = state.nativeWindows.find(item => item.id === nativeWindowId);
    return native.windows.find(tab => tab.id === native.activeWindowId).root.sessionId;
  })`);
  assert.match(localId, /^workbench-/);
  await js(`(() => {
    const input = document.querySelector('.agent-pane[data-sync-status="synced"] .pane-prompt');
    input.value = ${JSON.stringify(testPrompt)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await click(".agent-pane .send-button:not(:disabled)", "an enabled Send button without native sign-in");
  await waitFor("the external response in the pane", () => js(`
    [...document.querySelectorAll('.agent-pane .message.assistant')].some(item => item.textContent.includes(${JSON.stringify(reply)}))`), diagnostics);

  const saved = await waitFor("the completed turn in the local transcript", async () => {
    const record = JSON.parse(await readFile(join(home, "workbench", "sessions", `${localId}.json`), "utf8"));
    return record.phase === "completed" && record;
  }, diagnostics);
  assert.equal(saved.remoteSessionId, "fixture-workbench-thread");
  assert.equal(saved.cwd, cwd);
  assert.equal(saved.executable, executable);
  assert.ok(saved.transcript.some(item => item.kind === "user" && item.text === testPrompt));
  assert.ok(saved.transcript.some(item => item.kind === "assistant" && item.text === reply));
  assert.equal(await js("window.fixtureSawNativeSignIn"), false);

  const calls = (await readFile(join(fixtureDirectory, "wire.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.map(call => call.method), ["initialize", "initialized", "thread/start", "turn/start"]);
  assert.equal(calls.find(call => call.method === "thread/start").params.cwd, cwd);
  assert.equal(calls.find(call => call.method === "turn/start").cwd, cwd);
  assert.equal(calls.find(call => call.method === "turn/start").params.input[0].text, testPrompt);
  console.log("External Codex desktop flow passed: New session, agent/workspace/path selection, send, rendered reply, persisted transcript, no native sign-in.");
  app.quit();
}

void main().catch(error => { console.error(error); app.exit(1); });
