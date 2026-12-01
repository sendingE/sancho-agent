// Offline model fixture behind the same stdio requests the desktop RuntimeClient sends.
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { ProviderKeyStore } from "../../dist/providers/provider-key-store.js";
import { RuntimeHost } from "../../dist/runtime-host/host.js";
import {
  errorResponse, notification, parseJsonRpcLine, serializeJsonRpc, successResponse,
} from "../../dist/runtime-host/protocol.js";
import { TeamPaneBridge, teamPaneResultMethod } from "../../dist/runtime-host/team-pane-bridge.js";

export const teamFixture = {
  manualReadRequest: "Fixture request: read the sample file and then list the workspace.",
  manualFile: "sample-note.txt",
  manualFileContent: "the sample note contains papaya",
  manualReadReply: "The approved file read and directory listing completed.",
  modeSwitchRequest: "Fixture request: read the note before the mode switch and list files afterward.",
  modeSwitchReply: "The pending file read and the subsequent directory listing completed.",
  parentHistory: "Parent-only history marker: the purple notebook stays with the leader.",
  historyReply: "The leader has recorded its private note.",
  deniedRequest: "Fixture request: prepare a delegated task that I will deny.",
  deniedTitle: "Unapproved teammate",
  deniedTask: "Reply with the phrase 'denied task unexpectedly started'.",
  deniedReply: "The denied delegation did not start.",
  approvedRequest: "Fixture request: delegate a task and wait for the result.",
  workerTitle: "Fixture teammate",
  workerTask: "Return the word kumquat.\nDo not access workspace files.",
  workerReply: "The teammate reports kumquat.",
  leaderReply: "The leader collected: The teammate reports kumquat.",
  draft: "Continue this leader draft after team work.",
  route: { provider: "openai", model: "fixture-pinned", reasoningEffort: "high" },
  defaultRoute: { provider: "anthropic", model: "fixture-global-default", reasoningEffort: null },
  callsFile: "fixture-provider-calls.jsonl",
};

