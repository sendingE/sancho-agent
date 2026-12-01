import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Writable } from "node:stream";
import { it, expect, afterEach, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import { TerminalUi } from "../src/ui/terminal-ui.js";
import { RuntimeHost, type RuntimeHostProvider } from "../src/runtime-host/host.js";
import type { ProviderRequest, ProviderTurn } from "../src/core/types.js";
import type { InteractiveModelProvider } from "../src/providers/connected-provider.js";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function directory() { const path = await mkdtemp(join(tmpdir(), "sancho-c03-ui-")); directories.push(path); return path; }
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const summary = "## Goal\n修复测试\n## Constraints & Preferences\n不发布\n## Progress\n### Done\n已读取\n### In Progress\n验证\n### Blocked\n无\n## Key Decisions\n保留接口\n## Next Steps\n测试\n## Critical Context\nsrc/app.ts";
const result = (text: string): ProviderTurn => ({ status: "completed", text, toolCalls: [], outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
class Provider implements RuntimeHostProvider {
  model = "fixture"; reasoningEffort: string | undefined; calls: ProviderRequest[] = [];
  handler: (r: ProviderRequest) => Promise<ProviderTurn> = async r => result(r.tools.length ? "done" : summary);
  setModel(value: string) { this.model = value; }
  setReasoningEffort(value: string | undefined) { this.reasoningEffort = value; }
  async listModels() { return { models: [], authority: "account_live" as const, stale: false, fetchedAt: Date.now() }; }
  async respond(r: ProviderRequest, delta?: (text: string) => void) { this.calls.push(r); const turn = await this.handler(r); if (r.tools.length) delta?.(turn.text); return turn; }
}

it("TUI queues /compact, stays responsive to /cancel and explicitly resumes pending work", async () => {
  const cwd = await directory(), input = new PassThrough(); let output = "";
  const writable = new Writable({ write(chunk, _encoding, callback) { output += String(chunk); callback(); } });
  const first = gate(), summaryStarted = gate(), provider = new Provider();
  provider.handler = async r => {
    if (provider.calls.length === 1) { await first.promise; return result("first done"); }
    if (!r.tools.length) { summaryStarted.resolve(); return new Promise((_resolve, reject) => r.signal!.addEventListener("abort", () => reject(r.signal!.reason), { once: true })); }
    return result("later done");
  };
  const loop = new AgentLoop({ provider, cwd, approve: async () => false }); await loop.initialize();
  const ui = new TerminalUi({ input, output: writable });
  const chat = ui.chat(loop, provider as unknown as InteractiveModelProvider, cwd);
  try {
    input.write(`${"old ".repeat(2000)}\n`); await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    input.write("/compact 保留文件路径\n"); await vi.waitFor(() => expect(output).toContain("Compaction queued"));
    input.write("/queue later task\n"); await vi.waitFor(() => expect(loop.pendingInputs()).toHaveLength(1));
    first.resolve(); await summaryStarted.promise;
    input.write("/cancel\n"); await vi.waitFor(() => expect(loop.isRunning).toBe(false));
    expect(loop.state().queuePaused).toBe(true); expect(provider.calls).toHaveLength(2);
    input.write("/pending\n"); await vi.waitFor(() => expect(output).toContain("The queue is paused"));
    input.write("/resume-queue\n"); await vi.waitFor(() => expect(output).toContain("later done"));
    expect(JSON.stringify(loop.history())).not.toContain("/compact");
  } finally { first.resolve(); input.write("/exit\n"); await chat; await loop.dispose(); }
});

it("Host accepts maintenance while busy, reports state, completes without a fake business turn, and restores no-op", async () => {
  const home = await directory(), provider = new Provider(), hold = gate();
  provider.handler = async r => { if (provider.calls.length === 1) await hold.promise; return result(r.tools.length ? "done" : summary); };
  const events: Array<{ method: string; params: any }> = [];
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, providerFactory: () => provider, emit: (method, params) => events.push({ method, params }) });
  const opened = await host.request("session/create", {}) as any, sessionId = opened.session.id;
  try {
    await host.request("turn/start", { sessionId, message: "old ".repeat(2000) });
    await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
    const accepted = await host.request("session/compact", { sessionId, focus: "keep filenames" }) as any;
    expect(accepted.request.status).toBe("queued"); expect(provider.calls).toHaveLength(1);
    hold.resolve(); await vi.waitFor(() => expect(events.some(e => e.method === "session/compaction" && e.params.status === "completed")).toBe(true));
    await vi.waitFor(() => expect(events.some(e => e.method === "session/updated" && e.params.state.compactions?.[0]?.status === "completed")).toBe(true));
    const after = await host.request("session/open", { sessionId }) as any;
    expect(after.state.activeCompactionId).toBe(null);
    expect(events.filter(e => e.method === "turn/started")).toHaveLength(1);
    expect(after.transcript.filter((item: any) => item.kind === "user")).toHaveLength(1);
    await host.request("session/compact", { sessionId, focus: "keep filenames" });
    await vi.waitFor(() => expect(events.some(e => e.method === "session/compaction" && e.params.status === "noop")).toBe(true));
    expect(provider.calls).toHaveLength(2);
  } finally { hold.resolve(); await host.shutdown(); }
});

it("Host stop also cancels maintenance with no activeRunId and shutdown waits for it", async () => {
  const home = await directory(), provider = new Provider(); let cancelled = false;
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, providerFactory: () => provider, emit() {} });
  const opened = await host.request("session/create", {}) as any, sessionId = opened.session.id;
  await host.request("turn/start", { sessionId, message: "old ".repeat(2000) });
  await vi.waitFor(async () => expect((await host.request("session/open", { sessionId }) as any).state.phase).toBe("completed"));
  provider.handler = r => new Promise((_resolve, reject) => r.signal!.addEventListener("abort", () => { cancelled = true; reject(r.signal!.reason); }, { once: true }));
  await host.request("session/compact", { sessionId });
  await vi.waitFor(() => expect(provider.calls).toHaveLength(2));
  const state = (await host.request("session/open", { sessionId }) as any).state;
  expect(state.activeRunId).toBe(null); expect(state.activeCompactionId).toBeTruthy();
  expect(await host.request("turn/cancel", { sessionId })).toMatchObject({ cancelled: true });
  await host.shutdown(); expect(cancelled).toBe(true);
});
