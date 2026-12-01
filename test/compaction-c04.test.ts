import { describe, it, expect } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { AgentActivity, CompactionEvent, ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";
import { MemoryEventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import { ProviderError } from "../src/runtime/provider-error.js";
import { compactionNotice } from "../src/runtime/compaction-status.js";

const summary = "## Goal\nCheck project.\n## Constraints & Preferences\nNo deploy.\n## Progress\n### Done\nRead.\n### In Progress\nCheck.\n### Blocked\nNone.\n## Key Decisions\nKeep API.\n## Next Steps\nTest.\n## Critical Context\nsrc/app.ts";
const answer = (text = summary): ProviderTurn => ({ status: "completed", text, toolCalls: [],
  outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
function gate<T = void>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { resolve, promise }; }
class Provider implements ModelProvider {
  model = "fixture"; identity = "account-a"; calls: ProviderRequest[] = [];
  handler: (r: ProviderRequest, index: number) => Promise<ProviderTurn> = async r => answer(r.tools.length ? "done" : summary);
  async getContextLimits() { return { contextWindow: 32768, source: "configured" as const, identity: this.identity }; }
  async respond(r: ProviderRequest) { this.calls.push(structuredClone({ ...r, signal: undefined })); return this.handler(r, this.calls.length - 1); }
}
async function setup(auto = true) {
  const journal = new MemoryEventJournal("c04");
  const controller = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal });
  await controller.appendUserMessage("old " + "x".repeat(20000));
  for (let i = 0; i < 10; i++) await controller.appendUserMessage(`recent-${i}`);
  const provider = new Provider();
  const loop = new AgentLoop({ provider, journal, sessionId: journal.sessionId, cwd: "/workspace", approve: async () => false,
    ...(auto ? { maxContextCharacters: 3000 } : {}), retry: { initialDelayMs: 0 } });
  await loop.initialize(); return { loop, journal, provider };
}

describe("C04 automatic compaction checkpoint", () => {
  it.each(["threshold", "overflow"] as const)("%s installs, promotes all admitted steers once, then sends the first normal request", async reason => {
    const { loop, provider, journal } = await setup(reason === "threshold");
    const entered = gate(), resume = gate(); const activities: AgentActivity[] = [], events: CompactionEvent[] = [];
    let phaseAtResponse: string | undefined;
    provider.handler = async (r, i) => {
      if (reason === "overflow" && i === 0) throw new ProviderError("overflow", { status: 400, code: "context_length_exceeded" });
      if (!r.tools.length) { entered.resolve(); await resume.promise; return answer(); }
      phaseAtResponse = activities.at(-1)?.phase; return answer("done");
    };
    const running = loop.run("continue", { onActivity: a => activities.push(a), onCompaction: e => events.push(e) });
    await entered.promise;
    await loop.steer("DIRECTION_ONE: no deployment", loop.activeRunId!);
    await loop.steer("DIRECTION_TWO: tests only", loop.activeRunId!);
    resume.resolve(); await running;
    expect(provider.calls).toHaveLength(reason === "threshold" ? 2 : 3);
    const body = JSON.stringify(provider.calls.at(-1)!.input);
    expect(body.indexOf("DIRECTION_ONE")).toBeLessThan(body.indexOf("DIRECTION_TWO"));
    expect(body.match(/DIRECTION_ONE/g)).toHaveLength(1);
    expect(JSON.stringify(provider.calls.find(r => !r.tools.length)!.input)).not.toContain("DIRECTION_ONE");
    expect(phaseAtResponse).toBe("waiting_model");
    expect(events.map(e => e.status)).toEqual(["running", "completed"]);
    expect(events[1]).toMatchObject({ trigger: reason, saved: true, stopped: false });
    const records = await journal.read();
    expect(records.filter(r => r.type === "input_promoted")).toHaveLength(1); // One atomic batch, both ordered messages.
    expect(loop.state().userInputs.filter(i => i.status === "promoted")).toHaveLength(2);
    expect(records.filter(r => r.type === "context_compaction")).toHaveLength(2);
    await loop.dispose();
  });

  it("keeps an oversized new direction and the installed summary without dispatching or recursive summarization", async () => {
    const { loop, provider, journal } = await setup(); const entered = gate(), resume = gate();
    provider.handler = async () => { entered.resolve(); await resume.promise; return answer(); };
    const running = loop.run("continue"); const outcome = expect(running).rejects.toThrow("New directions were retained");
    await entered.promise; await loop.steer("LARGE_DIRECTION" + "x".repeat(100000), loop.activeRunId!);
    resume.resolve(); await outcome;
    expect(provider.calls).toHaveLength(1);
    expect(loop.state().contextSummary).toBe(summary);
    expect(JSON.stringify(loop.history())).toContain("LARGE_DIRECTION");
    expect(loop.state().queuePaused).toBe(true);
    expect((await journal.read()).filter(r => r.type === "context_compacted")).toHaveLength(1);
    await loop.dispose();
  });

  it.each(["model", "identity"] as const)("invalidates %s changed while promoting new directions", async field => {
    const { loop, provider, journal } = await setup(); const entered = gate(), resume = gate();
    provider.handler = async () => { entered.resolve(); await resume.promise; return answer(); };
    const append = journal.append.bind(journal);
    journal.append = async r => { await append(r); if (r.type === "input_promoted") provider[field] = "changed"; };
    const running = loop.run("continue"); const outcome = expect(running).rejects.toThrow(/changed/);
    await entered.promise; await loop.steer("NEW_DIRECTION", loop.activeRunId!); resume.resolve(); await outcome;
    expect(provider.calls).toHaveLength(1); expect(JSON.stringify(loop.history())).toContain("NEW_DIRECTION");
    await loop.dispose();
  });

  it("returns retrying to the actual summary/normal request stage", async () => {
    const { loop, provider } = await setup(); const activities: AgentActivity[] = []; const during: string[] = [];
    provider.handler = async (r, i) => { during.push(activities.at(-1)!.phase); if (i === 0 || i === 2) throw new ProviderError("temporary", { status: 503 }); return answer(r.tools.length ? "done" : summary); };
    await loop.run("continue", { onActivity: a => activities.push(a) });
    expect(during).toEqual(["compacting", "compacting", "waiting_model", "waiting_model"]);
    expect(activities.filter(a => a.phase === "retrying").map(a => a.purpose)).toEqual(["summary", "response"]);
    await loop.dispose();
  });
});

describe("C04 cancellation is a request, not rollback or completion", () => {
  it("rejects a late normal response after cancellation while retaining its known usage", async () => {
    const { loop, provider, journal } = await setup(false); const entered = gate(), resume = gate();
    provider.handler = async () => { entered.resolve(); await resume.promise; return { ...answer("LATE_ANSWER"), usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } }; };
    const running = loop.run("continue"); const outcome = expect(running).rejects.toThrow(/Cancelled/);
    await entered.promise; loop.cancel(); resume.resolve(); await outcome;
    expect(loop.state().phase).toBe("aborted"); expect(JSON.stringify(loop.history())).not.toContain("LATE_ANSWER");
    expect(loop.state().usage.totalTokens).toBe(10);
    expect((await journal.read()).filter(r => r.type === "response_discarded")).toHaveLength(1);
    await loop.dispose();
  });
  it.each(["automatic", "manual"] as const)("%s stays stopping while an uncooperative summary is alive and rejects its late result", async kind => {
    const { loop, provider } = await setup(); const entered = gate(), resume = gate(); const activities: AgentActivity[] = [], events: CompactionEvent[] = [];
    provider.handler = async () => { entered.resolve(); await resume.promise; return answer(); };
    const options = { onActivity: (a: AgentActivity) => activities.push(a), onCompaction: (e: CompactionEvent) => events.push(e) };
    const running = kind === "manual" ? loop.compact("", options).then(() => loop.waitForIdle()) : loop.run("continue", options);
    const outcome = expect(running).rejects.toThrow(/[Cc]ancel/);
    await entered.promise; loop.cancel();
    expect(activities.at(-1)?.phase).toBe("stopping"); expect(loop.isRunning).toBe(true);
    await loop.enqueue("KEEP_FOLLOWUP"); resume.resolve(); await outcome;
    expect(loop.isRunning).toBe(false); expect(loop.state().contextSummary).toBe(null);
    expect(activities.at(-1)?.phase).toBe("stopping");
    expect(events.at(-1)).toMatchObject({ status: "cancelled", saved: false });
    expect(loop.pendingInputs().map(i => i.text)).toEqual(["KEEP_FOLLOWUP"]);
    expect(provider.calls).toHaveLength(1); await loop.dispose();
  });

  it.each(["automatic", "manual"] as const)("%s reports saved+stopped if cancellation arrives after the commit began", async kind => {
    const { loop, provider, journal } = await setup(); const entered = gate(), resume = gate(); const events: CompactionEvent[] = [];
    const append = journal.append.bind(journal);
    journal.append = async r => { if (r.type === "context_compacted") { entered.resolve(); await resume.promise; } await append(r); };
    const options = { onCompaction: (e: CompactionEvent) => events.push(e) };
    const running = kind === "manual" ? loop.compact("", options).then(() => loop.waitForIdle()) : loop.run("continue", options);
    const outcome = running.catch(e => e);
    await entered.promise; loop.cancel(); resume.resolve(); await outcome;
    expect(loop.state().contextSummary).toBe(summary); expect(provider.calls).toHaveLength(1);
    expect(loop.state().queuePaused).toBe(true);
    expect(events.at(-1)).toMatchObject({ status: "completed", saved: true, stopped: true });
    const saved = (await journal.read()).filter(r => r.type === "context_compaction" || r.type === "compaction_finished").at(-1)!;
    expect(saved.details).toMatchObject({ saved: true, stopped: true }); await loop.dispose();
  });

  it("preserves unpromoted steer when cancelling just after installation", async () => {
    const { loop, provider } = await setup(); const entered = gate(), resume = gate();
    provider.handler = async () => { entered.resolve(); await resume.promise; return answer(); };
    const running = loop.run("continue", { onCompaction: e => { if (e.status === "completed") loop.cancel(); } });
    const outcome = expect(running).rejects.toThrow(/Cancelled/);
    await entered.promise; await loop.steer("KEEP_STEER", loop.activeRunId!); resume.resolve(); await outcome;
    expect(provider.calls).toHaveLength(1); expect(loop.pendingInputs().map(i => i.text)).toEqual(["KEEP_STEER"]);
    expect(loop.state().contextSummary).toBe(summary); await loop.dispose();
  });

  it.each(["automatic", "manual"] as const)("recovery of %s installation before its terminal record reports saved, not original history", async kind => {
    const { loop, journal } = await setup();
    if (kind === "automatic") await loop.run("continue");
    else { await loop.compact(); await loop.waitForIdle(); }
    const records = await journal.read(), cut = records.findIndex(r => r.type === "context_compacted");
    const restoredJournal = new MemoryEventJournal(journal.sessionId);
    for (const record of records.slice(0, cut + 1)) await restoredJournal.append(record);
    const controller = new SessionController({ sessionId: journal.sessionId, cwd: "/workspace", journal: restoredJournal });
    await controller.initialize();
    expect(controller.snapshot().contextSummary).toBe(summary); expect(controller.snapshot().queuePaused).toBe(true);
    const recovered = (await restoredJournal.read()).filter(r => r.type === (kind === "manual" ? "compaction_finished" : "context_compaction")).at(-1)!;
    expect(recovered.details).toMatchObject({ saved: true, stopped: true, status: "failed" });
    expect(compactionNotice(recovered.details as unknown as CompactionEvent)?.englishText).toContain("The summary was saved");
    await loop.dispose();
  });
});