function response(text, onDelta) {
  onDelta?.(text);
  return { status: "completed", text, toolCalls: [], outputItems: [
    { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  ] };
}

function tool(name, callId, args) {
  const rawArguments = JSON.stringify(args);
  return { status: "completed", text: "", toolCalls: [{ name, callId, arguments: args, rawArguments }], outputItems: [
    { type: "function_call", name, call_id: callId, arguments: rawArguments },
  ] };
}

function resultOf(input, callId) {
  const current = input.find(item => item.type === "function_call_output" && item.call_id === callId);
  return current ? JSON.parse(current.output) : undefined;
}

function offlineProvider({ id, model, reasoningEffort }, home) {
  return {
    providerId: id,
    model,
    reasoningEffort,
    setModel(value) { this.model = value; },
    setReasoningEffort(value) { this.reasoningEffort = value; },
    async getContextLimits() { return { source: "configured", contextWindow: 32768, maxOutputTokens: 4096 }; },
    async listModels() { return { models: [{ id: this.model }], authority: "account_live", fetchedAt: Date.now() }; },
    async respond({ input, tools, sessionId, signal }, onDelta) {
      if (sessionId.startsWith("title-")) return response("Team fixture", onDelta);
      const userTexts = input.filter(item => item.role === "user").flatMap(item =>
        item.content.filter(part => part.type === "input_text").map(part => part.text));
      await appendFile(join(home, teamFixture.callsFile), JSON.stringify({
        sessionId, provider: id, model: this.model, reasoningEffort: this.reasoningEffort, input, tools: tools.map(item => item.name),
      }) + "\n");
      const request = userTexts.at(-1);
      switch (request) {
        case teamFixture.manualReadRequest:
        case teamFixture.modeSwitchRequest: {
          const switching = request === teamFixture.modeSwitchRequest;
          const prefix = switching ? "fixture-mode-switch" : "fixture-manual";
          const read = resultOf(input, `${prefix}-read`);
          if (!read) return tool("read_file", `${prefix}-read`, { path: teamFixture.manualFile });
          if (!read.ok || !read.output.includes(teamFixture.manualFileContent)) throw new Error("The approved file read did not return the fixture note.");
          const listed = resultOf(input, `${prefix}-list`);
          if (!listed) return tool("list_files", `${prefix}-list`, { path: "." });
          if (!listed.ok || !listed.output.includes(teamFixture.manualFile)) throw new Error("The directory listing did not return the fixture filename.");
          return response(switching ? teamFixture.modeSwitchReply : teamFixture.manualReadReply, onDelta);
        }
        case teamFixture.parentHistory:
          return response(teamFixture.historyReply, onDelta);
        case teamFixture.deniedRequest: {
          const denied = resultOf(input, "fixture-denied-spawn");
          if (denied) return response(denied.ok === false ? teamFixture.deniedReply : "Denied delegation unexpectedly succeeded.", onDelta);
          return tool("team_spawn", "fixture-denied-spawn", { title: teamFixture.deniedTitle, task: teamFixture.deniedTask });
        }
        case teamFixture.approvedRequest: {
          const collected = resultOf(input, "fixture-team-wait");
          if (collected) {
            const result = JSON.parse(collected.output);
            if (collected.ok && result.status === "completed") return response(`The leader collected: ${result.text}`, onDelta);
            throw new Error(`The fixture leader did not receive a completed result: ${JSON.stringify(collected)}`);
          }
          const started = resultOf(input, "fixture-approved-spawn");
          if (started) {
            const result = started.ok && JSON.parse(started.output);
            if (!result?.childSessionId) throw new Error(`The fixture did not start a worker: ${JSON.stringify(started)}`);
            return tool("team_wait", "fixture-team-wait", { child_session_id: result.childSessionId, wait_ms: 5000 });
          }
          return tool("team_spawn", "fixture-approved-spawn", {
            title: teamFixture.workerTitle, task: teamFixture.workerTask, direction: "columns",
          });
        }
        case teamFixture.workerTask:
          // Let the leader exercise a pending wait before collecting the final reply.
          await delay(300, undefined, { signal });
          return response(teamFixture.workerReply, onDelta);
        default:
          throw new Error(`Unexpected fixture request: ${JSON.stringify(userTexts)}`);
      }
    },
  };
}

async function run() {
  const home = process.env.SANCHO_HOME;
  const workspace = process.argv.find(argument => argument.startsWith("--default-workspace="))?.slice("--default-workspace=".length);
  if (!home || !workspace || !process.argv.includes("--desktop-workbench")) throw new Error("The desktop fixture requires an isolated home and workspace.");
  const write = value => process.stdout.write(serializeJsonRpc(value));
  const emit = (method, params) => write(notification(method, params));
  const bridge = new TeamPaneBridge(emit);
  const keys = new ProviderKeyStore(home, { get: async () => Buffer.alloc(32, 23) });
  await keys.save("openai", "fixture-only-test-key");
  const host = new RuntimeHost({
    homeDirectory: home, defaultWorkspace: workspace, emit, providerKeys: keys, attachTeamPane: bridge.attach,
    providerFactory: options => offlineProvider(options, home),
    apiFetch: async () => { throw new Error("The desktop fixture cannot use the network."); },
  });
  const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    input.close();
    try { await host.shutdown(); }
    finally {
      await new Promise(resolve => process.stdout.write("", resolve));
      process.exit(0);
    }
  }
  input.on("line", line => void dispatch(line));
  input.on("close", () => void close());
  process.once("SIGTERM", () => void close());
  process.once("SIGINT", () => void close());

  async function dispatch(line) {
    let message;
    try {
      message = parseJsonRpcLine(line);
      const result = message.method === teamPaneResultMethod
        ? bridge.accept(message.params) : await host.request(message.method, message.params);
      if ("id" in message) write(successResponse(message.id, result));
      if (message.method === "shutdown") await close();
    } catch (error) {
      write(errorResponse(message?.id ?? null, error));
    }
  }
}

if (process.env.SANCHO_TEAM_UI_FIXTURE === "1" && process.env.ELECTRON_RUN_AS_NODE === "1") await run();
