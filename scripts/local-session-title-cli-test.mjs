// Exercise the source-built CLI entrypoint with an offline provider. No keychain,
// account or provider endpoint is used; all runtime data lives in this fixture.
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const root = await mkdtemp(join(tmpdir(), 'sancho-local-title-cli-'));
const originalHome = process.env.SANCHO_HOME, originalFetch = globalThis.fetch;
process.env.SANCHO_HOME = join(root, 'home');
let calls = 0, connectionChecks = 0, networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('No network request allowed in local-title CLI fixture'); };
const offline = initialModel => {
  let model = initialModel;
  return { get model() { return model; }, setModel(value) { model = value; }, setReasoningEffort() {}, async listModels() { return { models: [] }; }, async respond(request) {
    calls++; assert.ok(!request.sessionId.startsWith('title-'));
    return { text: 'Synthetic CLI reply', toolCalls: [], outputItems: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic CLI reply' }] }] };
  } };
};
// Keep this acceptance harness runnable on the clean committed baseline as
// well as the separate, pending model-connection refactor in the worktree.
let restoreProvider;
try {
  const { ProviderConnections } = await import('../dist/providers/connections.js');
  const create = ProviderConnections.prototype.create, verify = ProviderConnections.prototype.verifyConnected;
  ProviderConnections.prototype.verifyConnected = async () => { connectionChecks++; };
  ProviderConnections.prototype.create = (_id, model) => offline(model);
  restoreProvider = () => { ProviderConnections.prototype.create = create; ProviderConnections.prototype.verifyConnected = verify; };
} catch (error) { throw error; }

let host;
try {
  await mkdir(join(root, 'workspace')); const cwd = await realpath(join(root, 'workspace'));
  const { main } = await import('../dist/cli.js');
  await main(['run', '--cwd', cwd, '--session', 'local-title-cli', 'First local CLI topic']);
  const path = join(process.env.SANCHO_HOME, 'sessions', 'local-title-cli.jsonl'), before = await readFile(path, 'utf8');
  const records = before.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.filter(record => record.details.sessionTitle).length, 1);
  assert.deepEqual(records.find(record => record.type === 'run_started').details.sessionTitle, { source: 'first_user_message', title: 'First local CLI topic' });
  assert.equal(records.filter(record => record.type === 'session_title_generation').length, 0);
  const { RuntimeHost } = await import('../dist/runtime-host/host.js');
  host = new RuntimeHost({ homeDirectory: process.env.SANCHO_HOME, defaultWorkspace: cwd, providerFactory: ({ model }) => offline(model), emit() {} });
  const opened = await host.request('session/open', { sessionId: 'local-title-cli' });
  assert.equal(opened.session.title, 'First local CLI topic');
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await host.request('session/title/generate', { sessionId: 'local-title-cli' }), { scheduled: false });
  assert.equal(calls, 1); assert.equal(networkCalls, 0); assert.equal(connectionChecks, 1);
  await mkdir('build/qa/issue9-local-titles', { recursive: true });
  const result = { sourceBuiltCliEntrypoint: true, firstInputTitlePersisted: true, reopenedByHostWithoutJournalRewrite: true, providerCalls: calls, auxiliaryNamingCalls: 0, networkCalls, realModelRequests: 0, scope: 'compiled CLI main with offline provider and connection check stubbed; isolated SANCHO_HOME; no production credentials or real provider' };
  await writeFile('build/qa/issue9-local-titles/cli-results.json', JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await host?.shutdown(); restoreProvider();
  globalThis.fetch = originalFetch;
  if (originalHome === undefined) delete process.env.SANCHO_HOME; else process.env.SANCHO_HOME = originalHome;
  await rm(root, { recursive: true, force: true });
}
