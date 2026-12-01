import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isTeamWorker, TeamSessions, type TeamChildRequest, type TeamSessionsOptions } from "../src/runtime-host/team-sessions.js";
import { FileEventJournal, MemoryEventJournal, type EventJournal } from "../src/runtime/event-journal.js";
import { SessionController } from "../src/runtime/session-controller.js";
import type { AgentJournalEventType, AgentJournalRecord } from "../src/runtime/types.js";

function append(journal: EventJournal, type: AgentJournalEventType, details: AgentJournalRecord["details"]) {
  return journal.append({ version: 1, id: randomUUID(), sessionId: journal.sessionId, timestamp: new Date().toISOString(), type, details });
}

function fixture() {
  const journals = new Map<string, MemoryEventJournal>();
  const liveRuns = new Map<string, string>();
  const pendingApproval = new Set<string>();
  const journal = vi.fn((id: string) => {
    let value = journals.get(id);
    if (!value) journals.set(id, value = new MemoryEventJournal(id));
    return value;
  });
  const options = {
    journal,
    prepareChild: vi.fn(async (request: TeamChildRequest) => {
      await append(journal(request.childSessionId), "session_started", { cwd: request.cwd });
    }),
    attachPane: vi.fn<TeamSessionsOptions["attachPane"]>(async () => undefined),
    startChild: vi.fn<TeamSessionsOptions["startChild"]>(async (request: TeamChildRequest) => {
      const runId = randomUUID();
      await append(journal(request.childSessionId), "run_started", { runId, message: request.task });
      liveRuns.set(request.childSessionId, runId);
      return { runId };
    }),
    isChildRunActive: (sessionId: string, runId: string) => liveRuns.get(sessionId) === runId,
    isChildAwaitingApproval: (_sessionId: string, runId: string) => pendingApproval.has(runId),
    cancelChildRun: vi.fn((sessionId: string, runId: string) => {
      if (liveRuns.get(sessionId) !== runId) return false;
      liveRuns.delete(sessionId);
      return true;
    }),
  } satisfies TeamSessionsOptions;
  const teams = new TeamSessions(options);
  const input = { parentSessionId: "parent", parentRunId: "parent-turn", parentCallId: "spawn-one", cwd: "/project",
    direction: "columns" as const, title: "Test worker", task: "Use only this task" };
  return { teams, options, input, journals, journal, liveRuns, pendingApproval };
}

