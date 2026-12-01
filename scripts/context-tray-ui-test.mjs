import "./desktop-test-guard.mjs";
// Real Electron windows and product IPC; synthetic history and intercepted model admission.
import {app,BrowserWindow,ipcMain} from 'electron';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {RuntimeHost} from '../dist/runtime-host/host.js';
import {DesktopLayoutStore} from '../dist/desktop/layout-store.js';
import {createInitialDesktopState} from '../dist/desktop/layout-state.js';

async function main(){
  const deadline=setTimeout(()=>{console.error('context UI timeout');app.exit(1);},60000);deadline.unref();
  const root=await mkdtemp(join(tmpdir(),'sancho-context-ui-'));process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));
  const cwd=join(root,'workspace');await mkdir(cwd);
  let done=false;
  const host=new RuntimeHost({homeDirectory:process.env.SANCHO_HOME,defaultWorkspace:cwd,emit:method=>{if(method==='turn/completed')done=true;},providerFactory:()=>({model:'test-model',reasoningEffort:undefined,setModel(){},setReasoningEffort(){},async listModels(){return{models:[]};},async respond(_r,onDelta){const text='这是需要保留的设计结论：工作台支持跨会话复用资料。\n\n第二段用于验证原文选取。';onDelta?.(text);return{text,toolCalls:[],outputItems:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]};}})});
  const session=await host.request('session/create',{cwd});await host.request('turn/start',{sessionId:session.session.id,message:'设计一个 AI 工作台'});
  while(!done)await new Promise(r=>setTimeout(r,10));await host.shutdown();
  const state=createInitialDesktopState(cwd);state.nativeWindows[0].windows[0].root.sessionId=session.session.id;await new DesktopLayoutStore().save(state);
  await new DesktopLayoutStore().saveLanguage("zh-CN");
  const admitted=[];let failNext=false;
  const register=ipcMain.handle.bind(ipcMain);
  ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
    if(method==='models/list')return{models:[{id:'test-model',displayName:'test-model',supportedReasoningEfforts:[]}]};
    if(['turn/start','turn/steer','turn/queue'].includes(method)&&!event.sender.getURL().includes('context-tray.html')){if(failNext){failNext=false;throw new Error('synthetic admission failure');}admitted.push({method,params});return{accepted:true};}
    const value=await listener(event,method,params);
    return method==='initialize'?{...value,auth:{loggedIn:true,email:'synthetic@example.invalid'}}:value;
  }:listener);
  await import(process.argv[2] ? pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href : '../dist/desktop/main.js');
  const until=async check=>{for(let n=0;n<160;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error('UI condition not reached');};
  await until(()=>BrowserWindow.getAllWindows().length===1);let workspace=BrowserWindow.getAllWindows()[0];const js=code=>workspace.webContents.executeJavaScript(code);
  await until(()=>js("!!document.querySelector('.message.assistant')").catch(()=>false));
  const checks=[];
  await js(`(()=>{const p=document.querySelector('.message.assistant p'),r=document.createRange();r.selectNodeContents(p);const s=getSelection();s.removeAllRanges();s.addRange(r);p.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));})()`);
  await until(()=>js("!document.querySelector('.context-selection-save').hidden"));
  const selected=await js('getSelection().toString()');
  await js("document.querySelector('.context-selection-save').click()");
  await until(()=>BrowserWindow.getAllWindows().length===2);
  const tray=BrowserWindow.getAllWindows().find(w=>w!==workspace),tj=code=>tray.webContents.executeJavaScript(code);
  await until(()=>tj("document.querySelectorAll('.context-clip').length===1").catch(()=>false));
  assert.equal(await tj("document.querySelector('.context-clip-text').textContent"),selected);checks.push('selection -> actual Runtime store -> independent window');
  const textId=await tj("document.querySelector('.context-clip').dataset.clipId");
  await js(`window.sancho.desktopCommand('context_source',{id:${JSON.stringify(textId)}})`);
  await until(()=>js("!!document.querySelector('.context-source-highlight')"));checks.push('source navigation reveals original message');
  await tj("[...document.querySelectorAll('.context-clip footer button')].find(b=>b.textContent.includes('放入')).click()");
  await until(()=>js("document.querySelectorAll('.context-reference').length===1"));checks.push('tray button -> actual Main IPC -> composer reference');

  const imageBase64=(await readFile('build/icon.png')).toString('base64');
  await js(`window.sancho.request('context/save',{kind:'image',title:'原始图片.png',mimeType:'image/png',base64:${JSON.stringify(imageBase64)}})`);
  await until(()=>tj("document.querySelectorAll('.context-clip').length===2"));
  const imageId=await tj("[...document.querySelectorAll('.context-clip')].find(c=>c.querySelector('img')).dataset.clipId");
  workspace.webContents.debugger.attach('1.3');
  const rect=await js("(()=>{const r=document.querySelector('.composer').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()");
  const data={items:[{mimeType:'application/x-sancho-context',data:JSON.stringify({clipId:imageId})},{mimeType:'text/plain',data:'sancho-clip://'+imageId}],dragOperationsMask:1};
  for(const type of ['dragEnter','dragOver','drop'])await workspace.webContents.debugger.sendCommand('Input.dispatchDragEvent',{type,...rect,data});
  await until(()=>js("document.querySelectorAll('.context-reference').length===2"));checks.push('browser drag protocol delivers image reference from independent tray ID');
  await js("document.querySelector('.context-reference:has(.context-image-mode)').open=true;document.querySelector('.context-image-mode').click()");
  assert.equal(await js("document.querySelector('.context-image-mode').textContent"),'原件发送');
  await js("document.querySelector('textarea').value='结合资料继续';document.querySelector('textarea').dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.composer').requestSubmit()");
  await until(()=>admitted.length===1);assert.equal(admitted[0].params.contextClipIds.length,2);assert.deepEqual(admitted[0].params.contextOriginalImageIds,[imageId]);await until(()=>js("document.querySelectorAll('.context-reference').length===0"));checks.push('send admits both references and selected original image mode, then clears draft after admission');
  await js(`window.sancho.desktopCommand('context_attach',{id:${JSON.stringify(textId)}})`);await until(()=>js("document.querySelectorAll('.context-reference').length===1"));
  failNext=true;await js("document.querySelector('textarea').value='失败后保留';document.querySelector('textarea').dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.composer').requestSubmit()");
  await until(()=>js("document.querySelector('textarea').value.includes('失败后保留')&&document.querySelectorAll('.context-reference').length===1"));checks.push('admission failure restores text and attached clip draft');
  tray.close();assert.equal(tray.isDestroyed(),false);assert.equal(tray.isVisible(),false);
  await js("document.getElementById('context-button').click()");assert.equal(tray.isVisible(),true);assert.equal(await tj("document.querySelectorAll('.context-clip').length"),2);checks.push('native close/reopen preserves text and image');
  // Validate the tray has no unrestricted chat/shell RPC capability.
  const denied=await tj("window.sancho.request('turn/start',{}).then(()=>false,()=>true)");assert.equal(denied,true);checks.push('tray rejects Agent execution RPC');
  workspace.close();await until(()=>BrowserWindow.getAllWindows().length===1);
  await tj("[...document.querySelectorAll('.context-clip footer button')].find(b=>b.textContent.includes('放入')).click()");
  await until(()=>BrowserWindow.getAllWindows().length===2);workspace=BrowserWindow.getAllWindows().find(w=>w!==tray);
  await until(()=>js("document.querySelectorAll('.context-reference').length===2").catch(()=>false));checks.push('tray reopens closed main window and preserves pending attachment');
  for(const width of [1380,1024,920]){workspace.setSize(width,900);await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');const fits=await js("(()=>{const b=document.getElementById('context-button').getBoundingClientRect();return b.left>=0&&b.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth})()");assert.equal(fits,true,'toolbar fits '+width);}
  const dragId='fallback-probe-reference';
  const plainNotTrusted=await js(`(async()=>{const original=await window.sancho.request('context/get',{id:${JSON.stringify(textId)}});window.sancho.contextDrag({dragId:${JSON.stringify(dragId)},kind:'text',text:'回退载体保留来源',source:original.source});return await window.sancho.contextDragRead('回退载体保留来源')===null;})()`);assert.equal(plainNotTrusted,true);
  tray.webContents.debugger.attach('1.3');
  const dropRect=await tj("(()=>{const r=document.getElementById('context-clips').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()");
  const fallbackData={items:[{mimeType:'text/plain',data:'sancho-drag://'+dragId}],dragOperationsMask:1};
  for(const type of ['dragEnter','dragOver','drop'])await tray.webContents.debugger.sendCommand('Input.dispatchDragEvent',{type,...dropRect,data:fallbackData});
  await until(()=>tj("document.querySelectorAll('.context-clip').length===3"));
  const proof=await tj("window.sancho.request('context/list').then(items=>items.find(c=>c.text==='回退载体保留来源'))");assert.equal(proof.source.sessionId,session.session.id);
  await tj(`window.sancho.request('context/remove',{id:${JSON.stringify(proof.id)}})`);await until(()=>tj("document.querySelectorAll('.context-clip').length===2"));checks.push('plain-text nonce fallback retains original source without trusting matching external text');
  await mkdir('build/qa',{recursive:true});await writeFile('build/qa/context-tray-product.png',await tray.webContents.capturePage().then(i=>i.toPNG()));
  await writeFile('build/qa/context-tray-ui-results.json',JSON.stringify({checks,admissions:admitted.map(a=>({method:a.method,references:a.params.contextClipIds.length})),scope:'real product windows/IPC and local storage; Chromium injected drop, not physical cross-window drag; zero real model requests'},null,2));
  console.log(JSON.stringify({checks,scope:'physical cross-window native drag still requires separate observation'},null,2));clearTimeout(deadline);app.exit(0);
}
void main().catch(error=>{console.error(error);app.exit(1);});
