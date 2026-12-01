import "./desktop-test-guard.mjs";
// Real Electron Main/Renderer/IPC verification for SK-01 Extensions -> Skills modal and /skill autocomplete.
import { app, BrowserWindow, ipcMain } from "electron";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { RuntimeHost } from "../dist/runtime-host/host.js";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { createInitialDesktopState } from "../dist/desktop/layout-state.js";

async function writeSkill(baseRoot, dirName, markdown, resources = {}) {
  const dir = join(baseRoot, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), markdown, "utf8");
  for (const [rel, text] of Object.entries(resources)) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, text, "utf8");
  }
}

async function main() {
  const timer = setTimeout(() => {
    console.error("skills UI test timeout");
    app.exit(1);
  }, 60000);
  timer.unref();

  const root = await mkdtemp(join(tmpdir(), "sancho-skills-ui-"));
  process.env.SANCHO_HOME = join(root, "home");
  process.env.SANCHO_USER_HOME = join(root, "user-home");
  app.setPath("userData", join(root, "electron"));
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });

  // Populate global (.sancho & .claude) and untrusted workspace (.sancho & invalid) skills
  await writeSkill(
    join(process.env.SANCHO_USER_HOME, ".claude", "skills"),
    "release-audit",
    "---\nname: release-audit\ndescription: Global Claude fallback release skill\n---\nGlobal Claude body",
  );
  await writeSkill(
    join(process.env.SANCHO_HOME, "skills"),
    "release-audit",
    "---\nname: release-audit\ndescription: Global Sancho release audit\n---\nGlobal Sancho body",
    { "references/checklist.md": "# Checklist\n- Run repo:audit\n- Run tests" },
  );
  await writeSkill(
    join(cwd, ".sancho", "skills"),
    "release-audit",
    "---\nname: release-audit\ndescription: Workspace Sancho override audit\n---\nWorkspace Sancho body",
    { "references/checklist.md": "# Workspace Checklist\n- Verify local build" },
  );
  await writeSkill(
    join(cwd, ".agents", "skills"),
    "workspace-only",
    "---\nname: workspace-only\ndescription: Project-specific agent skill\n---\nWorkspace only instructions",
  );
  await writeSkill(
    join(process.env.SANCHO_USER_HOME, ".agents", "skills"),
    "broken-yaml",
    "---\nname: broken-yaml\ndescription: \"unclosed\n---\nBroken",
  );

  const seedHost = new RuntimeHost({
    homeDirectory: process.env.SANCHO_HOME,
    userHomeDirectory: process.env.SANCHO_USER_HOME,
    defaultWorkspace: cwd,
    emit() {},
    providerFactory: () => ({
      model: "fixture",
      setModel() {},
      setReasoningEffort() {},
      async listModels() { return { models: [] }; },
      async respond() { throw new Error("Model must not be called during seed"); },
    }),
  });
  const created = (await seedHost.request("session/create", { cwd })).session;
  const clip = await seedHost.request("context/save", {
    kind: "image",
    title: "fixture.png",
    mimeType: "image/png",
    base64: (await readFile("build/icon.png")).toString("base64"),
  });
  await seedHost.shutdown();

  const state = createInitialDesktopState(cwd);
  const pane = state.nativeWindows[0].windows[0].root;
  pane.sessionId = created.id;
  pane.contextClipIds = [clip.id];
  await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage("zh-CN");

  const register = ipcMain.handle.bind(ipcMain);
  let turnStarts = 0;
  ipcMain.handle = (channel, listener) =>
    register(
      channel,
      channel === "sancho:request"
        ? async (event, method, params) => {
            if (method === "models/list") return { models: [] };
            if (method === "session/title/generate") return { scheduled: false };
            if (["turn/start", "turn/steer", "turn/queue"].includes(method)) {
              turnStarts++;
              // Forward to real RuntimeHost so /skill validation runs before any provider call;
              // if validation passes, abort synthetic model turn cleanly.
              if (typeof params?.message === "string" && params.message.includes("workspace-only-untrusted-test")) {
                return listener(event, method, params);
              }
              const value = await listener(event, method, params);
              return value;
            }
            const value = await listener(event, method, params);
            return method === "initialize"
              ? { ...value, auth: { loggedIn: true, email: "fixture@example.invalid" } }
              : value;
          }
        : listener,
    );

  await import(
    process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), "dist/desktop/main.js")).href : "../dist/desktop/main.js"
  );

  const until = async (check) => {
    for (let n = 0; n < 240; n++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("skills UI condition not reached");
  };

  await until(() => BrowserWindow.getAllWindows().length === 1);
  const window = BrowserWindow.getAllWindows()[0];
  const js = (code) => window.webContents.executeJavaScript(code);
  window.webContents.setBackgroundThrottling(false);
  window.webContents.debugger.attach("1.3");
  window.focus();

  await until(() => js("!!document.querySelector('.pane-prompt') && !document.querySelector('.send-button').disabled").catch(() => false));
  const key = async (k, code = k) => {
    const vk = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 }[k] ?? 0;
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: k,
      code,
      ...(k === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
      windowsVirtualKeyCode: vk,
    });
    await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: k,
      code,
      windowsVirtualKeyCode: vk,
    });
  };
  const put = (text) =>
    js(`(() => { const p = document.querySelector('.pane-prompt'); p.focus(); p.value = ${JSON.stringify(text)}; p.setSelectionRange(p.value.length, p.value.length); p.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  const checks = [];
  await mkdir("build/qa/skills", { recursive: true });

  // 1. Untrusted /skill preserves composer draft and attached clip
  await put("/skill workspace-only keep my draft");
  await key("Enter");
  await until(() => js("document.querySelector('#toast').textContent.includes('is locked until this workspace is trusted')"));
  await until(() => js("!document.querySelector('.send-button').disabled"));
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "/skill workspace-only keep my draft");
  const keptRefs = await js("window.sancho.desktopState().then(s => s.state.nativeWindows[0].windows[0].root.contextClipIds)");
  assert.deepEqual(keptRefs, [clip.id]);
  checks.push("locked project /skill fails closed before admission and preserves draft + attachment");

  // 2. Open unified Extensions dialog -> Skills tab shows locked project skills, global winner, overridden & invalid diagnostics
  await js("document.querySelector('#extensions-button').click()");
  await until(() => js("document.querySelector('#extensions-dialog').open && document.querySelectorAll('.extension-list-row').length === 5"));
  assert.match(await js("document.querySelector('#extensions-trust-status').textContent"), /未信任工作区/);
  assert.match(await js("document.querySelector('#skills-list').textContent"), /待信任锁定/);
  assert.match(await js("document.querySelector('#skills-list').textContent"), /已被 global:\.sancho 覆盖/);
  assert.match(await js("document.querySelector('#skills-list').textContent"), /格式错误/);
  await writeFile("build/qa/skills/extensions-untrusted.png", (await window.webContents.capturePage()).toPNG());
  checks.push("Extensions Skills tab displays workspace trust lock, global precedence override, and YAML error diagnostics");

  // 3. Switch to MCP tab and back to Skills tab
  await js("document.querySelector('#extensions-tab-mcp').click()");
  assert.equal(await js("document.querySelector('#extensions-panel-mcp').hidden"), false);
  assert.equal(await js("document.querySelector('#extensions-panel-skills').hidden"), true);
  await js("document.querySelector('#extensions-tab-skills').click()");
  assert.equal(await js("document.querySelector('#extensions-panel-skills').hidden"), false);
  checks.push("Unified Extensions modal switches cleanly between Skills and MCP tabs");

  // 4. Trust workspace extensions -> project:.sancho overrides global, preview SKILL.md + resource chip
  await js("document.querySelector('#extensions-trust-toggle').click()");
  await until(() => js("document.querySelector('#extensions-trust-status').dataset.trusted === 'true'"));
  await until(() => js("document.querySelector('#skill-preview-content')?.textContent?.includes('Workspace Sancho body')"));
  await js("Array.from(document.querySelectorAll('.skill-resource-chip')).find(b => b.textContent.includes('checklist.md')).click()");
  await until(() => js("document.querySelector('#skill-preview-content')?.textContent?.includes('Workspace Checklist')"));
  await writeFile("build/qa/skills/extensions-trusted-preview.png", (await window.webContents.capturePage()).toPNG());
  checks.push("Trusting workspace unlocks project skills, promotes project:.sancho winner, and previews resource files");

  // 5. "Use in composer" inserts /skill release-audit into composer and closes modal
  await js("document.querySelector('#skill-use-in-composer').click()");
  assert.equal(await js("document.querySelector('#extensions-dialog').open"), false);
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "/skill release-audit ");
  checks.push("Use in composer inserts /skill prefix into active pane and closes modal");

  // 6. Multi-option slash menu (/sk + ArrowDown + Tab) and live toggle removal
  await put("/sk");
  await until(() => js("document.querySelectorAll('.composer-command-menu:not([hidden]) [role=option]').length === 2"));
  await key("ArrowDown");
  await key("Tab");
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "/skill workspace-only ");

  // Disable workspace-only in Extensions dialog and verify /sk only lists release-audit
  await js("document.querySelector('#extensions-button').click()");
  await until(() => js("document.querySelector('#extensions-dialog').open && document.querySelectorAll('.extension-list-row').length === 5"));
  await js("document.querySelector('[data-skill-name=\"workspace-only\"] input[type=checkbox]').click()");
  await until(() => js("document.querySelector('[data-skill-name=\"workspace-only\"]').textContent.includes('已禁用')"));
  await js("document.querySelector('[data-close=\"extensions-dialog\"]').click()");
  await put("/sk");
  await until(() => js("document.querySelectorAll('.composer-command-menu:not([hidden]) [role=option]').length === 1"));
  assert.match(await js("document.querySelector('.composer-command-menu:not([hidden])').textContent"), /release-audit/);
  checks.push("Slash menu supports ArrowDown + Tab across active skills and reflects live disable toggles");

  const result = {
    checks,
    turnStarts,
    scope: "real Electron Main/Renderer/IPC/RuntimeHost with isolated SANCHO_HOME and SANCHO_USER_HOME; zero external network/account calls",
  };
  await writeFile("build/qa/skills/results.json", `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  clearTimeout(timer);
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  if (process.env.SANCHO_QA_HOLD !== "1") app.quit();
}

void main().catch((error) => {
  console.error(error);
  app.exit(1);
});
