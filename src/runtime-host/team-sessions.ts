import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { teamWorkerParentSessionId, type EventJournal } from "../runtime/event-journal.js";
import type { AgentJournalRecord } from "../runtime/types.js";

const maxActiveChildren = 3;
const maxWaitMs = 30_000;
const defaultWaitMs = 10_000;
const maxResultLength = 12_000;

interface TeamLink {
  parentSessionId: string;
  parentRunId: string;
  parentCallId: string;
  childSessionId: string;
  runId: string | null;
  phase: "prepared" | "admitted" | "not_started";
}

export interface TeamChildRequest {
  parentSessionId: string;
  parentRunId: string;
  parentCallId: string;
  childSessionId: string;
  cwd: string;
  title: string;
  task: string;
  direction: "columns" | "rows";
}

export interface TeamChildResult {
  childSessionId: string;
  runId: string | null;
  status: "starting" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled" | "interrupted" | "not_started";
  text?: string;
  textTruncated?: boolean;
  cancellationRequested?: boolean;
}

export interface TeamSessionsOptions {
  journal(sessionId: string): EventJournal;
  prepareChild(request: TeamChildRequest): Promise<void>;
  attachPane(request: TeamChildRequest, signal?: AbortSignal): Promise<void>;
  startChild(request: TeamChildRequest, signal?: AbortSignal): Promise<{ runId: string | null }>;
  isChildRunActive(sessionId: string, runId: string): boolean;
  isChildAwaitingApproval?(sessionId: string, runId: string): boolean;
  cancelChildRun(sessionId: string, runId: string): boolean;
}

export function isTeamWorker(records: readonly AgentJournalRecord[]): boolean {
  return teamWorkerParentSessionId(records) !== undefined;
}

export class TeamSessions {
  private readonly admissions = new Map<string, Promise<unknown>>();
  private readonly starting = new Map<string, string | null>();

  constructor(private readonly options: TeamSessionsOptions) {}

  isStarting(childSessionId: string): boolean {
    return this.starting.has(childSessionId);
  }

  spawn(input: Omit<TeamChildRequest, "childSessionId"> & { signal?: AbortSignal }): Promise<TeamChildResult> {
    const { signal, ...request } = input;
    const { parentSessionId, parentRunId, parentCallId } = request;
    const operation = (this.admissions.get(parentSessionId) ?? Promise.resolve()).then(async () => {
      signal?.throwIfAborted();
      const parent = this.options.journal(parentSessionId);
      const records = await parent.read();
      if (isTeamWorker(records)) throw new Error("A team worker cannot create another team worker.");
      const links = parentLinks(records, parentSessionId);
      const existing = links.find((link) => link.parentRunId === parentRunId && link.parentCallId === parentCallId);
      if (existing) return this.observe(existing);

      let active = 0;
      for (const link of links) {
        if (link.runId && this.options.isChildRunActive(link.childSessionId, link.runId)) active++;
      }
      if (active >= maxActiveChildren) throw new Error("This session already has three active team workers.");

      const title = request.title.trim();
      const task = request.task.trim();
      if (!title || !task) throw new Error("A team worker requires a title and an explicit task.");
      signal?.throwIfAborted();
      return this.createChild({ ...request, title, task, childSessionId: randomUUID() }, parent, signal);
    });
    const tail = operation.then(() => undefined, () => undefined);
    this.admissions.set(parentSessionId, tail);
    void tail.then(() => {
      if (this.admissions.get(parentSessionId) === tail) this.admissions.delete(parentSessionId);
    });
    return operation;
  }

