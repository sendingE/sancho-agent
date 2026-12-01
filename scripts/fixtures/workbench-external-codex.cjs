#!/usr/bin/env node
const assert = require("node:assert/strict");
const { appendFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { createInterface } = require("node:readline");

assert.deepEqual(process.argv.slice(2), ["app-server", "--listen", "stdio://"]);

const wire = join(dirname(process.argv[1]), "wire.jsonl");
const threadId = "fixture-workbench-thread";
const turnId = "fixture-workbench-turn";
const itemId = "fixture-workbench-response";
const replyText = "Response from the external Codex fixture.";

function write(message) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function reply(id, result) { write({ id, result }); }

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(wire, `${JSON.stringify({ method, params, cwd: process.cwd() })}\n`);
  switch (method) {
    case "initialize": reply(id, { userAgent: "sancho-workbench-fixture" }); break;
    case "initialized": break;
    case "thread/start": reply(id, { thread: { id: threadId, cwd: process.cwd() } }); break;
    case "turn/start":
      reply(id, { turn: { id: turnId, status: "inProgress" } });
      write({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta: replyText } });
      write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      break;
    default: if (id !== undefined) write({ id, error: { code: -32601, message: "Unexpected fixture method" } });
  }
});
