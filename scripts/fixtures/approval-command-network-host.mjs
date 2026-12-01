// Product Host with an offline provider; controls are private to isolated UI QA.
import { createInterface } from 'node:readline';
import { RuntimeHost } from '../../dist/runtime-host/host.js';
import { parseJsonRpcLine, serializeJsonRpc, notification, successResponse, errorResponse } from '../../dist/runtime-host/protocol.js';
const write = value => process.stdout.write(serializeJsonRpc(value));
let plan, used = false, calls = 0; const reviews = [];
const final = text => ({ status: 'completed', text, toolCalls: [], outputItems: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] });
const provider = { model: 'offline-approval', setModel() {}, setReasoningEffort() {}, async listModels() { return { models: [] }; },
  async respond(request) {
    calls++;
    if (request.sessionId.startsWith('approval-review-')) { reviews.push(JSON.parse(request.input[0].content[0].text)); return final(JSON.stringify({ decision: plan.verdict ?? 'allow' })); }
    if (plan && !used) { used = true; const call = { callId: crypto.randomUUID(), name: 'run_command', arguments: { command: plan.command, network: plan.network ?? 'deny' } }; return { status: 'completed', text: '', toolCalls: [call], outputItems: [{ type: 'function_call', call_id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) }] }; }
    return final('Synthetic completed');
  }
};
const host = new RuntimeHost({ providerFactory: () => provider, emit: (method, params) => write(notification(method, params)) });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  let message;
  try {
    message = parseJsonRpcLine(line); let value;
    if (message.method === 'test/plan') { plan = message.params; used = false; value = {}; }
    else if (message.method === 'test/state') value = { calls, reviews, realModelRequests: 0 };
    else value = await host.request(message.method, message.params);
    if ('id' in message) write(successResponse(message.id, value));
    if (message.method === 'shutdown') { await host.shutdown(); process.exit(0); }
  } catch (error) { write(errorResponse(message?.id ?? null, error)); }
});
input.on('close', () => void host.shutdown().finally(() => process.exit(0)));
process.on('SIGTERM', () => void host.shutdown().finally(() => process.exit(0)));
