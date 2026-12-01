import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeHost, type RuntimeHostProvider } from "../src/runtime-host/host.js";
import type { ProviderRequest, ProviderTurn } from "../src/core/types.js";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
function gate() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const summary = "## Goal\nCheck\n## Constraints & Preferences\nNo deploy\n## Progress\n### Done\nRead\n### In Progress\nTest\n### Blocked\nNone\n## Key Decisions\nKeep API\n## Next Steps\nTest\n## Critical Context\napp.ts";
const answer = (text: string): ProviderTurn => ({ status: "completed", text, toolCalls: [], outputItems: [{ role: "assistant", type: "message", content: [{ type: "output_text", text }] }] });
class Provider implements RuntimeHostProvider {
  model = "fixture"; reasoningEffort: string | undefined; calls: ProviderRequest[] = [];
  handler: (r: ProviderRequest) => Promise<ProviderTurn> = async r => answer(r.tools.length ? "done" : summary);
  setModel(value: string) { this.model = value; }
  setReasoningEffort(value: string | undefined) { this.reasoningEffort = value; }
  async getContextLimits() { return { source: "configured" as const, contextWindow: 32768, identity: "fixture-account" }; }
  async listModels() { return { models: [], authority: "account_live" as const, stale: false, fetchedAt: Date.now() }; }
  async respond(r: ProviderRequest) { this.calls.push(r); return this.handler(r); }
}
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "sancho-c04-host-")); directories.push(home);
  const provider = new Provider(), events: Array<{ method: string; params: any }> = [];
  const host = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, providerFactory: () => provider,
    emit: (method, params) => events.push({ method, params }) });
  const opened = await host.request("session/create", {}) as any;
  const sessionId = opened.session.id as string;
  const open = async () => await host.request("session/open", { sessionId }) as any;
  return { host, home, provider, events, sessionId, open };
}

