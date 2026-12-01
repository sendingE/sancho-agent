// ELECTRON_RUN_AS_NODE=1 <QA app>/Contents/MacOS/Sancho this-script <app.asar>
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const archive=await realpath(resolve(process.argv[2]));
const fromApp=name=>import(pathToFileURL(join(archive,'dist',name)));
const {BuiltinTools}=await fromApp('tools/builtin-tools.js');
const {ToolExecutor}=await fromApp('runtime/tool-executor.js');
const {CredentialStore}=await fromApp('credentials/store.js');
const {CredentialService}=await fromApp('credentials/service.js');
const {SessionPermissionPolicy}=await fromApp('security/session-permission-policy.js');
const root=await realpath(await mkdtemp(join(tmpdir(),'sancho-output-packaged-'))),cwd=join(root,'workspace'),home=join(root,'control');await mkdir(cwd);
const secret='enrolled+packaged/value-81643',variants=[secret,encodeURIComponent(secret),Buffer.from(secret).toString('base64')];
const store=new CredentialStore(home,{get:async()=>Buffer.alloc(32,5)}),credentials=new CredentialService(store);
const policy=new SessionPermissionPolicy('fixture',cwd);policy.setPreset('full-allow');
const tools=new BuiltinTools({homeDirectory:home,credentials,permissions:policy});
const run=async(name,args)=>(await new ToolExecutor({tools,permissionPolicy:policy,sessionId:'fixture',runId:'run',context:{cwd,approve:async()=>false}}).execute([{callId:crypto.randomUUID(),name,arguments:args}])).results[0];
const until=async check=>{for(let n=0;n<300;n++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('Packaged fixture did not settle');};
try{
 await store.save({id:'fixture',label:'Synthetic only',workspace:cwd,env:'ISSUE9_PACKAGED_ENROLLED',header:'Authorization',prefix:'Bearer ',target:'https://example.invalid/',methods:['GET'],secret});
 tools.trustWorkspace(await tools.normalizeToolCall({callId:'trust',name:'run_command',arguments:{command:'pwd'}},{cwd,sessionId:'fixture',runId:'run'}));
 await writeFile(join(cwd,'fixture-values.txt'),`ordinary\n${variants.join('\n')}\n${'safe\n'.repeat(15000)}`);
 const result=await run('run_command',{command:'cat fixture-values.txt; cat fixture-values.txt >&2'});assert.equal(result.ok,true);assert.ok(!('stdout'in result)&&!('stderr'in result));
 const saved=await readFile(result.outputRef.path,'utf8');assert.ok(saved.includes('[REDACTED]'));
 for(const value of variants){assert.ok(!saved.includes(value));assert.ok(!JSON.stringify(result).includes(value));}
 await writeFile(join(cwd,'plain.txt'),'ordinary JSON "你好"\n');const file=await run('read_file',{path:'plain.txt'});assert.equal(file.ok,true);assert.ok(file.output.includes('ordinary JSON "你好"'));
 await writeFile(join(cwd,'split-value.txt'),secret);
 const started=await run('run_command',{command:"printf 'READY\\n'; head -c 10 split-value.txt; printf ready > ready; while [ ! -f continue ]; do sleep 0.03; done; tail -c +11 split-value.txt; printf '\\nDONE\\n'; while [ ! -f release ]; do sleep 0.03; done",background:true});assert.equal(started.ok,true);
 await until(()=>access(join(cwd,'ready')).then(()=>true,()=>false));await until(()=>tools.sandbox.processes()[0]?.output.includes('READY'));
 assert.ok(!JSON.stringify(tools.sandbox.processes()).includes(secret.slice(0,10)));
 const first=await run('read_process',{process_id:started.processId});assert.ok(!first.output.includes(secret.slice(0,10)));
 await writeFile(join(cwd,'continue'),'');await until(()=>tools.sandbox.processes()[0]?.output.includes('DONE'));
 const read=await run('read_process',{process_id:started.processId});assert.ok(read.output.includes('[REDACTED]'));assert.ok(!read.output.includes(secret));
 const html=await readFile(join(archive,'dist/desktop/renderer/index.html'),'utf8');assert.ok(html.includes('Remove API Key from This Device'));assert.ok(html.includes('provider dashboard'));
 const files=['credentials/store.js','storage/tool-output.js','sandbox/mxc-executor.js','tools/builtin-tools.js','desktop/renderer/index.html'];const hashes={};
 for(const name of files){const data=await readFile(join(archive,'dist',name));assert.ok(data.equals(await readFile(join('dist',name))));hashes[name]=createHash('sha256').update(data).digest('hex');}
 const receipt={adHocQaPackage:true,packagedElectron:true,packagedMxc:true,checks:['foreground/stdout/stderr and saved variants redacted','file-worker JSON protocol preserved','split live background, process list and read snapshots protected','new device-local API key copy included','five packaged compiled files match validated build'],compiledFileSha256:hashes,realModelRequests:0,publicNetworkRequests:0,scope:'isolated ad hoc QA App in build directory; no Developer ID/notarization, distribution, personal App replacement or Keychain access'};
 await mkdir('build/qa/issue9-approved-privacy',{recursive:true});await writeFile('build/qa/issue9-approved-privacy/packaged-results.json',JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));
}finally{await tools.sandbox.stop();credentials.close();await rm(root,{recursive:true,force:true});}
