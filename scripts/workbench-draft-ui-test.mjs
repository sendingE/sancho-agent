import "./desktop-test-guard.mjs";
// Delayed admission/import, session switching and closing in actual product windows.
import {app,BrowserWindow,ipcMain} from 'electron';
import {mkdtemp,mkdir,readFile,writeFile,realpath,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {DesktopLayoutStore} from '../dist/desktop/layout-store.js';
import {createInitialDesktopState,listPanes} from '../dist/desktop/layout-state.js';
import {SessionController} from '../dist/runtime/session-controller.js';
import {FileEventJournal} from '../dist/runtime/event-journal.js';
import {ClipStore} from '../dist/context/clip-store.js';
async function main(){
 const timer=setTimeout(()=>{console.error('draft UI timeout');app.exit(1);},60000);timer.unref();
 const root=await mkdtemp(join(tmpdir(),'sancho-draft-ui-'));process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));await mkdir(join(root,'workspace'));const cwd=await realpath(join(root,'workspace'));
 for(const id of ['draft-a','draft-b'])await new SessionController({sessionId:id,cwd,journal:new FileEventJournal({sessionId:id,directory:join(process.env.SANCHO_HOME,'sessions')})}).initialize();
 const png=(await readFile('build/icon.png')).toString('base64'),clip=await new ClipStore(process.env.SANCHO_HOME).save({kind:'image',title:'draft.png',base64:png,mimeType:'image/png'});
 const state=createInitialDesktopState(cwd),pane=state.nativeWindows[0].windows[0].root;pane.sessionId='draft-a';pane.draft='A 的消息';pane.contextClipIds=[clip.id];pane.contextOriginalImageIds=[clip.id];await new DesktopLayoutStore().save(state);
 await new DesktopLayoutStore().saveLanguage("zh-CN");
 const pending=[];let holdImport=false,releaseImport,directAdmission=false,directSettled=false,directFailure;
 const register=ipcMain.handle.bind(ipcMain);ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
  if(method==='models/list')return{models:[]};
  if(['turn/start','turn/steer','turn/queue'].includes(method)){
   if(!directAdmission)return new Promise((resolve,reject)=>pending.push({params,resolve,reject}));
   try{return await listener(event,method,params);}catch(error){directFailure=error;throw error;}finally{directSettled=true;}
  }
  if(method==='context/save'&&holdImport)await new Promise(resolve=>{releaseImport=resolve;});
  const value=await listener(event,method,params);return method==='initialize'?{...value,auth:{loggedIn:true,email:'fixture@example.invalid'}}:value;
 }:listener);
 await import(process.argv[2]?pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href:'../dist/desktop/main.js');
 let diagnostics=async()=>({pending:pending.length});
 const until=async check=>{for(let n=0;n<240;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error('draft condition not reached: '+JSON.stringify(await diagnostics()));};
 await until(()=>BrowserWindow.getAllWindows().length===1);const window=BrowserWindow.getAllWindows()[0],js=code=>window.webContents.executeJavaScript(code),checks=[];
 const prompt=()=>js("document.querySelector('.pane-prompt').value");
 diagnostics=async()=>({pending:pending.length,ui:await js("({prompt:document.querySelector('.pane-prompt')?.value,sendDisabled:document.querySelector('.send-button')?.disabled,activity:document.querySelector('.pane-activity')?.textContent,toast:document.querySelector('#toast')?.textContent})")});
 const type=text=>js(`(()=>{const p=document.querySelector('.pane-prompt');p.value=${JSON.stringify(text)};p.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 const send=async()=>{await until(()=>js("!document.querySelector('.send-button').disabled"));return js("document.querySelector('.composer').requestSubmit()");};
 // Use the actual state RPC because a pane's DOM does not expose its selected session.
 const loaded=id=>js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(id)},cwd:${JSON.stringify(cwd)}}).then(()=>document.querySelector('.pane-prompt')!==null)`);
 const switchTo=async id=>{await js(`window.sancho.desktopCommand('set_session',{sessionId:${JSON.stringify(id)}})`);await until(async()=>{const layout=(await js('window.sancho.desktopState()')).state;return listPanes(layout.nativeWindows[0].windows[0].root).some(p=>p.id===pane.id&&p.sessionId===id);});await loaded(id);};
 await until(()=>js("document.querySelector('.pane-prompt')?.value==='A 的消息'&&!document.querySelector('.send-button')?.disabled").catch(()=>false));
 await send();await until(()=>pending.length===1);await switchTo('draft-b');await until(async()=>await prompt()==='');await type('B 自己的草稿');pending[0].reject(new Error('synthetic delayed admission failure'));
 await until(()=>js("!!document.querySelector('#toast:not(.hidden)')").catch(()=>true));await new Promise(r=>setTimeout(r,60));assert.equal(await prompt(),'B 自己的草稿');
 await switchTo('draft-a');await until(async()=>await prompt()==='A 的消息');assert.equal(await js("document.querySelectorAll('.context-reference').length"),1);checks.push('late admission failure never writes A text/image/mode into B; original A draft remains');
 await send();await until(()=>pending.length===2);await js("window.sancho.desktopCommand('kill_pane')");await js("window.sancho.desktopCommand('restore_view')");pending[1].reject(new Error('synthetic failure after close/restore'));
 await until(async()=>await prompt()==='A 的消息');await new Promise(r=>setTimeout(r,60));assert.equal(await prompt(),'A 的消息');checks.push('failure after close/restore retains one draft and attachment without duplication');
 await send();await until(()=>pending.length===3);await js("window.sancho.desktopCommand('kill_pane')");pending[2].resolve({accepted:true});await new Promise(r=>setTimeout(r,60));await js("window.sancho.desktopCommand('restore_view')");await until(async()=>await prompt()==='');assert.equal(await js("document.querySelectorAll('.context-reference').length"),0);checks.push('accepted input clears only the original closed view before restore');
 await type('A 接收成功的消息');await send();await until(()=>pending.length===4);await switchTo('draft-b');await until(async()=>await prompt()==='B 自己的草稿');await type('B 后来编辑的草稿');pending[3].resolve({accepted:true});await new Promise(r=>setTimeout(r,60));assert.equal(await prompt(),'B 后来编辑的草稿');await switchTo('draft-a');await until(async()=>await prompt()==='');checks.push('success while another session is active clears A only and preserves B edits');
 await type('提交前的草稿');await send();await until(()=>pending.length===5);await type('等待期间新编辑的草稿');pending[4].resolve({accepted:true});await new Promise(r=>setTimeout(r,60));assert.equal(await prompt(),'等待期间新编辑的草稿');checks.push('edits made while awaiting admission are retained on success');
 await type('相同文字的新操作');await send();await until(()=>pending.length===6);await type('');await type('相同文字的新操作');pending[5].resolve({accepted:true});await new Promise(r=>setTimeout(r,60));assert.equal(await prompt(),'相同文字的新操作');checks.push('new draft revision preserves identical words re-entered while an old input is pending');
 await type('等待期间新编辑的草稿');
 holdImport=true;await js(`(()=>{const bytes=Uint8Array.from(atob(${JSON.stringify(png)}),c=>c.charCodeAt(0));const dt=new DataTransfer();dt.items.add(new File([bytes],'later.png',{type:'image/png'}));document.querySelector('.composer').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));})()`);await until(()=>!!releaseImport);
 await switchTo('draft-b');await until(async()=>await prompt()==='B 后来编辑的草稿');holdImport=false;releaseImport();await until(()=>js("window.sancho.request('context/list').then(clips=>clips.length===2)"));await new Promise(r=>setTimeout(r,60));assert.equal(await js("document.querySelectorAll('.context-reference').length"),0);
 const saved=await js("window.sancho.request('context/list').then(clips=>clips.find(c=>c.title==='later.png'))");assert.equal(saved.source.sessionId,'draft-a');await switchTo('draft-a');await until(async()=>await prompt()==='等待期间新编辑的草稿');assert.equal(await js("document.querySelectorAll('.context-reference').length"),0);checks.push('late image import stays in library with A source and never attaches to B');
 const journalPath=join(process.env.SANCHO_HOME,'sessions','draft-a.jsonl');
 await type('日志写失败也要保留的原稿');await chmod(journalPath,0o400);directAdmission=true;
 try{
  await send();await until(()=>directSettled);assert.ok(directFailure,'initial read-only journal must reject the admission RPC');
  await until(()=>js("document.querySelector('.pane-prompt').placeholder.includes('日志保存异常')"));
  assert.equal(await prompt(),'日志写失败也要保留的原稿');
  checks.push('real Host initial journal write failure rejects admission and leaves the original draft visible');
 }finally{await chmod(journalPath,0o600);}
 await mkdir('build/qa',{recursive:true});await writeFile('build/qa/workbench-draft-ui-results.json',JSON.stringify({checks,root,scope:'actual product Main/renderer/IPC/storage; delayed admission/import plus real read-only journal failure; zero real model requests'},null,2));console.log(JSON.stringify({checks,root},null,2));clearTimeout(timer);app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1);});
