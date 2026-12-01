import "./desktop-test-guard.mjs";
// Product IPC/files and Chromium input. Native startDrag is intercepted in automated
// mode; SANCHO_QA_NATIVE_DRAG=1 leaves an isolated fixture for actual Finder QA.
import {app,BrowserWindow,ipcMain,nativeImage} from 'electron';
import {mkdtemp,mkdir,readFile,writeFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {RuntimeHost} from '../dist/runtime-host/host.js';
import {DesktopLayoutStore} from '../dist/desktop/layout-store.js';
import {createInitialDesktopState} from '../dist/desktop/layout-state.js';

async function main(){
 const nativeMode=process.env.SANCHO_QA_NATIVE_DRAG==='1',simulateMouse=process.env.SANCHO_QA_SIMULATE_MOUSE==='1',root=await mkdtemp(join(tmpdir(),'sancho-file-drag-ui-'));
 const timer=setTimeout(()=>{console.error('file drag UI timeout');app.exit(1);},90000);timer.unref();
 process.env.SANCHO_HOME=join(root,'home');app.setPath('userData',join(root,'electron'));const cwd=join(root,'workspace');await mkdir(cwd);
 const host=new RuntimeHost({homeDirectory:process.env.SANCHO_HOME,defaultWorkspace:cwd,emit(){},providerFactory:()=>({model:'fixture',setModel(){},setReasoningEffort(){},async listModels(){return{models:[]};},async respond(){throw new Error('No model request allowed');}})});
 const source=(await host.request('session/create',{cwd})).session,target=(await host.request('session/create',{cwd})).session,other=(await host.request('session/create',{cwd})).session;
 const clipSource={sessionId:source.id,messageId:'synthetic-source',workspace:cwd},png=await readFile('build/icon.png'),originalText='  Sancho拖拽验收\n中文与emoji 🐕，末行保留。\n';
 const text=await host.request('context/save',{kind:'text',title:nativeMode?'Finder验收文字':'短文只显示一次',text:nativeMode?originalText:'短文只显示一次',source:clipSource});
 const image=await host.request('context/save',{kind:'image',title:'Finder验收.png',base64:png.toString('base64'),mimeType:'image/png',source:clipSource});
 const originals=[{clip:image,bytes:png}];let longText,custom,jpeg;
 if(!nativeMode){
  for(const [format,mime]of[['jpeg','image/jpeg'],['webp','image/webp'],['gif','image/gif']]){const bytes=await sharp(png)[format]().toBuffer();const clip=await host.request('context/save',{kind:'image',title:'同名文件.png',base64:bytes.toString('base64'),mimeType:mime,source:clipSource});originals.push({clip,bytes});if(format==='jpeg')jpeg=clip;}
  longText=await host.request('context/save',{kind:'text',text:('逐行保留中文与路径 /workspace/项目\n').repeat(24),source:clipSource});
  custom=await host.request('context/save',{kind:'text',title:'独立资料名称',text:originalText,source:clipSource});
 }
 await host.shutdown();const layout=createInitialDesktopState(cwd),pane=layout.nativeWindows[0].windows[0].root;
 pane.sessionId=target.id;pane.draft='原有草稿，请勿发送。';if(jpeg){pane.contextClipIds=[jpeg.id];pane.contextOriginalImageIds=[jpeg.id];}layout.contextTray={open:true};await new DesktopLayoutStore().save(layout);
 await new DesktopLayoutStore().saveLanguage("zh-CN");
 const starts=[],attempts=[],reads=[];let pending=0,lastRpc=Date.now(),turns=0,holdRead=false,releaseRead;
 const register=ipcMain.handle.bind(ipcMain);
 ipcMain.handle=(channel,listener)=>register(channel,async(event,...args)=>{
  pending++;lastRpc=Date.now();let attempt;
  try{
   if(channel==='sancho:request'){
    if(args[0]==='models/list')return{models:[]};if(args[0]==='session/title/generate')return{scheduled:false};
    if(['turn/start','turn/steer','turn/queue'].includes(args[0])){turns++;throw new Error('No model calls allowed');}
   }
   if(channel==='sancho:context-file-drag'){attempt={id:args[0]};attempts.push(attempt);}
   if(channel==='sancho:context-file-drag-read'&&holdRead)await new Promise(resolve=>{releaseRead=resolve;});
   const value=await listener(event,...args);if(attempt)attempt.result=value;
   if(channel==='sancho:context-file-drag-read')reads.push({paths:args[0],result:value});
   return channel==='sancho:request'&&args[0]==='initialize'?{...value,auth:{loggedIn:true,email:'fixture@example.invalid'}}:value;
  }catch(error){if(attempt)attempt.error=String(error);throw error;}finally{pending--;lastRpc=Date.now();}
 });
 await import(process.argv[2]?pathToFileURL(join(resolve(process.argv[2]),'dist/desktop/main.js')).href:'../dist/desktop/main.js');
 const until=async check=>{for(let n=0;n<360;n++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw new Error('file drag condition not reached: '+JSON.stringify({attempts,pending,starts:starts.length}));};
 await until(()=>BrowserWindow.getAllWindows().length===2&&BrowserWindow.getAllWindows().some(w=>w.webContents.getURL().includes('context-tray.html')));
 const tray=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('context-tray.html')),workspace=BrowserWindow.getAllWindows().find(w=>w!==tray),tj=code=>tray.webContents.executeJavaScript(code),js=code=>workspace.webContents.executeJavaScript(code);
 for(const w of[tray,workspace]){w.webContents.setBackgroundThrottling(false);w.webContents.debugger.attach('1.3');}
 await until(()=>tj("document.querySelectorAll('.context-clip').length>=2").catch(()=>false));await until(()=>js("!!document.querySelector('.pane-prompt')&&!document.querySelector('.send-button').disabled").catch(()=>false));
 await mkdir('build/qa/context-file-drag',{recursive:true});
 if(nativeMode){
  const destination=join(root,'Finder验收');await mkdir(destination);tray.setTitle('Sancho Finder拖拽验收（合成资料）');tray.show();tray.focus();
  await writeFile(join(root,'expected.png'),png);await writeFile(join(root,'expected.txt'),originalText);
  await writeFile('build/qa/context-file-drag/native-fixture.json',JSON.stringify({root,destination,imageId:image.id,textId:text.id,expectedPng:join(root,'expected.png'),expectedText:join(root,'expected.txt')},null,2)+'\n');
  console.log('NATIVE_DRAG_READY '+root);clearTimeout(timer);return;
 }
 tray.webContents.startDrag=item=>{assert.ok(!item.icon.isEmpty());starts.push({file:item.file,icon:item.icon.getSize()});};
 const originalIcon=app.getFileIcon.bind(app);let holdIcon=false;const icons=[];
 app.getFileIcon=async(...args)=>{if(holdIcon)await new Promise(resolve=>icons.push({file:args[0],release:resolve}));return originalIcon(...args);};
 let mouseDowns=0;tray.webContents.on('before-mouse-event',(_e,input)=>{if(input.type==='mouseDown')mouseDowns++;});
 const mouseDown=async id=>{tray.show();if(!simulateMouse){tray.focus();await until(()=>tray.isFocused());}const point=await tj(`(()=>{const c=document.querySelector('[data-clip-id="${id}"]');c.scrollIntoView({block:'center'});const r=c.getBoundingClientRect();return{x:Math.round(r.x+6),y:Math.round(r.y+6)};})()`),before=mouseDowns;if(simulateMouse)tray.webContents.emit('before-mouse-event',{}, {type:'mouseDown',...point,button:'left',clickCount:1});else tray.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:1});await until(()=>mouseDowns>before);return point;};
 const mouseUp=point=>{if(simulateMouse)tray.webContents.emit('before-mouse-event',{}, {type:'mouseUp',...point,button:'left',clickCount:1});else tray.webContents.sendInputEvent({type:'mouseUp',...point,button:'left',clickCount:1});};
 const begin=async id=>{const point=await mouseDown(id),index=attempts.length;const drag=await tj(`(()=>{const d=new DataTransfer(),e=new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:d});document.querySelector('[data-clip-id="${id}"]').dispatchEvent(e);return{prevented:e.defaultPrevented,plain:d.getData('text/plain')};})()`);assert.deepEqual(drag,{prevented:true,plain:''});await until(()=>attempts.length>index);return{point,index};};
 const finish=async record=>{await until(()=>!!attempts[record.index].result||!!attempts[record.index].error);mouseUp(record.point);assert.equal(attempts[record.index].error,undefined);return attempts[record.index].result;};
 const start=async id=>{const n=starts.length,r=await begin(id);assert.deepEqual(await finish(r),{started:true});assert.equal(starts.length,n+1);return starts.at(-1).file;};
 const quiet=async()=>{await until(()=>pending===0&&Date.now()-lastRpc>60);};
 const drop=async(window,selector,file)=>{const p=await window.webContents.executeJavaScript(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);const data={items:[],files:[file],dragOperationsMask:1};for(const type of['dragEnter','dragOver','drop'])await window.webContents.debugger.sendCommand('Input.dispatchDragEvent',{type,...p,data});await quiet();};
 const checks=[];
 const short=await tj(`(()=>{const c=document.querySelector('[data-clip-id="${text.id}"]');return{title:!!c.querySelector('.context-clip-title'),body:c.querySelector('.context-clip-text').textContent,expand:c.querySelector('.context-clip-expand').hidden,tools:c.querySelectorAll('.context-clip-tools').length};})()`);
 assert.deepEqual(short,{title:false,body:'短文只显示一次',expand:true,tools:0});checks.push('short text appears once, without redundant title, full-text toggle or always-visible tool rows');
 await tj(`document.querySelector('[data-clip-id="${longText.id}"]').scrollIntoView()`);await quiet();await until(()=>tj(`!document.querySelector('[data-clip-id="${longText.id}"] .context-clip-expand').hidden`));
 const bodyBefore=await tj(`document.querySelector('[data-clip-id="${longText.id}"] .context-clip-text').textContent`);await tj(`document.querySelector('[data-clip-id="${longText.id}"] .context-clip-expand').click()`);assert.equal(await tj(`document.querySelector('[data-clip-id="${longText.id}"] .context-clip-text').textContent`),bodyBefore);assert.equal(await tj(`document.querySelectorAll('[data-clip-id="${longText.id}"] pre').length`),1);
 await tj(`document.querySelector('[data-clip-id="${custom.id}"] .context-clip-more').click()`);assert.equal(await tj("document.querySelectorAll('.workbench-menu[open] [role=menuitem]').length"),4);await tj("document.querySelector('.workbench-menu').close()");checks.push('long text expands in one body; custom title is preserved; secondary operations remain in a keyboard-accessible menu');
 for(const width of[300,370,540]){tray.setSize(width,650);await quiet();assert.equal(await tj('document.documentElement.scrollWidth<=innerWidth'),true);await writeFile(`build/qa/context-file-drag/tray-${width}.png`,(await tray.webContents.capturePage()).toPNG());}tray.setSize(370,650);
 const files=[];for(const item of originals){const file=await start(item.clip.id);assert.deepEqual(await readFile(file),item.bytes);const ext={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp','image/gif':'.gif'}[item.clip.image.mimeType];assert.ok(basename(file).endsWith(ext));files.push(file);}
 const textFile=await start(custom.id);assert.equal(await readFile(textFile,'utf8'),originalText);checks.push('PNG/JPEG/WebP/GIF original bytes and Unicode text export with real format suffixes through the native startDrag boundary');
 const originalDraft=await js("document.querySelector('.pane-prompt').value");await drop(workspace,'.conversation',files[0]);await drop(workspace,'.pane-header',textFile);await drop(workspace,'.composer',textFile);
 const targetState=(await js('window.sancho.desktopState()')).state.nativeWindows[0].windows[0].root;
 assert.equal(targetState.draft,originalDraft);assert.deepEqual(new Set(targetState.contextClipIds),new Set([jpeg.id,image.id,custom.id]));assert.deepEqual(targetState.contextOriginalImageIds,[jpeg.id]);assert.equal(turns,0);assert.equal(reads.at(-1).result.clipId,custom.id);checks.push('file-backed internal drops resolve the original clip, preserve source/draft/original-image flags, deduplicate and never send');
 const count=await tj("document.querySelectorAll('.context-clip').length");await tj("document.getElementById('context-notice')?.remove()");await drop(tray,'#context-clips',textFile);assert.equal(await tj("document.querySelectorAll('.context-clip').length"),count);assert.equal(await tj("!!document.getElementById('context-notice')"),false);checks.push('returning an active native file to the tray creates neither a duplicate nor a saved toast');
 await tj(`window.sancho.request('context/remove',{id:${JSON.stringify(custom.id)}})`);await quiet();await drop(tray,'#context-clips',textFile);assert.equal(await tj(`window.sancho.request('context/get',{id:${JSON.stringify(custom.id)}}).then(c=>!!c.removedAt)`),false);assert.equal(await tj("document.getElementById('context-notice').textContent"),'资料已恢复');checks.push('returning a removed file restores its existing clip once');
 assert.equal(await tj("window.sancho.contextFileDragRead([new File(['x'],'假文件.png',{type:'image/png'})])"),null);checks.push('a JS-created file cannot impersonate a registered native snapshot');
 holdRead=true;releaseRead=undefined;const laterDrop=drop(workspace,'.conversation',files[0]);await until(()=>!!releaseRead);
 await js(`window.sancho.desktopCommand('set_session',{paneId:${JSON.stringify(pane.id)},sessionId:${JSON.stringify(other.id)},cwd:${JSON.stringify(cwd)}})`);holdRead=false;releaseRead();await laterDrop;
 await until(()=>js("!!document.querySelector('.pane-prompt')"));assert.equal(await js("document.querySelectorAll('.context-reference').length"),0);checks.push('late native identification remains bound to the original session and does not attach to the replacement session');
 holdIcon=true;const canceled=await begin(text.id);await until(()=>icons.length===1);const beforeCancel=starts.length;mouseUp(canceled.point);icons[0].release();assert.deepEqual(await finish(canceled),{started:false});assert.equal(starts.length,beforeCancel);checks.push('mouse release during preparation prevents a late native drag');
 const a=await begin(text.id);await until(()=>icons.length===2);const b=await begin(custom.id);await until(()=>icons.length===3);icons[2].release();assert.deepEqual(await finish(b),{started:true});icons[1].release();assert.deepEqual(await finish(a),{started:false});assert.equal(basename(starts.at(-1).file),'独立资料名称.txt');checks.push('a newer drag supersedes an older delayed drag without exporting the wrong clip');
 const closing=await begin(text.id);await until(()=>icons.length===4);const beforeClose=starts.length;tray.hide();icons[3].release();await until(()=>!!attempts[closing.index].result);assert.deepEqual(attempts[closing.index].result,{started:false});assert.equal(starts.length,beforeClose);checks.push('hiding the source window cancels delayed native startup');holdIcon=false;
 // A representative overview uses real save/remove actions on synthetic clips.
 await js("window.sancho.desktopCommand('context_show')");
 await tj(`(async()=>{for(const c of await window.sancho.request('context/list'))if(!${JSON.stringify([text.id,image.id])}.includes(c.id))await window.sancho.request('context/remove',{id:c.id});await window.sancho.request('context/save',{kind:'text',text:'另一条完整保留的文字',source:${JSON.stringify(clipSource)}});document.getElementById('context-search').value='';document.getElementById('context-filter').value='all';})()`);await quiet();
 await until(()=>tj("document.querySelectorAll('.context-clip').length===3"));
 await until(()=>tj("!document.getElementById('context-notice')||document.getElementById('context-notice').hidden"));
 for(const width of[300,370,540]){tray.setSize(width,800);await quiet();await tj("document.getElementById('context-clips').scrollTop=0");assert.equal(await tj('document.documentElement.scrollWidth<=innerWidth'),true);await writeFile(`build/qa/context-file-drag/overview-${width}.png`,(await tray.webContents.capturePage()).toPNG());}
 const result={checks,modelRequests:turns,mouseBoundary:simulateMouse?'simulated Main lifecycle events':'Electron before-mouse-event and Chromium input',scope:'real Main/renderer/IPC/files and Chromium input; native startDrag intercepted; byte-exact files tested; Finder drop needs separate physical verification'};
 await writeFile('build/qa/context-file-drag/ui-results.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));clearTimeout(timer);app.quit();
}
void main().catch(error=>{console.error(error);app.exit(1);});
