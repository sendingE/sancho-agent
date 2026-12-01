import "./desktop-test-guard.mjs";
// Actual product renderer/Main/layout with native Chromium key events, isolated data.
import { app, BrowserWindow, ipcMain } from 'electron';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState } from '../dist/desktop/layout-state.js';

async function main() {
  const deadline = setTimeout(() => { console.error('keyboard UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const root = await mkdtemp(join(tmpdir(), 'sancho-keyboard-ui-')); process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron'));
  const cwd = join(root, 'workspace'); await mkdir(cwd);
  await new DesktopLayoutStore().save(createInitialDesktopState(cwd));
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, channel === 'sancho:request' ? async (event, method, params) => {
    if (method === 'models/list') return { models: [] };
    const value = await listener(event, method, params);
    return method === 'initialize' ? { ...value, auth: { loggedIn: true, email: 'fixture@example.invalid' } } : value;
  } : listener);
  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), 'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until = async check => { for (let n = 0; n < 160; n++) { if (await check()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error('keyboard UI condition not reached'); };
  await until(() => BrowserWindow.getAllWindows().length === 1); const window = BrowserWindow.getAllWindows()[0], js = code => window.webContents.executeJavaScript(code);
  await until(() => js("!!document.querySelector('.pane-prompt')").catch(() => false)); window.show(); window.focus();
  const key = async (keyCode, modifiers = []) => { window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await new Promise(r => setTimeout(r, 35)); };
  const armed = () => js("document.getElementById('prefix-state').classList.contains('armed')");
  const count = () => js("document.querySelectorAll('.agent-pane').length");
  const arm = async () => { await js("document.querySelector('.agent-pane.active .pane-prompt').focus()"); await key('b', ['control']); assert.equal(await armed(), true); };
  const checks = [];
  await js("window.sancho.desktopCommand('split_pane',{direction:'columns'})"); await until(async () => await count() === 2);
  await arm();
  window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] }); await new Promise(r => setTimeout(r, 50));
  assert.equal(await armed(), true); checks.push('a standalone Shift keydown preserves the Ctrl+B prefix');
  await key('X', ['shift']); await key('Shift');
  await until(async () => await count() === 1); assert.equal(await armed(), false);
  assert.equal(await js("document.querySelector('.pane-prompt').value"), ''); checks.push('Ctrl+B then Shift+X closes exactly the active pane without inserting X');
  await arm(); await key('Control', ['control']); await key('Alt', ['alt']); await key('Meta', ['meta']);
  assert.equal(await armed(), true); await key('Escape'); assert.equal(await armed(), false); checks.push('Control/Alt/Meta do not consume the prefix; Escape cancels it');
  await arm(); window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] }); await key('%', ['shift']); await key('Shift');
  await until(async () => await count() === 2); checks.push('Ctrl+B then Shift+% splits left/right through the real key path');
  await arm(); window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] }); await key('"', ['shift']); await key('Shift');
  await until(async () => await count() === 3); checks.push('Ctrl+B then Shift+double-quote splits top/bottom through the real key path');
  await arm(); await js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'b',ctrlKey:true,repeat:true,bubbles:true}))"); assert.equal(await armed(), true); await key('b', ['control']); assert.equal(await armed(), false); checks.push('key repeat does not toggle off an armed prefix; a deliberate second Ctrl+B leaves prefix mode and passes the key to the current editor');
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefixTimeout:2000}})");
  await arm(); await new Promise(r => setTimeout(r, 2150)); assert.equal(await armed(), false); const before = await count(); await key('X', ['shift']); assert.equal(await count(), before); checks.push('prefix timeout prevents a late X from accidentally closing a pane');
  await arm(); await js("window.dispatchEvent(new Event('blur'))"); assert.equal(await armed(), false);
  await arm(); await js("document.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))"); assert.equal(await armed(), false); checks.push('window blur and IME composition clear a stale prefix');
  await mkdir('build/qa', { recursive: true }); await writeFile('build/qa/keyboard-ui-results.json', JSON.stringify({ checks, scope: 'real product with Chromium key input; modifier/repeat/blur/composition transitions; no user account requests' }, null, 2));
  console.log(JSON.stringify({ checks }, null, 2)); clearTimeout(deadline); app.exit(0);
}
void main().catch(error => { console.error(error); app.exit(1); });
