import "./desktop-test-guard.mjs";
// Run with Electron. Uses an isolated home, scripted history, and no model requests.
import { app, BrowserWindow, clipboard, ipcMain, shell } from "electron";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DesktopLayoutStore } from "../dist/desktop/layout-store.js";
import { createInitialDesktopState } from "../dist/desktop/layout-state.js";
import { RuntimeHost } from "../dist/runtime-host/host.js";
import { ToolOutputStore } from "../dist/storage/tool-output.js";
import { WorkspaceBackupStore } from "../dist/backup/store.js";

async function main() {
const externalUrls = [];
shell.openExternal = async (url) => { externalUrls.push(url); }; // Do not open the user's settings during QA.
const deadline = setTimeout(() => { process.stderr.write("UI test exceeded 60 seconds\n"); app.exit(1); }, 60000);
deadline.unref();
const root = await mkdtemp(join(tmpdir(), "sancho-desktop-qa-"));
process.env.SANCHO_HOME = join(root, "home");
app.setPath("userData", root);
const workspace = join(root, "workspace");
await mkdir(workspace);
let finished = false;
const history = Array.from({ length: 80 }, (_, i) => `Line ${i + 1}: durable session history for mouse and scroll verification.`).join("\n");
const host = new RuntimeHost({
  homeDirectory: process.env.SANCHO_HOME,
  defaultWorkspace: workspace,
  emit: (method) => { if (method === "session/updated") finished = true; },
  providerFactory: () => ({
    model: "test-model", reasoningEffort: undefined,
    setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] }; },
    async respond(_request, onDelta) {
      onDelta?.(history);
      return { text: history, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: history }] }] };
    },
  }),
});
const opened = await host.request("session/create", { cwd: workspace });
// Enough persisted empty sessions to exercise the actual sidebar overflow.
for (let i = 0; i < 26; i++) await host.request("session/create", { cwd: workspace });
await host.request("turn/start", { sessionId: opened.session.id, message: "Review the multiplexer interaction" });
await until(() => finished);
await host.shutdown();
const initial = createInitialDesktopState(workspace);
initial.nativeWindows[0].windows[0].root.sessionId = opened.session.id;
await new DesktopLayoutStore().save(initial);
await new DesktopLayoutStore().saveLanguage("zh-CN");
// Synthetic messages share the real host's delivery stream for this session.
// Reserve sequence/snapshot slots for them and move real messages and reads by
// the same offset so a subsequent permission RPC or renderer reload still syncs.
let runtimePoint;
let addedEvents = 0;
let addedSnapshots = 0;
const fixtureSession = opened.session.id;
const sessionIdOf = (params) => params?.sessionId ?? params?.session?.id;
const withFixtureOffsets = (point) => ({
  ...point, sequence: point.sequence + addedEvents, snapshot: point.snapshot + addedSnapshots,
});
const openPoints = new Map();
const includeSyntheticSlots = (params, method) => {
  if (sessionIdOf(params) !== fixtureSession || !params.sync) return params;
  const point = params.sync;
  if (!runtimePoint || point.sequence > runtimePoint.sequence ||
      (point.sequence === runtimePoint.sequence && point.snapshot > runtimePoint.snapshot)) runtimePoint = point;
  const key = `${point.runtimeId}:${point.sequence}:${point.snapshot}`;
  if (method === "session/open") {
    // Both copies describe the same capture even if a synthetic message arrived
    // after the mirror and before the RPC response.
    const sync = openPoints.get(key) ?? withFixtureOffsets(point);
    openPoints.delete(key);
    return { ...params, sync };
  }
  const sync = withFixtureOffsets(point);
  if (method === "session/opened") openPoints.set(key, sync);
  return { ...params, sync };
};
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => handle(channel, channel === "sancho:request" ? async (event, method, params) => {
  const result = await listener(event, method, params);
  return method === "session/open" ? includeSyntheticSlots(result, method) : result;
} : listener);
const realSend = new WeakMap();
app.on("web-contents-created", (_event, contents) => {
  const send = contents.send.bind(contents);
  realSend.set(contents, send);
  contents.send = (channel, ...args) => {
    if (channel === "sancho:notification") {
      const [message] = args;
      return send(channel, { ...message, params: includeSyntheticSlots(message.params, message.method) });
    }
    return send(channel, ...args);
  };
});
function notify(target, { method, params }) {
  let message = { method, params };
  if (sessionIdOf(params) === fixtureSession) {
    assert.ok(runtimePoint, "read the real host sync point before adding synthetic events");
    if (method === "session/updated") addedSnapshots++;
    else addedEvents++;
    message = { method, params: { ...params, sync: withFixtureOffsets(runtimePoint) } };
  }
  realSend.get(target.webContents)("sancho:notification", message);
}
await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), "dist/desktop/main.js")).href : "../dist/desktop/main.js");
const failures = [];
let testKeychainService;
const cleanupTestKey = async () => {
  if (testKeychainService) await promisify(execFile)("/usr/bin/security", ["delete-generic-password", "-s", testKeychainService, "-a", "vault-v1"]).catch(() => {});
};
app.on("web-contents-created", (_event, contents) => {
  contents.on("console-message", (_event, level, message) => { if (level >= 3) failures.push(message); });
});

