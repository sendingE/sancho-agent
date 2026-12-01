// Actual compiled CLI entry point; isolated home, synthetic provider, no account or network.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ProviderError } from '../dist/runtime/provider-error.js';
import { markProviderFailure } from '../dist/runtime/provider-error-summary.js';
import { safeDiagnostic } from '../dist/security/log-redaction.js';
const root = await mkdtemp(join(tmpdir(), 'sancho-error-cli-'));
const cwd = join(root, 'workspace'); await mkdir(cwd);
const upstream = 'synthetic-provider-body-must-never-be-public', checks=[];
const moduleUrl = name => pathToFileURL(resolve('dist',name)).href;
try {
  for(const kind of ['typed','plain','string','primitive-network','object-network']) {
    const home=join(root,kind), hook=join(root,kind+'.mjs'), callsFile=join(root,kind+'-calls.json');
    const original = kind==='typed' ? new ProviderError(upstream,{status:429,code:'insufficient_quota',requestId:'req_fixture123'}) : kind==='primitive-network' ? 'fetch failed' : kind==='object-network' ? new Error('fetch failed') : kind==='string' ? upstream : new Error(upstream);
    const expected = safeDiagnostic(markProviderFailure(original));
    await writeFile(hook, `import {writeFileSync} from 'node:fs';
import {ProviderConnections,withProviderDiagnostics} from ${JSON.stringify(moduleUrl('providers/connections.js'))};
import {ProviderError} from ${JSON.stringify(moduleUrl('runtime/provider-error.js'))};
let calls=0,network=0;
globalThis.fetch=async()=>{network++;throw new Error('Unexpected network in fixture');};
ProviderConnections.prototype.verifyConnected=async()=>{};
ProviderConnections.prototype.create=(_id,model)=>withProviderDiagnostics({model,reasoningEffort:undefined,setModel(){},setReasoningEffort(){},async listModels(){return {models:[]};},async getContextLimits(){return {source:'configured',contextWindow:100000,identity:'offline'};},async respond(){calls++;throw ${kind==='typed' ? `new ProviderError(${JSON.stringify(upstream)},{status:429,code:'insufficient_quota',requestId:'req_fixture123'})` : kind==='primitive-network' ? `'fetch failed'` : kind==='object-network' ? `new Error('fetch failed')` : kind==='string' ? JSON.stringify(upstream) : `new Error(${JSON.stringify(upstream)})`};}});
process.on('exit',()=>writeFileSync(${JSON.stringify(callsFile)},JSON.stringify({calls,network})));
`);
    let result;
    try { await promisify(execFile)(process.execPath,['--import',hook,resolve('dist/cli.js'),'run','--cwd',cwd,'--session','summary-'+kind,'test'],{env:{...process.env,SANCHO_HOME:home,NODE_USE_ENV_PROXY:'0'},timeout:15000}); assert.fail('Expected CLI failure'); }
    catch(error) { result=error; }
    assert.equal(result.code,1); assert.ok(result.stderr.includes('sancho: '+expected)); assert.ok(!result.stderr.includes(upstream));
    const journal=await readFile(join(home,'sessions','summary-'+kind+'.jsonl'),'utf8');
    assert.ok(journal.includes(expected)); assert.ok(!journal.includes(upstream));
    const counters=JSON.parse(await readFile(callsFile,'utf8'));
    assert.deepEqual(counters,{calls:kind==='object-network'?3:1,network:0});
    checks.push({kind,exitCode:result.code,summary:expected,...counters});
  }
  const receipt={checks,scope:'actual compiled dist/cli.js entry, synthetic connection/provider, isolated temporary home; no real account, public request or personal App'};
  await mkdir('build/qa/provider-error-summary',{recursive:true});await writeFile('build/qa/provider-error-summary/cli-results.json',JSON.stringify(receipt,null,2)+'\n');console.log(JSON.stringify(receipt,null,2));
} finally {await rm(root,{recursive:true,force:true});}