describe("C04 Host lifecycle and durable notices", () => {
  it("automatic compaction changes back to waiting before text and replays exactly one durable outcome", async () => {
    const { host, home, provider, events, sessionId, open } = await setup(); const normal = gate(), started = gate();
    provider.handler = async r => { if (r.tools.length) { if (provider.calls.length > 1) { started.resolve(); await normal.promise; } return answer("done"); } return answer(summary); };
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(11000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      await host.request("turn/start", { sessionId, message: "next ".repeat(9000) }); await started.promise;
      const live = await open(); expect(live.activity.phase).toBe("waiting_model");
      const end = events.find(e => e.method === "session/compaction" && e.params.status === "completed")!;
      expect(end.params).toMatchObject({ trigger: "threshold", saved: true, runId: live.state.activeRunId });
      expect(live.transcript.filter((i: any) => i.id === end.params.notice.id)).toHaveLength(1);
      normal.resolve(); await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      expect(events.findLast(e => e.method === "turn/completed")?.params.runId).toBe(end.params.runId);
      await host.shutdown();
      const restored = new RuntimeHost({ homeDirectory: home, defaultWorkspace: home, providerFactory: () => new Provider(), emit() {} });
      try {
        const replay = await restored.request("session/open", { sessionId }) as any;
        expect(replay.activity).toBeUndefined();
        expect(replay.transcript.filter((i: any) => i.id === end.params.notice.id)).toHaveLength(1);
      } finally { await restored.shutdown(); }
    } finally { normal.resolve(); await host.shutdown(); }
  });

  it("cancelling queued maintenance leaves the active business status untouched", async () => {
    const { host, provider, sessionId, open } = await setup(); const normal = gate();
    provider.handler = async () => { await normal.promise; return answer("done"); };
    try {
      await host.request("turn/start", { sessionId, message: "short" });
      await vi.waitFor(() => expect(provider.calls).toHaveLength(1));
      const accepted = await host.request("session/compact", { sessionId }) as any;
      await host.request("session/compact/cancel", { sessionId, operationId: accepted.request.id });
      const live = await open(); expect(live.activity.phase).toBe("waiting_model"); expect(live.state.activeRunId).toBeTruthy();
      expect(live.transcript.some((i: any) => i.englishText?.includes("Compaction cancelled"))).toBe(true);
    } finally { normal.resolve(); await host.shutdown(); }
  });

  it("stops manual compaction cooperatively, preserves queued input and rejects config/reset while still stopping", async () => {
    const { host, provider, events, sessionId, open } = await setup(); const started = gate(), late = gate();
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(3000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      provider.handler = async () => { started.resolve(); await late.promise; return answer(summary); };
      await host.request("session/compact", { sessionId }); await started.promise;
      expect(await host.request("turn/cancel", { sessionId })).toMatchObject({ cancelled: true });
      expect((await open()).activity.phase).toBe("stopping");
      for (const method of ["config/set_model", "config/set_effort", "session/reset"]) {
        await expect(host.request(method, { sessionId, model: "new", reasoningEffort: "high" })).rejects.toThrow(/running|during a run/);
      }
      await host.request("turn/queue", { sessionId, message: "KEEP_QUEUED" });
      expect((await open()).state.userInputs.some((i: any) => i.text === "KEEP_QUEUED")).toBe(true);
      late.resolve();
      await vi.waitFor(async () => expect((await open()).activity).toBeUndefined());
      const after = await open(); expect(after.state.contextSummary).toBe(null); expect(after.state.queuePaused).toBe(true);
      const end = events.find(e => e.method === "session/compaction" && e.params.status === "cancelled")!;
      expect(after.transcript.filter((i: any) => i.id === end.params.notice.id)).toHaveLength(1);
      expect(provider.calls).toHaveLength(2);
    } finally { late.resolve(); await host.shutdown(); }
  });

  it("logout invalidates active and queued maintenance; a late summary cannot install", async () => {
    const { host, provider, sessionId, open } = await setup(); const started = gate(), late = gate();
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(3000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      provider.handler = async () => { started.resolve(); await late.promise; return answer(summary); };
      await host.request("session/compact", { sessionId }); await started.promise;
      await host.request("session/compact", { sessionId, focus: "queued" });
      await host.request("auth/logout", {});
      expect((await open()).activity.phase).toBe("stopping");
      late.resolve(); await vi.waitFor(async () => expect((await open()).activity).toBeUndefined());
      const after = await open(); expect(after.state.contextSummary).toBe(null);
      expect(after.state.compactions.map((c: any) => c.status)).toEqual(["cancelled", "cancelled"]);
      expect(provider.calls).toHaveLength(2);
    } finally { late.resolve(); await host.shutdown(); }
  });

  it("cancelling queued B preserves running manual A activity and follow-up user messages survive reopen without duplication", async () => {
    const { host, provider, sessionId, open } = await setup(); const started = gate(), late = gate();
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(3000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      provider.handler = async r => { if (!r.tools.length) { started.resolve(); await late.promise; return answer(summary); } return answer("done"); };
      await host.request("session/compact", { sessionId }); await started.promise;
      const second = await host.request("session/compact", { sessionId, focus: "B" }) as any;
      await host.request("session/compact/cancel", { sessionId, operationId: second.request.id });
      expect((await open()).activity.phase).toBe("compacting");
      const admission = await host.request("turn/queue", { sessionId, message: "VISIBLE_FOLLOWUP" }) as any;
      expect((await open()).transcript.filter((i: any) => i.id === `input-${admission.messageId}`)).toHaveLength(1);
      late.resolve();
      await vi.waitFor(async () => expect((await open()).state.userInputs.find((i: any) => i.id === admission.messageId)?.status).toBe("promoted"));
      expect((await open()).transcript.filter((i: any) => i.text === "VISIBLE_FOLLOWUP")).toHaveLength(1);
    } finally { late.resolve(); await host.shutdown(); }
  });

  it("directions admitted during automatic compaction survive snapshot rebuilding as one user message", async () => {
    const { host, provider, sessionId, open } = await setup(); const started = gate(), late = gate();
    provider.handler = async r => { if (!r.tools.length) { started.resolve(); await late.promise; return answer(summary); } return answer("done"); };
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(11000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      await host.request("turn/start", { sessionId, message: "next ".repeat(9000) }); await started.promise;
      const state = (await open()).state;
      await host.request("turn/steer", { sessionId, runId: state.activeRunId, message: "VISIBLE_DIRECTION" });
      expect((await open()).transcript.filter((i: any) => i.text === "VISIBLE_DIRECTION")).toHaveLength(1);
      late.resolve(); await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      expect((await open()).transcript.filter((i: any) => i.text === "VISIBLE_DIRECTION")).toHaveLength(1);
      expect(JSON.stringify(provider.calls.at(-1)!.input)).toContain("VISIBLE_DIRECTION");
    } finally { late.resolve(); await host.shutdown(); }
  });

  it("logout also signals an automatic summary immediately, not only manual maintenance", async () => {
    const { host, provider, sessionId, open } = await setup(); const started = gate(), late = gate(); let signal: AbortSignal | undefined;
    provider.handler = async r => { if (!r.tools.length) { signal = r.signal; started.resolve(); await late.promise; return answer(summary); } return answer("done"); };
    try {
      await host.request("turn/start", { sessionId, message: "old ".repeat(11000) });
      await vi.waitFor(async () => expect((await open()).state.phase).toBe("completed"));
      await host.request("turn/start", { sessionId, message: "next ".repeat(9000) }); await started.promise;
      await host.request("auth/logout", {});
      expect(signal?.aborted).toBe(true); expect((await open()).activity.phase).toBe("stopping");
      late.resolve(); await vi.waitFor(async () => expect((await open()).activity).toBeUndefined());
      expect((await open()).state.contextSummary).toBe(null); expect(provider.calls).toHaveLength(2);
    } finally { late.resolve(); await host.shutdown(); }
  });
});
