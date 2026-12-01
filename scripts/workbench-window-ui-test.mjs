import "./desktop-test-guard.mjs";
// Migration, reversible close, tab moves and full-process restart in the actual product.
import { app, BrowserWindow, dialog, ipcMain, Menu } from 'electron';
import { mkdtemp, mkdir, readFile, readdir, realpath, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createInitialDesktopState, createNativeWindow, createPane, createWorkspaceWindow, listPanes } from '../dist/desktop/layout-state.js';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { ClipStore } from '../dist/context/clip-store.js';
import { SessionController } from '../dist/runtime/session-controller.js';
import { FileEventJournal } from '../dist/runtime/event-journal.js';

const resultPath = resolve('build/qa/workbench-window-ui-results.json');
const delay = ms => new Promise(r => setTimeout(r, ms));
async function main() {
  const deadline = setTimeout(() => { console.error('workbench window UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const restart = process.argv.includes('--restore'); let root, expected;
  if (restart) { expected = JSON.parse(await readFile(resultPath, 'utf8')); root = expected.root; }
  else root = await mkdtemp(join(tmpdir(), 'sancho-workbench-window-'));
  assert.ok(root.includes('sancho-workbench-window-'));
  process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron'));
  await mkdir(join(root, 'workspace'), { recursive: true }); const cwd = await realpath(join(root, 'workspace')), store = new DesktopLayoutStore(); let ids, alternateCwd, duplicateNameCwd, removedCwd, newCwd;
  if (!restart) {
    const state = createInitialDesktopState(cwd), first = state.nativeWindows[0], aTab = first.windows[0], a = listPanes(aTab.root)[0], b = createPane(cwd, 'fixture-b');
    a.sessionId = 'fixture-a'; a.draft = '左边的未发送草稿'; b.draft = '右边原草稿';
    const clip = await new ClipStore(process.env.SANCHO_HOME).save({ kind: 'text', text: '关闭后仍应恢复的附件', source: { sessionId: a.sessionId, workspace: cwd } }); a.contextClipIds = [clip.id];
    aTab.root = { type: 'split', id: 'fixture-split', ratio: 0.6, direction: 'columns', first: a, second: b };
    const cTab = createWorkspaceWindow(cwd); const c = listPanes(cTab.root)[0]; c.sessionId = 'fixture-c'; c.draft = '第二个标签草稿'; first.windows.push(cTab);
    const second = createNativeWindow(cwd), dTab = second.windows[0], d = listPanes(dTab.root)[0]; d.sessionId = 'fixture-d'; d.draft = '原独立窗口草稿';
    state.nativeWindows.push(second); state.activeNativeWindowId = second.id;
    for (const id of ['fixture-a', 'fixture-b', 'fixture-c', 'fixture-d']) await new SessionController({ sessionId: id, cwd, journal: new FileEventJournal({ sessionId: id, directory: join(process.env.SANCHO_HOME, 'sessions') }) }).initialize();
    const folders = ['group-a/project', 'group-b/project', 'removed-project', 'new-project'];
    [alternateCwd, duplicateNameCwd, removedCwd, newCwd] = await Promise.all(folders.map(async name => {
      const path = join(root, name);
      await mkdir(path, { recursive: true });
      return realpath(path);
    }));
    for (const [id, folder] of [['fixture-recent-a', alternateCwd], ['fixture-recent-a2', alternateCwd], ['fixture-recent-b', duplicateNameCwd], ['fixture-removed', removedCwd]]) {
      await new SessionController({ sessionId: id, cwd: folder, journal: new FileEventJournal({ sessionId: id, directory: join(process.env.SANCHO_HOME, 'sessions') }) }).initialize();
    }
    await store.save(state); ids = { a: a.id, b: b.id, d: d.id, aTab: aTab.id, clip: clip.id };
  }
  const folderRequests = [];
  dialog.showOpenDialog = (owner, options) => new Promise(resolve => folderRequests.push({ owner, options, resolve }));
  const register = ipcMain.handle.bind(ipcMain), commandErrors = [], workspaceOpens = [], sessionOpens = [];
  ipcMain.handle = (channel, listener) => register(channel, channel === 'sancho:desktop-command' ? async (...args) => {
    if (args[1] === 'new_session') workspaceOpens.push(args[2]);
    try { return await listener(...args); } catch (error) { commandErrors.push(error.message); throw error; }
  } : channel === 'sancho:request' ? async (event, method, params) => {
    if (method === 'models/list') return { models: [] };
    if (method === 'session/open') sessionOpens.push(params?.cwd);
    const value = await listener(event, method, params);
    return method === 'initialize' ? { ...value, auth: { loggedIn: true, email: 'fixture@example.invalid' } } : value;
  } : listener);
  const packed = process.argv[2] && process.argv[2] !== '--restore' ? resolve(process.argv[2]) : undefined;
  await import(packed ? pathToFileURL(join(packed, 'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until = async check => { for (let n = 0; n < 200; n++) { if (await check()) return; await delay(25); } throw new Error('workbench window condition not reached'); };
  await until(() => BrowserWindow.getAllWindows().length === 1); const window = BrowserWindow.getAllWindows()[0], js = code => window.webContents.executeJavaScript(code);
  await until(() => js("!!document.querySelector('.pane-prompt')").catch(() => false));
  const state = async () => (await js('window.sancho.desktopState()')).state;
  const signature = value => ({ windows: value.nativeWindows, closedViews: value.closedViews ?? [] });
  const checks = restart ? [...expected.checks] : [];
  if (restart) {
    await until(async () => (await state()).nativeWindows[0].windows.every(tab => listPanes(tab.root).every(p => Boolean(p.sessionId))));
    assert.deepEqual(signature(await state()), expected.layout);
    checks.push('fresh Electron/Runtime Host process restores one main window, every tab/split/draft/attachment and closed-view history');
  } else {
    let current = await state(); assert.equal(current.nativeWindows.length, 1); assert.equal(current.nativeWindows[0].windows.length, 3);
    assert.equal(current.nativeWindows[0].windows.flatMap(tab => listPanes(tab.root)).length, 4);
    assert.equal(await js("document.querySelector('.pane-prompt').value"), '原独立窗口草稿');
    const snapshots = await readdir(store.snapshotsDirectory); assert.ok(snapshots.length);
    const prior = JSON.parse(await readFile(join(store.snapshotsDirectory, snapshots[0]), 'utf8')); assert.equal(prior.nativeWindows.length, 2);
    checks.push('historical native windows migrate to internal tabs with active draft preserved and a pre-migration snapshot');
    await js("window.sancho.desktopCommand('kill_pane')"); await until(() => js("!document.getElementById('restore-view').disabled"));
    await js("document.getElementById('restore-view').click()");
    await until(() => js(`!!document.querySelector('[data-pane-id="${ids.d}"] .pane-prompt')`));
    assert.equal(await js("document.querySelector('.pane-prompt').value"), '原独立窗口草稿'); checks.push('closing the final pane and restoring replaces its untouched placeholder without an extra pane');
    await js("document.querySelector('.workspace-tab.selected .tab-close').click()"); await until(async () => (await state()).nativeWindows[0].windows.length === 2);
    // webContents.sendInputEvent bypasses macOS menu accelerators. Exercise the
    // actual native menu callback here; OS Cmd+Shift+T is separately verified by CUA.
    const restore = Menu.getApplicationMenu().items.flatMap(item => item.submenu?.items ?? []).find(item => item.accelerator === 'CmdOrCtrl+Shift+T');
    assert.ok(restore); restore.click(restore, window, { triggeredByAccelerator: true });
    await until(async () => (await state()).nativeWindows[0].windows.length === 3);
    checks.push('closing a tab preserves its draft and its native menu restore command restores it');
    current = await state(); const index = current.nativeWindows[0].windows.findIndex(tab => tab.id === ids.aTab);
    await js(`window.sancho.desktopCommand('select_window',{index:${index}})`);
    await until(() => js(`!!document.querySelector('[data-pane-id="${ids.a}"] .context-reference')`));
    await js(`window.sancho.desktopCommand('kill_pane',{paneId:${JSON.stringify(ids.a)}})`);
    await until(() => js(`!!document.querySelector('[data-pane-id="${ids.b}"] .pane-prompt')`));
    await js(`(()=>{const p=document.querySelector('[data-pane-id="${ids.b}"] .pane-prompt');p.value='关闭其他分屏后继续编辑';p.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await js("document.getElementById('restore-view').click()");
    await until(() => js(`!!document.querySelector('[data-pane-id="${ids.a}"] .context-reference')`));
    assert.equal(await js(`document.querySelector('[data-pane-id="${ids.b}"] .pane-prompt').value`), '关闭其他分屏后继续编辑');
    assert.equal(await js(`document.querySelector('[data-pane-id="${ids.a}"] .pane-prompt').value`), '左边的未发送草稿');
    checks.push('pane restore retains original attachments and never rolls back edits in the surviving pane');
    await js("window.sancho.desktopCommand('break_pane')"); await until(async () => (await state()).nativeWindows[0].windows.length === 4);
    assert.equal(BrowserWindow.getAllWindows().length, 1); assert.equal(await js("document.querySelector('.pane-prompt').value"), '左边的未发送草稿');
    await js("document.getElementById('join-tab').click()"); await until(async () => (await state()).nativeWindows[0].windows.length === 3);
    current = await state(); assert.equal(current.nativeWindows[0].windows.flatMap(tab => listPanes(tab.root)).length, 4);
    checks.push('moving to a new tab and merging tabs retain all panes and create no additional native chat window');
    await js("document.querySelector('.workspace-tab.selected [role=tab]').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))");
    await until(() => js("document.getElementById('rename-tab-dialog').open"));
    await js("document.getElementById('rename-tab-input').value='资料与聊天';document.getElementById('rename-tab-form').requestSubmit()");
    await until(async () => (await state()).nativeWindows[0].windows.some(tab => tab.name === '资料与聊天'));
    checks.push('tab names are editable in an accessible product dialog');
    const activeBefore = await state(), activeTab = activeBefore.nativeWindows[0].windows.find(tab => tab.id === activeBefore.nativeWindows[0].activeWindowId);
    const activePane = listPanes(activeTab.root).find(pane => pane.id === activeTab.activePaneId);
    const draftBefore = activePane.draft, clipsBefore = activePane.contextClipIds ?? [];
    await js(`window.sancho.desktopCommand('set_session',{sessionId:'fixture-new',paneId:${JSON.stringify(activePane.id)}})`);
    await until(() => js(`document.querySelector('[data-pane-id="${activePane.id}"] .pane-prompt').value===''`));
    await js(`(()=>{const p=document.querySelector('[data-pane-id="${activePane.id}"] .pane-prompt');p.value='新会话自己的草稿';p.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await js(`window.sancho.desktopCommand('set_session',{sessionId:${JSON.stringify(activePane.sessionId)},paneId:${JSON.stringify(activePane.id)}})`);
    await until(() => js(`document.querySelector('[data-pane-id="${activePane.id}"] .pane-prompt').value===${JSON.stringify(draftBefore)}`));
    const afterSwitch = await state(), restoredPane = listPanes(afterSwitch.nativeWindows[0].windows.find(tab => tab.id === activeTab.id).root).find(pane => pane.id === activePane.id);
    assert.deepEqual(restoredPane.contextClipIds ?? [], clipsBefore); assert.equal(restoredPane.sessionViews['fixture-new'].draft, '新会话自己的草稿');
    checks.push('switching sessions isolates each draft and attachments, then restores the original on return');
    const active = async () => {
      const native = (await state()).nativeWindows[0];
      const tab = native.windows.find(tab => tab.id === native.activeWindowId);
      return { tab, count: native.windows.length, pane: listPanes(tab.root).find(pane => pane.id === tab.activePaneId) };
    };
    const openWorkspaceChoice = async () => {
      await js("document.getElementById('new-task').click()");
      await until(() => js("!!document.querySelector('#new-session-dialog[open]')"));
    };
    const clickChoice = expression => js(`Array.from(document.querySelectorAll('#new-session-dialog .workbench-choice')).find(row => ${expression}).click()`);
    const clickRecent = folder => clickChoice(`row.querySelector('small').textContent.endsWith(${JSON.stringify(folder)})`);
    // Earlier close/restore operations can still finish opening placeholder journals in
    // unrelated tabs. Check the request that would create a session in this workspace.
    const original = await active(), originalTabs = original.count;
    await openWorkspaceChoice();
    if (process.env.SANCHO_WORKSPACE_CHOOSER_QA_PNG) {
      await writeFile(process.env.SANCHO_WORKSPACE_CHOOSER_QA_PNG, (await window.webContents.capturePage()).toPNG());
    }
    const rows = await js("Array.from(document.querySelectorAll('#new-session-dialog .workbench-choice'), row => ({ id: row.dataset.id, detail: row.title }))");
    assert.equal(rows.find(row => row.id === 'current').detail, cwd);
    assert.equal(rows.filter(row => row.detail === alternateCwd).length, 1);
    assert.equal(rows.filter(row => row.detail === duplicateNameCwd).length, 1);
    assert.equal(rows.filter(row => row.detail === cwd).length, 1);
    assert.equal(await js("Array.from(document.querySelectorAll('#new-session-dialog .workbench-choice small')).every(detail => detail.scrollWidth <= detail.clientWidth)"), true);
    await js("document.querySelector('#new-session-dialog .workbench-dialog-close').click()");
    await until(() => js("!document.getElementById('new-session-dialog')"));
    assert.deepEqual(await active(), original);
    assert.equal(workspaceOpens.length, 0);
    for (const [keyCode, character] of [['Return', '\r'], ['Space', ' ']]) {
      await openWorkspaceChoice();
      await js("document.querySelector('#new-session-dialog .workbench-dialog-close').focus()");
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      window.webContents.sendInputEvent({ type: 'char', keyCode: character });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
      await until(() => js("!document.getElementById('new-session-dialog')"));
      assert.deepEqual(await active(), original);
      assert.equal(workspaceOpens.length, 0);
    }
    checks.push('New session shows the current path and deduplicates recent directories by full path; mouse cancel and keyboard Close create no tab or session');
    await openWorkspaceChoice();
    await clickChoice("row.dataset.id === 'browse'");
    await until(() => folderRequests.length === 1);
    const firstFolderRequest = folderRequests.shift();
    assert.equal(firstFolderRequest.owner, window);
    assert.deepEqual(firstFolderRequest.options.properties, ['openDirectory', 'createDirectory']);
    firstFolderRequest.resolve({ canceled: true, filePaths: [] });
    await delay(40);
    assert.deepEqual(await active(), original);
    assert.equal(workspaceOpens.length, 0);
    checks.push('canceling the native directory chooser leaves the current tab, session and draft intact');
    await rmdir(removedCwd);
    await openWorkspaceChoice();
    await clickRecent(removedCwd);
    await until(() => js("document.getElementById('toast').textContent.includes('Workspace folder is unavailable')"));
    assert.match(commandErrors.pop(), /Workspace folder is unavailable/);
    assert.deepEqual(await active(), original);
    assert.deepEqual(workspaceOpens.map(operation => operation.cwd), [removedCwd]);
    assert.equal(sessionOpens.includes(removedCwd), false);
    checks.push('a missing recent directory reports an error before any layout or journal change');
    await openWorkspaceChoice();
    await clickChoice("row.dataset.id === 'current'");
    await until(async () => { const { pane } = await active(); return pane.sessionId && pane.sessionId !== original.pane.sessionId; });
    const currentWorkspaceSession = await active();
    assert.equal(currentWorkspaceSession.count, originalTabs);
    assert.equal(currentWorkspaceSession.pane.id, original.pane.id);
    assert.equal(currentWorkspaceSession.pane.cwd, cwd);
    assert.equal(currentWorkspaceSession.pane.sessionViews[original.pane.sessionId].draft, original.pane.draft);
    await js(`window.sancho.desktopCommand('set_session', { sessionId: ${JSON.stringify(original.pane.sessionId)} })`);
    await until(() => js(`document.querySelector('[data-pane-id="${original.pane.id}"] .pane-prompt').value === ${JSON.stringify(original.pane.draft)}`));
    await openWorkspaceChoice();
    await clickRecent(alternateCwd);
    await until(async () => { const { pane } = await active(); return pane.cwd === alternateCwd && Boolean(pane.sessionId); });
    assert.equal((await active()).count, originalTabs + 1);
    assert.equal((await active()).pane.draft, '');
    const sourcePane = listPanes((await state()).nativeWindows[0].windows.find(tab => tab.id === original.tab.id).root).find(pane => pane.id === original.pane.id);
    assert.equal(sourcePane.sessionId, original.pane.sessionId);
    assert.equal(sourcePane.draft, original.pane.draft);
    checks.push('same workspace starts in the current pane; a different recent workspace opens in a new tab and preserves the source draft');
    await openWorkspaceChoice();
    await clickChoice("row.dataset.id === 'browse'");
    await until(() => folderRequests.length === 1);
    await js(`window.sancho.desktopCommand('select_window', { targetWindowId: ${JSON.stringify(original.tab.id)} })`);
    await until(async () => (await active()).tab.id === original.tab.id);
    folderRequests.shift().resolve({ canceled: false, filePaths: [newCwd] });
    await until(() => js("document.getElementById('toast').textContent.includes('The original pane or session changed')"));
    assert.equal((await active()).count, originalTabs + 1);
    await js("document.getElementById('workspace-button').click()");
    await until(() => folderRequests.length === 1);
    folderRequests.shift().resolve({ canceled: false, filePaths: [newCwd] });
    await until(async () => { const { pane } = await active(); return pane.cwd === newCwd && Boolean(pane.sessionId); });
    assert.equal((await active()).count, originalTabs + 2);
    checks.push('a late folder result cannot replace a different active view; the toolbar folder picker opens the selected workspace in a new tab');
    await js("window.sancho.desktopCommand('kill_pane')"); await until(() => js("!document.getElementById('restore-view').disabled"));
    await js("window.sancho.desktopCommand('save_snapshot')");
  }
  await mkdir('build/qa', { recursive: true });
  assert.deepEqual(commandErrors, [], 'no stale pane ownership errors during migration, moves, restore or navigation');
  await writeFile('build/qa/workbench-window-ui.png', (await window.webContents.capturePage()).toPNG());
  await writeFile(resultPath, JSON.stringify({ root, checks, layout: signature(await state()), scope: 'actual product Main/renderer/IPC/storage, isolated historical layout, Chromium shortcut; zero account requests' }, null, 2));
  console.log(JSON.stringify({ root, checks }, null, 2)); clearTimeout(deadline); app.quit();
}
void main().catch(error => { console.error(error); app.exit(1); });
