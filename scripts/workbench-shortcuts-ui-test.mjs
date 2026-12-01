import "./desktop-test-guard.mjs";
// Product Main + renderer, private Host/data; no account or model requests.
import { app, BrowserWindow, ipcMain,Menu } from 'electron';
import { mkdtemp, mkdir, writeFile,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import{pathToFileURL}from'node:url';
import assert from 'node:assert/strict';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import{CopyBufferStore}from'../dist/desktop/copy-buffer-store.js';
import { createInitialDesktopState, createPane } from '../dist/desktop/layout-state.js';
async function main() {
  const deadline = setTimeout(() => { console.error('workbench shortcuts UI deadline'); app.exit(1); }, 75_000); deadline.unref();
  if(process.argv[2]){const license=await readFile(join(resolve(process.argv[2]),'assets/licenses/tmux-copy-keys-ISC.txt'),'utf8');assert.ok(license.includes('Copyright'));assert.ok(license.includes('THE SOFTWARE IS PROVIDED'));}
  const root = await mkdtemp(join(tmpdir(), 'sancho-shortcuts-ui-')); process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron'));
  const cwd = join(root, 'workspace'); await mkdir(cwd);
  const state = createInitialDesktopState(cwd), tab = state.nativeWindows[0].windows[0], a = createPane(cwd, 'fixture-a'), b = createPane(cwd, 'fixture-b'), c = createPane(cwd, 'fixture-c');
  a.draft = 'draft-A'; b.draft = 'draft-B'; c.draft = 'draft-C'; tab.root = { type: 'split', id: 'rows', direction: 'rows', ratio: .5, first: { type: 'split', id: 'cols', direction: 'columns', ratio: .5, first: a, second: b }, second: c }; tab.activePaneId = a.id;
  await new DesktopLayoutStore().save(state);await new CopyBufferStore().save("saved fragment");
  let turns = 0, blockedQuit = false;
  const register = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => register(channel, channel === 'sancho:request' ? async (event, method, params) => {
    if (method === 'models/list') return { models: [] };
    if (method === 'session/title/generate') return { scheduled: false };
    if (method.startsWith('turn/')) { turns++; throw new Error('model requests disabled in shortcut test'); }
    return listener(event, method, params);
  } : listener);
  app.on('before-quit', event => { if (blockedQuit) { event.preventDefault(); console.error('prefix failed to block application quit accelerator'); app.exit(1); } });
  await import(process.argv[2]?pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href:'../dist/desktop/main.js');
  let testWindow;const diagnostics=async()=>testWindow?.webContents.executeJavaScript("JSON.stringify({focus:document.hasFocus(),active:document.activeElement?.closest('.agent-pane')?.dataset.paneId,prefix:document.getElementById('prefix-state')?.textContent,selection:document.querySelector('.agent-pane.active .pane-prompt')?.selectionStart,toast:document.getElementById('toast')?.textContent})")??'no window';
  const until = async check => { for (let n = 0; n < 160; n++) { if (await check()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error('shortcut UI condition not reached: '+await diagnostics().catch(()=> 'unavailable')); };
  await until(() => BrowserWindow.getAllWindows().length === 1); const window = BrowserWindow.getAllWindows()[0];testWindow=window;const js = code => window.webContents.executeJavaScript(code);
  await until(() => js("document.querySelectorAll('.pane-prompt').length===3 && [...document.querySelectorAll('.pane-prompt')].every(p=>p.value.startsWith('draft-'))").catch(() => false));
  window.show();app.focus({steal:true}); window.focus();window.webContents.focus(); await until(() => js('document.hasFocus()'));
  const key = async (keyCode, modifiers = [],text=false) => { window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });if(text)window.webContents.sendInputEvent({type:'char',keyCode,modifiers}); window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await new Promise(r => setTimeout(r, 45)); };
  let menuIgnored=false,lastDownPrevented=false;
  const ignore=window.webContents.setIgnoreMenuShortcuts.bind(window.webContents);window.webContents.setIgnoreMenuShortcuts=value=>{menuIgnored=value;ignore(value)};
  window.webContents.on('before-input-event',(event,input)=>{if(input.type==='keyDown')lastDownPrevented=event.defaultPrevented;});
  const armed = () => js("document.getElementById('prefix-state').classList.contains('armed')");
  const layout = async () => (await js('window.sancho.desktopState()')).state.nativeWindows[0];
  const current = async () => { const n = await layout(); return n.windows.find(t => t.id === n.activeWindowId); };
  const focus = async pane => { await js(`window.sancho.desktopCommand('activate_pane',{paneId:${JSON.stringify(pane.id)}})`); await js(`document.querySelector('[data-pane-id="${pane.id}"] .pane-prompt').focus()`); };
  const arm = async () => { await key('b', ['control']); assert.equal(await armed(), true);assert.equal(menuIgnored,true);assert.equal(lastDownPrevented,true); };
  const stroke = async (k, modifiers = []) => { await arm(); await key(k, modifiers); };
  const checks = [];const check=message=>{checks.push(message);console.log("PASS:",message);};
  await focus(a); await stroke('Right'); await until(async () => (await current()).activePaneId === b.id);
  assert.equal(await js('document.activeElement.closest(".agent-pane")?.dataset.paneId'), b.id); check('T-layout Right selects adjacent B and focuses B composer, not diagonal C');
  await key('Down'); await until(async () => (await current()).activePaneId === c.id); check('repeat window handles a subsequent direction from latest Main state');
  const editBefore=await js("(()=>{const p=document.querySelector('.agent-pane.active .pane-prompt');return{value:p.value,start:p.selectionStart,end:p.selectionEnd}})()");await key('v',[],true);const typed=editBefore.value.slice(0,editBefore.start)+'v'+editBefore.value.slice(editBefore.end);assert.equal(await js("document.querySelector('.agent-pane.active .pane-prompt').value"),typed);
  await key('Right'); assert.equal((await current()).activePaneId, c.id);assert.equal(await js("document.querySelector('.agent-pane.active .pane-prompt').selectionStart"),Math.min(typed.length,editBefore.start+2)); check('ordinary char input preserves surrounding draft, ends repeat, and Right edits its caret rather than changing panes');
  const middleBefore=await js("(()=>{const p=document.querySelector('.agent-pane.active .pane-prompt'),r=document.querySelector('.agent-pane.active .conversation').getBoundingClientRect();return{value:p.value,start:p.selectionStart,end:p.selectionEnd,x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()");
  window.webContents.sendInputEvent({type:'mouseDown',x:middleBefore.x,y:middleBefore.y,button:'middle',clickCount:1});window.webContents.sendInputEvent({type:'mouseUp',x:middleBefore.x,y:middleBefore.y,button:'middle',clickCount:1});
  const middleExpected=middleBefore.value.slice(0,middleBefore.start)+'saved fragment'+middleBefore.value.slice(middleBefore.end);await until(()=>js("document.querySelector('.agent-pane.active .pane-prompt').value==="+JSON.stringify(middleExpected)));check('middle click inserts local copy buffer at current draft caret without sending or reading the system clipboard');
  await focus(a); await stroke('z'); assert.equal((await current()).zoomedPaneId, a.id);
  await stroke('Right'); await until(async () => (await current()).activePaneId === b.id && (await current()).zoomedPaneId === null); assert.equal(await js('document.activeElement.closest(".agent-pane")?.dataset.paneId'),b.id);check('zoom navigation uses full logical tree, reveals and focuses actual target without old focus reactivating A');
  const accelerator = process.platform === 'darwin' ? ['meta'] : ['control'];
  let closes = 0; const guardClose = e => { closes++; e.preventDefault(); }; window.on('close', guardClose);
  await js("window.pasteEvents=0;document.addEventListener('paste',e=>{window.pasteEvents++;e.preventDefault();e.stopImmediatePropagation()},{capture:true})");
  const tabCount = (await layout()).windows.length;
  for (const chord of ['w','t','q','v']) { blockedQuit = true; await stroke(chord, accelerator);assert.equal(lastDownPrevented,true); blockedQuit = false; }
  assert.equal(closes, 0); assert.equal((await layout()).windows.length, tabCount); assert.equal(await js('window.pasteEvents'), 0); window.off('close', guardClose);
  check('prefix prevents Chromium keys and applies menu shielding for app close/new-tab/quit/paste chords; fixture avoids clipboard access');
  await stroke('t', accelerator); await key('t', accelerator);assert.equal(menuIgnored,false);assert.equal(lastDownPrevented,false);await new Promise(r=>setTimeout(r,100));
  const syntheticNativeMenuDelivery=(await layout()).windows.length===tabCount+1;
  if(!syntheticNativeMenuDelivery){const item=Menu.getApplicationMenu().items.flatMap(item=>item.submenu?.items??[]).find(item=>item.accelerator==='CmdOrCtrl+T');assert.ok(item);item.click(item,window,{triggeredByAccelerator:true});}
  await until(async () => (await layout()).windows.length === tabCount + 1); check('ordinary chord is no longer prevented and menu shielding is released; native new-tab callback creates a tab (OS physical accelerator remains separate)');
  await js(`window.sancho.desktopCommand('select_window',{index:0})`); await focus(a);
  await stroke('[');await until(()=>js("Boolean(document.querySelector('.agent-pane.active .copy-surface'))"));
  const observed=[];const probe=(event,input)=>{if(input.type==='keyDown')observed.push({ignored:menuIgnored,prevented:event.defaultPrevented});event.preventDefault();};
  window.webContents.on('before-input-event',probe);
  try{await key('w',accelerator);assert.deepEqual(observed.pop(),{ignored:false,prevented:false});await key('c',accelerator);assert.deepEqual(observed.pop(),{ignored:true,prevented:false});}finally{window.webContents.off('before-input-event',probe);}
  await stroke('t');await until(()=>js("document.activeElement.classList.contains('workbench-clock')"));
  window.webContents.on('before-input-event',probe);
  try{await key('c',accelerator);assert.deepEqual(observed.pop(),{ignored:false,prevented:false});}finally{window.webContents.off('before-input-event',probe);}
  await key('q');await until(()=>js("!document.querySelector('.workbench-clock')&&document.activeElement.classList.contains('copy-viewport')"));await key('q');await until(()=>js("!document.querySelector('.copy-surface')"));
  check('copy owns only its bindings; top clock releases copy menu masking and restores reader focus on exit (late probe prevents native actions)');
  await arm(); await key('Shift', ['shift']); assert.equal(await armed(), true); await key('X', ['shift']);
  await until(async () => !JSON.stringify((await current()).root).includes(a.id));
  await js("window.sancho.desktopCommand('restore_view')"); await until(async () => JSON.stringify((await current()).root).includes(a.id));
  check('standalone Shift preserves prefix; Shift+X closes and restores the original pane data');
  await focus(b); const view = await current();
  for (let i = 1; i <= 7; i++) { await stroke(String(i), ['alt']); assert.equal((await current()).layoutName, ['even-horizontal','even-vertical','main-horizontal','main-vertical','tiled','main-horizontal-mirrored','main-vertical-mirrored'][i-1]); }
  assert.equal((await current()).activePaneId, b.id); assert.deepEqual([...((await current()).paneOrder ?? [])].sort(), [a.id,b.id,c.id].sort()); check('all seven Alt+number layouts preserve active pane and logical pane identities');
  await stroke('?'); await until(() => js("document.getElementById('help-dialog').open")); assert.equal(await armed(), false); await key('b', ['control']); assert.equal(await armed(), false); await key('Escape');
  check('modal dialog cancels prefix and does not arm background workspace shortcuts');
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefixTimeout:80}})"); await arm(); await new Promise(r => setTimeout(r, 120)); assert.equal(await armed(), false);
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefixTimeout:0}})"); await arm(); await new Promise(r => setTimeout(r, 2100)); assert.equal(await armed(), true); await key('Escape'); check('configured timeout expires in Main; default no-timeout survives over two seconds');
  await arm(); await js("document.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))"); await until(async () => !await armed()); await js("document.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))");
  await arm(); window.hide(); await until(async () => !await armed()); window.show();app.focus({steal:true}); window.focus();window.webContents.focus(); check('IME transition and native hide/blur clear prefix and menu shielding');
  await focus(b);
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefix:'C-a'}})");
  await js("document.querySelector('.agent-pane.active .pane-prompt').setSelectionRange(3,3)");await key('a',['control']);await key('a',['control']);
  await until(()=>js("document.querySelector('.agent-pane.active .pane-prompt').selectionStart===0"));
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefix:'Space'}})");
  const beforeSpace=await js("document.querySelector('.agent-pane.active .pane-prompt').value");await key('Space');await key('Space');
  await until(()=>js("document.querySelector('.agent-pane.active .pane-prompt').value.length==="+String(beforeSpace.length+1)));
  await js("window.sancho.desktopCommand('keyboard_settings',{settings:{prefix:'C-b'}})");check('custom C-a/Space prefixes apply configured editor selection/insertion on deliberate double-prefix');
  assert.equal(turns, 0);
  await mkdir('build/qa', { recursive: true }); await writeFile('build/qa/workbench-shortcuts-ui-results.json', JSON.stringify({ checks, turns, syntheticNativeMenuDelivery, scope: 'real Main/renderer and Chromium keyboard input in isolated data; before-input prevention/menu masking verified; synthetic events may bypass native OS accelerator dispatch, direct menu callback recorded separately; no physical OS shortcut claim; no physical Option/IME hardware claim' }, null, 2));
  console.log(JSON.stringify({ checks, turns }, null, 2)); clearTimeout(deadline); app.exit(0);
}
void main().catch(error => { console.error(error); app.exit(1); });