try {
  await until(() => BrowserWindow.getAllWindows().length === 1);
  const window = BrowserWindow.getAllWindows()[0];
  const js = (code) => window.webContents.executeJavaScript(code);
  await until(async () => await js("document.querySelector('.message.assistant') !== null").catch(() => false));
  await until(async () => await js("document.querySelectorAll('.session-button').length >= 27"));
  const restored = await js(`window.sancho.request('session/open', {sessionId:${JSON.stringify(opened.session.id)}})`);
  const fakeIpTool = { id: "fake-ip-fixture", kind: "tool", callId: "fake-ip-call", name: "run_command", arguments: { network: "outbound" }, ok: false,
    text: "CONNECT failed\n网络拒绝详情：\nhttps://example.com:443: fake_ip_requires_trusted_proxy_dns" };
  const untrustedTool = { ...fakeIpTool, id: "untrusted-output-fixture", callId: "untrusted-output-call", name: "read_file" };
  notify(window, { method: "session/updated", params: { ...restored, transcript: [...restored.transcript, fakeIpTool, untrustedTool] } });
  await until(async () => await js("document.querySelectorAll('.tool-network-settings').length === 1"));
  await js("document.querySelector('.tool-network-settings').click()");
  await until(async () => await js("Boolean(document.querySelector('.permission-settings[open]'))"));
  assert.deepEqual(await js(`(() => {
    const dialog = document.querySelector('.permission-settings[open]');
    return { title: dialog.querySelector('h2').textContent, workspace: dialog.querySelector('code').textContent,
      workspaceToggle: Boolean(dialog.querySelector(':scope > label input[type=checkbox]')), focused: document.activeElement.textContent };
  })()`), { title: "工作区网络设置", workspace: opened.session.cwd, workspaceToggle: false, focused: "＋ 添加规则" });
  await js("document.querySelector('.permission-settings').close()");
  const unchangedRules = await js(`window.sancho.request('session/permissions/get', {sessionId:${JSON.stringify(opened.session.id)}})`);
  assert.deepEqual(unchangedRules.rules?.rules ?? [], []);
  await js("document.querySelector('.tool-network-settings').click()");
  await until(async () => await js("Boolean(document.querySelector('.permission-settings[open]'))"));
  await js(`(() => {
    const dialog = document.querySelector('.permission-settings[open]');
    document.activeElement.click();
    dialog.querySelector('.permission-rule input:not([type=checkbox])').value = 'https://example.com:443';
    dialog.querySelector('button.primary-button').click();
  })()`);
  await until(async () => await js("!document.querySelector('.permission-settings[open]')"));
  const savedRules = await js(`window.sancho.request('session/permissions/get', {sessionId:${JSON.stringify(opened.session.id)}})`);
  assert.deepEqual(savedRules.rules?.rules.map(({ resource, target, action }) => ({ resource, target, action })), [
    { resource: "shell_network", target: "https://example.com:443", action: "allow" },
  ]);
  await js(`window.sancho.request('session/permissions/set_rules', {sessionId:${JSON.stringify(opened.session.id)},rules:{version:1,rules:[]}})`);
  notify(window, { method: "session/updated", params: restored });
  await until(async () => await js("!document.querySelector('.tool-network-settings')"));
  const sidebar = await js(`(() => {
    const list=document.getElementById('session-list');
    const rows=[...list.querySelectorAll('.session-button')];
    return {titles:rows.map(b=>b.querySelector('.session-title').textContent),paths:rows.map(b=>b.querySelector('.session-path').textContent),tooltips:rows.map(b=>b.title),folders:rows.every(b=>b.querySelector('.session-path svg[aria-hidden=true]')),overflow:list.scrollHeight>list.clientHeight,barWidth:getComputedStyle(list,'::-webkit-scrollbar').width,track:getComputedStyle(list,'::-webkit-scrollbar-track').backgroundColor};
  })()`);
  assert.equal(sidebar.titles.filter(t=>t==='新会话').length,26);
  assert.ok(sidebar.titles.includes('Review the multiplexer interaction'));
  assert.ok(sidebar.paths.every(p=>p==='workspace') && sidebar.folders);
  assert.ok(sidebar.tooltips.every(t=>t.includes(workspace)), 'complete path remains in tooltip');
  assert.equal(sidebar.overflow,true); assert.equal(sidebar.barWidth,'8px');
  assert.equal(sidebar.track,'rgba(0, 0, 0, 0)', 'no system white scrollbar track');
  // UI-P01: shared sidebar rails and accessible icon-only actions, including the
  // minimum supported desktop width. Keep real settings/approval handlers intact.
  await mkdir(resolve("build/qa"), { recursive: true });
  await until(async () => await js("!document.querySelector('.permission-preset select').disabled"));
  await js("document.querySelector('.pane-permissions summary').click()");
  const approvalModes = [["manual", "手动"], ["auto-edit", "自动编辑"], ["auto", "自动审核"], ["full-allow", "全允许"]];
  const availableModes = () => js("[...document.querySelector('.permission-preset select').options].filter(option => !option.hidden).map(option => [option.value, option.text])");
  assert.deepEqual(await availableModes(), approvalModes);
  assert.equal(await js("document.querySelector('.permission-preset select').value"), "manual");
  assert(await js("document.querySelector('.permission-popover').textContent.includes('包括读取文件和列出目录')"));
  const choosePreset = async preset => {
    await until(async () => await js("!document.querySelector('.permission-preset select').disabled"));
    await js(`(() => {
      const select = document.querySelector('.permission-preset select');
      select.value = ${JSON.stringify(preset)}; select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  };
  const permissionSession = JSON.stringify(opened.session.id);
  for (const [mode, label] of approvalModes.slice(1)) {
    await choosePreset(mode);
    await until(async () => await js(`document.querySelector('.pane-permissions summary').textContent === ${JSON.stringify(label)}`));
    assert.equal((await js(`window.sancho.request('session/permissions/get', { sessionId: ${permissionSession} })`)).preset, mode);
    if (mode === "auto") assert(await js("document.querySelector('.permission-popover').textContent.includes('独立模型请求审核')"));
  }
  assert(await js("document.querySelector('.permission-popover').textContent.includes('首次工作区信任、监听、真实凭据和队友启动保留独立确认')"));
  assert(await js("document.querySelector('.permission-popover').textContent.includes('切换模式后恢复对应审批；明确规则和私网限制仍生效')"));
  assert(await js("document.querySelector('.permission-popover').textContent.includes('所有模式都保留命令与项目文件沙箱')"));
  await writeFile(resolve("build/qa/session-permission-presets.png"), (await window.webContents.capturePage()).toPNG());
  await js(`window.sancho.request('session/permissions/set_preset', { sessionId: ${permissionSession}, preset: 'read-only' })`);
  await until(async () => await js("document.querySelector('.pane-permissions summary').textContent === '旧版只读'"));
  assert.deepEqual(await availableModes(), approvalModes, "legacy state does not add a selectable mode");
  await choosePreset("manual");
  await until(async () => await js("document.querySelector('.pane-permissions summary').textContent === '手动'"));
  await js("document.querySelector('.pane-permissions summary').click()");
  const originalSize = window.getSize();
  for (const width of [1380, 1024, 920]) {
    window.setSize(width, originalSize[1]);
    await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const chrome = await js(`(() => {
      const rect = selector => { const r=document.querySelector(selector).getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2}; };
      const buttons=[...document.querySelectorAll('.toolbar-icon-button')].map(b=>{const r=b.getBoundingClientRect(),s=b.querySelector('svg').getBoundingClientRect();return {label:b.getAttribute('aria-label'),title:b.title,tooltip:b.dataset.tooltip,hasPopup:b.getAttribute('aria-haspopup'),hiddenSvg:b.querySelector('svg').getAttribute('aria-hidden'),width:r.width,height:r.height,left:r.left,right:r.right,cy:r.y+r.height/2,iconX:s.x+s.width/2,iconY:s.y+s.height/2,cx:r.x+r.width/2,stroke:getComputedStyle(b.querySelector('svg')).strokeWidth};});
      const modelButton = document.querySelector('.agent-pane.active .composer-model');
      return {centers:['.brand-mark','.new-task .sidebar-icon','#auth-button .sidebar-icon'].map(s=>rect(s).cx),labels:['.brand-copy','.new-task-label','.account-copy'].map(s=>rect(s).left),header:rect('.topbar'),actions:rect('.toolbar-actions'),model:rect('.agent-pane.active .composer-model'),send:rect('.agent-pane.active .send-button'),modelLabel:modelButton.getAttribute('aria-label'),modelPopup:modelButton.getAttribute('aria-haspopup'),workspace:rect('#workspace-button'),tabs:rect('#window-tabs'),tabActions:rect('#new-tab'),buttons,overflow:document.documentElement.scrollWidth-innerWidth};
    })()`);
    assert.ok(Math.max(...chrome.centers) - Math.min(...chrome.centers) < 0.5, `sidebar icons share a center at ${width}`);
    assert.ok(Math.max(...chrome.labels) - Math.min(...chrome.labels) < 0.5, `sidebar labels share a left edge at ${width}`);
    assert.deepEqual(chrome.buttons.map(b=>b.label), ["暂存区", "凭据", "权限", "扩展", "存储", "备份", "后台进程"]);
    for (const button of chrome.buttons) {
      assert.ok(button.title && button.tooltip && button.hasPopup === "dialog" && button.hiddenSvg === "true");
      assert.equal(button.width, 30); assert.equal(button.height, 30); assert.equal(button.stroke, "1.7px");
      assert.ok(Math.abs(button.cx-button.iconX)<0.5 && Math.abs(button.cy-button.iconY)<0.5, "icons centered in hit area");
      assert.ok(button.left>=chrome.header.left && button.right<=chrome.header.right, "all actions visible");
    }
    assert.equal(chrome.overflow, 0, `no horizontal page overflow at ${width}`);
    assert.ok(chrome.workspace.right<=chrome.actions.left, "workspace does not overlap topbar actions");
    assert.ok(chrome.tabs.top>=chrome.header.bottom && chrome.tabs.right<=chrome.tabActions.left, "the dedicated tab strip is below the toolbar and does not overlap its actions");
    assert.ok(chrome.model.top >= chrome.tabs.bottom && chrome.model.right <= chrome.send.left && chrome.send.left - chrome.model.right <= 12, "model connection stays next to the send control inside the composer");
    assert.ok(chrome.modelLabel.includes(restored.config.model) && chrome.modelPopup === "dialog", "model connection exposes the current route accessibly");
    const logoRect = await js("(() => { const r=document.querySelector('.brand-mark').getBoundingClientRect(); return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}; })()");
    const logoImage = await window.webContents.capturePage(logoRect);
    const logoPixels = logoImage.toBitmap({ scaleFactor: 1 });
    const logoSize = logoImage.getSize(1);
    assert.equal(logoPixels.length, logoSize.width * logoSize.height * 4);
    for (const [x,y] of [[logoSize.width/2,1],[logoSize.width/2,logoSize.height-2],[1,logoSize.height/2],[logoSize.width-2,logoSize.height/2]]) {
      const offset=(Math.floor(y)*logoSize.width+Math.floor(x))*4;
      assert.ok([...logoPixels.subarray(offset,offset+3)].every(channel=>channel>140), `logo light artwork fills all four edges at ${width}`);
    }
    if (width === 1380) await writeFile(resolve('build/qa/sidebar-logo.png'), (await window.webContents.capturePage({x:14,y:44,width:192,height:58})).toPNG());
    await writeFile(resolve(`build/qa/chrome-${width}.png`), (await window.webContents.capturePage()).toPNG());
  }
  window.setSize(...originalSize);
  window.show(); window.focus();
  await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const listRect = await js("(() => { const r=document.getElementById('session-list').getBoundingClientRect(); return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}; })()");
  window.webContents.sendInputEvent({type:'mouseMove',x:listRect.x+30,y:listRect.y+40});
  window.webContents.sendInputEvent({type:'mouseWheel',x:listRect.x+30,y:listRect.y+40,deltaY:-240,deltaX:0});
  await until(async () => await js("document.getElementById('session-list').scrollTop > 0"));
  await delay(300); // Let wheel animation settle before independently testing thumb dragging.
  await js("document.getElementById('session-list').scrollTop=0");
  await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const thumbX=listRect.x+listRect.width-4, thumbY=listRect.y+20;
  window.webContents.sendInputEvent({type:'mouseDown',x:thumbX,y:thumbY,button:'left',clickCount:1});
  window.webContents.sendInputEvent({type:'mouseMove',x:thumbX,y:thumbY+100,movementX:0,movementY:100,modifiers:['leftButtonDown']});
  window.webContents.sendInputEvent({type:'mouseUp',x:thumbX,y:thumbY+100,button:'left',clickCount:1});
  await until(async () => await js("document.getElementById('session-list').scrollTop > 0"));
  await js("document.getElementById('session-list').scrollTop=0");
  await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await writeFile(resolve('build/qa/sidebar-sessions.png'), (await window.webContents.capturePage()).toPNG());
  const hoverTarget = await js("(() => { const r=document.getElementById('credentials-button').getBoundingClientRect(); return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}; })()");
  window.webContents.sendInputEvent({ type: "mouseMove", ...hoverTarget });
  await until(async () => await js("getComputedStyle(document.getElementById('credentials-button'),'::after').opacity === '1'"));
  assert.equal(await js("getComputedStyle(document.getElementById('credentials-button'),'::after').content"), '"凭据"');
  await writeFile(resolve("build/qa/toolbar-tooltip.png"), (await window.webContents.capturePage()).toPNG());
  window.webContents.sendInputEvent({ type: "mouseMove", x: 300, y: 200 });
  await js("document.getElementById('processes-button').focus()");
  assert.equal(await js("document.activeElement.id"), "processes-button");
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
  window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  await until(async () => await js("document.getElementById('processes-dialog').open"));
  await js("document.getElementById('processes-dialog').close(); document.activeElement.blur()");
  const paneId = await js("document.querySelector('.agent-pane').dataset.paneId");
  // R03: real IPC and persistent store; no real provider call or restoration.
  await js("document.getElementById('backup-button').click()");
  await until(async () => await js("document.querySelector('dialog[open]')?.textContent.includes('暂无备份')"));
  await js("document.querySelector('[aria-label=工作区备份模式]').value='on'; [...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='保存设置').click()");
  await until(async () => await js("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('已保存')"));
  const backupStore = new WorkspaceBackupStore(process.env.SANCHO_HOME);
  assert.equal((await backupStore.status(workspace)).enabled, true);
  await writeFile(join(workspace, "backup-ui-example.txt"), "original fixture");
  const backup = await backupStore.capture({ workspace, sessionId: opened.session.id, runId: "ui-test", callId: "ui-call", tool: "write_file" });
  await js("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='刷新历史').click()");
  await until(async () => await js(`document.querySelector('dialog[open]')?.textContent.includes('${backup.id}')`));
  await js("document.querySelector('dialog[open] details').open=true");
  await until(async () => await js("document.querySelector('dialog[open] pre')?.textContent.includes('backup-ui-example.txt')"));
  await mkdir(resolve("build/qa"), { recursive: true });
  await writeFile(resolve("build/qa/backup-r03.png"), (await window.webContents.capturePage()).toPNG());
  // R03-P01: the real runtime permits clearing this fully idle local project, with confirmation.
  assert.ok(await js("document.querySelector('dialog[open]').textContent.includes('目标 500 MiB')"));
  await js("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='清空指定项目备份').click()");
  await until(async () => await js("!([...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='确认不可撤销清理')?.hidden)"));
  assert.equal((await backupStore.list(workspace)).length, 1);
  await js("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='取消清理').click()");
  assert.equal((await backupStore.list(workspace)).length, 1);
  await js("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='清空指定项目备份').click()");
  await until(async () => await js("!([...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='确认不可撤销清理')?.hidden)"));
  await writeFile(resolve("build/qa/backup-cleanup-r03-p01.png"), (await window.webContents.capturePage()).toPNG());
  await js("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='确认不可撤销清理').click()");
  await until(async () => await js("document.querySelector('.backup-cleanup-preview')?.textContent.includes('清理 1 份')"));
  assert.equal((await backupStore.list(workspace)).length, 0);
  assert.equal(await readFile(join(workspace, "backup-ui-example.txt"), "utf8"), "original fixture");
  assert.ok(await js("document.querySelector('[aria-label=清理备份项目]').textContent.includes('已清理 1')"));
  await js("document.querySelector('dialog[open]').close()");
  notify(window, { method: "turn/backup", params: { sessionId: opened.session.id, status: "failed", message: "本轮没有可用备份：合成测试失败" } });
  await until(async () => await js("[...document.querySelectorAll('.message.notice')].some(n=>n.textContent.includes('本轮没有可用备份'))"));
  assert.ok(restored.state.contextBudget.warning.includes("could not be verified"));
  assert.ok(await js("document.querySelector('.message.notice')?.textContent.includes('32768')"));
  notify(window, { method: "turn/context_budget", params: {
    sessionId: opened.session.id, budget: { warning: "模型窗口来自当前账号的离线缓存。" },
  } });
  await until(async () => await js("[...document.querySelectorAll('.message.notice')].some(node=>node.textContent.includes('离线缓存'))"));
  await js("document.querySelector('#credentials-button').click()");
  await until(async () => await js("document.querySelector('#credentials-dialog').open && document.querySelector('#credential-list').textContent.includes('尚未保存')"));
  assert.equal(await js("document.querySelector('#credential-workspace').value"), restored.session.cwd);
  assert.equal(await js("document.querySelector('#credential-secret').type"), "password");
  await js("document.querySelector('#credentials-dialog details').open = true; document.querySelector('#credential-secret').value = 'ui-test-only-placeholder'; document.querySelector('#credentials-dialog').close()");
  await until(async () => await js("document.querySelector('#credential-secret').value === ''"));
  await js("document.querySelector('#credentials-button').click(); document.querySelector('#credentials-dialog details').open = true");
  await delay(100);
  await mkdir(resolve("build/qa"), {recursive:true});
  await writeFile(resolve("build/qa/credentials.png"), (await window.webContents.capturePage()).toPNG());
  if (process.env.SANCHO_TEST_KEYCHAIN === "1") {
    testKeychainService = `dev.sancho.credentials.${createHash("sha256").update(resolve(process.env.SANCHO_HOME)).digest("hex").slice(0, 24)}`;
    await js(`(() => {
      const fields = {id:'ui-fixture',label:'Temporary UI test',env:'GH_TOKEN',header:'Authorization',target:'https://api.github.com/repos/acme/demo/',secret:'not-a-real-ui-account-token-47689'};
      for (const [key,value] of Object.entries(fields)) document.querySelector('#credential-'+key).value=value;
      document.querySelector('#credential-form').requestSubmit();
    })()`);
    await until(async () => await js("document.querySelector('#credential-message').textContent.includes('已加密保存') && document.querySelector('#credential-list').textContent.includes('ui-fixture')"));
    assert.equal(await js("document.querySelector('#credential-secret').value"), "");
    const saved = await js("window.sancho.request('credentials/list')");
    assert.equal(saved.credentials.length, 1);
    assert.equal(JSON.stringify(saved).includes("not-a-real-ui-account-token-47689"), false);
    await js("window.sancho.request('credentials/remove',{id:'ui-fixture'})");
    assert.equal((await js("window.sancho.request('credentials/list')")).credentials.length, 0);
  }
  await js("document.querySelector('#credentials-dialog').close()");
  await js("document.querySelector('#permissions-button').click()");
  await until(async () => await js("Boolean(document.querySelector('.permission-settings[open]'))"));
  await js("document.querySelector('.permission-settings .permission-add').click()");
  await js("document.querySelector('.permission-rule input:not([type=checkbox])').value='https://example.com'; const action=document.querySelectorAll('.permission-rule select')[1]; action.value='deny'; action.dispatchEvent(new Event('change'))");
  await delay(150); // Allow the dynamic rule row to paint before visual QA capture.
  await writeFile(resolve("build/qa/permissions.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('.permission-settings .dialog-footer .primary-button').click()");
  await until(async () => await js("!document.querySelector('.permission-settings')"));
  const configuredPermissions = await js(`window.sancho.request('session/permissions/get',{sessionId:'${opened.session.id}'})`);
  assert.equal(configuredPermissions.rules.rules[0].target, 'https://example.com:443');
  assert.equal(configuredPermissions.rules.rules[0].action, 'deny');
  await js(`window.sancho.request('session/permissions/set_rules',{sessionId:'${opened.session.id}',rules:{version:1,rules:[]}})`);
  notify(window, {method:"session/updated",params:{...restored,
    state:{...restored.state,activeRunId:null,phase:"failed"},
    transcript:[{id:"qa-input",kind:"user",text:"在吗"},{id:"qa-error",kind:"status",text:"ChatGPT response request could not reach chatgpt.com (ECONNRESET)."}]
  }});
  await until(async () => await js("document.querySelector('.recovery-bar:not(.hidden)') !== null"));
  await delay(150); // Wait for Chromium to paint the changed transcript before capture.
  await mkdir(resolve("build/qa"), {recursive:true});
  await writeFile(resolve("build/qa/connection-recovery.png"), (await window.webContents.capturePage()).toPNG());
  // Storage failures preserve drafts and cannot offer one-click replay.
  const storageFailure = { code: "journal_write_failed", recordId: "qa-storage", eventType: "tool_audit", writeState: "not_committed", storageCode: "ENOSPC", occurredAt: new Date().toISOString(),
    message: "[journal_write_failed] 会话日志保存异常（ENOSPC）。工具已返回成功，但结果记录未完整保存；已产生的修改不会自动撤销。" };
  await js("document.querySelector('.pane-prompt').value='保留我的草稿'; document.querySelector('.pane-prompt').dispatchEvent(new Event('input'))");
  notify(window, { method: "session/persistence_error", params: { sessionId: opened.session.id, message: storageFailure.message,
    state: { ...restored.state, phase: "failed", activeRunId: null, persistenceError: storageFailure } } });
  await until(async () => await js("document.querySelector('.recovery-bar').textContent.includes('检查磁盘')"));
  notify(window, { method: "turn/failed", params: { sessionId: opened.session.id, message: storageFailure.message,
    state: { ...restored.state, phase: "failed", activeRunId: null, persistenceError: storageFailure } } });
  notify(window, { method: "session/persistence_error", params: { sessionId: opened.session.id, message: storageFailure.message,
    state: { ...restored.state, phase: "failed", activeRunId: null, persistenceError: storageFailure } } });
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "保留我的草稿");
  assert.equal(await js("document.querySelector('.send-button').disabled"), true);
  assert.equal(await js("document.querySelector('.recovery-bar').querySelectorAll('button').length"), 0);
  assert.equal(await js("[...document.querySelectorAll('.status-message > p')].some(e=>e.textContent.includes('工具已返回成功'))"), true);
  await delay(150);
  assert.equal(await js("document.querySelectorAll('[data-storage-failure]').length"), 1);
  await writeFile(resolve("build/qa/journal-failure.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('.pane-prompt').value=''; document.querySelector('.pane-prompt').dispatchEvent(new Event('input'))");
  notify(window, {method:"session/updated",params:restored});
  await until(async () => await js("document.querySelector('.message.assistant') !== null"));
  // Real Chromium Markdown rendering, safe links, streaming and activity states.
  const richReply = "## 已完成检查\n\n支持 **会话内命令信任**、`Markdown` 和运行状态。\n\n- 参数变化会重新询问\n- 可随时撤销授权\n\n| 功能 | 状态 |\n| --- | --- |\n| 权限范围 | 当前会话 |\n| 展示 | 流式 Markdown |\n\n```ts\nconst ready = true;\nconsole.log(ready);\n```\n\n> 正在继续核对测试结果。\n\n[文档](https://example.com/docs)";
  const richOpened = { ...restored, state: { ...restored.state, activeRunId: "qa-working", phase: "sampling" },
    activity: { phase: "waiting_model", startedAt: Date.now() - 12000, updatedAt: Date.now() },
    transcript: [{ id: "qa-rich-user", kind: "user", text: "检查项目，并告诉我进度" }, { id: "qa-rich-assistant", kind: "assistant", text: richReply }] };
  notify(window, { method: "session/updated", params: richOpened });
  await until(async () => await js("document.querySelector('.markdown-body table') !== null"));
  assert.equal(await js("document.querySelector('.activity-label').textContent"), "等待模型响应");
  assert.equal(await js("document.querySelector('.markdown-body h2').textContent"), "已完成检查");
  await js("document.querySelector('.markdown-code-heading button').click()");
  await until(async () => await clipboard.readText() === "const ready = true;\nconsole.log(ready);");
  const hostile = '<img src="https://example.com/track" onerror="window.markdownAttack=true"><script>window.markdownAttack=true</script>\n\n[bad](javascript:alert(1))\n\n![tracker](https://example.com/pixel)\n\n[local](file:///etc/passwd)';
  const markdownSafety = await js(`(async () => {
    const {renderMarkdown} = await import('./markdown.js');
    const element=document.createElement('div'); const links=[];
    renderMarkdown(element, ${JSON.stringify(hostile)}, {copy(){},openLink(url){links.push(url)}});
    document.body.append(element);
    const result={dangerous:element.querySelectorAll('img,script,iframe,object,input,a').length,executed:Boolean(window.markdownAttack)};
    renderMarkdown(element,'[safe](https://example.com/docs)',{copy(){},openLink(url){links.push(url)}});
    element.querySelector('a').click(); result.link=links[0]; element.remove(); return result;
  })()`);
  assert.deepEqual(markdownSafety, { dangerous: 0, executed: false, link: "https://example.com/docs" });
  notify(window, { method: "turn/text_delta", params: { sessionId: opened.session.id, runId: "qa-working", delta: "**追加" } });
  notify(window, { method: "turn/text_delta", params: { sessionId: opened.session.id, runId: "qa-working", delta: "回复**" } });
  await until(async () => await js("[...document.querySelectorAll('.markdown-body strong')].some(node=>node.textContent==='追加回复')"));
  assert.equal(await js("document.querySelector('.activity-label').textContent"), "正在回复");
  notify(window, { method: "turn/activity", params: { sessionId: opened.session.id, runId: "qa-working", activity: { ...richOpened.activity, phase: "executing_tool", tool: "run_command" } } });
  await until(async () => await js("document.querySelector('.activity-label').textContent === '正在执行 run_command'"));
  notify(window, { method: "turn/activity", params: { sessionId: opened.session.id, runId: "old-run", activity: { ...richOpened.activity, phase: "responding" } } });
  await delay(50);
  assert.equal(await js("document.querySelector('.activity-label').textContent"), "正在执行 run_command", "ignore stale activity");
  notify(window, { method: "turn/activity", params: { sessionId: opened.session.id, runId: "qa-working", activity: { ...richOpened.activity, phase: "waiting_model" } } });
  await delay(150);
  await writeFile(resolve("build/qa/chat-markdown-activity.png"), (await window.webContents.capturePage()).toPNG());
  notify(window, { method: "session/compaction", params: { sessionId: opened.session.id, status: "queued", state: { ...richOpened.state, compactions: [{ id: "qa-compact", status: "queued", focus: "保留文件路径与未完成工作" }] } } });
  notify(window, { method: "turn/model_attempt", params: { sessionId: opened.session.id, purpose: "response", phase: "started", attempt: 1, id: "qa-first" } });
  notify(window, { method: "turn/text_delta", params: { sessionId: opened.session.id, runId: "qa-working", delta: "正在检查项目文件…" } });
  notify(window, { method: "turn/model_attempt", params: { sessionId: opened.session.id, purpose: "response", phase: "failed", attempt: 1, id: "qa-first" } });
  notify(window, { method: "turn/activity", params: { sessionId: opened.session.id, runId: "qa-working", activity: { ...richOpened.activity, phase: "retrying", purpose: "response", attempt: 2, delayMs: 1500 } } });
  await until(async () => await js("Boolean(document.querySelector('.failed-attempt')) && document.querySelector('.maintenance-queue').textContent.includes('整理已排队')"));
  await js("document.querySelector('.conversation').scrollTop=document.querySelector('.conversation').scrollHeight");
  await delay(150);
  await writeFile(resolve("build/qa/compaction-c03.png"), (await window.webContents.capturePage()).toPNG());
  notify(window, { method: "session/updated", params: richOpened });
  const commandApproval = { approvalId: "qa-command", sessionId: opened.session.id, runId: "qa-working",
    call: { callId: "qa-command-call", name: "run_command", arguments: { command: "ls -la", timeout_ms: 30000 }, rawArguments: "" }, description: "run ls -la",
    presentation: { title: "允许执行这条命令？", workspace, workspaceName: "workspace", sessionWriteAllowed: false, sessionCommandAllowed: true,
      command: "ls -la", workspaceTrustRequired: true, warning: "通过 MXC Seatbelt 执行；默认断网、最小环境，仅工作区可写。批准不会解除沙箱。" } };
  notify(window, { method: "approval/requested", params: commandApproval });
  await until(async () => await js("document.querySelector('.activity-label').textContent === '等待你的授权'"));
  assert.equal(await js("document.querySelectorAll('[data-choice=session_command]').length"), 1);
  assert(await js("document.querySelector('.approval-card').textContent.includes('首次执行')"));
  await delay(150);
  await writeFile(resolve("build/qa/command-session-approval.png"), (await window.webContents.capturePage()).toPNG());
  notify(window, { method: "approval/resolved", params: { approvalId: "qa-command", sessionId: opened.session.id, approved: false } });
  notify(window, { method: "approval/requested", params: { ...commandApproval, approvalId: "qa-risk", presentation: { ...commandApproval.presentation, command: "rm -rf build", sessionCommandAllowed: false } } });
  await until(async () => await js("document.querySelector('[data-approval-id=qa-risk]') !== null"));
  assert.equal(await js("document.querySelectorAll('[data-choice=session_command]').length"), 0, "high risk has no reusable grant");
  notify(window, { method: "approval/resolved", params: { approvalId: "qa-risk", sessionId: opened.session.id, approved: false } });
  await js("document.getElementById('processes-button').click()");
  await until(async () => await js("document.getElementById('processes-list').textContent.includes('没有后台进程')"));
  await js("document.getElementById('processes-dialog').close()");
  notify(window, { method: "turn/aborted", params: { sessionId: opened.session.id, runId: "qa-working" } });
  await until(async () => await js("document.querySelector('.agent-activity').classList.contains('hidden')"));
  notify(window, { method: "session/updated", params: restored });
  await until(async () => await js("document.querySelector('.message.assistant').textContent.includes('Line 80')"));
  // Draft persists on each input event.
  await js(`document.querySelector('.pane-prompt').value = 'draft survives restart'; document.querySelector('.pane-prompt').dispatchEvent(new Event('input', {bubbles:true}));`);
  await delay(300);
  // Actual Electron keyboard input, not direct command invocation.
  window.show(); window.focus();
  await until(async () => await js("document.hasFocus()"));
  async function key(keyCode, modifiers = []) {
    window.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    window.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await delay(60);
  }
  async function prefix(keyCode, modifiers = []) { await key("b", ["control"]); await key(keyCode, modifiers); }
  await prefix("5", ["shift"]);
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2"));
  await until(async () => await js("document.querySelectorAll('.agent-pane[data-sync-status=synced]').length === 2"));
  const longModel = `test-provider/${"long-model-id-".repeat(12)}variant`;
  window.setSize(920, originalSize[1]);
  notify(window, { method: "config/changed", params: { sessionId: opened.session.id, provider: "openai", model: longModel, reasoningEffort: "high" } });
  await until(() => js(`Array.from(document.querySelectorAll('.composer-model-id')).some(node => node.textContent === ${JSON.stringify(longModel)})`));
  const composerRoutes = await js(`Array.from(document.querySelectorAll('.composer-model')).map(button => {
    const model = button.querySelector('.composer-model-id');
    return {
      provider: button.querySelector('.composer-model-provider').textContent,
      model: model.textContent,
      effort: button.querySelector('.composer-model-effort').textContent,
      fullLabel: button.getAttribute('aria-label'),
      truncated: model.scrollWidth > model.clientWidth,
      fits: button.getBoundingClientRect().right <= button.parentElement.querySelector('.send-button').getBoundingClientRect().left,
    };
  })`);
  assert.equal(composerRoutes.length, 2);
  assert.ok(composerRoutes.every(route => route.fits), "both model controls fit in narrow splits without hiding Send");
  const route = composerRoutes.find(item => item.model === longModel);
  assert.ok(route?.truncated && route.fullLabel.includes(longModel), "long model name truncates visually while remaining accessible");
  assert.equal(route.provider, "OpenAI API");
  assert.equal(route.effort, "高");
  assert.equal(composerRoutes.filter(item => item.model === longModel).length, 1, "one split's route update does not alter its neighbor");
  notify(window, { method: "config/changed", params: { sessionId: opened.session.id, ...restored.config } });
  window.setSize(...originalSize);
  // Pending approval belongs only to its session; it must not take keyboard focus
  // or block the second pane. All preview text is inserted as text, never HTML.
  const approvalFixture = { approvalId: "qa-inline", sessionId: opened.session.id, runId: "qa-run",
    call: { callId: "qa-call", name: "write_file", arguments: { path: "index.html", content: '<button class="primary">开始</button>' }, rawArguments: "" },
    description: "QA approval",
    presentation: { title: "允许修改 index.html？", workspace, workspaceName: "test1008", sessionWriteAllowed: true,
      file: { path: join(workspace, "index.html"), relativePath: "index.html", operation: "modify", added: 1, removed: 1, truncated: false, newlineChanged: false,
        lines: [{kind:"remove",text:'<button>开始</button>',before:12},{kind:"add",text:'<button class="primary">开始</button>',after:12}] } } };
  await js(`document.querySelectorAll('.pane-prompt')[1].focus()`);
  const focusBefore = await js("document.activeElement.closest('.agent-pane').dataset.paneId");
  notify(window, {method:"approval/requested",params:approvalFixture});
  await until(async () => await js("document.querySelectorAll('.approval-card').length === 1"));
  assert.equal(await js("document.activeElement.closest('.agent-pane').dataset.paneId"), focusBefore, "approval does not steal focus");
  assert.equal(await js("document.querySelectorAll('dialog[open]').length"), 0, "approval is not modal");
  assert.equal(await js("document.querySelectorAll('.session-approval-badge').length"), 1);
  assert.equal(await js("document.querySelector('.approval-details').open"), false);
  assert.equal(await js("document.querySelector('.diff-lines button')"), null, "diff HTML stays inert");
  assert.equal(await js("document.querySelectorAll('.approval-actions button').length"), 3);
  assert(await js("(() => {const c=document.querySelector('.approval-card'), p=c.closest('.agent-pane'); return c.getBoundingClientRect().width <= p.getBoundingClientRect().width && c.scrollWidth <= c.clientWidth + 1;})()"), "card fits a narrow split");
  window.show(); window.focus();
  await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await delay(600);
  assert(await js("document.querySelector('.approval-card').getBoundingClientRect().height > 100"), "approval must have visible layout");
  await writeFile(resolve("build/qa/approval-inline.png"), (await window.webContents.capturePage()).toPNG());
  // A stale response error keeps the card visible and permits retry or Stop.
  await js("document.querySelector('.approval-actions [data-choice=once]').click()");
  await until(async () => await js("document.querySelector('.approval-error:not(.hidden)') !== null"));
  assert.equal(await js("document.querySelector('.approval-actions [data-choice=once]').disabled"), false);
  notify(window, {method:"session/permissions",params:{sessionId:opened.session.id,workspace,workspaceWrite:true}});
  notify(window, {method:"approval/resolved",params:{approvalId:"qa-inline",sessionId:opened.session.id,approved:true,choice:"session_workspace_write"}});
  await until(async () => await js("document.querySelectorAll('.approval-card').length === 0"));
  assert.equal(await js("document.querySelectorAll('.pane-permissions.granted').length"), 1, "permission indication is session-specific");
  await js(`document.querySelector('.pane-permissions.granted summary').click(); document.querySelector('.pane-permissions.granted button').click()`);
  await until(async () => await js("document.querySelectorAll('.pane-permissions.granted').length === 0"));
  // Same-session views in multiple native windows receive the same events.
  await prefix("z");
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 1"));
  await prefix("z");
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2"));
  await prefix("Left");
  await until(async () => await js(`document.querySelector('.agent-pane.active').dataset.paneId === '${paneId}'`));
  // Wheel targets the pane under the pointer and leaves its sibling untouched.
  const rect = await js(`(() => { const r = document.querySelector('.agent-pane.active .conversation').getBoundingClientRect(); return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)}; })()`);
  window.webContents.sendInputEvent({ type: "mouseMove", ...rect });
  window.webContents.sendInputEvent({ type: "mouseWheel", ...rect, deltaY: -450, deltaX: 0, canScroll: true });
  await delay(300);
  assert(await js("document.querySelector('.agent-pane.active .conversation').scrollTop > 0"), "wheel scrolls history");
  // Text selection -> local copy; one-character selection must not replace clipboard.
  const previousClipboard = await clipboard.readText();
  await clipboard.writeText("qa sentinel");
  await js(`(() => { const el = document.querySelector('.message.assistant .message-content'); const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode(); const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 1); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); el.dispatchEvent(new MouseEvent('mouseup', {bubbles:true})); })()`);
  await delay(100);
  assert.equal(await clipboard.readText(), "qa sentinel");
  await js(`(() => { const el = document.querySelector('.message.assistant .message-content'); const range = document.createRange(); range.selectNodeContents(el); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); el.dispatchEvent(new MouseEvent('mouseup', {bubbles:true})); })()`);
  await delay(100);
  assert.equal(await clipboard.readText(), history);
  await clipboard.writeText(previousClipboard);
  await js("getSelection().removeAllRanges()");
  await prefix("Right", ["control"]);
  await delay(150);
  assert(await js("Number(document.querySelector('.split-child').style.flexGrow) > 0.5"), "keyboard resize updates visible ratio");
  // Pointer capture and divider drag.
  const divider = await js(`(() => {const r=document.querySelector('.split-divider').getBoundingClientRect(); return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)};})()`);
  await js(`window.dragTrace=[]; ['pointerdown','pointermove','pointerup','gotpointercapture'].forEach(type=>document.addEventListener(type,e=>window.dragTrace.push([type,e.target.className,e.clientX,e.clientY]),true));`);
  window.webContents.sendInputEvent({type:"mouseMove", ...divider});
  await delay(70);
  window.webContents.sendInputEvent({type:"mouseDown", ...divider, button:"left", clickCount:1});
  await delay(70);
  window.webContents.sendInputEvent({type:"mouseMove", x:divider.x+50, y:divider.y, movementX:50, movementY:0, modifiers:["leftButtonDown"]});
  await delay(70);
  window.webContents.sendInputEvent({type:"mouseUp", x:divider.x+50, y:divider.y, button:"left", clickCount:1});
  await delay(300);
  assert(await js("Number(document.querySelector('.split-child').style.flexGrow) > 0.53"), `drag resizes split: ${JSON.stringify(await js("({trace:window.dragTrace, ratio:document.querySelector('.split-child').style.flexGrow})"))}`);
  await js(`window.sancho.desktopCommand('activate_pane', {paneId:'${paneId}'})`);
  await prefix("1", ["shift"]);
  await until(async () => (await js("window.sancho.desktopState()")).state.nativeWindows[0].windows.length === 2);
  assert.equal(BrowserWindow.getAllWindows().length, 1, "moving a pane creates an internal tab, not another chat window");
  await until(async () => await js("document.querySelector('.message.assistant') !== null"));
  assert.equal(await js("document.querySelector('.pane-prompt').value"), "draft survives restart");
  await js("window.sancho.desktopCommand('join_pane')");
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2"));
  // Inactive tab preserves panes and view state.
  await prefix("c");
  await until(async () => await js("document.querySelectorAll('#window-tabs [role=tab]').length === 2"));
  await prefix("p");
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2"));
  await js("window.sancho.desktopCommand('save_snapshot')");
  const saved = JSON.parse(await readFile(join(process.env.SANCHO_HOME, "ui/layout.json"), "utf8"));
  assert.equal(saved.nativeWindows[0].windows.length, 2);
  // Reload exercises persisted pane attachment and input/scroll restoration.
  window.webContents.reload();
  await delay(300);
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2 && document.querySelector('.message.assistant') !== null").catch(() => false));
  assert.equal(await js(`document.querySelector('[data-pane-id="${paneId}"] .pane-prompt').value`), "draft survives restart");
  assert.equal(await js("document.querySelector('#auth-dot').classList.contains('connected')"), false, "logged-out state must not look connected");
  await js("document.querySelector('#connection-dialog').showModal(); document.querySelector('#network-settings').click()");
  await until(() => externalUrls.length === 1);
  assert.equal(externalUrls[0], "x-apple.systempreferences:com.apple.Network-Settings.extension");
  await delay(100);
  assert.equal(await js("document.querySelector('#toast:not(.hidden)')?.textContent ?? ''"), "", "settings action returns a valid desktop result");
  await js("document.querySelector('#connection-dialog').close()");
  // Exercise recovery controls against the real pane component, without a model call.
  const emptySession = await js(`(async () => {
    const {AgentPane} = await import('./pane.js');
    const pane = new AgentPane({id:'qa-empty',sessionId:'qa-empty',cwd:'/',draft:'',scrollTop:0}, {
      activate(){},save(){},async submit(){},async stop(){},command(){},copy(){}
    });
    const opened={session:{id:'qa-empty',title:'新会话',cwd:'/'},state:{activeRunId:null,phase:'idle'},config:{model:'test'},transcript:[]};
    pane.apply(opened);
    const emptyChildren=pane.element.querySelector('.messages').childElementCount;
    const promptPresent=!!pane.element.querySelector('.pane-prompt');
    pane.apply({...opened,transcript:[{id:'first',kind:'user',text:'检查入口函数'}]});
    const firstMessage=pane.element.querySelector('.message.user')?.textContent;
    pane.dispose();
    return {emptyChildren,promptPresent,firstMessage};
  })()`);
  assert.deepEqual(emptySession,{emptyChildren:0,promptPresent:true,firstMessage:'检查入口函数'});
  const recovery = await js(`(async () => {
    const {AgentPane} = await import('./pane.js');
    let submissions=0, checks=0;
    const pane = new AgentPane({id:'qa-recovery', sessionId:'qa', cwd:'/', draft:'', scrollTop:0}, {
      activate(){}, save(){}, async submit(){submissions++}, async stop(){}, command(){}, copy(){}, checkConnection(){checks++}
    });
    document.body.append(pane.element);
    const opened={session:{id:'qa',title:'失败恢复',cwd:'/'}, state:{activeRunId:null,phase:'failed'}, config:{model:'test',reasoningEffort:null},
      transcript:[{id:'1',kind:'user',text:'在吗'},{id:'2',kind:'status',text:'ECONNRESET'}]};
    pane.apply(opened);
    const details=!!pane.element.querySelector('.status-message details');
    pane.element.querySelectorAll('.recovery-bar button')[0].click();
    pane.element.querySelectorAll('.recovery-bar button')[1].click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    opened.transcript.splice(1,0,{id:'3',kind:'tool',callId:'t',name:'write_file'});
    pane.apply(opened);
    const label=pane.element.querySelectorAll('.recovery-bar button')[1].textContent;
    pane.element.querySelectorAll('.recovery-bar button')[1].click();
    const value={submissions,checks,details,label,draft:pane.prompt.value,status:pane.element.querySelector('.pane-phase').textContent};
    pane.dispose(); return value;
  })()`);
  assert.deepEqual(recovery, {submissions:1,checks:1,details:true,label:'放回输入框',draft:'在吗',status:'未完成'});
  const budgetRecovery = await js(`(async () => {
    const {AgentPane} = await import('./pane.js');
    const {continueTaskMessage} = await import('./failure.js');
    const submissions=[];
    const pane = new AgentPane({id:'qa-budget', sessionId:'qa', cwd:'/', draft:'', scrollTop:0}, {
      activate(){}, save(){}, async submit(text){submissions.push(text)}, async stop(){}, command(){}, copy(){}, checkConnection(){throw new Error('Not a connection failure')}
    });
    document.body.append(pane.element);
    const opened={session:{id:'qa',title:'执行上限',cwd:'/'}, state:{activeRunId:null,phase:'failed'}, config:{model:'test',reasoningEffort:null},
      transcript:[{id:'1',kind:'user',text:'原始任务不可重放'},{id:'2',kind:'tool',callId:'t',name:'write_file',ok:true,text:'written'},{id:'3',kind:'status',text:'Agent loop exceeded 900000ms.'}]};
    pane.apply(opened);
    const buttons=pane.element.querySelectorAll('.recovery-bar button');
    pane.prompt.value='新草稿';
    buttons[0].click();
    const draftPreserved=pane.prompt.value==='新草稿' && submissions.length===0;
    pane.prompt.value='';
    buttons[0].click(); buttons[0].click();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const value={buttonCount:buttons.length,label:buttons[0].textContent,draftPreserved,continued:submissions.length===1 && submissions[0]===continueTaskMessage,title:pane.element.querySelector('.status-message .message-content').textContent};
    pane.dispose(); return value;
  })()`);
  assert.deepEqual(budgetRecovery, {buttonCount:1,label:'继续未完成任务',draftPreserved:true,continued:true,title:'已达到本轮执行上限'});
  const approvalControls = await js(`(async () => {
    const {approvalCard} = await import('./approval-card.js');
    const requests=[];
    const fixture=${JSON.stringify(approvalFixture)};
    const card=approvalCard(fixture, async choice => {requests.push(choice)}, () => {});
    document.body.append(card);
    card.querySelector('[data-choice=session_workspace_write]').click();
    await Promise.resolve(); await Promise.resolve();
    const pending=[...card.querySelectorAll('.approval-actions button')].every(button=>button.disabled);
    card.remove();
    const shell=approvalCard({...fixture,call:{...fixture.call,name:'run_command'},presentation:{title:'允许执行命令？',workspace:'/',workspaceName:'test',sessionWriteAllowed:false,sessionCommandAllowed:true,command:'echo safe',warning:'通过 MXC 沙箱执行，批准不会解除沙箱'}},async choice=>{requests.push(choice)},()=>{});
    const shellButtons=shell.querySelectorAll('.approval-actions button').length;
    shell.querySelector('[data-choice=session_command]').click();
    return {requests,pending,shellButtons,shellOnce:shell.querySelector('[data-choice=once]').textContent};
  })()`);
  assert.deepEqual(approvalControls,{requests:['session_workspace_write','session_command'],pending:true,shellButtons:3,shellOnce:'仅执行这次命令'});
  const networkControls = await js(`(async () => {
    const {approvalCard} = await import('./approval-card.js');
    const fixture=${JSON.stringify(approvalFixture)};
    const requests=[];
    let rejectApproval;
    const makeCard=(networkViaSystemProxy, respond=async choice=>{requests.push(choice)})=>approvalCard({...fixture,
      presentation:{title:'允许访问网络？',workspace:'/',workspaceName:'test',sessionWriteAllowed:false,
        network:{scope:'shell_network',origin:'https://example.com:443',hostname:'example.com',port:443,protocol:'https:'},
        command:'https://example.com:443',networkViaSystemProxy}},respond,()=>{});
    const proxy=makeCard(true, choice=>{
      requests.push(choice);
      return new Promise((_, reject)=>{rejectApproval=reject});
    });
    const direct=makeCard(false), noRoute=makeCard(undefined);
    const actions=proxy.querySelector('.approval-actions');
    const buttons=[...actions.querySelectorAll('button')].map(button=>button.textContent);
    const select=actions.querySelector('select');
    const options=[...select.options].map(option=>option.textContent);
    const initial=select.value;
    const allow=actions.querySelector('[data-choice=allow]');
    allow.click();
    allow.click();
    const pending=[...actions.querySelectorAll('button, select')].every(control=>control.disabled);
    rejectApproval(new Error('Fixture failure'));
    await Promise.resolve();
    const retriable=!allow.disabled && !select.disabled && !proxy.querySelector('.approval-error').classList.contains('hidden');
    select.value='session_network';
    allow.click();
    rejectApproval(new Error('Fixture retry failure'));
    await Promise.resolve();
    const directSelect=direct.querySelector('select');
    directSelect.value='session_network';
    direct.querySelector('[data-choice=deny]').click();
    const route=card=>card.querySelector('.approval-route')?.textContent ?? null;
    return {buttons,options,initial,requests,pending,retriable,proxyRoute:route(proxy),directRoute:route(direct),unsetRoute:route(noRoute)};
  })()`);
  assert.deepEqual(networkControls, { buttons: ["拒绝", "允许"], options: ["仅本次", "本会话"], initial: "once",
    requests: ["once", "session_network", "deny"], pending: true, retriable: true,
    proxyRoute: "连接路径 · 系统代理", directRoute: "连接路径 · 直连", unsetRoute: null });
  const screenshotDir = resolve("build/qa");
  await mkdir(screenshotDir, { recursive: true });
  await writeFile(join(screenshotDir, "multiplexer.png"), (await window.webContents.capturePage()).toPNG());
  await js("window.sancho.desktopCommand('break_pane')");
  await until(async () => (await js("window.sancho.desktopState()")).state.nativeWindows[0].windows.length === 3);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  await js("window.sancho.desktopCommand('join_pane')");
  await until(async () => await js("document.querySelectorAll('.agent-pane').length === 2"));
  const permissionPanes = await js("[...document.querySelectorAll('.agent-pane')].map(p=>p.dataset.paneId)");
  for (const id of permissionPanes) await js(`window.sancho.desktopCommand('set_session', {paneId:${JSON.stringify(id)},sessionId:'${opened.session.id}',cwd:${JSON.stringify(workspace)}})`);
  await until(async () => await js("document.querySelectorAll('.message.assistant').length >= 2"));
  notify(window, { method:"session/permissions", params:{sessionId:opened.session.id,workspace,workspaceWrite:true} });
  await until(async () => await js("document.querySelectorAll('.pane-permissions.granted').length === 2"));
  await js(`window.sancho.request('session/permissions/revoke',{sessionId:'${opened.session.id}'})`);
  await until(async () => await js("document.querySelectorAll('.pane-permissions.granted').length === 0"));
  notify(window, { method:"session/permissions", params:{sessionId:opened.session.id,workspace,workspaceWrite:false,commands:[{id:'qa-trust',command:'echo safe',timeoutMs:30000}]} });
  await until(async () => await js("document.querySelectorAll('.trusted-commands button').length === 2"));
  await js("document.querySelector('.pane-permissions summary').click(); document.querySelector('.trusted-commands button').click()");
  await until(async () => await js("document.querySelectorAll('.trusted-commands button').length === 0"));
  const disconnectedUI = await js(`(async () => {
    const {AgentPane} = await import('./pane.js');
    const pane=new AgentPane({id:'disconnect-test',sessionId:null,cwd:'/tmp',draft:'保留草稿',scrollTop:0},{activate(){},save(){},submit:async()=>{},stop:async()=>{},command(){},copy(){},checkConnection(){}});
    document.body.append(pane.element);
    pane.apply({session:{id:'s',title:'test',cwd:'/tmp'},state:{activeRunId:'r',phase:'sampling'},transcript:[],config:{model:'test',reasoningEffort:null}});
    pane.disconnect('host exited');
    const result={hidden:pane.element.querySelector('.agent-activity').classList.contains('hidden'),disabled:pane.element.querySelector('.send-button').disabled,draft:pane.prompt.value,title:pane.element.querySelector('.status-message .message-content').textContent};
    pane.dispose(); return result;
  })()`);
  assert.deepEqual(disconnectedUI,{hidden:true,disabled:true,draft:'保留草稿',title:'运行服务已断开'});
  const compactionUI = await js(`(async () => {
    const {AgentPane} = await import('./pane.js'); const calls=[];
    const pane=new AgentPane({id:'compact-test',sessionId:null,cwd:'/tmp',draft:'',scrollTop:0},
      {activate(){},save(){},submit:async text=>{calls.push(text)},stop:async()=>{calls.push('stop')},cancelCompaction:async id=>{calls.push(id)},resumeQueue:async()=>{calls.push('resume')},command(){},copy(){},checkConnection(){}});
    document.body.append(pane.element);
    const state={activeRunId:'run',phase:'sampling',compactions:[{id:'op',status:'queued',focus:'保留文件路径'}]};
    pane.apply({session:{id:'s',title:'test',cwd:'/tmp'},state,transcript:[],config:{model:'test',reasoningEffort:null}});
    pane.prompt.value='/compaction'; pane.prompt.dispatchEvent(new Event('input')); pane.prompt.form.requestSubmit(); pane.element.querySelector('.maintenance-queue button').click();
    pane.event('turn/model_attempt',{purpose:'response',phase:'started',id:'a',attempt:1});
    pane.event('turn/text_delta',{delta:'失败残片'}); pane.event('turn/model_attempt',{purpose:'response',phase:'failed',id:'a',attempt:1});
    pane.event('turn/model_attempt',{purpose:'response',phase:'started',id:'b',attempt:2}); pane.event('turn/text_delta',{delta:'成功回答'});
    pane.event('turn/model_attempt',{purpose:'response',phase:'completed',id:'b',attempt:2});
    pane.event('session/compaction',{status:'running',state:{...state,activeRunId:null,activeCompactionId:'op',compactions:[{id:'op',status:'running',focus:''}]}});
    pane.event('turn/activity',{runId:null,operationId:'op',activity:{phase:'compacting',startedAt:Date.now(),updatedAt:Date.now()}});
    const result={label:pane.element.querySelector('.activity-label').textContent,stopVisible:!pane.element.querySelector('.stop-button').classList.contains('hidden'),failed:pane.element.querySelector('.failed-attempt').textContent,queue:pane.element.querySelector('.maintenance-queue').textContent};
    pane.element.querySelector('.stop-button').click();
    pane.event('session/compaction',{status:'cancelled',state:{...state,activeRunId:null,activeCompactionId:null,compactions:[],queuePaused:true}});
    pane.element.querySelector('.maintenance-queue button').click();
    result.calls=calls; result.separate=pane.messages.querySelectorAll('.message.assistant').length;
    pane.dispose(); return result;
  })()`);
  assert.equal(compactionUI.label, '正在整理上下文'); assert.equal(compactionUI.stopVisible, true);
  assert.ok(compactionUI.failed.includes('失败残片')); assert.ok(!compactionUI.failed.includes('成功回答'));
  assert.equal(compactionUI.separate, 2); assert.deepEqual(compactionUI.calls, ['/compaction','op','stop','resume']);
  assert.ok(compactionUI.queue.includes('正在整理上下文'));
  // C04: exercise the real renderer in two panes of the main window with isolated, synthetic state.
  const c04Manual = { ...restored, state: { ...restored.state, activeRunId: null, activeCompactionId: "c04-manual", queuePaused: false,
    compactions: [{ id: "c04-manual", status: "running", focus: "保留未完成工作" }] },
    transcript: [{ id: "c04-user", kind: "user", timestamp: "", text: "整理上下文，保留未完成工作。" },
      { id: "c04-assistant", kind: "assistant", timestamp: "", text: "已检查项目文件；接下来验证修改，不执行部署。" }],
    activity: { phase: "compacting", purpose: "summary", startedAt: Date.now(), updatedAt: Date.now() } };
  for (const target of [window]) await target.webContents.executeJavaScript(
    `window.sancho.desktopCommand('set_session', {sessionId:'${opened.session.id}',cwd:${JSON.stringify(workspace)}})`);
  await until(async () => await js("document.querySelector('.agent-pane.active')?.dataset.syncStatus === 'synced'"));
  for (const target of [window]) {
    notify(target, { method: "auth/changed", params: { loggedIn: true, email: "fixture@invalid.example" } });
    notify(target, { method: "session/updated", params: c04Manual });
  }
  await until(async () => (await Promise.all([window].map(target => target.webContents.executeJavaScript(
    `document.querySelector('.agent-pane.active .composer-model')?.disabled && document.querySelector('.agent-pane.active .composer-model-id')?.textContent === ${JSON.stringify(restored.config.model)} && document.querySelector('.agent-pane.active .pane-prompt')?.placeholder.includes('整理后处理')`)))).every(Boolean));
  const stopActivity = { phase: "stopping", startedAt: Date.now(), updatedAt: Date.now() };
  for (const target of [window]) notify(target, { method: "turn/activity", params: {
    sessionId: opened.session.id, runId: null, operationId: "c04-manual", activity: stopActivity,
  } });
  await until(async () => (await Promise.all([window].map(target => target.webContents.executeJavaScript(
    "document.querySelector('.agent-pane.active .activity-label')?.textContent.includes('正在停止') && document.querySelector('.agent-pane.active .stop-button')?.disabled && !document.querySelector('.agent-pane.active .stop-button')?.classList.contains('hidden')")))).every(Boolean));
  const savedNotice = { id: "c04-saved-notice", kind: "notice", text: "摘要已保存，后续执行已停止；排队输入仍保留。", timestamp: new Date().toISOString() };
  const c04Stopped = { ...restored, state: { ...restored.state, activeRunId: null, activeCompactionId: null, queuePaused: true,
    compactions: [{ id: "c04-manual", status: "completed", focus: "保留未完成工作" }] }, transcript: [...c04Manual.transcript, savedNotice] };
  for (const target of [window]) {
    notify(target, { method: "session/compaction", params: { sessionId: opened.session.id, operationId: "c04-manual", trigger: "manual", status: "completed", saved: true, stopped: true, notice: savedNotice, state: c04Stopped.state } });
    notify(target, { method: "session/updated", params: c04Stopped });
  }
  await until(async () => (await Promise.all([window].map(target => target.webContents.executeJavaScript(
    "document.querySelector('.agent-pane.active .composer-model')?.disabled === false && [...document.querySelectorAll('.agent-pane.active .message.notice')].filter(p=>p.textContent.includes('摘要已保存，后续执行已停止')).length===1 && document.querySelector('.agent-pane.active .maintenance-queue')?.textContent.includes('确认继续')")))).every(Boolean));
  await js("document.querySelector('.agent-pane.active .conversation').scrollTop=document.querySelector('.agent-pane.active .conversation').scrollHeight");
  await delay(150);
  await writeFile(resolve("build/qa/compaction-c04.png"), (await window.webContents.capturePage()).toPNG());
  for (const target of [window]) notify(target, { method: "auth/changed", params: { loggedIn: false } });
  const c04Lifecycle = await js(`(async () => {
    const {AgentPane} = await import('./pane.js');
    const actions={activate(){},save(){},submit:async()=>{},stop:async()=>{},command(){},copy(){},checkConnection(){}};
    const make=id=>new AgentPane({id,sessionId:'s',cwd:'/tmp',draft:'draft',scrollTop:0},actions);
    const a=make('c04-a'), b=make('c04-b'); document.body.append(a.element,b.element);
    const snapshot={session:{id:'s',title:'test',cwd:'/tmp'},state:{activeRunId:'run',activeCompactionId:null,phase:'sampling',compactions:[{id:'queued-cancel',status:'queued',focus:''}]},transcript:[],config:{model:'test',reasoningEffort:null}};
    a.apply(snapshot); b.apply(snapshot);
    const activity=phase=>({phase,startedAt:Date.now(),updatedAt:Date.now()});
    b.event('turn/activity',{sessionId:'s',runId:'run',activity:{...activity('executing_tool'),tool:'read_file'}});
    b.event('session/compaction',{sessionId:'s',operationId:'queued-cancel',trigger:'manual',status:'cancelled',state:{...snapshot.state,compactions:[]}});
    const queuedCancellationKeepsActivity=b.element.querySelector('.activity-label').textContent==='正在执行 read_file';
    a.event('session/compaction',{sessionId:'s',operationId:'old-manual',trigger:'manual',status:'completed',state:{activeRunId:null,activeCompactionId:null,phase:'completed',compactions:[]}});
    const oldManualIgnored=a.opened.state.activeRunId==='run' && a.opened.state.phase==='sampling';
    for(const pane of [a,b]){
      pane.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-1',trigger:'threshold',status:'running'});
      pane.event('turn/activity',{sessionId:'s',runId:'run',activity:activity('compacting')});
    }
    a.event('session/compaction',{sessionId:'other-session',runId:'run',operationId:'auto-1',trigger:'threshold',status:'failed',state:{activeRunId:null,phase:'failed'}});
    a.event('session/compaction',{sessionId:'s',runId:'old-run',operationId:'stale-auto',trigger:'threshold',status:'failed',state:{activeRunId:null,phase:'failed'}});
    a.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-2',trigger:'overflow',status:'running'});
    a.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-1',trigger:'threshold',status:'completed'});
    const staleIgnored=a.element.querySelector('.activity-label').textContent==='正在整理上下文' && a.opened.state.activeRunId==='run' && a.messages.querySelectorAll('.message.notice').length===0;
    const notice={id:'auto-2-notice',text:'自动整理已完成',kind:'notice',timestamp:''};
    a.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-2',trigger:'overflow',status:'completed',saved:true,notice});
    a.event('turn/activity',{sessionId:'s',runId:'run',activity:activity('waiting_model')});
    const waiting=a.element.querySelector('.activity-label').textContent==='等待模型响应';
    a.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-2',trigger:'overflow',status:'completed',saved:true,notice});
    const once=a.messages.querySelectorAll('.message.notice').length===1;
    a.event('session/compaction',{sessionId:'s',runId:'run',operationId:'auto-1',trigger:'threshold',status:'completed'});
    const supersededIgnored=a.messages.querySelectorAll('.message.notice').length===1;
    a.event('turn/activity',{sessionId:'s',runId:'run',activity:activity('stopping')});
    a.event('turn/activity',{sessionId:'s',runId:'run',activity:activity('waiting_model')});
    a.event('turn/text_delta',{sessionId:'s',runId:'run',delta:'late output'});
    const stopping=a.element.querySelector('.activity-label').textContent.includes('正在停止') && !a.messages.textContent.includes('late output');
    a.event('turn/aborted',{sessionId:'s',runId:'old-run'});
    const staleTerminalIgnored=a.opened.state.activeRunId==='run';
    a.event('turn/aborted',{sessionId:'s',runId:'run'});
    const independent=b.opened.state.activeRunId==='run' && snapshot.state.activeRunId==='run';
    a.apply({...snapshot,state:{activeRunId:null,activeCompactionId:null,phase:'aborted'},transcript:[notice]});
    const replay=a.messages.querySelectorAll('.message.notice').length===1 && a.prompt.value==='draft' && a.element.querySelector('.agent-activity').classList.contains('hidden');
    a.event('input/admitted',{sessionId:'s',messageId:'follow-1',message:'queued direction'});
    a.event('input/admitted',{sessionId:'s',messageId:'follow-1',message:'queued direction'});
    const admittedOnce=a.messages.querySelectorAll('.message.user').length===1;
    a.apply({...snapshot,state:{activeRunId:null,activeCompactionId:null,phase:'idle'},transcript:[{id:'input-follow-1',kind:'user',text:'queued direction',timestamp:''}]});
    a.event('turn/follow_up_started',{sessionId:'s',runId:'follow-run',inputId:'follow-1',message:'queued direction'});
    const resumedInputOnce=a.messages.querySelectorAll('.message.user').length===1 && a.messages.textContent.includes('queued direction');
    const manualState={activeRunId:null,activeCompactionId:'manual-a',phase:'completed',compactions:[{id:'manual-a',status:'running',focus:''},{id:'manual-b',status:'queued',focus:''}]};
    a.apply({...snapshot,state:manualState,transcript:[],activity:activity('compacting')});
    a.event('session/compaction',{sessionId:'s',operationId:'manual-b',trigger:'manual',status:'cancelled',state:{...manualState,compactions:[manualState.compactions[0],{id:'manual-b',status:'cancelled',focus:''}]}});
    const cancellingQueuedKeepsManual=a.opened.state.activeCompactionId==='manual-a' && a.element.querySelector('.activity-label').textContent==='正在整理上下文';
    a.event('session/compaction',{sessionId:'s',operationId:'manual-a',trigger:'manual',status:'failed',saved:true,stopped:true,state:{...manualState,activeCompactionId:null,queuePaused:true}});
    const failedSavedNotice=[...a.messages.querySelectorAll('.message.notice')].some(node=>node.textContent==='摘要已保存，但整理收尾未完成；后续执行已停止，请检查状态后继续。');
    a.dispose();b.dispose(); return {queuedCancellationKeepsActivity,oldManualIgnored,staleIgnored,waiting,once,supersededIgnored,stopping,staleTerminalIgnored,independent,replay,admittedOnce,resumedInputOnce,cancellingQueuedKeepsManual,failedSavedNotice};
  })()`);
  assert.deepEqual(c04Lifecycle, {queuedCancellationKeepsActivity:true,oldManualIgnored:true,staleIgnored:true,waiting:true,once:true,supersededIgnored:true,stopping:true,staleTerminalIgnored:true,independent:true,replay:true,admittedOnce:true,resumedInputOnce:true,cancellingQueuedKeepsManual:true,failedSavedNotice:true});
  await js("window.sancho.desktopCommand('save_snapshot')");
  await writeFile(join(root, "expected.json"), JSON.stringify({ paneId, draft: "draft survives restart", sessionId: opened.session.id,
    panes: await js("document.querySelectorAll('#pane-host .agent-pane').length"), tabs: await js("document.querySelectorAll('#window-tabs [role=tab]').length") }));
  // A05: real renderer -> preload allowlist -> stdio Host -> synthetic files only.
  const outputStore = new ToolOutputStore(process.env.SANCHO_HOME, "a05-ui-orphan");
  const savedOutput = await outputStore.write("a05-ui-output", "synthetic output for cleanup", 28, false, false);
  const metaPath = savedOutput.path.replace(/\.txt$/, ".json");
  const meta = JSON.parse(await readFile(metaPath, "utf8")); meta.createdAt = new Date(Date.now() - 40 * 86400000).toISOString();
  await writeFile(metaPath, JSON.stringify(meta));
  await js("document.getElementById('storage-button').click()");
  await until(async () => await js("Boolean(document.querySelector('.storage-settings .storage-entries')?.textContent.includes('a05-ui-output'))"));
  assert.equal(await js("document.querySelector('.storage-settings').textContent.includes('对话长期保留')"), true);
  await writeFile(resolve("build/qa/storage-a05.png"), (await window.webContents.capturePage()).toPNG());
  await js("window.confirm = () => true; [...document.querySelectorAll('.storage-settings button')].find(b=>b.textContent==='确认清理预览中的可清理项').click()");
  await until(async () => await js("document.querySelector('.storage-settings [role=alert]')?.textContent.includes('失败 0')"));
  await assert.rejects(readFile(savedOutput.path), { code: "ENOENT" });
  await js("document.querySelector('.storage-settings').close()");
  assert.deepEqual(failures, [], "no renderer errors");
  process.stdout.write(`Desktop UI checks passed. Test home: ${root}\n`);
  await cleanupTestKey();
  app.quit();
} catch (error) {
  const diagnosticWindow = BrowserWindow.getAllWindows()[0];
  if (diagnosticWindow && !diagnosticWindow.isDestroyed()) console.error("UI failure state:", await diagnosticWindow.webContents.executeJavaScript(`JSON.stringify([...document.querySelectorAll('.storage-settings')].map(d=>({open:d.open,text:d.textContent,buttons:[...d.querySelectorAll('button')].map(b=>({text:b.textContent,disabled:b.disabled}))})))`).catch(() => "unavailable"));
  const failedWindow = BrowserWindow.getAllWindows()[0];
  if (failedWindow) {
    await mkdir(resolve("build/qa"), {recursive:true});
    await writeFile(resolve("build/qa/multiplexer-failure.png"), (await failedWindow.webContents.capturePage()).toPNG());
    process.stderr.write(`${JSON.stringify(await failedWindow.webContents.executeJavaScript("[...document.querySelectorAll('.conversation')].map(el=>({height:el.clientHeight,scroll:el.scrollHeight,top:el.scrollTop,text:el.textContent.slice(0,80)}))"))}\n`);
  }
  process.stderr.write(`${error.stack}\nTest home: ${root}\n`);
  await cleanupTestKey();
  app.exit(1);
}
}

void main().catch((error) => { process.stderr.write(`${error.stack}\n`); app.exit(1); });

async function until(check) {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("Timed out waiting for UI condition");
}
