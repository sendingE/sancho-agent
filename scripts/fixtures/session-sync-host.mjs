// Offline provider controls for A07. Product RuntimeHost and JSON-RPC protocol,
// private test home only; no OAuth/model requests. Not a product entrypoint.
import { createInterface } from 'node:readline';
import { RuntimeHost } from '../../dist/runtime-host/host.js';
import { parseJsonRpcLine, serializeJsonRpc, notification, successResponse, errorResponse } from '../../dist/runtime-host/protocol.js';
const write = value => process.stdout.write(serializeJsonRpc(value));
let current, calls = 0;
const final = text => ({ text, toolCalls: [], outputItems: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const provider = { model: 'offline', reasoningEffort: undefined, setModel(value) { this.model = value; }, setReasoningEffort(value) { this.reasoningEffort = value; },
  async listModels() { return { models: [], stale: false, authority: 'account_live', fetchedAt: Date.now() }; },
  respond(request, delta) { calls++; return new Promise((resolve, reject) => {
    current = { delta, resolve, reject, text: '' };
    request.signal?.addEventListener('abort', () => { current = undefined; reject(request.signal.reason ?? new Error('aborted')); }, { once: true });
  }); }
};
const host = new RuntimeHost({ defaultWorkspace: process.argv.find(s => s.startsWith('--default-workspace='))?.split('=').slice(1).join('='), providerFactory: () => provider, emit: (method, params) => write(notification(method, params)) });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  let message;
  try {
    message = parseJsonRpcLine(line); let value;
    if (message.method === 'test/state') value = { calls, waiting: !!current };
    else if (message.method === 'test/delta') { if (!current) throw new Error('not sampling'); current.text += message.params.text; current.delta(message.params.text); value = {}; }
    else if (message.method === 'test/finish') { if (!current) throw new Error('not sampling'); const task = current; current = undefined; task.resolve(final(task.text)); value = {}; }
    else if (message.method === 'test/tool') {
      if (!current) throw new Error('not sampling'); const task = current; current = undefined;
      const call = { callId: 'fixture-write', name: 'write_file', arguments: { path: 'fixture.txt', content: 'never approved' } };
      task.resolve({ text: task.text, toolCalls: [call], outputItems: [...final(task.text).outputItems, { type: 'function_call', call_id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) }] }); value = {};
    } else { value = await host.request(message.method, message.params); }
    if ('id' in message) write(successResponse(message.id, value));
    if (message.method === 'shutdown') { await host.shutdown(); process.exit(0); }
  } catch (error) { write(errorResponse(message?.id ?? null, error)); }
});
input.on('close', () => void host.shutdown().finally(() => process.exit(0)));
process.on('SIGTERM', () => void host.shutdown().finally(() => process.exit(0)));
