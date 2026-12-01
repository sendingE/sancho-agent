import "./desktop-test-guard.mjs";
// Actual product IPC/storage/windows; synthetic image-tool result, zero account requests.
import { app, BrowserWindow, ipcMain, nativeImage } from 'electron';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { ClipStore } from '../dist/context/clip-store.js';
import { SessionController } from '../dist/runtime/session-controller.js';
import { FileEventJournal } from '../dist/runtime/event-journal.js';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState } from '../dist/desktop/layout-state.js';

async function main() {
  const deadline = setTimeout(() => { console.error('native image UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const root = await mkdtemp(join(tmpdir(), 'sancho-native-image-ui-'));
  process.env.SANCHO_HOME = join(root, 'home'); app.setPath('userData', join(root, 'electron'));
  await mkdir(join(root, 'workspace')); const cwd = await realpath(join(root, 'workspace'));
  const store = new ClipStore(process.env.SANCHO_HOME);
  const png = process.env.SANCHO_IMAGE_UI_SAMPLE ? await readFile(process.env.SANCHO_IMAGE_UI_SAMPLE) : nativeImage.createFromPath(resolve('build/icon.png')).resize({ width: 96, height: 96 }).toPNG();
  const expectedWidth = nativeImage.createFromBuffer(png).getSize().width;
  const image = await store.storeImage({ base64: png.toString('base64'), mimeType: 'image/png', title: '生成图片.png' });
  const sessionId = 'native-image-fixture', callId = 'generated-fixture';
  const journal = new FileEventJournal({ sessionId, directory: join(process.env.SANCHO_HOME, 'sessions') });
  const controller = new SessionController({ sessionId, cwd, journal });
  const call = { callId, name: 'generate_image', arguments: { prompt: '测试图片' }, rawArguments: '{"prompt":"测试图片"}' };
  await controller.initialize(); await controller.appendUserMessage('生成测试图片');
  await controller.recordAssistantTurn({ text: '', toolCalls: [call], outputItems: [{ type: 'function_call', call_id: callId, name: call.name, arguments: call.rawArguments }] });
  await controller.planToolBatch([call], false); await controller.recordToolStarted(call);
  await journal.append({ version: 1, id: 'saved-fixture', sessionId, timestamp: new Date().toISOString(), type: 'generated_image_saved', details: { callId, image } });
  await controller.recordToolResult(call, { ok: true, output: '图片已生成。', images: [image] });
  await journal.append({ version: 1, id: 'saved-cancelled-fixture', sessionId, timestamp: new Date().toISOString(), type: 'generated_image_saved', details: { callId: 'cancelled-fixture', image } });
  await journal.append({ version: 1, id: 'aborted-fixture', sessionId, timestamp: new Date().toISOString(), type: 'run_aborted', details: { runId: 'cancelled-run', reason: 'Synthetic cancellation after original was saved.' } });
  const state = createInitialDesktopState(cwd); state.nativeWindows[0].windows[0].root.sessionId = sessionId; await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage("zh-CN");
  const register = ipcMain.handle.bind(ipcMain), admissions = [];
  let sessionReads = 0;
  ipcMain.handle = (channel, listener) => register(channel, channel === 'sancho:request' ? async (event, method, params) => {
    if (method === 'models/list') return { models: [{ id: 'image-fixture', displayName: 'image-fixture', supportedReasoningEfforts: [] }] };
    if (method === 'session/title/generate') return { scheduled: false };
    if (['turn/start', 'turn/steer', 'turn/queue'].includes(method)) { admissions.push({ method, params }); return { accepted: true }; }
    if (method === 'session/open') sessionReads++;
    const value = await listener(event, method, params);
    return method === 'initialize' ? { ...value, auth: { loggedIn: true, email: 'fixture@example.invalid' } } : value;
  } : listener);
  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), 'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until = async check => { for (let n = 0; n < 200; n++) { if (await check()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error('native image UI condition not reached'); };
  await until(() => BrowserWindow.getAllWindows().length === 1);
  const workspace = BrowserWindow.getAllWindows()[0], js = code => workspace.webContents.executeJavaScript(code), checks = [];
  const selector = '[data-message-id="generated-generated-fixture"]';
  await until(() => js(`!!document.querySelector('${selector} img')?.naturalWidth`).catch(() => false));
  assert.equal(await js(`document.querySelector('${selector} img').naturalWidth`), expectedWidth);
  checks.push('image-only tool result reloads into an inline assistant image with original pixels');
  await until(() => js("!!document.querySelector('[data-message-id=generated-cancelled-fixture] img')?.naturalWidth"));
  assert.equal(await js(`document.querySelectorAll('${selector}').length`), 1);
  checks.push('saved artifact survives cancelled Run replay and successful tool output deduplicates by callId');
  assert.equal((await js("window.sancho.request('context/list')")).length, 0); checks.push('displaying a generated original does not create a tray card');
  await js(`document.querySelector('${selector} .context-image-save').click()`);
  await until(() => BrowserWindow.getAllWindows().length === 2);
  const tray = BrowserWindow.getAllWindows().find(w => w !== workspace), tj = code => tray.webContents.executeJavaScript(code);
  await until(() => tj("document.querySelectorAll('.context-clip').length===1").catch(() => false));
  const clip = (await js("window.sancho.request('context/list')"))[0];
  assert.equal(clip.image.assetId, image.assetId); assert.equal(clip.source.messageId, 'generated-' + callId);
  checks.push('explicit save creates a tray card sharing the original and preserving the generated-message source');
  await js(`window.sancho.desktopCommand('context_source',{id:${JSON.stringify(clip.id)}})`);
  await until(() => js(`!!document.querySelector('${selector}.context-source-highlight')`));
  checks.push('tray source navigation highlights the original generated image message');
  const payload = await js(`(()=>{const dataTransfer=new DataTransfer();document.querySelector('${selector} img').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer}));return dataTransfer.getData('application/x-sancho-context');})()`);
  const parsed = JSON.parse(payload); assert.equal(parsed.image.assetId, image.assetId); assert.ok(!payload.includes(png.toString('base64')));
  checks.push('generated-image dragging carries an asset reference without inline pixels');
  await tj("[...document.querySelectorAll('.context-clip footer button')].find(b=>b.textContent.includes('放入')).click()");
  await until(() => js("document.querySelectorAll('.context-reference').length===1"));
  assert.equal(admissions.length, 0); checks.push('returning a generated image to the composer waits for explicit send');
  const opened = await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(sessionId)},cwd:${JSON.stringify(cwd)}})`);
  await js(`document.querySelector('${selector}').dataset.replayProbe='true'`);
  const notification = { method: 'session/updated', params: opened }; workspace.webContents.send('sancho:notification', notification);
  await until(() => js(`!document.querySelector('[data-replay-probe]') && document.querySelectorAll('${selector} img').length===1 && document.querySelector('${selector} img').naturalWidth>0`));
  assert.equal(await js(`document.querySelectorAll('${selector}').length`), 1); checks.push('session refresh restores one generated image without duplicates');
  const readsBeforeLiveEvents = sessionReads;
  let sequence = opened.sync.sequence;
  const sendLive = (method, params) => workspace.webContents.send('sancho:notification', {
    method, params: { ...params, sync: { ...opened.sync, sequence: ++sequence } },
  });
  const live = { sessionId, runId: 'already-aborted-run', callId: 'late-saved-fixture', image };
  await journal.append({ version: 1, id: 'late-saved-fixture-event', sessionId, timestamp: new Date().toISOString(), type: 'generated_image_saved', details: live });
  sendLive('image/saved', live);
  await until(() => js("!!document.querySelector('[data-message-id=generated-late-saved-fixture] img')?.naturalWidth"));
  const failure = { sessionId, runId: null, call: { callId: live.callId, name: 'generate_image' }, result: { ok: false, terminal: true, output: 'Synthetic preparation failure; original already saved.' } };
  sendLive('tool/result', failure);
  const visibleNotices = "[...document.querySelectorAll('.message.notice .message-content')].filter(n=>n.textContent==='Synthetic preparation failure; original already saved.').length";
  await until(() => js(`(${visibleNotices})===1`));
  // Send duplicate payloads at new sequence numbers so renderer deduplication is exercised.
  await js(`(() => {
    const unsubscribe = window.sancho.onNotification(message => {
      if (message.method !== 'image/saved' || message.params?.sync?.sequence !== ${sequence + 2}) return;
      document.documentElement.dataset.duplicateImageDelivered = 'true';
      unsubscribe();
    });
  })()`);
  sendLive('tool/result', failure);
  sendLive('image/saved', live);
  await until(() => js("document.documentElement.dataset.duplicateImageDelivered === 'true'"));
  assert.equal(await js(visibleNotices), 1);
  assert.equal(await js("document.querySelectorAll('[data-message-id=generated-late-saved-fixture] img').length"), 1);
  assert.equal(sessionReads, readsBeforeLiveEvents, 'contiguous image events do not fall back to re-opening the session');
  assert.equal((await js("window.sancho.request('context/list')")).length, 1);
  checks.push('late saved-image notification renders after Run cancellation and later failure keeps the original without a new tray card');
  await mkdir('build/qa', { recursive: true });
  await writeFile('build/qa/native-image-ui.png', (await workspace.webContents.capturePage()).toPNG());
  await writeFile('build/qa/native-image-ui-results.json', JSON.stringify({ checks, scope: 'synthetic completed/cancelled image journals and live notifications; actual product IPC/windows/storage; injected dragstart; zero live model/account requests' }, null, 2));
  console.log(JSON.stringify({ checks }, null, 2)); clearTimeout(deadline); app.exit(0);
}
void main().catch(error => { console.error(error); app.exit(1); });
