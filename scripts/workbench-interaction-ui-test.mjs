import "./desktop-test-guard.mjs";
// Product windows/IPC/storage with synthetic sessions; no real account requests.
import {app,BrowserWindow,ipcMain} from 'electron';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {RuntimeHost} from '../dist/runtime-host/host.js';
import {DesktopLayoutStore} from '../dist/desktop/layout-store.js';
import {createInitialDesktopState,createPane} from '../dist/desktop/layout-state.js';

async function main(){
 const timer=setTimeout(()=>{console.error('workbench interaction timeout');app.exit(1);},60000);timer.unref();
 const root=await mkdtemp(join(tmpdir(),'sancho-interaction-ui-'));process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));
 const cwd=join(root,'workspace');await mkdir(cwd);let completed=0;
 let fixtureFailure;
 const host=new RuntimeHost({homeDirectory:process.env.SANCHO_HOME,defaultWorkspace:cwd,emit:(method,params)=>{if(method==='turn/completed')completed++;if(method==='turn/failed')fixtureFailure=params.message;},providerFactory:()=>({model:'fixture',setModel(){},setReasoningEffort(){},async listModels(){return{models:[]};},async respond(){const text='用于验证资料来源的首轮回复。';return{text,toolCalls:[],outputItems:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]};}})});
 const left=(await host.request('session/create',{cwd})).session,right=(await host.request('session/create',{cwd})).session;
 await host.request('turn/start',{sessionId:left.id,message:'左侧主题'});while(completed<1){if(fixtureFailure)throw new Error(fixtureFailure);await new Promise(r=>setTimeout(r,10));}
 const sourceMessage=(await host.request('session/open',{sessionId:left.id})).transcript.find(item=>item.kind==='assistant');
 const source={sessionId:left.id,messageId:sourceMessage.id,workspace:cwd};
 const text=await host.request('context/save',{kind:'text',text:'完整引用原文，用于核对模型输入。',source});
 const image=await host.request('context/save',{kind:'image',title:'fixture.png',mimeType:'image/png',base64:(await readFile('build/icon.png')).toString('base64'),source});
 await host.request('turn/start',{sessionId:right.id,message:'请参考这份资料',contextClipIds:[text.id]});while(completed<2){if(fixtureFailure)throw new Error(fixtureFailure);await new Promise(r=>setTimeout(r,10));}await host.shutdown();
 const state=createInitialDesktopState(cwd),tab=state.nativeWindows[0].windows[0],a=tab.root,b=createPane(cwd,right.id);tab.name='shell';a.sessionId=left.id;a.draft='左侧原稿';b.draft='右侧原稿';tab.root={type:'split',id:'fixture-split',direction:'columns',ratio:.5,first:a,second:b};tab.activePaneId=a.id;state.contextTray={open:true};await new DesktopLayoutStore().save(state);
 await new DesktopLayoutStore().saveLanguage("zh-CN");
 let admissions=0,pending=0,lastRpc=Date.now();const register=ipcMain.handle.bind(ipcMain);
 ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
  pending++;lastRpc=Date.now();try{
   if(method==='models/list')return{models:[]};
   if(method==='session/title/generate')return{scheduled:false};
   if(['turn/start','turn/steer','turn/queue'].includes(method)){admissions++;throw new Error('No model calls allowed in UI test');}
   const value=await listener(event,method,params);return method==='initialize'?{...value,auth:{loggedIn:true,email:'fixture@example.invalid'}}:value;
  }finally{pending--;lastRpc=Date.now();}
 }:listener);
 await import(process.argv[2]?pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href:'../dist/desktop/main.js');
 const until=async check=>{for(let n=0;n<240;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error('interaction condition not reached');};
 await until(()=>BrowserWindow.getAllWindows().some(w=>w.webContents.getURL().includes('context-tray.html')));
 const tray=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('context-tray.html')),workspace=BrowserWindow.getAllWindows().find(w=>w!==tray),tj=code=>tray.webContents.executeJavaScript(code),js=code=>workspace.webContents.executeJavaScript(code);
 for(const w of [tray,workspace]){w.webContents.setBackgroundThrottling(false);w.webContents.debugger.attach('1.3');}
 await until(()=>js("document.querySelectorAll('.agent-pane .message.assistant').length===2").catch(()=>false));await until(()=>tj("document.querySelectorAll('.context-clip').length===2").catch(()=>false));
 const checks=[],failures=[];const probe=async(name,action)=>{try{await action();checks.push(name);}catch(error){failures.push({name,error:error.message});}};
 const quiet=()=>until(()=>pending===0&&Date.now()-lastRpc>=100);
 const dragData=id=>({items:[{mimeType:'application/x-sancho-context',data:JSON.stringify({clipId:id})},{mimeType:'text/plain',data:'sancho-clip://'+id}],dragOperationsMask:1});
 const drop=async(window,selector,data)=>{const point=await window.webContents.executeJavaScript(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);for(const type of ['dragEnter','dragOver','drop'])await window.webContents.debugger.sendCommand('Input.dispatchDragEvent',{type,...point,data});await quiet();};
 const rightSelector=`[data-pane-id="${b.id}"]`,leftSelector=`[data-pane-id="${a.id}"]`;
 for(const [label,id] of [['text',text.id],['image',image.id]])await probe('return existing '+label+' clip is silent and unchanged',async()=>{
  await tj("document.getElementById('context-notice')?.remove()");const before=await tj("window.sancho.request('context/list').then(JSON.stringify)");
  await drop(tray,'#context-clips',dragData(id));assert.equal(await tj("!!document.querySelector('#context-notice:not([hidden])')"),false);assert.equal(await tj("window.sancho.request('context/list').then(JSON.stringify)"),before);
 });
 for(const selector of ['.conversation','.message.assistant','.pane-header','.composer'])await probe('non-active right pane accepts '+selector+' without losing drafts or auto-send',async()=>{
  await js(`document.querySelector(${JSON.stringify(leftSelector+' .pane-prompt')}).focus()`);
  await drop(workspace,rightSelector+' '+selector,dragData(image.id));
  assert.equal(await js(`document.querySelectorAll(${JSON.stringify(rightSelector+' .context-reference')}).length`),1);
  assert.equal(await js(`document.querySelectorAll(${JSON.stringify(leftSelector+' .context-reference')}).length`),0);
  assert.equal(await js(`document.querySelector(${JSON.stringify(rightSelector+' .pane-prompt')}).value`),'右侧原稿');assert.equal(await js(`document.querySelector(${JSON.stringify(leftSelector+' .pane-prompt')}).value`),'左侧原稿');assert.equal(admissions,0);
 });
 await probe('new external text still saves and shows success',async()=>{await tj("document.getElementById('context-notice')?.remove()");await drop(tray,'#context-clips',{items:[{mimeType:'text/plain',data:'新的外部资料'}],dragOperationsMask:1});assert.equal(await tj("document.querySelector('#context-notice').textContent"),'已保存到暂存区');assert.equal(await tj("document.querySelectorAll('.context-clip').length"),3);});
 await probe('restoring a removed clip keeps its restore semantics',async()=>{await tj(`window.sancho.request('context/remove',{id:${JSON.stringify(text.id)}})`);await quiet();await tj("document.getElementById('context-notice')?.remove()");await drop(tray,'#context-clips',dragData(text.id));assert.ok(!(await tj(`window.sancho.request('context/get',{id:${JSON.stringify(text.id)}})`)).removedAt);assert.equal(await tj("document.querySelector('#context-notice').textContent"),'资料已恢复');});
 await probe('generic shell tab derives the session topic',async()=>{await js(`document.querySelector(${JSON.stringify(leftSelector+' .pane-prompt')}).focus()`);await quiet();assert.match(await js("document.querySelector('.workspace-tab [role=tab]').textContent"),/左侧主题/);assert.doesNotMatch(await js("document.querySelector('.workspace-tab [role=tab]').textContent"),/shell/);});
 await probe('assistant uses the Sancho brand avatar',async()=>{assert.equal(await js("document.querySelectorAll('.message.assistant svg.assistant-avatar[aria-label=Sancho]').length"),2);assert.notEqual(await js("getComputedStyle(document.querySelector('.message.assistant'),'::before').content"),'"✦"');});
 await probe('reference is a source link with full canonical text retained in storage',async()=>{assert.equal(await js(`document.querySelector(${JSON.stringify(rightSelector+' .message.user .context-source-link')}).textContent`),'↗ 资料来源');assert.doesNotMatch(await js(`document.querySelector(${JSON.stringify(rightSelector+' .message.user')}).textContent`),/Context reference:|source session|引用资料|来源会话/);const opened=await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(right.id)}})`);assert.match(opened.transcript.find(i=>i.kind==='user').text,/完整引用原文/);});
 await probe('title event updates sidebar and tab without replacing either draft or attachment',async()=>{
  const before=await js(`document.querySelector(${JSON.stringify(rightSelector+' .context-references')}).innerHTML`);
  const stale=await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(right.id)}})`);
  assert.notEqual(stale.session.title,'资料复用工作台');
  // Let the runtime emit the title update with its session sequence.
  await js(`window.sancho.request('session/rename',${JSON.stringify({sessionId:right.id,title:'资料复用工作台'})})`);
  await until(()=>js("document.querySelector('#session-list').textContent.includes('资料复用工作台')"));
  await js(`window.sancho.desktopCommand('activate_pane',{paneId:${JSON.stringify(b.id)}})`);await quiet();assert.match(await js("document.querySelector('.workspace-tab [role=tab]').textContent"),/资料复用工作台/);
  assert.equal(await js(`document.querySelector(${JSON.stringify(rightSelector+' .pane-prompt')}).value`),'右侧原稿');assert.equal(await js(`document.querySelector(${JSON.stringify(leftSelector+' .pane-prompt')}).value`),'左侧原稿');assert.equal(await js(`document.querySelector(${JSON.stringify(rightSelector+' .context-references')}).innerHTML`),before);
  workspace.webContents.send('sancho:notification',{method:'session/updated',params:stale});await quiet();assert.match(await js("document.querySelector('.workspace-tab [role=tab]').textContent"),/资料复用工作台/);
  if(process.env.SANCHO_QA_CAPTURE==='1'){await mkdir('build/qa',{recursive:true});await writeFile('build/qa/p07-workbench-preview.png',(await workspace.webContents.capturePage()).toPNG());}
 });
 await probe('manual tab name survives title updates and persistence',async()=>{await js(`window.sancho.desktopCommand('rename_window',{name:'shell'})`);await quiet();assert.match(await js("document.querySelector('.workspace-tab [role=tab]').textContent"),/shell/);await js("window.sancho.desktopCommand('save_snapshot')");const saved=await new DesktopLayoutStore().read(cwd);assert.equal(saved.nativeWindows[0].windows[0].customName,true);});
 await probe('reference source link opens the source without sending',async()=>{await js(`document.querySelector(${JSON.stringify(rightSelector+' .context-source-link')}).click()`);await quiet();assert.equal(admissions,0);assert.equal(await js(`document.querySelector(${JSON.stringify(rightSelector+' .pane-prompt')}).value`),'右侧原稿');});
 await probe('saved external text opens as a readable reference without a session source',async()=>{
  const clips=await tj("window.sancho.request('context/list')"),external=clips.find(clip=>clip.text==='新的外部资料');
  const {sync}=await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(right.id)}})`);
  workspace.webContents.send('sancho:notification',{method:'turn/started',params:{sessionId:right.id,runId:'fixture-external',sync:{...sync,sequence:sync.sequence+1},message:'测试外部来源',presentation:{text:'测试外部来源',contextClipIds:[external.id]}}});
  await until(()=>js("[...document.querySelectorAll('.message.user')].some(node=>node.textContent.includes('测试外部来源'))"));
  await js("[...document.querySelectorAll('.message.user')].find(node=>node.textContent.includes('测试外部来源')).querySelector('.context-source-link').click()");
  await until(()=>js("!!document.querySelector('.context-text-dialog[open]')"));assert.equal(await js("document.querySelector('.context-text-dialog pre').textContent"),'新的外部资料');await js("document.querySelector('.context-text-dialog button').click()");assert.equal(admissions,0);
 });
 await mkdir('build/qa',{recursive:true});await writeFile('build/qa/workbench-interaction-ui-results.json',JSON.stringify({checks,failures,root,admissions,scope:'real product windows/IPC/storage; Chromium drag events; zero account requests'},null,2));console.log(JSON.stringify({checks,failures,root},null,2));assert.equal(failures.length,0,'product interaction regressions');clearTimeout(timer);if(process.env.SANCHO_QA_HOLD!=="1")app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1);});
