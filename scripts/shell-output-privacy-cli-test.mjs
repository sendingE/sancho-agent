// Compiled CLI and Host with real MXC, an encrypted synthetic vault and an
// offline provider. Never opens the user's Keychain, account or application.
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { MacKeychainKey, CredentialStore } from '../dist/credentials/store.js';
import { ProviderConnections } from '../dist/providers/connections.js';
import { TerminalUi } from '../dist/ui/terminal-ui.js';
import { RuntimeHost } from '../dist/runtime-host/host.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'sancho-output-cli-')));
const home = join(root, 'control'), cwd = join(root, 'workspace'); await mkdir(cwd);
const secret = 'enrolled+cli/value-38175', variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')];
const previous = { home: process.env.SANCHO_HOME, fetch: globalThis.fetch, key: MacKeychainKey.prototype.get,
  create: ProviderConnections.prototype.create, verify: ProviderConnections.prototype.verifyConnected,
  approve: TerminalUi.prototype.approve, write: process.stdout.write };
let modelRequests = 0, networkRequests = 0, approvals = 0, cliOutput = '', host;
const checkedModelResults = [];
const provider = model => {
  let step = 0;
  return { model, async getContextLimits() { return { source:'configured', contextWindow:100000, identity:'offline' }; },
    async respond(request) {
      modelRequests++;
      if (step++ === 0) {
        const call = { callId: crypto.randomUUID(), name:'run_command', arguments:{ command:'cat fixture-values.txt' } };
        return { status:'completed', text:'', toolCalls:[call], outputItems:[{type:'function_call',call_id:call.callId,name:call.name,arguments:JSON.stringify(call.arguments)}] };
      }
      const results = request.input.filter(item => item.type === 'function_call_output');
      assert.equal(results.length,1); const output = JSON.stringify(results);
      assert.ok(output.includes('[REDACTED]')); for (const value of variants) assert.ok(!output.includes(value));
      checkedModelResults.push(true);
      return { status:'completed',text:'Synthetic output verified',toolCalls:[],outputItems:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Synthetic output verified'}]}] };
    } };
};
const until = async predicate => { for(let attempt=0;attempt<400;attempt++) { if(await predicate()) return; await new Promise(resolve=>setTimeout(resolve,25)); } throw new Error('Synthetic Host did not settle'); };
try {
  process.env.SANCHO_HOME = home;
  globalThis.fetch = async () => { networkRequests++; throw new Error('Public network disabled in output privacy fixture'); };
  MacKeychainKey.prototype.get = async () => Buffer.alloc(32,6);
  ProviderConnections.prototype.verifyConnected = async () => {};
  ProviderConnections.prototype.create = (_id,model) => provider(model);
  TerminalUi.prototype.approve = async (_call,_description,context) => { approvals++; assert.equal(context.workspaceTrustRequired,true); return true; };
  await new CredentialStore(home).save({id:'fixture',label:'Synthetic only',workspace:cwd,env:'ISSUE9_CLI_ENROLLED',header:'Authorization',prefix:'Bearer ',target:'https://example.invalid/',methods:['GET'],secret});
  await writeFile(join(cwd,'fixture-values.txt'),`ordinary\n${variants.join('\n')}\n`);
  process.stdout.write = function(chunk,...args) { cliOutput += chunk.toString(); return previous.write.call(this,chunk,...args); };
  const { main } = await import('../dist/cli.js');
  await main(['run','--cwd',cwd,'--session','output-privacy-cli','--permission-mode','full-allow','Read the synthetic fixture output']);
  process.stdout.write = previous.write;
  assert.ok(cliOutput.includes('[REDACTED]')); for(const value of variants) assert.ok(!cliOutput.includes(value));
  const cliJournal = await readFile(join(home,'sessions','output-privacy-cli.jsonl'),'utf8');
  assert.ok(cliJournal.includes('[REDACTED]')); for(const value of variants) assert.ok(!cliJournal.includes(value));

  const events=[];
  host = new RuntimeHost({homeDirectory:home,defaultWorkspace:cwd,providerFactory:({model})=>provider(model),emit(method,params) {
    events.push({method,params});
    if(method==='approval/requested') { approvals++; queueMicrotask(()=>{void host.request('approval/respond',{approvalId:params.approvalId,choice:'once'});}); }
  }});
  const opened=await host.request('session/create',{cwd});
  await host.request('session/permissions/set_preset',{sessionId:opened.session.id,preset:'full-allow'});
  await host.request('turn/start',{sessionId:opened.session.id,message:'Read the synthetic fixture output'});
  await until(()=>events.some(event=>event.method==='turn/completed'));
  const toolEvents=events.filter(event=>event.method==='tool/result'); assert.equal(toolEvents.length,1);
  const rendererPayload=JSON.stringify(toolEvents); assert.ok(rendererPayload.includes('[REDACTED]'));
  const reopened=JSON.stringify(await host.request('session/open',{sessionId:opened.session.id}));
  const hostJournal=await readFile(join(home,'sessions',opened.session.id+'.jsonl'),'utf8');
  for(const value of variants) { assert.ok(!rendererPayload.includes(value)); assert.ok(!reopened.includes(value)); assert.ok(!hostJournal.includes(value)); }
  assert.equal(checkedModelResults.length,2); assert.equal(modelRequests,4); assert.equal(networkRequests,0); assert.equal(approvals,2);
  const result={compiledCli:true,realMxc:true,encryptedSyntheticVault:true,keychain:'stubbed key provider; no system Keychain access',
    checks:['CLI terminal output redacted','CLI persisted journal redacted','both next model requests receive only redacted tool results','Host renderer notification and reopened history redacted','existing first-workspace trust answered only in isolated fixture'],
    syntheticModelCalls:modelRequests,realModelRequests:0,networkRequests,scope:'source-built CLI main and RuntimeHost; provider and connection checks stubbed; synthetic data only; no personal App or account changes'};
  await mkdir('build/qa/issue9-approved-privacy',{recursive:true});
  await writeFile('build/qa/issue9-approved-privacy/cli-host-results.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result,null,2));
} finally {
  process.stdout.write=previous.write; await host?.shutdown();
  MacKeychainKey.prototype.get=previous.key;ProviderConnections.prototype.create=previous.create;ProviderConnections.prototype.verifyConnected=previous.verify;TerminalUi.prototype.approve=previous.approve;globalThis.fetch=previous.fetch;
  if(previous.home===undefined)delete process.env.SANCHO_HOME;else process.env.SANCHO_HOME=previous.home;
  await rm(root,{recursive:true,force:true});
}
