import "./desktop-test-guard.mjs";
// Actual product Main/renderer/IPC and Chromium key events; all RPCs are synthetic.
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
 const timer=setTimeout(()=>{console.error('composer command timeout');app.exit(1);},60000);timer.unref();
 const root=await mkdtemp(join(tmpdir(),'sancho-composer-commands-'));process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));
 const cwd=join(root,'workspace');await mkdir(cwd);
 const host=new RuntimeHost({homeDirectory:process.env.SANCHO_HOME,defaultWorkspace:cwd,emit(){},providerFactory:()=>({model:'fixture',setModel(){},setReasoningEffort(){},async listModels(){return{models:[]};},async respond(){throw new Error('Model must not be called');}})});
 const left=(await host.request('session/create',{cwd})).session,right=(await host.request('session/create',{cwd})).session;
 const image=await host.request('context/save',{kind:'image',title:'fixture.png',mimeType:'image/png',base64:(await readFile('build/icon.png')).toString('base64')});await host.shutdown();
 const state=createInitialDesktopState(cwd),tab=state.nativeWindows[0].windows[0],a=tab.root,b=createPane(cwd,right.id);
 a.sessionId=left.id;a.contextClipIds=[image.id];a.contextOriginalImageIds=[image.id];b.draft='右侧原稿';tab.root={type:'split',id:'commands-split',direction:'columns',ratio:.5,first:a,second:b};tab.activePaneId=a.id;
 await new DesktopLayoutStore().save(state);
 await new DesktopLayoutStore().saveLanguage("zh-CN");
 const commands=[],turns=[],stops=[],authRequests=[];let rejectNext=false,deferNext=false,release,rejectStop=false,stopCount=2;
 const register=ipcMain.handle.bind(ipcMain);
 ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
  if(method==='models/list')return{models:[]};if(method==='session/title/generate')return{scheduled:false};
  if(method==='auth/login'){authRequests.push(method);throw new Error('A local stop command must not initiate login');}
  if(method==='session/processes/stop_background'){
   stops.push(structuredClone(params));if(rejectStop){rejectStop=false;throw new Error('Synthetic background-stop failure');}
   return{stopped:stopCount};
  }
  if(method==='session/compact'){
   commands.push(structuredClone(params));if(deferNext){deferNext=false;await new Promise(resolve=>{release=resolve;});}
   if(rejectNext){rejectNext=false;throw new Error('Synthetic compaction admission failure');}
   return{accepted:true};
  }
  if(['turn/start','turn/steer','turn/queue'].includes(method)){turns.push(structuredClone(params));throw new Error('Synthetic ordinary-input failure; no model called');}
  const value=await listener(event,method,params);return method==='initialize'?{...value,auth:{loggedIn:true,email:'fixture@example.invalid'}}:value;
 }:listener);
 await import(process.argv[2]?pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href:'../dist/desktop/main.js');
 const until=async check=>{for(let n=0;n<240;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error('composer command condition not reached');};
 await until(()=>BrowserWindow.getAllWindows().length===1);const window=BrowserWindow.getAllWindows()[0],js=code=>window.webContents.executeJavaScript(code);
 window.webContents.setBackgroundThrottling(false);window.webContents.debugger.attach('1.3');window.focus();
 await until(()=>js("document.querySelectorAll('.pane-prompt').length===2 && !!document.querySelector('.context-reference')").catch(()=>false));
 const selector=id=>`[data-pane-id="${id}"] .pane-prompt`,q=id=>`document.querySelector(${JSON.stringify(selector(id))})`;
 const put=async(text,id=a.id)=>{await js(`(()=>{const p=${q(id)};p.focus();p.value=${JSON.stringify(text)};p.setSelectionRange(p.value.length,p.value.length);p.dispatchEvent(new Event('input',{bubbles:true}));})()`);};
 const key=async(key,code=key,modifiers=0)=>{await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key,code,modifiers,...(key==='Enter'?{text:'\r',unmodifiedText:'\r'}:{}),windowsVirtualKeyCode:({Enter:13,Tab:9,Escape:27}[key]??0)});await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key,code,modifiers,windowsVirtualKeyCode:({Enter:13,Tab:9,Escape:27}[key]??0)});};
 const value=id=>js(`${q(id??a.id)}.value`),ready=id=>until(()=>js(`!document.querySelector(${JSON.stringify(`[data-pane-id="${id??a.id}"] .send-button`)}).disabled`));
 const checks=[];await mkdir('build/qa/composer-commands',{recursive:true});
 await ready();await ready(b.id);
 assert.equal(await js("document.querySelectorAll('.compact-button').length"),0);checks.push('pane headers no longer repeat the compaction button');
 await put('/');assert.equal(await js("document.querySelectorAll('.composer-command-menu:not([hidden])').length"),1);
 assert.match(await js("document.querySelector('.composer-command-menu:not([hidden])').textContent"),/\/compaction.*整理上下文/);
 await writeFile('build/qa/composer-commands/menu-split.png',(await window.webContents.capturePage()).toPNG());
 const originalSize=window.getSize();window.setSize(920,originalSize[1]);
 await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
 const fit=await js("(()=>{const m=document.querySelector('.composer-command-menu:not([hidden])'),r=m.getBoundingClientRect(),p=m.closest('.agent-pane').getBoundingClientRect();return r.left>=p.left&&r.right<=p.right&&m.scrollWidth<=m.clientWidth;})()");assert.equal(fit,true);
 await writeFile('build/qa/composer-commands/menu-narrow.png',(await window.webContents.capturePage()).toPNG());window.setSize(...originalSize);
 await key('Tab');assert.equal(await value(),'/compaction ');assert.equal(commands.length,0);checks.push('slash opens a pane-local menu; Tab completes without making a request');
 await put('/compaction 保留文件路径和待办');await ready();await key('Enter');await until(()=>value().then(v=>v===''));
 assert.deepEqual(commands.at(-1),{sessionId:left.id,focus:'保留文件路径和待办'});assert.equal(turns.length,0);
 const refs=await js(`window.sancho.desktopState().then(s=>s.state.nativeWindows[0].windows[0].root.first)`);assert.deepEqual(refs.contextClipIds,[image.id]);assert.deepEqual(refs.contextOriginalImageIds,[image.id]);checks.push('explicit command dispatches only session/compact with focus and keeps unused image/original references');
 await put('/compact 保留结论');await ready();await key('Enter');await until(()=>value().then(v=>v===''));assert.equal(commands.at(-1).focus,'保留结论');checks.push('legacy /compact remains a local maintenance command');
 await put('/com');const before=commands.length;await key('Enter');assert.equal(await value(),'/compaction ');assert.equal(commands.length,before);
 await put('/');await js("document.querySelector('.composer-command-menu:not([hidden]) [role=option]').click()");assert.equal(await value(),'/compaction ');assert.equal(commands.length,before);checks.push('partial Enter and mouse selection insert a command and wait for explicit send');
 await put('/');await key('Escape');assert.equal(await js("document.querySelectorAll('.composer-command-menu:not([hidden])').length"),0);assert.equal(await value(),'/');
 await put('/');await js(`${q(a.id)}.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))`);assert.equal(commands.length,before);assert.equal(await value(),'/');
 await key('Enter','Enter',8);assert.match(await value(),/\n/);assert.equal(commands.length,before);checks.push('Escape dismisses without deleting input; IME Enter and Shift+Enter do not execute commands');
 await put('/compaction 保留输入法选词');await js(`(()=>{const p=${q(a.id)};p.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));p.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:false,keyCode:229,bubbles:true}));p.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));})()`);
 assert.equal(commands.length,before);assert.equal(await value(),'/compaction 保留输入法选词');checks.push('IME lifecycle and keyCode 229 suppress submission even when the Enter isComposing flag is false');
 await put('/compaction-log');await ready();await key('Enter');await until(()=>turns.length===1);await ready();assert.equal(commands.length,before);assert.equal(await value(),'/compaction-log');checks.push('similarly named ordinary text is not intercepted and failed input remains');
 rejectNext=true;await put('/compaction 失败后保留');await key('Enter');await until(()=>commands.length===before+1);await ready();assert.equal(await value(),'/compaction 失败后保留');checks.push('admission failure preserves command draft and references');
 deferNext=true;await put('/compaction 旧请求');await key('Enter');await until(()=>!!release);await put('接纳期间的新草稿');release();release=undefined;await ready();assert.equal(await value(),'接纳期间的新草稿');checks.push('late acceptance does not clear later user edits');
 await put('/compaction 只整理右侧',b.id);await ready(b.id);await key('Enter');await until(()=>value(b.id).then(v=>v===''));assert.equal(commands.at(-1).sessionId,right.id);assert.equal(await value(),'接纳期间的新草稿');checks.push('command belongs to its originating pane and preserves the other pane draft');
 await put('/s');assert.match(await js("document.querySelector('.composer-command-menu:not([hidden])').textContent"),/\/stop.*停止后台程序/);
 await key('Tab');assert.equal(await value(),'/stop ');assert.equal(stops.length,0);await ready();await key('Enter');await until(()=>value().then(v=>v===''));
 assert.deepEqual(stops.at(-1),{sessionId:left.id});
 const stopRefs=await js(`window.sancho.desktopState().then(s=>s.state.nativeWindows[0].windows[0].root.first)`);assert.deepEqual(stopRefs.contextClipIds,[image.id]);assert.deepEqual(stopRefs.contextOriginalImageIds,[image.id]);
 checks.push('/s completion and explicit /stop send use only the background RPC and keep pending attachment/original references');
 const stopsBeforeArguments=stops.length,turnsBeforeStop=turns.length;
 await put('/stop all');await ready();await key('Enter');await until(()=>js("document.querySelector('#toast').textContent.includes('不接受参数')"));await ready();
 assert.equal(await value(),'/stop all');assert.equal(stops.length,stopsBeforeArguments);assert.equal(turns.length,turnsBeforeStop);checks.push('/stop arguments show local usage and retain the draft without model routing');
 rejectStop=true;await put('/stop');await ready();await key('Enter');await until(()=>stops.length===stopsBeforeArguments+1);await ready();assert.equal(await value(),'/stop');checks.push('background-stop failure preserves the command and attachments');
 const connected=()=>js("document.querySelector('#auth-dot').classList.contains('connected')");
 await until(connected);
 window.webContents.send('sancho:notification',{method:'auth/changed',params:{loggedIn:false}});
 await until(async()=>!(await connected()));
 stopCount=0;await put('/stop',b.id);await ready(b.id);await key('Enter');await until(()=>value(b.id).then(v=>v===''));assert.deepEqual(stops.at(-1),{sessionId:right.id});assert.equal(authRequests.length,0);
 assert.match(await js('document.body.textContent'),/本会话没有可停止的已登记后台程序/);assert.equal(await value(),'/stop');checks.push('logged-out /stop remains local, targets its own pane, reports zero and leaves other drafts untouched');
 stopCount=2;window.webContents.send('sancho:notification',{method:'auth/changed',params:{loggedIn:true,email:'fixture@example.invalid'}});
 const idle=await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(right.id)}})`);
 window.webContents.send('sancho:notification',{method:'session/updated',params:{...idle,sync:{...idle.sync,sequence:idle.sync.sequence+1,snapshot:idle.sync.snapshot+1},state:{...idle.state,activeRunId:'busy-fixture',phase:'sampling'},activity:{phase:'waiting_model',startedAt:Date.now(),updatedAt:Date.now()}}});
 await until(()=>js(`!document.querySelector(${JSON.stringify(`[data-pane-id="${b.id}"] .stop-button`)}).classList.contains('hidden')`));
 await put('/compaction 忙时仍为独立维护',b.id);await ready(b.id);await key('Enter');await until(()=>value(b.id).then(v=>v===''));assert.equal(commands.at(-1).focus,'忙时仍为独立维护');assert.equal(turns.length,1);
 await put('/stop',b.id);await ready(b.id);await key('Enter');await until(()=>value(b.id).then(v=>v===''));assert.deepEqual(stops.at(-1),{sessionId:right.id});assert.equal(turns.length,1);
 assert.equal(await js(`document.querySelector(${JSON.stringify(`[data-pane-id="${b.id}"] .stop-button`)}).classList.contains('hidden')`),false);checks.push('busy /stop clears its own command without cancelling the active turn or steering/queueing model input');
 window.webContents.send('sancho:notification',{method:'session/updated',params:{...idle,sync:{...idle.sync,sequence:idle.sync.sequence+2,snapshot:idle.sync.snapshot+2}}});checks.push('busy pane still dispatches a maintenance request rather than steering or starting a chat');
 deferNext=true;await put('/compaction 关闭后完成');await ready();await key('Enter');await until(()=>!!release);
 await js(`window.sancho.desktopCommand('kill_pane',{paneId:${JSON.stringify(a.id)}})`);await until(()=>js(`!${q(a.id)}`));release();release=undefined;
 await until(()=>js("window.sancho.desktopState().then(s=>s.state.closedViews.at(-1).view.root.draft==='')"));
 await js("window.sancho.desktopCommand('restore_view')");await until(()=>js(`!!${q(a.id)}`));assert.equal(await value(),'');
 const restored=await js(`window.sancho.desktopState().then(s=>{const walk=n=>n.type==='pane'?[n]:[...walk(n.first),...walk(n.second)];return s.state.nativeWindows.flatMap(n=>n.windows.flatMap(w=>walk(w.root))).find(p=>p.id===${JSON.stringify(a.id)})})`);
 assert.deepEqual(restored.contextClipIds,[image.id]);assert.deepEqual(restored.contextOriginalImageIds,[image.id]);checks.push('close/restore during admission clears only the original command and retains its unused references');
 const result={checks,ordinaryInputs:turns.length,compactionRequests:commands.length,backgroundStopRequests:stops.length,authRequests:authRequests.length,modelRequests:0,scope:'isolated real Main/renderer/IPC; Chromium keyboard and synthetic acceptance/failure; no account request or real process stop'};
 await writeFile('build/qa/composer-commands/results.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));clearTimeout(timer);if(process.env.SANCHO_QA_HOLD!=='1')app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1);});
