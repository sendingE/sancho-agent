import "./desktop-test-guard.mjs";
// Actual Main/preload/renderer/stdio/Host and MXC, synthetic isolated sessions.
import { app, BrowserWindow, ipcMain } from 'electron';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os'; import { join, resolve } from 'node:path'; import assert from 'node:assert/strict';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState } from '../dist/desktop/layout-state.js';
import { FileEventJournal } from '../dist/runtime/event-journal.js';
import { SessionController } from '../dist/runtime/session-controller.js';
async function main() {
  const deadline = setTimeout(() => { console.error('Approval policy UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sancho-approval-policy-ui-'))), cwd = join(root, 'workspace'); await mkdir(cwd);
  process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron')); const id = 'approval-ui';
  await new SessionController({ cwd, sessionId: id, journal: new FileEventJournal({ sessionId: id, directory: join(process.env.SANCHO_HOME, 'sessions') }) }).initialize();
  const layout = createInitialDesktopState(cwd); layout.nativeWindows[0].windows[0].root.sessionId = id; layout.nativeWindows[0].windows[0].root.draft = 'Unsent fixture draft'; await new DesktopLayoutStore().save(layout);
  let child, serial = 0; const pending = new Map(), events = [];
  const spawn = childProcess.spawn;
  childProcess.spawn = function(executable, args, options) {
    if (args?.[0]?.endsWith('/runtime-host/main.js')) {
      child = spawn(executable, [resolve('scripts/fixtures/approval-command-network-host.mjs'), ...args.slice(1)], options);
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => { const value = JSON.parse(line); if (value.method) events.push(value); const waiter = pending.get(value.id); if (waiter) { pending.delete(value.id); value.error ? waiter.reject(new Error(value.error.message)) : waiter.resolve(value.result); } }); return child;
    }
    return spawn(executable, args, options);
  }; syncBuiltinESMExports();
  const rpc = (method, params = {}) => new Promise((resolve, reject) => { const id = `approval-test-${++serial}`; pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id, method, params })+'\n'); });
  const handle = ipcMain.handle.bind(ipcMain); ipcMain.handle = (channel, listener) => handle(channel, channel === 'sancho:request' ? async (event, method, params) => { if (method === 'models/list') return { models: [] }; const result = await listener(event, method, params); return method === 'initialize' ? { ...result, auth: { loggedIn:true, email:'fixture@example.invalid' } } : result; } : listener);
  await import('../dist/desktop/main.js');
  const until = async check => { for (let i=0;i<400;i++) { try { if (await check()) return; } catch {} await new Promise(resolve=>setTimeout(resolve,25)); } throw new Error('Approval UI condition not reached'); };
  await until(()=>BrowserWindow.getAllWindows().length===1); const window = BrowserWindow.getAllWindows()[0], js = code=>window.webContents.executeJavaScript(code);
  await until(()=>js("document.querySelector('.agent-pane')?.dataset.syncStatus==='synced'").catch(()=>false));
  const setMode = async mode => { await js(`(()=>{const select=document.querySelector('.permission-preset select');select.value=${JSON.stringify(mode)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`); await until(async()=>(await rpc('session/permissions/get',{sessionId:id})).preset===mode); };
  const start = async(command, network='deny', verdict='allow') => { await rpc('test/plan',{command,network,verdict}); const completed=events.filter(e=>e.method==='turn/completed').length; await rpc('turn/start',{sessionId:id,message:'Run this harmless synthetic check in the fixture workspace'}); return async()=>until(()=>events.filter(e=>e.method==='turn/completed').length>completed); };
  const approvalCount=()=>events.filter(e=>e.method==='approval/requested').length;
  const checks=[]; await setMode('full-allow');
  let finish=await start('printf trusted'); await until(()=>js("document.querySelector('.approval-card button[data-choice=once]')!==null"));
  await js("document.querySelector('.approval-card button[data-choice=once]').click()"); await finish(); const initial=approvalCount(); assert.equal(initial,1);
  finish=await start('printf pipeline | cat\nprintf multiline','outbound'); await finish(); assert.equal(approvalCount(),initial);
  checks.push('UI Full Allow retains first workspace trust then executes an outbound-declared pipeline/multiline command in MXC without another command prompt');
  await setMode('auto'); const text='printf review | cat\nprintf more'; finish=await start(text); await finish();
  let state=await rpc('test/state'); assert.equal(state.reviews.length,1); assert.equal(state.reviews[0].command,text); assert.equal(approvalCount(),initial);
  checks.push('UI Auto sends the exact ordinary multiline/pipeline to the separate offline reviewer and executes after allow without a human command prompt');
  finish=await start('printf unclear\nprintf check','deny','ask'); await until(()=>js("document.querySelector('.approval-card h3')?.textContent.includes('automatic review')"));
  const oldApproval=events.filter(e=>e.method==='approval/requested').at(-1).params.approvalId;
  await setMode('full-allow'); assert.equal(events.some(e=>e.method==='approval/resolved'&&e.params.approvalId===oldApproval),false);
  await js("document.querySelector('.approval-card button[data-choice=once]').click()"); await finish();
  checks.push('an inconclusive Auto review has its own visible reason; changing mode during that approval keeps the original card pending until answered');
  await setMode('auto');
  finish=await start('/usr/bin/curl --fail --max-time 5 -sS http://network.example.invalid/fixture','outbound');
  await until(()=>js("document.querySelector('.approval-card h3')?.textContent.includes('network destination')"));
  const request=events.filter(e=>e.method==='approval/requested').at(-1).params; assert.equal(request.call.name,'network_access');
  assert.equal(request.presentation.network.origin,'http://network.example.invalid:80');
  // DOM text can arrive before Chromium has painted the approval footer.
  await js("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  assert.equal(await js("(()=>{const card=document.querySelector('.approval-card'),r=card.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight})()"),true);
  await mkdir('build/qa/approval-command-network',{recursive:true}); await writeFile('build/qa/approval-command-network/network-prompt.png',(await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('.approval-card button[data-choice=deny]').click()"); await finish();
  checks.push('Auto command approval does not grant a network destination; the actual proxy presents a separate destination card and denial prevents external connection');
  assert.equal(await js("document.querySelector('.pane-prompt').value"),'Unsent fixture draft');
  checks.push('mode changes and approval responses preserve the unsent draft');
  state=await rpc('test/state'); assert.equal(state.realModelRequests,0); assert.equal(state.reviews.length,3);
  const result={checks,reviewRequests:state.reviews,realModelRequests:0,scope:'actual source-built Main/preload/renderer/stdio Host, offline provider and real MXC printf/curl execution in isolated home; external destination denied before DNS/connect; no personal App/settings/approval changes'};
  await writeFile('build/qa/approval-command-network/ui-results.json',JSON.stringify(result,null,2)+'\n'); console.log(JSON.stringify(result,null,2)); clearTimeout(deadline); app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1)});