  async wait(input: { parentSessionId: string; childSessionId: string; waitMs?: number; signal?: AbortSignal }): Promise<TeamChildResult> {
    const { parentSessionId, childSessionId, signal } = input;
    signal?.throwIfAborted();
    const waitMs = input.waitMs ?? defaultWaitMs;
    if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > maxWaitMs) throw new Error("Team wait must be between 0 and 30000 milliseconds.");
    const deadline = performance.now() + waitMs;
    let link = await this.requireLink(parentSessionId, childSessionId);
    for (;;) {
      const result = await this.observe(link, true);
      signal?.throwIfAborted();
      const remaining = deadline - performance.now();
      if ((result.status !== "running" && result.status !== "starting") || remaining <= 0) return result;
      await delay(Math.min(250, remaining), undefined, { signal });
      if (link.phase === "prepared") link = await this.requireLink(parentSessionId, childSessionId);
    }
  }

  async cancel(input: { parentSessionId: string; childSessionId: string }): Promise<TeamChildResult> {
    const link = await this.requireLink(input.parentSessionId, input.childSessionId);
    const result = await this.observe(link);
    const cancellationRequested = result.runId && canCancel(result.status) ? this.cancelActiveRun(link.childSessionId, result.runId) : false;
    return { ...result, cancellationRequested };
  }

  async cancelForParentRun(parentSessionId: string, parentRunId: string): Promise<void> {
    const records = await this.options.journal(parentSessionId).read();
    const links = parentLinks(records, parentSessionId).filter((link) => link.parentRunId === parentRunId);
    await Promise.allSettled(links.map(async (link) => {
      const startingRunId = this.starting.get(link.childSessionId);
      if (startingRunId) {
        this.cancelActiveRun(link.childSessionId, startingRunId);
        return;
      }
      const result = await this.observe(link);
      if (result.runId && canCancel(result.status)) this.cancelActiveRun(link.childSessionId, result.runId);
    }));
  }

  private async createChild(request: TeamChildRequest, parent: EventJournal, signal?: AbortSignal): Promise<TeamChildResult> {
    const { parentSessionId, parentRunId, parentCallId, childSessionId } = request;
    const link: TeamLink = { parentSessionId, parentRunId, parentCallId, childSessionId, phase: "prepared", runId: null };
    this.starting.set(childSessionId, null);
    let linked = false;
    let admittedRunId: string | null = null;
    const cancelOnAbort = () => {
      if (admittedRunId) this.cancelActiveRun(childSessionId, admittedRunId);
    };
    signal?.addEventListener("abort", cancelOnAbort, { once: true });
    try {
      await this.options.prepareChild(request);
      const child = this.options.journal(childSessionId);
      await appendLink(child, "child", link);
      await appendLink(parent, "parent", link);
      linked = true;
      signal?.throwIfAborted();
      await this.options.attachPane(request, signal);
      signal?.throwIfAborted();
      ({ runId: admittedRunId } = await this.options.startChild(request, signal));
      if (!admittedRunId) throw new Error("The team worker's initial turn was not admitted.");
      this.starting.set(childSessionId, admittedRunId);
      if (signal?.aborted) cancelOnAbort();

      // Keep the exact run in the child's existing journal even if the parent's update fails.
      const admitted = { ...link, phase: "admitted" as const, runId: admittedRunId };
      await appendLink(child, "child", admitted);
      await appendLink(parent, "parent", admitted);
      signal?.throwIfAborted();
      return await this.observe(admitted);
    } catch (error) {
      if (admittedRunId) {
        this.cancelActiveRun(childSessionId, admittedRunId);
      } else if (linked) {
        // Preserve the original failure if even the follow-up metadata write fails.
        await appendLink(parent, "parent", { ...link, phase: "not_started" }).catch(() => undefined);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancelOnAbort);
      this.starting.delete(childSessionId);
    }
  }

  private async requireLink(parentSessionId: string, childSessionId: string): Promise<TeamLink> {
    const records = await this.options.journal(parentSessionId).read();
    const link = parentLinks(records, parentSessionId).find((entry) => entry.childSessionId === childSessionId);
    if (!link) throw new Error("This team worker does not belong to the current session.");
    return link;
  }

  private async observe(link: TeamLink, includeText = false): Promise<TeamChildResult> {
    const { childSessionId } = link;
    if (link.phase === "not_started") return { childSessionId, runId: null, status: "not_started" };
    if (!link.runId && this.isStarting(childSessionId)) return { childSessionId, runId: null, status: "starting" };
    const records = await this.options.journal(childSessionId).read();
    const runId = link.runId ?? recoverRunId(records, link);
    if (!runId) return { childSessionId, runId: null, status: "interrupted" };
    const terminal = initialRunResult(records, runId, includeText);
    if (terminal) return { childSessionId, runId, ...terminal };
    if (!this.options.isChildRunActive(childSessionId, runId)) return { childSessionId, runId, status: "interrupted" };
    const awaiting = this.options.isChildAwaitingApproval?.(childSessionId, runId);
    return { childSessionId, runId, status: awaiting ? "awaiting_approval" : "running" };
  }

  private cancelActiveRun(childSessionId: string, runId: string): boolean {
    return this.options.isChildRunActive(childSessionId, runId) && this.options.cancelChildRun(childSessionId, runId);
  }
}

