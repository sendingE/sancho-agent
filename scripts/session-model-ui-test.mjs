import "./desktop-test-guard.mjs";
import {app,BrowserWindow,ipcMain} from 'electron';
import {mkdtemp,mkdir,readFile,writeFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {RuntimeHost} from '../dist/runtime-host/host.js';
import {SettingsStore} from '../dist/config/settings-store.js';
import {OpenAiSignInProvider} from '../dist/providers/openai-sign-in-provider.js';
import {DesktopLayoutStore} from '../dist/desktop/layout-store.js';
import {createInitialDesktopState,createWorkspaceWindow} from '../dist/desktop/layout-state.js';
const resultPath=resolve('build/qa/session-model-ui-results.json');
async function main(){
 const timeout=setTimeout(()=>{console.error('session model UI timeout');app.exit(1);},60000);timeout.unref();const restart=process.argv.includes('--restore');let root,expected,ids;
 if(restart){expected=JSON.parse(await readFile(resultPath,'utf8'));root=expected.root;ids=expected.ids;}else root=await mkdtemp(join(tmpdir(),'sancho-model-ui-'));
 process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));await mkdir(join(root,'workspace'),{recursive:true});const cwd=await realpath(join(root,'workspace'));
 const settings=new SettingsStore(process.env.SANCHO_HOME);
 if(!restart){
  await settings.setModel('model-a');await settings.setReasoningForModel('model-a','high');await settings.setReasoningForModel('model-b','low');
  await settings.setReasoningForModel('model-c','ultra');await settings.setReasoningForModel('model-d','ultra');let done=false;
  const host=new RuntimeHost({homeDirectory:process.env.SANCHO_HOME,defaultWorkspace:cwd,settingsStore:settings,emit:m=>{if(m==='turn/completed')done=true;},providerFactory:o=>({model:o.model,reasoningEffort:o.reasoningEffort,setModel(v){this.model=v;},setReasoningEffort(v){this.reasoningEffort=v;},async listModels(){return{models:[]};},async getContextLimits(){return{source:'configured',contextWindow:100000,identity:'fixture'};},async respond(){return{text:'原模型已经记住这段文字和图片。',toolCalls:[],outputItems:[{type:'message',role:'assistant',content:[{type:'output_text',text:'原模型已经记住这段文字和图片。'}]}]};}})});
  const a=await host.request('session/create',{cwd}),b=await host.request('session/create',{cwd});const clip=await host.request('context/save',{kind:'image',title:'图文上下文.png',base64:(await readFile('build/icon.png')).toString('base64'),mimeType:'image/png'});
  const c=await host.request('session/create',{cwd});
  await host.request('turn/start',{sessionId:a.session.id,message:'切换模型也要保留的历史',contextClipIds:[clip.id]});while(!done)await new Promise(r=>setTimeout(r,10));await host.shutdown();
  await settings.setSessionModel(c.session.id,'gpt-6.2-sol',undefined,'openai');
  const state=createInitialDesktopState(cwd),tab=state.nativeWindows[0].windows[0];tab.root.sessionId=a.session.id;tab.root.draft='切换时保留草稿';tab.root.contextClipIds=[clip.id];tab.root.contextOriginalImageIds=[clip.id];
  const other=createWorkspaceWindow(cwd);other.root.sessionId=b.session.id;other.root.draft='另一会话自己的草稿';
  const openAiTab=createWorkspaceWindow(cwd);openAiTab.root.sessionId=c.session.id;openAiTab.root.draft='OpenAI session draft';
  state.nativeWindows[0].windows.push(other,openAiTab);await new DesktopLayoutStore().save(state);ids={a:a.session.id,b:b.session.id,c:c.session.id};
 }
 const catalog=ids=>({models:ids.map(id=>({id,displayName:id,supportedReasoningEfforts:['high','low']})),authority:'account_live'});
 const openAiCatalog=()=>catalog(['api-model','gpt-6.2-sol','gpt-6-luna']);
 const chatgptCatalog=ids=>new OpenAiSignInProvider({
  model:'model-a',
  auth:{async getValidCredentials(){return{accountId:'fixture-account',accessToken:'fixture-access',generation:1};}},
  fetchImplementation:async()=>Response.json({models:ids.map(slug=>({
   slug,visibility:'list',supported_reasoning_levels:slug==='model-d'?[]:['high','low','ultra'].map(effort=>({effort})),
  }))}),
 }).listModels();
 let openAiKeySaved=false, deferOpenAiCatalog=true, failDefaultSave=false, finishKeySave, finishKeyCatalog;
 let deferCurrentSave=true, finishCurrentSave;
 const register=ipcMain.handle.bind(ipcMain);ipcMain.handle=(channel,listener)=>register(channel,channel==='sancho:request'?async(event,method,params)=>{
  if(method==='providers/list')return{providers:[
   {id:'chatgpt',label:'ChatGPT',configured:true},
   {id:'openai',label:'OpenAI',configured:openAiKeySaved},
   {id:'anthropic',label:'Anthropic',configured:false},
  ]};
  if(method==='providers/save_key'){
   assert.deepEqual(params,{provider:'openai',key:'synthetic-key-for-ui-test'});
   await new Promise(resolve=>{finishKeySave=resolve;});
   openAiKeySaved=true;
   return{provider:'openai',configured:true};
  }
  if(method==='providers/remove_key'){
   assert.deepEqual(params,{provider:'openai'});
   openAiKeySaved=false;
   return{provider:'openai',configured:false};
  }
  if(method==='config/set_default_model'){
   // Use the same store as the real Host without creating a real Keychain entry in UI fixtures.
   assert.equal(openAiKeySaved,true);
   assert.deepEqual(params,{provider:'openai',model:'api-model',reasoningEffort:'high'});
   if(failDefaultSave){failDefaultSave=false;throw new Error('Synthetic default save failed');}
   return settings.setNewSessionDefault(params);
  }
  if(method==='config/set_model'&&deferCurrentSave){
   deferCurrentSave=false;
   assert.equal(Object.hasOwn(params,'reasoningEffort'),false,'untouched effort should preserve the Host preference');
   await new Promise(resolve=>{finishCurrentSave=resolve;});
  }
  if(method==='models/list'&&params.provider==='openai'){
   if(deferOpenAiCatalog)return new Promise(resolve=>{finishKeyCatalog=()=>resolve(openAiCatalog());});
   return openAiCatalog();
  }
  if(method==='models/list')return chatgptCatalog(['model-a','model-b']);
  if(method==='connection/check')return{ok:true,message:'Model catalog checked.',route:'Test',checkedAt:new Date().toISOString(),
   catalog:params.provider==='openai'?openAiCatalog():await chatgptCatalog(['model-a','model-b','model-c','model-d'])};
  if(['turn/start','turn/steer','turn/queue'].includes(method))throw new Error('UI test never sends model requests');
  const v=await listener(event,method,params);return method==='initialize'?{...v,auth:{loggedIn:true,email:'fixture@example.invalid'}}:v;
 }:listener);
 const packed=process.argv[2]&&process.argv[2]!=='--restore'?resolve(process.argv[2]):undefined;await import(packed?pathToFileURL(join(packed,'dist/desktop/main.js')).href:'../dist/desktop/main.js');
 const until=async (check,label=String(check))=>{for(let n=0;n<240;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error(`Session model condition not reached: ${label}`);};
 await until(()=>BrowserWindow.getAllWindows().length===1);const w=BrowserWindow.getAllWindows()[0],js=code=>w.webContents.executeJavaScript(code),checks=restart?[...expected.checks]:[];
 const composer=(part)=>js(`document.querySelector('.agent-pane.active .composer-model-${part}')?.textContent`);
 const select=(id,value)=>js(`(() => { const select=document.getElementById(${JSON.stringify(id)});
  select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change')); })()`);
 const captureDir=process.env.SANCHO_UI_CAPTURE_DIR;
 const capture=async name=>{
  if(!captureDir)return;
  await mkdir(captureDir,{recursive:true});
  await writeFile(join(captureDir,`${name}.png`),(await w.webContents.capturePage()).toPNG());
 };
 await until(()=>js("document.querySelector('.pane-prompt')?.value==='切换时保留草稿'&&!document.querySelector('.composer-model')?.disabled").catch(()=>false));
 if(!restart){
  await js("window.__confirmations=0;window.confirm=()=>{window.__confirmations++;return false;};document.querySelector('.composer-model').click()");
  const options=id=>js(`[...document.getElementById(${JSON.stringify(id)}).options].map(option=>option.value)`);
  await until(()=>js("document.getElementById('connection-result').textContent==='Model catalog loaded.'"));
  await until(()=>js("document.getElementById('connection-default-model').textContent==='ChatGPT subscription · model-a · high'"));
  assert.deepEqual(await options('connection-model-select'),['model-a','model-b','']);
  assert.deepEqual(await options('connection-effort'),['','high','low']);
  assert.equal(await js("document.getElementById('connection-effort').disabled"),false);
  assert.equal(await js("document.getElementById('connection-model-select').value"),'model-a');
  assert.equal(await js("document.getElementById('connection-long-context-field').classList.contains('hidden')"),true);
  await js("document.getElementById('check-connection').click()");
  await until(async()=> (await options('connection-model-select')).includes('model-c'));
  assert.equal(await js("document.getElementById('connection-model-select').value"),'model-a');
  for(const model of ['model-c','model-d']){
   await select('connection-model-select',model);
   await until(()=>js("document.getElementById('connection-effort').value==='ultra'"));
   assert.equal(await js(`document.querySelector('#connection-effort option[value="ultra"]').disabled`),true);
   assert.equal(await js("document.getElementById('connection-effort').disabled"),false);
   assert.equal(await js("document.getElementById('connection-use-model').disabled&&document.getElementById('connection-set-default').disabled"),true);
   await select('connection-effort','');
   assert.equal(await js("document.getElementById('connection-use-model').disabled||document.getElementById('connection-set-default').disabled"),false);
  }
  await js("const picker=document.getElementById('connection-model-select');picker.value='';picker.dispatchEvent(new Event('change'))");
  assert.equal(await js("document.activeElement.id"),'connection-model');
  await select('connection-model-select','model-b');
  await until(()=>js("document.getElementById('connection-effort').value==='low'&&!document.getElementById('connection-use-model').disabled"));
  await js("document.getElementById('connection-use-model').click()");
  await until(()=>Boolean(finishCurrentSave));
  await js("document.getElementById('connection-dialog').close()");
  await js(`window.sancho.desktopCommand('open_session',{sessionId:${JSON.stringify(ids.b)}})`);
  await until(()=>js("document.querySelector('.agent-pane.active .pane-prompt')?.value==='另一会话自己的草稿'"));
  await js("document.querySelector('.agent-pane.active .composer-model').click()");
  await until(()=>js("document.getElementById('connection-dialog').open&&document.getElementById('connection-model-select').value==='model-a'"));
  finishCurrentSave();
  await until(()=>js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(ids.a)}}).then(v=>v.config.model==='model-b')`));
  await until(()=>js("!document.getElementById('connection-use-model').disabled"));
  assert.equal(await js("document.getElementById('connection-dialog').open"),true);
  assert.equal(await composer('id'),'model-a');
  await js("document.getElementById('connection-dialog').close()");
  await js(`window.sancho.desktopCommand('open_session',{sessionId:${JSON.stringify(ids.a)}})`);
  await until(async()=>await composer('id')==='model-b'&&await composer('effort')==='low');
  await until(()=>js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(ids.a)}}).then(v=>v.config.model==='model-b')`));assert.equal(await js('window.__confirmations'),0);
  assert.equal(await js("document.querySelector('.pane-prompt').value"),'切换时保留草稿');assert.equal(await js("document.querySelectorAll('.context-reference').length"),1);
  assert.equal(await js("[...document.querySelectorAll('.message.user')].some(e=>e.textContent.includes('切换模型也要保留的历史'))"),true);assert.equal(await js("document.querySelectorAll('.message.user .context-message-image').length"),1);
  checks.push('connection picker shows all models while the current model is selected and still offers manual entry');
  checks.push('ChatGPT effort picker uses public catalog levels and disables an older unsupported choice without erasing it');
  checks.push('checking the catalog updates available choices without changing the current selection');
  checks.push('visible model picker changes model/effort without a reset confirmation or losing transcript/image/draft/attachment');
  checks.push('an untouched effort keeps the stored choice, and late saving does not close a different session’s model dialog');
  await until(()=>js("!document.getElementById('connection-dialog').open"));
  assert.deepEqual(await js("window.sancho.request('config/get_default_model')"),{provider:'chatgpt',model:'model-a',reasoningEffort:'high'});
  await capture('composer-model');
  await js("document.getElementById('auth-button').click()");
  await until(async()=> (await options('connection-provider')).includes('openai'));
  const selectProvider=provider=>js(`(() => {
   const select=document.getElementById('connection-provider');
   select.value=${JSON.stringify(provider)};
   select.dispatchEvent(new Event('change'));
  })()`);
  await selectProvider('openai');
  const keyStatus=()=>js("document.getElementById('connection-key-status').textContent");
  await until(async()=>await keyStatus()==='No key saved');
  const dialogHeight=()=>js("document.getElementById('connection-dialog').getBoundingClientRect().height");
  const originalHeight=await dialogHeight();
  await js("document.getElementById('connection-key').value='synthetic-key-for-ui-test';document.getElementById('connection-save-key').click()");
  await until(()=>Boolean(finishKeySave));
  assert.equal(await keyStatus(),'Saving…');
  assert.equal(await js("document.getElementById('connection-key').value"),'');
  finishKeySave();
  await until(()=>Boolean(finishKeyCatalog));
  await until(async()=>await keyStatus()==='Encrypted key saved');
  assert.equal(await js("document.getElementById('connection-key').placeholder"),'••••••••');
  assert.equal(await js("document.getElementById('connection-dialog').open"),true);
  assert.equal(await dialogHeight(),originalHeight);
  finishKeyCatalog();
  finishKeyCatalog=undefined;
  await until(async()=> (await options('connection-model-select')).includes('api-model'));
  assert.equal(await dialogHeight(),originalHeight);
  await selectProvider('anthropic');
  await until(async()=>await keyStatus()==='No key saved');
  await selectProvider('openai');
  await until(async()=>await keyStatus()==='Encrypted key saved');
  await until(()=>Boolean(finishKeyCatalog));
  finishKeyCatalog();
  await until(async()=> (await options('connection-model-select')).includes('api-model'));
  await select('connection-model-select','api-model');
  await until(()=>js("!document.getElementById('connection-effort').disabled"));
  await select('connection-effort','high');
  assert.match(await js("document.getElementById('connection-session-note').textContent"),/conversation context to OpenAI API/);
  failDefaultSave=true;
  await js("document.getElementById('connection-set-default').click()");
  await until(()=>js("document.getElementById('toast').textContent.includes('Synthetic default save failed')&&!document.getElementById('connection-set-default').disabled"));
  assert.match(await js("document.getElementById('connection-default-model').textContent"),/ChatGPT subscription · model-a · high/);
  await js("document.getElementById('connection-set-default').click()");
  await until(()=>js("document.getElementById('connection-default-model').textContent==='OpenAI API · api-model · high'"));
  assert.equal(await js("document.getElementById('connection-dialog').open"),true);
  assert.equal(await composer('id'),'model-b');
  assert.equal(await composer('effort'),'low');
  await capture('model-connections-default');
  const newSession=await js(`window.sancho.request('session/create',{cwd:${JSON.stringify(cwd)}})`);
  assert.deepEqual(newSession.config,{provider:'openai',model:'api-model',reasoningEffort:'high'});
  assert.equal(await js("document.getElementById('connection-remove-key').textContent"),'Remove API Key from This Device');
  assert.match(await js("document.getElementById('connection-key-removal-note').textContent"),/provider dashboard/);
  await js("document.getElementById('connection-remove-key').click()");
  await until(async()=>await keyStatus()==='No key saved');
  assert.doesNotMatch(await js("document.getElementById('connection-key').placeholder"),/•/);
  assert.match(await js("document.getElementById('connection-default-status').textContent"),/Reconnect this provider/);
  assert.deepEqual(await js("window.sancho.request('config/get_default_model')"),newSession.config);
  await js("document.getElementById('connection-dialog').close()");
  checks.push('API key save confirms encryption with an empty password value and stable dialog size while the catalog loads');
  checks.push('the masked state follows the selected provider and disappears when removing the key');
  checks.push('API key removal copy distinguishes this device from provider revocation; the existing removal request is unchanged');
  checks.push('default saves independently, failed saves can be retried, and a disconnected default stays visible without a route change');

  openAiKeySaved=true;
  deferOpenAiCatalog=false;
  await js(`window.sancho.desktopCommand('open_session',{sessionId:${JSON.stringify(ids.c)}})`);
  await until(async()=>await js("document.querySelector('.pane-prompt').value==='OpenAI session draft'")&&await composer('id')==='gpt-6.2-sol');
  const openLongContextDialog=async()=>{
   await js("document.getElementById('auth-button').click()");
   await until(()=>js("!document.getElementById('connection-long-context').disabled&&document.getElementById('connection-model-select').value==='gpt-6.2-sol'"));
  };
  const longContextChecked=()=>js("document.getElementById('connection-long-context').checked");
  const selectModel=model=>js(`(() => {
   const select=document.getElementById('connection-model-select');
   select.value=${JSON.stringify(model)};
   select.dispatchEvent(new Event('change'));
  })()`);
  await openLongContextDialog();
  assert.equal(await longContextChecked(),false);
  assert.match(await js("document.getElementById('connection-long-context-price').textContent"),/272,000 input tokens/);
  await js("document.getElementById('connection-long-context').click()");
  await selectModel('gpt-6-luna');
  assert.equal(await longContextChecked(),false);
  await selectModel('gpt-6.2-sol');
  await js("document.getElementById('connection-long-context').click();document.getElementById('check-connection').click()");
  await until(()=>js("document.getElementById('connection-result').textContent==='Model catalog checked.'"));
  assert.equal(await longContextChecked(),true);
  await js("document.getElementById('connection-use-model').click()");
  await until(()=>js("!document.getElementById('connection-dialog').open"));
  assert.equal(await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(ids.c)}}).then(v=>v.config.longContext)`),true);
  await openLongContextDialog();
  assert.equal(await longContextChecked(),true);
  await js("document.getElementById('connection-long-context').click();document.getElementById('connection-use-model').click()");
  await until(()=>js("!document.getElementById('connection-dialog').open"));
  assert.equal(await js(`window.sancho.request('session/open',{sessionId:${JSON.stringify(ids.c)}}).then(v=>v.config.longContext===true)`),false);
  checks.push('per-session long context defaults off, resets on model change, survives catalog refresh, and can be turned on and off');
 }else{
  await until(async()=>await composer('id')==='model-b'&&await composer('effort')==='low');
  assert.deepEqual(await js("window.sancho.request('config/get_default_model')"),{provider:'openai',model:'api-model',reasoningEffort:'high'});
  checks.push('fresh Electron/Host process restores the explicit default and the separate first-session model and effort');
 }
 await js(`window.sancho.desktopCommand('open_session',{sessionId:${JSON.stringify(ids.b)}})`);
 await until(async()=>await js("document.querySelector('.pane-prompt').value==='另一会话自己的草稿'")&&await composer('id')==='model-a'&&await composer('effort')==='high');
 checks.push(restart?'second session keeps its own model/effort after restart instead of adopting last global selection':'another session retains its own model, effort and draft');
 await js(`window.sancho.desktopCommand('open_session',{sessionId:${JSON.stringify(ids.a)}})`);
 await until(async()=>await js("document.querySelector('.pane-prompt').value==='切换时保留草稿'")&&await composer('id')==='model-b');
 await js("window.sancho.desktopCommand('save_snapshot')");
 await mkdir('build/qa',{recursive:true});await writeFile(resultPath,JSON.stringify({root,ids,checks,scope:'real product renderer/Main/Host/storage; synthetic history; actual picker; process restart; zero account requests'},null,2));console.log(JSON.stringify({checks,root},null,2));clearTimeout(timeout);app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1);});
