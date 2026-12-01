import "./desktop-test-guard.mjs";
// Real Main/preload/renderer/Host, isolated home and synthetic failed model operations.
import { app, BrowserWindow, ipcMain } from 'electron';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { RuntimeHost } from '../dist/runtime-host/host.js';
import { ProviderError } from '../dist/runtime/provider-error.js';
import { safeDiagnostic } from '../dist/security/log-redaction.js';
import { markProviderFailure } from '../dist/runtime/provider-error-summary.js';
import { DesktopLayoutStore } from '../dist/desktop/layout-store.js';
import { createInitialDesktopState } from '../dist/desktop/layout-state.js';

const upstream='synthetic-provider-body-must-never-be-public';
const until=async check=>{for(let i=0;i<300;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Provider-summary UI condition not reached');};
async function main() {
let root,host;
try {
  root=await mkdtemp(join(tmpdir(),'sancho-error-ui-'));const home=join(root,'home'),cwd=join(root,'workspace');await mkdir(cwd);
  process.env.SANCHO_HOME=home;process.env.NODE_USE_ENV_PROXY='0';app.setPath('userData',join(root,'electron'));
  let networkRequests=0;globalThis.fetch=async()=>{networkRequests++;throw new Error('Unexpected network in summary UI fixture');};
  const events=[],cases=[];
  host=new RuntimeHost({homeDirectory:home,defaultWorkspace:cwd,emit:(method,params)=>events.push({method,params}),providerFactory:()=>({
    model:'fixture',reasoningEffort:undefined,setModel(){},setReasoningEffort(){},async listModels(){return {models:[]};},
    async getContextLimits(){return {source:'configured',contextWindow:100000,identity:'offline'};},
    async respond(){throw current;},
  })});
  let current;
  for(const kind of ['quota','unknown','primitive']) {
    current=kind==='quota'?new ProviderError(upstream,{status:429,code:'insufficient_quota',requestId:'req_fixture123'}):kind==='unknown'?new ProviderError(upstream,{status:451,code:upstream,requestId:upstream}):upstream;
    const opened=await host.request('session/create',{cwd}),sessionId=opened.session.id;
    await host.request('turn/start',{sessionId,message:'Synthetic '+kind+' failure'});
    await until(()=>events.some(e=>e.method==='turn/failed'&&e.params.sessionId===sessionId));
    const snapshot=await host.request('session/open',{sessionId});
    const expected=safeDiagnostic(markProviderFailure(current));
    assert.ok(!JSON.stringify(snapshot).includes(upstream));assert.ok(!JSON.stringify(events).includes(upstream));
    const journal=await readFile(join(home,'sessions',sessionId+'.jsonl'),'utf8');assert.ok(journal.includes(expected));assert.ok(!journal.includes(upstream));
    cases.push({kind,sessionId,snapshot,expected});
  }
  await host.shutdown();host=undefined;
  const state=createInitialDesktopState(cwd);state.nativeWindows[0].windows[0].root.sessionId=cases[0].sessionId;
  await new DesktopLayoutStore().save(state);await new DesktopLayoutStore().saveLanguage('zh-CN');
  const register=ipcMain.handle.bind(ipcMain);
  ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
    if(method==='models/list')return {models:[{id:'fixture',displayName:'fixture',supportedReasoningEfforts:[]}]};
    if(method==='session/title/generate')return {scheduled:false};
    const value=await listener(event,method,params);return method==='initialize'?{...value,auth:{loggedIn:true,email:'fixture@example.invalid'}}:value;
  }:listener);
  await import('../dist/desktop/main.js');await until(()=>BrowserWindow.getAllWindows().length===1);
  const window=BrowserWindow.getAllWindows()[0],js=code=>window.webContents.executeJavaScript(code),checks=[];
  for(const item of cases) {
    const live=await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(cases[0].sessionId)}})`);
    window.webContents.send('sancho:notification',{method:'session/updated',params:{...live,transcript:item.snapshot.transcript,state:{...live.state,phase:'failed'}}});
    await until(()=>js(`document.body.textContent.includes(${JSON.stringify(item.expected)})`));
    assert.equal(await js(`document.body.innerText.includes(${JSON.stringify(upstream)})`),false);
    assert.equal(await js(`document.documentElement.outerHTML.includes(${JSON.stringify(upstream)})`),false);
    checks.push({kind:item.kind,summary:item.expected,desktop:true,host:true,journal:true});
    await js(`document.querySelectorAll('.status-message details').forEach(n=>n.open=true)`);
    await until(()=>js(`document.body.innerText.includes(${JSON.stringify(item.expected)})&&[...document.querySelectorAll('.status-message')].some(n=>n.getBoundingClientRect().height>0)`));
    await new Promise(resolve=>setTimeout(resolve,150));
    if(item.kind==='quota'){await mkdir('build/qa/provider-error-summary',{recursive:true});await writeFile('build/qa/provider-error-summary/desktop-quota.png',(await window.webContents.capturePage()).toPNG());}
  }
  assert.equal(networkRequests,0);
  const receipt={checks,networkRequests,scope:'source-built real Main/preload/renderer/Host; isolated synthetic failed histories and injected notifications; no real account, public request, personal App or signed package'};
  await writeFile('build/qa/provider-error-summary/desktop-results.json',JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));
  await rm(root,{recursive:true,force:true});root=undefined;app.exit(0);
} catch(error) {console.error(error);await host?.shutdown();if(root)await rm(root,{recursive:true,force:true});app.exit(1);}

}
void main();