function canCancel(status: TeamChildResult["status"]): boolean {
  return status === "running" || status === "awaiting_approval";
}

async function appendLink(journal: EventJournal, relation: "parent" | "child", link: TeamLink): Promise<void> {
  await journal.append({ version: 1, id: randomUUID(), sessionId: journal.sessionId, timestamp: new Date().toISOString(),
    type: "team_session", details: { relation, ...link } });
}

function parseLink(record: AgentJournalRecord, relation: "parent" | "child"): TeamLink | undefined {
  if (record.type !== "team_session" || record.details.relation !== relation) return;
  const { parentSessionId, parentRunId, parentCallId, childSessionId, runId, phase } = record.details;
  if (typeof parentSessionId !== "string" || typeof parentRunId !== "string" || typeof parentCallId !== "string" ||
    typeof childSessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(childSessionId)) return;
  const identity = { parentSessionId, parentRunId, parentCallId, childSessionId };
  if (phase === "admitted" && typeof runId === "string" && runId) return { ...identity, phase, runId };
  if ((phase === "prepared" || phase === "not_started") && runId === null) return { ...identity, phase, runId };
}

function parentLinks(records: readonly AgentJournalRecord[], parentSessionId: string): TeamLink[] {
  const links = new Map<string, TeamLink>();
  for (const record of records) {
    const link = parseLink(record, "parent");
    if (link?.parentSessionId === parentSessionId) links.set(link.childSessionId, link);
  }
  return [...links.values()];
}

function recoverRunId(records: readonly AgentJournalRecord[], parent: TeamLink): string | null {
  for (const record of records) {
    const link = parseLink(record, "child");
    if (link?.phase === "admitted" && link.childSessionId === parent.childSessionId && link.parentSessionId === parent.parentSessionId &&
      link.parentRunId === parent.parentRunId && link.parentCallId === parent.parentCallId) return link.runId;
  }
  return null;
}

function initialRunResult(records: readonly AgentJournalRecord[], runId: string, includeText: boolean): Pick<TeamChildResult, "status" | "text" | "textTruncated"> | undefined {
  let inRun = false;
  let text: string | undefined;
  for (const record of records) {
    if (record.type === "run_started") {
      if (inRun) return { status: "interrupted" };
      inRun = record.details.runId === runId;
    } else if (inRun) {
      if (record.type === "assistant_turn" && includeText) text = typeof record.details.text === "string" ? record.details.text : undefined;
      if (record.details.runId !== runId) continue;
      if (record.type === "run_failed") return { status: "failed" };
      if (record.type === "run_aborted") return { status: "cancelled" };
      if (record.type === "session_recovered") return { status: "interrupted" };
      if (record.type === "run_completed") {
        if (text === undefined) return { status: "completed" };
        return { status: "completed", text: text.slice(0, maxResultLength), ...(text.length > maxResultLength ? { textTruncated: true } : {}) };
      }
    }
  }
}
