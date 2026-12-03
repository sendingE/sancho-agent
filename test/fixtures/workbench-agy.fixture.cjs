const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");

const mode = process.env.AGY_FIXTURE_MODE;
const log = process.env.AGY_FIXTURE_LOG;
const active = [];
let sessionId = "antigravity-session";
let cancelSeen = false;

function write(value) { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`); }
function response(id, result) { write({ id, result }); }
function update(update, id = sessionId) { write({ method: "session/update", params: { sessionId: id, update } }); }
function text(text, id = sessionId, sessionUpdate = "agent_message_chunk") {
  update({ sessionUpdate, content: { type: "text", text } }, id);
}

function complete(stopReason) {
  for (const id of active.splice(0)) response(id, { stopReason });
}

function requestPermission() {
  update({ sessionUpdate: "tool_call", toolCallId: "tool-a", title: "Review configuration", kind: "edit", status: "pending", locations: [{ path: "/workspace/config.md" }] });
  write({ id: "permission-a", method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "tool-a" }, options: [
      { optionId: "allow", name: "Allow once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  } });
  if (mode === "remote-cancel") write({ method: "$/cancel_request", params: { requestId: "permission-a" } });
}

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", line => {
  const message = JSON.parse(line);
  appendFileSync(log, `${line}\n`);
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      response(id, { protocolVersion: 1, agentCapabilities: {
        promptCapabilities: { image: mode !== "no-image" },
        ...(mode === "unrestorable" ? {} : { loadSession: true }),
        ...(["resume", "resume-fallback", "resume-failure"].includes(mode) ? { sessionCapabilities: { resume: {} } } : {}),
      } });
      break;
    case "session/new":
      if (mode === "auth") write({ id, error: { code: -32000, message: "Authentication required" } });
      else response(id, { sessionId });
      break;
    case "session/resume":
      if (mode === "resume-fallback") write({ id, error: { code: -32601, message: "Method not found" } });
      else if (mode === "resume-failure") write({ id, error: { code: -32002, message: "Resource not found" } });
      else { sessionId = params.sessionId; response(id, {}); }
      break;
    case "session/load":
      sessionId = params.sessionId;
      text("Earlier history");
      response(id, {});
      break;
    case "session/prompt": {
      active.push(id);
      if (mode === "steer") {
        if (active.length === 1) text("first prompt open");
        else {
          response(active.shift(), { stopReason: "end_turn" });
          text("steering prompt open");
        }
        break;
      }
      text("Private reasoning", sessionId, "agent_thought_chunk");
      text("Another session", "unrelated-session");
      text("Current answer");
      if (["approval", "cancel", "remote-cancel"].includes(mode)) requestPermission();
      else complete("end_turn");
      break;
    }
    case "session/cancel":
      cancelSeen = true;
      if (mode === "steer") complete("cancelled");
      break;
    default:
      if (mode === "approval" && id === "permission-a") {
        write({ id: "terminal-a", method: "terminal/create", params: { sessionId, command: "echo", args: ["fixture"] } });
      } else if (id === "terminal-a") {
        write({ id: "fs-a", method: "fs/write_text_file", params: { sessionId, path: "/workspace/config.md", content: "fixture" } });
      } else if (id === "fs-a") {
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-a", status: "completed" });
        complete("end_turn");
      } else if (id === "permission-a" && (cancelSeen || mode === "remote-cancel")) {
        complete("cancelled");
      }
  }
});
