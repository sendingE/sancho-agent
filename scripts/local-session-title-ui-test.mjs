import "./desktop-test-guard.mjs";
// Real product Main/preload/renderer/stdio; the existing offline child fixture
// holds the provider response so title timing is tested independently of replies.
import { app, BrowserWindow, ipcMain } from 'electron';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState, createPane } from '../dist/desktop/layout-state.js';
import { SessionController } from '../dist/runtime/session-controller.js';
import { FileEventJournal } from '../dist/runtime/event-journal.js';

async function main() {
  const deadline = setTimeout(() => { console.error('Local title UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const root = await mkdtemp(join(tmpdir(), 'sancho-local-title-ui-'));
  process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron'));
  await mkdir(join(root, 'workspace')); const cwd = await realpath(join(root, 'workspace'));
  const sessionId = 'local-title-ui';
  const controller = new SessionController({ sessionId, cwd, journal: new FileEventJournal({ sessionId, directory: join(process.env.SANCHO_HOME, 'sessions') }) }); await controller.initialize();
  const state = createInitialDesktopState(cwd), tab = state.nativeWindows[0].windows[0], left = tab.root, right = createPane(cwd, sessionId);
  left.sessionId = sessionId; left.draft = 'Left draft is retained'; right.draft = 'Right draft is retained';
  tab.root = { type: 'split', id: crypto.randomUUID(), direction: 'columns', ratio: .5, first: left, second: right };
  await new DesktopLayoutStore().save(state);
  if (typeof DesktopLayoutStore.prototype.saveLanguage === 'function') await new DesktopLayoutStore().saveLanguage('zh-CN');
  let child, requestId = 0; const pending = new Map(), requests = [], events = [];
  const spawn = childProcess.spawn;
  childProcess.spawn = function (executable, args, options) {
    if (args?.[0]?.endsWith('/runtime-host/main.js')) {
      child = spawn(executable, [resolve('scripts/fixtures/local-session-title-host.mjs'), ...args.slice(1)], options);
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
        const value = JSON.parse(line); if (value.method) events.push(value);
        const waiter = pending.get(value.id); if (waiter) { pending.delete(value.id); value.error ? waiter.reject(new Error(value.error.message)) : waiter.resolve(value.result); }
      }); return child;
    }
    return spawn(executable, args, options);
  }; syncBuiltinESMExports();
  const rpc = (method, params = {}) => new Promise((resolve, reject) => { const id = `local-title-${++requestId}`; pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, channel === 'sancho:request' ? async (event, method, params) => {
    requests.push(method); const result = await listener(event, method, params);
    return method === 'initialize' ? { ...result, auth: { loggedIn: true, email: 'fixture@example.invalid' } } : result;
  } : listener);
  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), 'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until = async check => { for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('Local title UI condition not met'); };
  await until(() => BrowserWindow.getAllWindows().length === 1); const window = BrowserWindow.getAllWindows()[0], js = code => window.webContents.executeJavaScript(code);
  const ready = () => js("document.querySelectorAll('.agent-pane').length===2 && [...document.querySelectorAll('.agent-pane')].every(pane=>pane.dataset.syncStatus ? pane.dataset.syncStatus==='synced' : pane.querySelector('.pane-title')?.textContent!=='Opening session…')").catch(() => false);
  const titles = () => js("[...document.querySelectorAll('.pane-title')].map(element=>element.textContent)");
  const finish = async text => { const count = events.filter(event => event.method === 'turn/completed').length; await rpc('test/delta', { text }); await rpc('test/finish'); await until(() => events.filter(event => event.method === 'turn/completed').length > count); };
  const checks = []; await until(ready);
  assert.deepEqual(await titles(), ['新会话', '新会话']);
  await rpc('turn/start', { sessionId, message: '本地标题\n 首条' }); await until(async () => (await rpc('test/state')).waiting);
  await until(async () => (await titles()).every(title => title === '本地标题 首条'));
  assert.equal(events.some(event => event.method === 'turn/completed'), false);
  assert.match(await js("document.querySelector('.workspace-tab [role=tab]').textContent"), /本地标题 首条/);
  assert.match(await js("document.querySelector('.session-title').textContent"), /本地标题 首条/);
  assert.deepEqual(await js("[...document.querySelectorAll('.pane-prompt')].map(element=>element.value)"), ['Left draft is retained', 'Right draft is retained']);
  checks.push('first saved text updates both panes, sidebar and tab while the only provider response is still held; drafts remain independent');
  await finish('First synthetic reply'); window.webContents.reload(); await until(ready);
  assert.deepEqual(await titles(), ['本地标题 首条', '本地标题 首条']); assert.equal((await rpc('test/state')).calls, 1);
  checks.push('response completion and reload preserve the saved first title without any naming request');
  const manual = (await rpc('session/create', { cwd })).session.id;
  await js(`window.sancho.desktopCommand('set_session',${JSON.stringify({ paneId: left.id, sessionId: manual, cwd })})`); await until(ready);
  await until(async () => (await titles())[0] === '新会话');
  await rpc('session/rename', { sessionId: manual, title: '手动名称优先' }); await until(async () => (await titles())[0] === '手动名称优先');
  await rpc('turn/start', { sessionId: manual, message: '不能覆盖手动名称' }); await until(async () => (await rpc('test/state')).waiting);
  assert.equal((await titles())[0], '手动名称优先'); await finish('Second synthetic reply');
  window.webContents.reload(); await until(ready); assert.equal((await titles())[0], '手动名称优先');
  checks.push('manual naming before first input is shown immediately and survives the first response and reload');
  const attachment = (await rpc('session/create', { cwd })).session.id, clip = await rpc('context/save', { kind: 'text', text: 'Attached material must not name a session' });
  await js(`window.sancho.desktopCommand('set_session',${JSON.stringify({ paneId: left.id, sessionId: attachment, cwd })})`); await until(ready);
  await until(async () => (await titles())[0] === '新会话');
  await rpc('turn/start', { sessionId: attachment, message: '', contextClipIds: [clip.id] }); await until(async () => (await rpc('test/state')).waiting);
  assert.equal((await titles())[0], '新会话'); await finish('Attachment reply');
  await rpc('turn/start', { sessionId: attachment, message: 'Later text still keeps the default name' }); await until(async () => (await rpc('test/state')).waiting); await finish('Later reply');
  window.webContents.reload(); await until(ready); assert.equal((await titles())[0], '新会话');
  checks.push('attachment-only first input stays default after later text and reload');
  assert.equal(requests.filter(method => method === 'session/title/generate').length, 0);
  const calls = (await rpc('test/state')).calls; assert.equal(calls, 4);
  assert.deepEqual(await rpc('session/title/generate', { sessionId: manual }), { scheduled: false }); assert.equal((await rpc('test/state')).calls, calls);
  checks.push('renderer sends zero naming RPCs and the legacy endpoint adds neither provider calls nor a scheduled task');
  await mkdir('build/qa/issue9-local-titles', { recursive: true });
  const result = { checks, simulatedProviderCalls: calls, auxiliaryNamingRpcCalls: 0, auxiliaryNamingModelCalls: 0, realModelRequests: 0, scope: 'actual product Main/preload/renderer/stdio/RuntimeHost with controlled offline provider and isolated home; source-built UI, not personal App or a signed release' };
  await writeFile('build/qa/issue9-local-titles/ui-results.json', JSON.stringify(result, null, 2) + '\n'); console.log(JSON.stringify(result, null, 2)); clearTimeout(deadline); app.quit();
}
void main().catch(error => { console.error(error); app.exit(1); });
