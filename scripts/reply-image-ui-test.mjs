import "./desktop-test-guard.mjs";
// Actual product windows/IPC/Runtime; synthetic assistant history and loopback image server.
import { app, BrowserWindow, ipcMain, nativeImage } from 'electron';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { RuntimeHost } from '../dist/runtime-host/host.js';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState } from '../dist/desktop/layout-state.js';

async function main() {
  const deadline = setTimeout(() => { console.error('reply image UI timeout'); app.exit(1); }, 60000); deadline.unref();
  const root = await mkdtemp(join(tmpdir(), 'sancho-reply-image-ui-'));
  process.env.SANCHO_HOME = join(root, 'home'); process.env.NODE_USE_ENV_PROXY = '0'; app.setPath('userData', join(root, 'electron'));
  const cwd = join(root, 'workspace'); await mkdir(cwd);
  const png = nativeImage.createFromPath(resolve('build/icon.png')).resize({width:96,height:96}).toPNG(); await writeFile(join(cwd, 'reply image.png'), png);
  await writeFile(join(cwd, 'safe.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" onload="window.replyImageAttack=true"><script>window.replyImageAttack=true</script><rect width="24" height="24" fill="red"/></svg>');
  const requests = [], hits = new Map(); let slowResponse, crossOrigin;
  const server = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie });
    hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
    if (req.url === '/same-hop') { res.writeHead(302, {Location:'/same-final.png'}); res.end(); return; }
    if (req.url === '/cross-hop') { res.writeHead(307, {Location:`${crossOrigin}/cross-final.png`}); res.end(); return; }
    if (req.url === '/blocked-hop') { res.writeHead(302, {Location:`http://user:pass@${req.headers.host}/must-not-hit.png`}); res.end(); return; }
    if (req.url === '/slow.png') { slowResponse = res; return; }
    if (req.url === '/retry.png' && hits.get(req.url) === 1) { res.writeHead(404); res.end('missing'); return; }
    res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(png);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const crossServer = createServer((req,res) => {
    requests.push({path:req.url,authorization:req.headers.authorization,cookie:req.headers.cookie});
    hits.set(req.url,(hits.get(req.url)??0)+1);res.writeHead(200,{'Content-Type':'image/png'});res.end(png);
  });
  await new Promise(resolve=>crossServer.listen(0,'localhost',resolve));
  crossOrigin=`http://localhost:${crossServer.address().port}`;
  const reply = `## 回复图片\n\n[![项目图片](reply%20image.png)](https://source.example.invalid/diagram)\n\n![网络图片](${origin}/remote.png)\n\n![同源跳转](${origin}/same-hop)\n\n![跨源跳转](${origin}/cross-hop)\n\n![禁止跳转](${origin}/blocked-hop)\n\n![内嵌图片](data:image/png;base64,${png.toString('base64')})\n\n![稍后重试](${origin}/retry.png)\n\n![安全 SVG](safe.svg)\n\n![不可执行](javascript:alert(1))\n\n<img src="${origin}/html-tracker.png" onerror="window.replyImageAttack=true">`;
  let done = false;
  const host = new RuntimeHost({ homeDirectory: process.env.SANCHO_HOME, defaultWorkspace: cwd, emit: method => { if (method === 'turn/completed') done = true; }, providerFactory: () => ({
    model: 'image-fixture', reasoningEffort: undefined, setModel() {}, setReasoningEffort() {}, async listModels() { return {models: []}; },
    async respond(_request, onDelta) { onDelta?.(reply); return {text: reply, toolCalls: [], outputItems: [{type: 'message', role: 'assistant', content: [{type: 'output_text', text: reply}]}]}; },
  }) });
  const session = await host.request('session/create', {cwd}); await host.request('turn/start', {sessionId: session.session.id, message: '合成图片展示夹具'});
  while (!done) await new Promise(resolve => setTimeout(resolve, 10)); await host.shutdown();
  const state = createInitialDesktopState(cwd); state.nativeWindows[0].windows[0].root.sessionId = session.session.id; await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage("zh-CN");
  const register = ipcMain.handle.bind(ipcMain), openedLinks = [];
  ipcMain.handle = (channel, listener) => register(channel, channel === 'sancho:open-web-link' ? (_event,url) => { openedLinks.push(url); return false; } : channel === 'sancho:request' ? async (event, method, params) => {
    if (method === 'models/list') return {models: [{id: 'image-fixture', displayName: 'image-fixture', supportedReasoningEfforts: []}]};
    if (method === 'session/title/generate') return { scheduled: false };
    const value = await listener(event, method, params);
    return method === 'initialize' ? {...value, auth: {loggedIn: true, email: 'fixture@example.invalid'}} : value;
  } : listener);
  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]), 'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until = async check => { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error('Image UI condition not reached'); };
  await until(() => BrowserWindow.getAllWindows().length === 1); const window = BrowserWindow.getAllWindows()[0]; const js = code => window.webContents.executeJavaScript(code);
  const image = alt => `[...document.querySelectorAll('.reply-image')].find(n=>n.querySelector('img').alt===${JSON.stringify(alt)})`;
  await until(() => js(`['项目图片','内嵌图片','安全 SVG'].every(alt=>{const i=[...document.querySelectorAll('.reply-image img')].find(i=>i.alt===alt);return i&&!i.hidden&&i.naturalWidth>0;})`).catch(() => false));
  const checks = ['workspace/data/SVG images keep their existing automatic local display path'];
  await until(() => js(`${image('网络图片')}?.dataset.state==='pending'&&${image('稍后重试')}?.dataset.state==='pending'`));
  assert.equal(requests.length, 0);
  assert.equal(await js(`${image('网络图片')}.querySelector('.reply-image-status').textContent`), '网络图片');
  assert.equal(await js(`${image('网络图片')}.querySelector('.reply-image-source').textContent`), '127.0.0.1');
  assert.equal(await js(`${image('网络图片')}.querySelector('img').hasAttribute('src')`), false);
  assert.equal(await js(`${image('网络图片')}.querySelector('.reply-image-save').hidden`), true);
  await mkdir('build/qa/issue9-remote-images', {recursive:true});
  await writeFile('build/qa/issue9-remote-images/placeholder.png', (await window.webContents.capturePage()).toPNG());
  checks.push('opening assistant history makes zero external requests; remote placeholders show description, hostname and a load action');
  await js(`${image('网络图片')}.querySelector('.reply-image-load').click()`);
  await until(() => js(`!${image('网络图片')}.querySelector('img').hidden`));
  assert.equal(hits.get('/remote.png'), 1); assert.equal(hits.has('/retry.png'), false);
  checks.push('clicking one placeholder loads only that selected image inline');
  for (const [alt,start,final,hostname] of [['同源跳转','/same-hop','/same-final.png','127.0.0.1'],['跨源跳转','/cross-hop','/cross-final.png','localhost']]) {
    assert.equal(hits.has(start),false); assert.equal(hits.has(final),false);
    await js(`${image(alt)}.querySelector('.reply-image-load').click()`);
    await until(()=>js(`${image(alt)}?.dataset.state==='loaded'`));
    assert.equal(hits.get(start),1); assert.equal(hits.get(final),1);
    assert.equal(await js(`${image(alt)}.querySelector('.reply-image-source').textContent`),hostname);
  }
  checks.push('one click follows each permitted same-origin/cross-origin redirect; successful images show the final hostname');
  await js(`${image('跨源跳转')}.scrollIntoView({block:'center'});new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
  await mkdir('build/qa/issue9-image-redirects',{recursive:true});
  await writeFile('build/qa/issue9-image-redirects/final-hostname.png',(await window.webContents.capturePage()).toPNG());
  await js(`${image('禁止跳转')}.querySelector('.reply-image-load').click()`);
  await until(()=>js(`${image('禁止跳转')}?.dataset.state==='failed'`));
  assert.equal(hits.get('/blocked-hop'),1); assert.equal(hits.has('/must-not-hit.png'),false);
  checks.push('a redirect containing URL credentials fails before the forbidden target receives any request');
  assert.equal(await js('document.querySelectorAll(".markdown-image-placeholder").length'), 0);
  assert.equal(await js('Boolean(window.replyImageAttack)'), false); assert.equal(hits.has('/html-tracker.png'), false);
  await until(() => js(`${image('不可执行')}.querySelector('.reply-image-status').textContent.includes('失败')`));
  checks.push('raw HTML stays text; SVG image scripts and javascript image URLs do not execute');
  await js(`${image('稍后重试')}.querySelector('.reply-image-load').click()`);
  await until(() => js(`${image('稍后重试')}.querySelector('.reply-image-status').textContent.includes('HTTP 404')`));
  assert.equal(hits.get('/retry.png'), 1);
  const failedSnapshot = await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(session.session.id)}})`);
  await js(`${image('稍后重试')}.dataset.failureProbe='true'`);
  window.webContents.send('sancho:notification', {method:'session/updated',params:failedSnapshot});
  await until(() => js(`!document.querySelector('[data-failure-probe]')&&${image('稍后重试')}.dataset.state==='failed'`));
  assert.equal(hits.get('/retry.png'), 1);
  await js(`${image('稍后重试')}.querySelector('.reply-image-retry').click()`);
  await until(() => js(`!${image('稍后重试')}.querySelector('img').hidden`)); assert.equal(hits.get('/retry.png'), 2);
  checks.push('HTTP failure is visible; explicit retry decodes the image');
  const reopen = () => js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(session.session.id)}})`);
  const reopened = await reopen();
  await js("document.querySelector('.reply-image').dataset.replayProbe='true'");
  window.webContents.send('sancho:notification', {method:'session/updated',params:reopened});
  await until(() => js("!document.querySelector('[data-replay-probe]')"));
  await until(() => js(`!${image('网络图片')}.querySelector('img').hidden`)); assert.equal(hits.get('/remote.png'), 1);
  checks.push('re-rendering the same conversation reuses the memory preview without another download');
  // A second snapshot must have a fresh capture number even when no live event intervenes.
  const updated = await reopen();
  assert.equal(updated.sync.runtimeId, reopened.sync.runtimeId);
  assert.equal(updated.sync.sequence, reopened.sync.sequence);
  assert.ok(updated.sync.snapshot > reopened.sync.snapshot);
  window.webContents.send('sancho:notification', {method:'session/updated',params:{...updated,transcript:[...updated.transcript,{id:'new-image-reply',kind:'assistant',timestamp:new Date().toISOString(),text:`![同地址的新回复](${origin}/remote.png)`}]}});
  await until(() => js(`!!${image('同地址的新回复')}&&${image('同地址的新回复')}.dataset.state==='pending'`));
  assert.equal(hits.get('/remote.png'), 1);
  await js(`${image('同地址的新回复')}.querySelector('.reply-image-load').click()`);
  await until(() => js(`!${image('同地址的新回复')}.querySelector('img').hidden`));
  assert.equal(hits.get('/remote.png'), 2); checks.push('a later assistant message requires its own click even for a previously loaded URL');
  assert.equal((await js("window.sancho.request('context/list')")).length, 0); checks.push('preview alone does not create library cards');
  await js(`${image('项目图片')}.querySelector('.reply-image-save').click()`);
  await until(() => BrowserWindow.getAllWindows().length === 2); const tray = BrowserWindow.getAllWindows().find(w => w !== window); const tj = code => tray.webContents.executeJavaScript(code);
  await until(() => tj("document.querySelectorAll('.context-clip').length===1").catch(() => false));
  const clip = (await js("window.sancho.request('context/list')"))[0];
  assert.equal(clip.image.assetId, createHash('sha256').update(png).digest('hex')); assert.equal(clip.source.sessionId, session.session.id); assert.ok(clip.source.messageId);
  assert.equal(openedLinks.length,0,'saving an image inside a Markdown link must not open that link');
  checks.push('explicit save stores original bytes and the assistant message source in the shared tray');
  const payload = await js(`(()=>{const dataTransfer=new DataTransfer();${image('网络图片')}.querySelector('img').dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer}));return{custom:dataTransfer.getData('application/x-sancho-context'),text:dataTransfer.getData('text/plain')};})()`);
  assert.deepEqual(Object.keys(JSON.parse(payload.custom)), ['dragId']); assert.ok(payload.custom.length < 100); assert.ok(payload.text.startsWith('sancho-drag://'));
  tray.webContents.debugger.attach('1.3'); const rect = await tj("(()=>{const r=document.getElementById('context-clips').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()");
  const data = {items: [{mimeType: 'application/x-sancho-context', data: payload.custom}, {mimeType: 'text/plain', data: payload.text}], dragOperationsMask: 1};
  for (const type of ['dragEnter','dragOver','drop']) await tray.webContents.debugger.sendCommand('Input.dispatchDragEvent', {type,...rect,data});
  await until(() => tj("document.querySelectorAll('.context-clip').length===2"));
  const cards = await js("window.sancho.request('context/list')"); assert.equal(cards[0].image.assetId, clip.image.assetId); assert.equal(cards[0].source.sessionId, session.session.id);
  checks.push('reply image drag uses a short nonce and saves the original snapshot across product windows');
  await js(`(async()=>{const {ReplyImages}=await import('./reply-images.js');const {renderMarkdown}=await import('./markdown.js');
    const root=document.createElement('div');root.id='stream-image-probe';document.body.append(root);
    const previews=new ReplyImages(()=>({sessionId:${JSON.stringify(session.session.id)}}));
    window.renderImageProbe=text=>renderMarkdown(root,text,{copy(){},image:(href,alt)=>previews.create(href,alt,'controlled-stream')});
    window.renderImageProbe(${JSON.stringify(`![流式图片](${origin}/slow.png)`)});})()`);
  await js(`window.renderImageProbe(${JSON.stringify(`![流式图片](${origin}/slow.png)\n\n![未加载](${origin}/untouched.png)`)});`);
  assert.equal(hits.has('/slow.png'), false); assert.equal(hits.has('/untouched.png'), false);
  await js("document.querySelector('#stream-image-probe .reply-image-load').click()");
  await until(() => !!slowResponse);
  await js(`window.renderImageProbe(${JSON.stringify(`![流式图片](${origin}/slow.png)\n\n![未加载](${origin}/untouched.png)\n\n更多文字`)});`);
  assert.equal(hits.get('/slow.png'), 1); assert.equal(hits.has('/untouched.png'), false);
  slowResponse.writeHead(200, {'Content-Type':'image/png'}); slowResponse.end(png);
  await until(() => js("document.querySelector('#stream-image-probe .reply-image')?.dataset.state==='loaded'"));
  checks.push('controlled streaming Markdown re-renders fetch nothing until clicked and reuse the clicked in-flight request without loading adjacent images');
  await js("document.querySelector('#stream-image-probe').remove()");
  const beforeReload = requests.length; window.webContents.reload();
  await until(() => js(`${image('网络图片')}?.dataset.state==='pending'&&${image('稍后重试')}?.dataset.state==='pending'`).catch(() => false));
  await until(() => js(`!${image('项目图片')}.querySelector('img').hidden`));
  assert.equal(requests.length, beforeReload);
  checks.push('fresh renderer reopening history forgets view-only consent and makes zero new external image requests');
  assert.ok(requests.every(request => !request.authorization && !request.cookie)); checks.push('image requests contain no account Authorization or Cookie headers');
  await mkdir('build/qa', {recursive:true});
  await writeFile('build/qa/reply-image-ui.png', (await window.webContents.capturePage()).toPNG());
  await writeFile('build/qa/reply-image-ui-results.json', JSON.stringify({checks,scope:'synthetic assistant history, loopback HTTP and actual product IPC/storage; injected drag, not physical native mouse drag; zero real model requests'},null,2));
  await writeFile('build/qa/issue9-remote-images/ui-results.json', JSON.stringify({checks,scope:'synthetic assistant history, controlled Markdown streaming re-renders, loopback HTTP and actual product IPC/storage; injected drag, not physical native mouse drag; zero real model requests',requests:requests.map(({path})=>path)},null,2)+'\n');
  console.log(JSON.stringify({checks},null,2)); server.close(); crossServer.close(); clearTimeout(deadline); app.exit(0);
}
void main().catch(error => { console.error(error); app.exit(1); });