describe("team sessions", () => {
  it("persists the separate worker and parent link before attachment and starts only after acknowledgment", async () => {
    const { teams, options, input, journal } = fixture();
    options.attachPane.mockImplementation(async (request) => {
      expect(teams.isStarting(request.childSessionId)).toBe(true);
      expect(options.startChild).not.toHaveBeenCalled();
      expect(await journal(request.childSessionId).read()).toMatchObject([
        { type: "session_started" }, { type: "team_session", details: { relation: "child", phase: "prepared" } },
      ]);
      expect(await journal(input.parentSessionId).read()).toMatchObject([
        { type: "team_session", details: { relation: "parent", phase: "prepared", childSessionId: request.childSessionId } },
      ]);
    });
    const result = await teams.spawn(input);
    expect(result).toMatchObject({ status: "running", runId: expect.any(String) });
    expect(teams.isStarting(result.childSessionId)).toBe(false);
    expect(options.startChild).toHaveBeenCalledWith({ ...input, childSessionId: result.childSessionId }, undefined);
    const parentRecords = await journal(input.parentSessionId).read();
    expect(parentRecords).toHaveLength(2);
    expect(JSON.stringify(parentRecords)).not.toContain(input.task);
    expect(parentRecords.at(-1)?.details).toMatchObject({ phase: "admitted", runId: result.runId });
    expect(await teams.spawn(input)).toEqual(result);
    expect(options.startChild).toHaveBeenCalledTimes(1);
  });

  it("never starts a model turn after attachment or preparation failure", async () => {
    const { teams, options, input, journal } = fixture();
    options.attachPane.mockRejectedValueOnce(new Error("Attachment rejected"));
    await expect(teams.spawn(input)).rejects.toThrow("Attachment rejected");
    const [failed] = options.attachPane.mock.calls[0]!;
    expect(await teams.wait({ parentSessionId: input.parentSessionId, childSessionId: failed.childSessionId })).toMatchObject({ status: "not_started", runId: null });
    expect(await journal(failed.childSessionId).read()).toSatisfy(isTeamWorker);
    vi.spyOn(journal(input.parentSessionId), "append").mockRejectedValueOnce(new Error("Disk unavailable"));
    await expect(teams.spawn({ ...input, parentCallId: "second" })).rejects.toThrow("Disk unavailable");
    expect(options.attachPane).toHaveBeenCalledTimes(1);
    expect(options.startChild).not.toHaveBeenCalled();
  });

  it("does not start if the parent is cancelled before the pane acknowledgment arrives", async () => {
    const { teams, options, input } = fixture();
    const entered = Promise.withResolvers<void>();
    const acknowledged = Promise.withResolvers<void>();
    options.attachPane.mockImplementation(async () => {
      entered.resolve();
      await acknowledged.promise;
    });
    const controller = new AbortController();
    const spawning = teams.spawn({ ...input, signal: controller.signal });
    await entered.promise;
    controller.abort();
    acknowledged.resolve();
    await expect(spawning).rejects.toMatchObject({ name: "AbortError" });
    expect(options.startChild).not.toHaveBeenCalled();
  });

  it("enforces the active limit atomically and keeps worker nesting blocked after reset and restart", async () => {
    const { teams, options, input, journal, liveRuns } = fixture();
    const starts = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => teams.spawn({ ...input, parentCallId: `call-${i}` })));
    expect(starts.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(options.startChild).toHaveBeenCalledTimes(3);
    const [sessionId, runId] = [...liveRuns][0]!;
    await append(journal(sessionId), "run_completed", { runId });
    liveRuns.delete(sessionId);
    await expect(teams.spawn({ ...input, parentCallId: "after-completion" })).resolves.toMatchObject({ status: "running" });
    await expect(teams.spawn({ ...input, parentSessionId: sessionId })).rejects.toThrow("cannot create another");
    await journal(sessionId).clear();
    await append(journal(sessionId), "session_reset", { cwd: input.cwd, teamParentSessionId: input.parentSessionId });
    await expect(new TeamSessions(options).spawn({ ...input, parentSessionId: sessionId })).rejects.toThrow("cannot create another");
  });

  it("retains worker identity on disk after a failed reset and after a successful reset", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sancho-team-reset-"));
    try {
      const sessionId = "worker", cwd = directory;
      const journalOptions = { sessionId, directory };
      const journal = new FileEventJournal(journalOptions);
      const controller = new SessionController({ sessionId, cwd, journal });
      await controller.initialize();
      await append(journal, "team_session", { relation: "child", parentSessionId: "parent" });
      const original = await journal.read();
      const clear = vi.spyOn(journal, "clear");
      vi.spyOn(journal, "replace").mockRejectedValueOnce(new Error("Write failed"));
      await expect(controller.reset()).rejects.toThrow("journal_write_failed");
      expect(clear).not.toHaveBeenCalled();
      const reopened = new FileEventJournal(journalOptions);
      expect(await reopened.read()).toEqual(original);
      await new SessionController({ sessionId, cwd, journal: reopened }).reset();
      const resetRecords = await new FileEventJournal(journalOptions).read();
      expect(resetRecords).toMatchObject([{ type: "session_reset", details: { teamParentSessionId: "parent" } }]);
      expect(isTeamWorker(resetRecords)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("only returns the linked initial reply and identifies a live approval, cancelled wait and interrupted run", async () => {
    const { teams, options, input, journal, pendingApproval, liveRuns } = fixture();
    const { childSessionId, runId } = await teams.spawn(input);
    const target = { parentSessionId: input.parentSessionId, childSessionId };
    pendingApproval.add(runId!);
    await expect(teams.wait(target)).resolves.toMatchObject({ status: "awaiting_approval" });
    pendingApproval.clear();
    const controller = new AbortController();
    const waiting = teams.wait({ ...target, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(options.cancelChildRun).not.toHaveBeenCalled();
    await expect(teams.wait({ ...target, waitMs: 2 })).resolves.toMatchObject({ status: "running" });
    await expect(teams.wait({ ...target, waitMs: 30_001 })).rejects.toThrow("Team wait");
    const child = journal(childSessionId);
    await append(child, "assistant_turn", { text: "Intermediate" });
    await append(child, "assistant_turn", { text: "The initial turn's final reply" });
    await append(child, "run_completed", { runId });
    expect(await teams.cancel(target)).toMatchObject({ cancellationRequested: false, status: "completed" });
    await teams.cancelForParentRun(input.parentSessionId, input.parentRunId);
    expect(options.cancelChildRun).not.toHaveBeenCalled();
    await append(child, "run_started", { runId: "newer" });
    await append(child, "assistant_turn", { text: "A private later conversation" });
    liveRuns.set(childSessionId, "newer");
    expect(await new TeamSessions(options).wait(target)).toMatchObject({ status: "completed", runId, text: "The initial turn's final reply" });
    expect(await teams.cancel(target)).toMatchObject({ cancellationRequested: false, status: "completed" });
    expect(liveRuns.get(childSessionId)).toBe("newer");

    const interrupted = await teams.spawn({ ...input, parentCallId: "interrupted" });
    await append(journal(interrupted.childSessionId), "assistant_turn", { text: "Partial output" });
    await append(journal(interrupted.childSessionId), "session_recovered", { runId: interrupted.runId });
    liveRuns.delete(interrupted.childSessionId);
    await expect(teams.wait({ ...target, childSessionId: interrupted.childSessionId })).resolves.toEqual({ ...interrupted, status: "interrupted" });
  });

  it("checks parent ownership before reading the target and scopes cancellation to the originating run", async () => {
    const { teams, options, input, journal } = fixture();
    const first = await teams.spawn(input);
    const second = await teams.spawn({ ...input, parentRunId: "later-turn" });
    const foreign = { parentSessionId: "unrelated", childSessionId: first.childSessionId };
    journal.mockClear();
    await expect(teams.wait(foreign)).rejects.toThrow("does not belong");
    await expect(teams.cancel(foreign)).rejects.toThrow("does not belong");
    expect(journal.mock.calls).toEqual([[foreign.parentSessionId], [foreign.parentSessionId]]);
    await teams.cancelForParentRun(input.parentSessionId, input.parentRunId);
    expect(options.cancelChildRun.mock.calls).toEqual([[first.childSessionId, first.runId]]);
    await expect(teams.cancel({ parentSessionId: input.parentSessionId, childSessionId: second.childSessionId })).resolves.toMatchObject({ cancellationRequested: true });
    expect(options.cancelChildRun.mock.calls).toEqual([[first.childSessionId, first.runId], [second.childSessionId, second.runId]]);
  });

  it("cancels the exact admitted child when the parent link update fails and retains its history", async () => {
    const { teams, options, input, journal } = fixture();
    const parent = journal(input.parentSessionId);
    const write = parent.append.bind(parent);
    vi.spyOn(parent, "append").mockImplementation(async (record) => {
      if (record.details.phase === "admitted") throw new Error("Parent link update failed");
      await write(record);
    });
    await expect(teams.spawn(input)).rejects.toThrow("Parent link update failed");
    const [{ childSessionId }] = options.startChild.mock.calls[0]!;
    const runId = (await options.startChild.mock.results[0]!.value).runId;
    expect(options.cancelChildRun.mock.calls).toEqual([[childSessionId, runId]]);
    const child = journal(childSessionId);
    await append(child, "run_aborted", { runId });
    expect(await new TeamSessions(options).wait({ parentSessionId: input.parentSessionId, childSessionId })).toEqual({ childSessionId, runId, status: "cancelled" });
  });
});
