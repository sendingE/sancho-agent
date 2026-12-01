import { safeDiagnostic } from "../security/log-redaction.js";
import { randomUUID } from "node:crypto";
import type { JsonObject, ProviderTurn, ToolCall, ToolExecutionResult } from "../core/types.js";
import type { NormalizedToolCall, PermissionDecision } from "../security/types.js";
import { InputInbox, type AdmitInputRequest } from "./input-inbox.js";
import { teamWorkerParentSessionId, type EventJournal } from "./event-journal.js";
import type { ToolAuditEvent } from "./tool-audit.js";
import { asJournalWriteError, type JournalWriteError } from "./journal-error.js";
import { contextHash, type ContextPreparation } from "./context-manager.js";
import { CancellationAudit, unconfirmedCancellations } from "./cancellation-audit.js";
import { firstInputTitle, isUserInputEvent } from "./session-title.js";
import type {
  AgentJournalEventType,
  AgentJournalRecord,
  AgentRunPhase,
  AgentSessionState,
  InputAdmission,
  UserInputRecord,
  CompactionRequest,
  QueuedOperation,
  UserImage,
  UserInputPresentation,
} from "./types.js";

export interface SessionControllerOptions {
  sessionId: string;
  cwd: string;
  journal: EventJournal;
}

export interface SteerCheckpoint {
  kind: "continue" | "completed";
  inputs: UserInputRecord[];
}

export class SessionController {
  readonly cancellationAudit: CancellationAudit;
  private state: AgentSessionState;
  private readonly inbox = new InputInbox();
  private initialized = false;
  private initialization: Promise<void> | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  private persistenceFailure: JournalWriteError | undefined;
  private hasUserInput = false;

  constructor(private readonly options: SessionControllerOptions) {
    if (options.journal.sessionId !== options.sessionId) {
      throw new Error("SessionController and EventJournal session ids must match.");
    }
    this.state = newSessionState(options.sessionId, options.cwd);
    this.cancellationAudit = new CancellationAudit(async (type, details) => {
      await this.initialize();
      await this.enqueueMutation(() => this.commit(type, details));
    });
  }

  get sessionId(): string {
    return this.state.sessionId;
  }

  history(): readonly JsonObject[] {
    return this.state.conversation;
  }

  snapshot(): AgentSessionState {
    const state = structuredClone(this.state);
    delete state.latestUserIntent;
    const failure = this.persistenceFailure ?? this.options.journal.writeFailure;
    if (failure) {
      // Preserve the committed projection internally; expose a separate live
      // fault so the UI never shows an already-ended turn as still running.
      state.persistenceError = structuredClone(failure.info);
      state.phase = "failed";
      state.activeRunId = null;
      state.activeCompactionId = null;
      state.lastError = failure.message;
    }
    return state;
  }

  reviewIntent(): string { return this.state.latestUserIntent ?? ""; }

  pendingInputs(): UserInputRecord[] {
    return this.inbox.pending(this.state);
  }

  /** Serialize with committed state changes and capture inside the journal read boundary. */
  async capture<T>(project: (records: AgentJournalRecord[], state: AgentSessionState) => T): Promise<T> {
    await this.initialize();
    return this.enqueueMutation(() => {
      const capture = (records: AgentJournalRecord[]) => project(records, this.snapshot());
      return this.options.journal.capture
        ? this.options.journal.capture(capture)
        : this.options.journal.read().then(capture);
    });
  }

  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (!this.initialization) {
      this.initialization = this.enqueueMutation(async () => {
        if (this.initialized) return;
        const records = await this.options.journal.read();
        this.hasUserInput = records.some(record => isUserInputEvent(record.type));
        const latest = records.at(-1);
        if (!latest) {
          await this.commit("session_started", { cwd: this.options.cwd });
          this.initialized = true;
          return;
        }
        this.state = replayJournal(this.options.sessionId, this.options.cwd, records);
        if (this.state.cwd !== this.options.cwd) {
          throw new Error(
            `Session ${this.options.sessionId} belongs to workspace ${this.state.cwd}, not ${this.options.cwd}.`,
          );
        }
        this.initialized = true;
        await this.recoverInterruptedTurnWithinMutation();
        if (this.state.activeCompactionId) {
          const operationId = this.state.activeCompactionId;
          const saved = records.some(r => r.type === "context_compacted" && r.details.operationId === operationId);
          await this.commit("compaction_finished", { operationId, status: "failed", reason: "interrupted", saved, stopped: true });
          await this.commit("queue_paused", { reason: "interrupted_compaction" });
        }
        const interrupted = new Map<string, AgentJournalRecord>();
        for (const record of records) {
          if (record.type !== "context_compaction" || typeof record.details.operationId !== "string") continue;
          if (record.details.status === "running") interrupted.set(record.details.operationId, record);
          else interrupted.delete(record.details.operationId);
        }
        for (const [operationId, record] of interrupted) {
          const saved = records.some(r => r.type === "context_compacted" && asJsonObject(r.details.summary)?.operationId === operationId);
          await this.commit("context_compaction", { ...record.details, status: "failed", saved, stopped: true, message: "Interrupted by runtime restart." });
          await this.commit("queue_paused", { reason: "interrupted_compaction" });
        }
        // Reopening a transcript never executes queued maintenance without confirmation.
        if (this.state.compactions.some((item) => item.status === "queued")) await this.commit("queue_paused", { reason: "restart" });
        for (const details of unconfirmedCancellations(records)) await this.commit("cancellation_unconfirmed", details);
      });
    }
    return this.initialization;
  }

  async reset(): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      this.assertWritable();
      const teamParentSessionId = teamWorkerParentSessionId(await this.options.journal.read());
      if (teamParentSessionId) {
        // Preserve worker identity even if the process exits during reset.
        await this.commit("session_reset", { cwd: this.options.cwd, teamParentSessionId }, undefined, true);
        return;
      }
      await this.options.journal.clear();
      this.state = newSessionState(this.options.sessionId, this.options.cwd);
      await this.commit("session_reset", { cwd: this.options.cwd });
    });
  }

  async beginRun(runId: string, message: string, images?: UserImage[], presentation?: UserInputPresentation, validate?: () => void): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      validate?.();
      this.assertWritable();
      if (this.state.activeRunId || this.state.activeCompactionId) throw new Error("Session already has an active operation.");
      const text = message.trim();
      if (!text && !images?.length) throw new Error("Message cannot be empty.");
      await this.commit("run_started", { runId, message: text, ...(images?.length ? { images } : {}), ...(presentation ? { presentation } : {}) });
    });
  }

  async beginNextFollowUp(runId: string): Promise<UserInputRecord | undefined> {
    await this.initialize();
    return this.enqueueMutation(async () => {
      this.assertWritable();
      if (this.state.activeRunId) throw new Error(`Session already has active run ${this.state.activeRunId}.`);
      const input = this.inbox.nextFollowUp(this.state);
      if (!input) return undefined;
      await this.commit("run_started", { runId, message: input.text, inputId: input.id });
      return structuredClone(this.state.userInputs.find((candidate) => candidate.id === input.id) ?? input);
    });
  }

  async queueCompaction(focus: string, binding: string, validate?: () => void): Promise<CompactionRequest> {
    await this.initialize();
    return this.enqueueMutation(async () => {
      validate?.();
      const request: CompactionRequest = { id: randomUUID(), focus, binding, admittedSeq: this.state.nextInputSequence,
        status: "queued", createdAt: new Date().toISOString() };
      await this.commit("compaction_queued", { request });
      return structuredClone(request);
    });
  }

  async beginNextOperation(runId: string, validate?: () => void): Promise<QueuedOperation | undefined> {
    await this.initialize();
    return this.enqueueMutation(async () => {
      validate?.();
      this.assertWritable();
      if (this.state.queuePaused) return undefined;
      if (this.state.activeRunId || this.state.activeCompactionId) throw new Error("Session already has an active operation.");
      const input = this.inbox.nextFollowUp(this.state);
      const request = this.state.compactions.find((item) => item.status === "queued");
      if (request && (!input || request.admittedSeq < input.admittedSeq)) {
        if (this.state.pendingToolCalls.length || this.state.startedToolCallIds.length) throw new Error("Unfinished tool results prevent compaction; inspect/recover the session first.");
        await this.commit("compaction_started", { operationId: request.id });
        return { kind: "compact", request: structuredClone(request) };
      }
      if (!input) return undefined;
      await this.commit("run_started", { runId, message: input.text, inputId: input.id });
      return { kind: "task", input: structuredClone(input) };
    });
  }

  async finishCompaction(operationId: string, status: "completed" | "failed" | "cancelled", reason: string,
    outcome: { saved?: boolean; stopped?: boolean } = {}): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      const request = this.state.compactions.find((item) => item.id === operationId);
      if (!request) throw new Error("Unknown compaction operation.");
      // Cancellation and the running driver's finally path can race. The first terminal record wins.
      if (!["queued", "running"].includes(request.status)) return;
      await this.commit("compaction_finished", { operationId, status, reason, ...outcome });
    });
  }

  async setQueuePaused(paused: boolean, validate?: () => void): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => {
      validate?.();
      return this.commit(paused ? "queue_paused" : "queue_resumed", {});
    });
  }

  async invalidateCompactions(): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      for (const item of this.state.compactions.filter((entry) => entry.status === "queued")) {
        await this.commit("compaction_finished", { operationId: item.id, status: "cancelled", reason: "identity_changed" });
      }
    });
  }

  async appendUserMessage(message: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("user_message", { message }));
  }

  async admitInput(request: AdmitInputRequest, validate?: () => void): Promise<InputAdmission> {
    await this.initialize();
    return this.enqueueMutation(async () => {
      validate?.();
      const input = this.inbox.prepareAdmission(this.state, request);
      const existing = this.state.userInputs.find((candidate) => candidate.id === input.id);
      if (!existing) await this.commit("input_admitted", { input });
      const stored = this.state.userInputs.find((candidate) => candidate.id === input.id) ?? input;
      return this.inbox.toAdmission(stored);
    });
  }

  async cancelInput(messageId: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      this.inbox.findPending(this.state, messageId);
      await this.commit("input_cancelled", { messageId });
    });
  }

  async promoteSteers(runId: string): Promise<UserInputRecord[]> {
    await this.initialize();
    return this.enqueueMutation(() => this.promoteSteersWithinMutation(runId));
  }

  async checkpointOrComplete(runId: string): Promise<SteerCheckpoint> {
    await this.initialize();
    return this.enqueueMutation(async () => {
      this.assertActiveRun(runId);
      const inputs = await this.promoteSteersWithinMutation(runId);
      if (inputs.length > 0) return { kind: "continue", inputs };
      await this.commit("run_completed", { runId });
      return { kind: "completed", inputs: [] };
    });
  }

  async beginSampling(runId: string, iteration: number): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      this.assertActiveRun(runId);
      await this.commit("sampling_started", { runId, iteration });
    });
  }

  async recordProviderRetry(attempt: number, reason: string, delayMs: number, purpose = "response"): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("provider_retry", { attempt, reason, delayMs, purpose,
      runId: this.state.activeRunId, operationId: this.state.activeCompactionId }));
  }

  async recordModelAttempt(attempt: import("./agent-stepper.js").ModelAttempt): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("model_attempt", { ...attempt, runId: this.state.activeRunId,
      operationId: this.state.activeCompactionId }));
  }

  async recordCompactionEvent(event: import("../core/types.js").CompactionEvent): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("context_compaction", { ...event }));
  }

  async recordDiscardedResponse(turn: ProviderTurn): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("response_discarded", { runId: this.state.activeRunId,
      reason: "cancelled", responseId: turn.responseId ?? null, usage: turn.usage ?? null }));
  }

  async recordContextBudget(budget: import("./context-budget.js").ContextBudget): Promise<string> {
    await this.initialize();
    const recordId = randomUUID();
    await this.enqueueMutation(() => this.commit("context_budget", { runId: this.state.activeRunId, operationId: this.state.activeCompactionId, budget: structuredClone(budget) }, recordId));
    return recordId;
  }

  async recordSummaryUsage(turn: ProviderTurn): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("context_summary_usage", {
      runId: this.state.activeRunId, operationId: this.state.activeCompactionId,
      responseId: turn.responseId ?? null, status: turn.status ?? null, usage: turn.usage ?? null,
    }));
  }

  async recordApprovalReviewUsage(turn: ProviderTurn, callId: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("approval_review_usage", {
      runId: this.state.activeRunId, callId, provider: turn.provider ?? null, model: turn.model ?? null,
      status: turn.status ?? null, usage: turn.usage ?? null,
    }));
  }

  async replaceContext(
    input: JsonObject[],
    removedItems: number,
    originalCharacters: number,
    finalCharacters: number,
  ): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("context_compacted", {
        input: structuredClone(input),
        removedItems,
        originalCharacters,
        finalCharacters,
      }),
    );
  }

  async replaceModelContext(preparation: ContextPreparation, ownerId: string, signal?: AbortSignal): Promise<void> {
    const candidate = structuredClone(preparation);
    await this.initialize();
    await this.enqueueMutation(async () => {
      signal?.throwIfAborted();
      if (this.state.activeCompactionId !== ownerId) this.assertActiveRun(ownerId);
      if (!candidate.summary || this.state.pendingToolCalls.length > 0
        || candidate.summary.sourceHash !== contextHash(this.state.conversation)) {
        throw new Error("Context changed or tools are pending; the stale summary was not installed.");
      }
      await this.commit("context_compacted", {
        input: candidate.input, removedItems: candidate.removedItems,
        originalCharacters: candidate.originalCharacters, finalCharacters: candidate.finalCharacters,
        summary: candidate.summary, runId: this.state.activeRunId, operationId: this.state.activeCompactionId,
      });
    });
  }

  async recordAssistantTurn(turn: ProviderTurn): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("assistant_turn", {
        responseId: turn.responseId ?? null,
        ...(turn.provider ? { provider: turn.provider } : {}),
        ...(turn.model ? { model: turn.model } : {}),
        outputItems: structuredClone(turn.outputItems),
        toolCalls: structuredClone(turn.toolCalls),
        usage: turn.usage ?? null,
        text: turn.text,
      }),
    );
  }

  async planToolBatch(calls: readonly ToolCall[], parallel: boolean): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("tool_batch_planned", { parallel, calls: structuredClone([...calls]) }),
    );
  }

  async recordToolStarted(call: ToolCall): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("tool_execution_started", { callId: call.callId, name: call.name }),
    );
  }

  async recordToolAudit(event: ToolAuditEvent): Promise<void> {
    await this.initialize();
    if (event.sessionId !== this.sessionId) throw new Error("Tool audit belongs to another session.");
    // Attribution comes from the executor, not a later active turn.
    await this.enqueueMutation(() => this.commit("tool_audit", { ...event }));
  }

  async recordNormalizedToolCall(call: ToolCall, normalizedCall: NormalizedToolCall): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("tool_call_normalized", {
        callId: call.callId,
        name: call.name,
        normalizedCall: structuredClone(normalizedCall),
      }),
    );
  }

  async recordPermissionDecision(
    call: ToolCall,
    normalizedCall: NormalizedToolCall,
    decision: PermissionDecision,
  ): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("permission_decision_recorded", {
        callId: call.callId,
        name: call.name,
        toolCallFingerprint: normalizedCall.fingerprint,
        decision: structuredClone(decision),
      }),
    );
  }

  async recordApprovalRequested(call: ToolCall, description: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("approval_requested", { callId: call.callId, name: call.name, description }),
    );
  }

  async recordApprovalResolved(call: ToolCall, approved: boolean): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("approval_resolved", { callId: call.callId, name: call.name, approved }),
    );
  }

  async recordToolResult(call: ToolCall, result: ToolExecutionResult): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() =>
      this.commit("tool_execution_completed", {
        callId: call.callId,
        name: call.name,
        ok: result.ok,
        result: { ok: result.ok, output: result.output, terminal: result.terminal ?? false, ...(result.outputRef ? { outputRef: { ...result.outputRef } } : {}), ...(result.images?.length ? { images: structuredClone(result.images) } : {}) },
      }),
    );
  }

  async appendCompletionFeedback(feedback: string): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(() => this.commit("completion_feedback", { feedback }));
  }

  async fail(runId: string, error: unknown): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      const requeuedInputIds = this.pendingSteerIds(runId);
      await this.commit("run_failed", { runId, error: formatError(error), requeuedInputIds });
    });
  }

  async abort(runId: string, reason: unknown): Promise<void> {
    await this.initialize();
    await this.enqueueMutation(async () => {
      const requeuedInputIds = this.pendingSteerIds(runId);
      await this.commit("run_aborted", { runId, reason: formatError(reason), requeuedInputIds });
    });
  }

  private async promoteSteersWithinMutation(runId: string): Promise<UserInputRecord[]> {
    this.assertActiveRun(runId);
    const cutoff = this.state.nextInputSequence - 1;
    const pending = this.inbox.pendingSteers(this.state, runId, cutoff);
    if (pending.length === 0) return [];
    await this.commit("input_promoted", { runId, inputIds: pending.map((input) => input.id), cutoff });
    return pending.map((input) => {
      const promoted = this.state.userInputs.find((candidate) => candidate.id === input.id);
      return structuredClone(promoted ?? input);
    });
  }

  private pendingSteerIds(runId: string): string[] {
    return this.inbox.pendingSteers(this.state, runId).map((input) => input.id);
  }

  private assertActiveRun(runId: string): void {
    if (this.state.activeRunId !== runId) {
      throw new Error(
        this.state.activeRunId
          ? `Run ${runId} is no longer active; current run is ${this.state.activeRunId}.`
          : `Run ${runId} is no longer active.`,
      );
    }
  }

  private async recoverInterruptedTurnWithinMutation(): Promise<void> {
    if (
      !this.state.activeRunId &&
      !isInterruptedPhase(this.state.phase) &&
      this.state.pendingToolCalls.length === 0
    ) {
      return;
    }
    const interruptedPhase = this.state.phase;
    const runId = this.state.activeRunId;
    const outputs: JsonObject[] = this.state.pendingToolCalls.map((call) => ({
      callId: call.callId,
      output:
        interruptedPhase === "awaiting_approval"
          ? "The previous run stopped while awaiting approval; this tool was not executed."
          : this.state.startedToolCallIds.includes(call.callId)
            ? "The previous run stopped after tool execution began but before Sancho recorded the result; side-effect status is unknown. Inspect the workspace before retrying."
            : "The previous run stopped before this tool began executing; it was not executed.",
    }));
    const requeuedInputIds = runId ? this.pendingSteerIds(runId) : [];
    await this.commit("session_recovered", {
      interruptedPhase,
      runId: runId ?? null,
      outputs,
      requeuedInputIds,
    });
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(operation, operation);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async commit(type: AgentJournalEventType, details: JsonObject, recordId = randomUUID(), replace = false): Promise<void> {
    this.assertWritable();
    if (!this.hasUserInput && isUserInputEvent(type)) details = { ...details, sessionTitle: firstInputTitle(type, details) };
    this.cancellationAudit.observe(type, details);
    const record: AgentJournalRecord = {
      version: 1,
      id: recordId,
      sessionId: this.state.sessionId,
      timestamp: new Date().toISOString(),
      type,
      details,
    };
    try {
      const journal = this.options.journal;
      if (replace) {
        if (!journal.replace) throw new Error("Storage cannot atomically reset a team member's journal.");
        await journal.replace(record);
      } else await journal.append(record);
    }
    catch (error) {
      const failure = asJournalWriteError(error, record);
      // A close error after a successful write+sync is committed. Do not apply
      // a queued record when the writer instead rethrows an earlier failure.
      if (failure.info.recordId === record.id && failure.info.writeState === "committed") applyRecord(this.state, record, this.options.cwd);
      this.persistenceFailure = failure;
      if (type === "context_compacted") this.cancellationAudit.contextSaved(failure.info.recordId !== record.id
        ? "not_committed" : failure.info.writeState === "committed" ? "saved" : failure.info.writeState);
      throw failure;
    }
    applyRecord(this.state, record, this.options.cwd);
    if (type === "session_reset") this.hasUserInput = false;
    else if (isUserInputEvent(type)) this.hasUserInput = true;
    if (type === "context_compacted") this.cancellationAudit.contextSaved("saved");
  }

  private assertWritable(): void {
    const failure = this.persistenceFailure ?? this.options.journal.writeFailure;
    if (failure) throw failure;
  }
}

function replayJournal(sessionId: string, cwd: string, records: readonly AgentJournalRecord[]): AgentSessionState {
  const state = newSessionState(sessionId, cwd);
  for (const record of records) {
    if (record.sessionId !== sessionId) throw new Error(`Session journal record does not belong to ${sessionId}.`);
    applyRecord(state, record, cwd);
  }
  return state;
}

function applyRecord(state: AgentSessionState, record: AgentJournalRecord, defaultCwd: string): void {
  const details = record.details;
  if (record.type === "session_started" || record.type === "session_reset") {
    delete state.compactionBaseline;
    delete state.contextBudget;
    delete state.latestUserIntent;
    Object.assign(state, newSessionState(state.sessionId, stringValue(details.cwd, defaultCwd)));
    state.createdAt = record.timestamp;
  } else if (record.type === "run_started") {
    const runId = stringValue(details.runId, "");
    const message = stringValue(details.message, "");
    const inputId = optionalString(details.inputId);
    state.activeRunId = runId || state.activeRunId;
    state.phase = "idle";
    state.lastError = null;
    if (inputId) promoteInput(state, inputId, record.timestamp, message);
    else if (message || Array.isArray(details.images)) {
      state.latestUserIntent = stringValue(asJsonObject(details.presentation)?.text, message);
      state.conversation.push(userMessage(message, details.images as UserImage[] | undefined));
    }
  } else if (record.type === "user_message") {
    const message = stringValue(details.message, "");
    if (message) {
      state.latestUserIntent = message;
      state.conversation.push(userMessage(message));
    }
    state.phase = "idle";
    state.lastError = null;
  } else if (record.type === "input_admitted") {
    const input = parseUserInput(details.input);
    if (input && !state.userInputs.some((candidate) => candidate.id === input.id)) {
      state.userInputs.push(input);
      state.nextInputSequence = Math.max(state.nextInputSequence, input.admittedSeq + 1);
    }
  } else if (record.type === "input_promoted") {
    for (const inputId of stringArray(details.inputIds)) promoteInput(state, inputId, record.timestamp);
  } else if (record.type === "input_cancelled") {
    const input = state.userInputs.find((candidate) => candidate.id === details.messageId);
    if (input?.status === "admitted") {
      input.status = "cancelled";
      input.cancelledAt = record.timestamp;
    }
  } else if (record.type === "input_requeued") {
    requeueInputs(state, stringArray(details.inputIds));
  } else if (record.type === "sampling_started") {
    state.phase = "sampling";
  } else if (record.type === "context_budget") {
    state.contextBudget = structuredClone(details.budget) as import("./context-budget.js").ContextBudget;
  } else if (record.type === "context_summary_usage" || record.type === "approval_review_usage" || record.type === "response_discarded") {
    addUsage(state, asJsonObject(details.usage));
  } else if (record.type === "context_compacted") {
    state.conversation = jsonObjectArray(details.input);
    state.compactedItems += numberValue(details.removedItems);
    const summary = asJsonObject(details.summary);
    state.contextSummary = typeof summary?.text === "string" ? summary.text : null;
    delete state.compactionBaseline;
    if (typeof summary?.installedHistoryHash === "string" && typeof summary?.compactionSignature === "string") {
      state.compactionBaseline = { historyHash: summary.installedHistoryHash, signature: summary.compactionSignature };
    }
    if (summary?.usageRecordedSeparately !== true) addUsage(state, asJsonObject(summary?.usage));
  } else if (record.type === "compaction_queued") {
    const request = details.request as CompactionRequest;
    if (request && typeof request.id === "string" && typeof request.focus === "string" && typeof request.binding === "string"
      && Number.isSafeInteger(request.admittedSeq) && !state.compactions.some((item) => item.id === request.id)) {
      state.compactions.push(structuredClone(request));
      state.nextInputSequence = Math.max(state.nextInputSequence, request.admittedSeq + 1);
    }
  } else if (record.type === "compaction_started") {
    const request = state.compactions.find((item) => item.id === details.operationId);
    if (request) { request.status = "running"; state.activeCompactionId = request.id; }
  } else if (record.type === "compaction_finished") {
    const request = state.compactions.find((item) => item.id === details.operationId);
    if (request) request.status = details.status as CompactionRequest["status"];
    if (state.activeCompactionId === details.operationId) state.activeCompactionId = null;
  } else if (record.type === "queue_paused" || record.type === "queue_resumed") {
    state.queuePaused = record.type === "queue_paused";
  } else if (record.type === "assistant_turn") {
    state.conversation.push(...jsonObjectArray(details.outputItems));
    state.pendingToolCalls = toolCallArray(details.toolCalls);
    state.startedToolCallIds = [];
    state.totalTurns += 1;
    addUsage(state, asJsonObject(details.usage));
    state.phase = state.pendingToolCalls.length > 0 ? "executing_tools" : "idle";
  } else if (record.type === "tool_batch_planned") {
    state.pendingToolCalls = toolCallArray(details.calls);
    state.startedToolCallIds = [];
    state.phase = "executing_tools";
  } else if (
    record.type === "tool_call_normalized"
    || record.type === "permission_decision_recorded"
    || record.type === "approval_resolved"
  ) {
    state.phase = "executing_tools";
  } else if (record.type === "tool_execution_started") {
    const callId = stringValue(details.callId, "");
    if (callId && !state.startedToolCallIds.includes(callId)) state.startedToolCallIds.push(callId);
    state.phase = "executing_tools";
  } else if (record.type === "approval_requested") {
    state.phase = "awaiting_approval";
  } else if (record.type === "tool_execution_completed") {
    const callId = stringValue(details.callId, "");
    const result = asJsonObject(details.result) ?? { ok: false, output: "Missing persisted tool result." };
    const images = Array.isArray(result.images) ? result.images as import("./types.js").UserImage[] : [];
    const { images: _images, ...textResult } = result;
    state.conversation.push({ type: "function_call_output", call_id: callId, output: images.length ? [
      { type: "input_text", text: JSON.stringify(textResult) },
      ...images.map(image => ({ type: "input_image", image_url: `sancho-asset://${image.assetId}`, sanchoImage: image })),
    ] : JSON.stringify(result) });
    state.pendingToolCalls = state.pendingToolCalls.filter((pending) => pending.callId !== callId);
    state.startedToolCallIds = state.startedToolCallIds.filter((startedCallId) => startedCallId !== callId);
    state.phase = state.pendingToolCalls.length > 0 ? "executing_tools" : "idle";
  } else if (record.type === "completion_feedback") {
    const feedback = stringValue(details.feedback, "");
    state.conversation.push({ role: "developer", content: [{ type: "input_text", text: feedback }] });
    state.phase = "idle";
  } else if (record.type === "session_recovered") {
    for (const item of jsonObjectArray(details.outputs)) {
      const output = stringValue(item.output, "Interrupted tool execution.");
      state.conversation.push({
        type: "function_call_output",
        call_id: stringValue(item.callId, "unknown"),
        output: JSON.stringify({ ok: false, output }),
      });
    }
    requeueInputs(state, stringArray(details.requeuedInputIds));
    state.pendingToolCalls = [];
    state.startedToolCallIds = [];
    state.activeRunId = null;
    state.phase = "idle";
    state.lastError = `Recovered an interrupted ${stringValue(details.interruptedPhase, "unknown")} run.`;
  } else if (record.type === "run_completed") {
    state.pendingToolCalls = [];
    state.startedToolCallIds = [];
    state.activeRunId = null;
    state.phase = "completed";
  } else if (record.type === "run_failed") {
    requeueInputs(state, stringArray(details.requeuedInputIds));
    state.activeRunId = null;
    state.phase = "failed";
    state.lastError = stringValue(details.error, "Unknown error");
  } else if (record.type === "run_aborted") {
    requeueInputs(state, stringArray(details.requeuedInputIds));
    state.activeRunId = null;
    state.phase = "aborted";
    state.lastError = stringValue(details.reason, "Agent run was aborted.");
  }
  state.updatedAt = record.timestamp;
}

function promoteInput(state: AgentSessionState, inputId: string, timestamp: string, fallbackText = ""): void {
  const input = state.userInputs.find((candidate) => candidate.id === inputId);
  if (input?.status !== "admitted") return;
  input.status = "promoted";
  input.promotedAt = timestamp;
  state.latestUserIntent = input.presentation?.text ?? (input.text || fallbackText);
  state.conversation.push(userMessage(input.text || fallbackText, input.images));
}

function requeueInputs(state: AgentSessionState, inputIds: readonly string[]): void {
  for (const inputId of inputIds) {
    const input = state.userInputs.find((candidate) => candidate.id === inputId);
    if (input?.status !== "admitted") continue;
    input.delivery = "follow_up";
    input.targetRunId = null;
  }
}

function newSessionState(sessionId: string, cwd: string): AgentSessionState {
  const timestamp = new Date().toISOString();
  return {
    version: 1,
    sessionId,
    cwd,
    activeRunId: null,
    phase: "idle",
    conversation: [],
    contextSummary: null,
    compactions: [], activeCompactionId: null, queuePaused: false,
    pendingToolCalls: [],
    startedToolCallIds: [],
    userInputs: [],
    nextInputSequence: 1,
    totalTurns: 0,
    compactedItems: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    createdAt: timestamp,
    updatedAt: timestamp,
    lastError: null,
  };
}

function userMessage(text: string, images?: UserImage[]): JsonObject {
  return { role: "user", content: [
    ...(text ? [{ type: "input_text", text }] : []),
    ...(images ?? []).map(image => ({ type: "input_image", image_url: `sancho-asset://${image.assetId}`, sanchoImage: image })),
  ] };
}

function parseUserInput(value: unknown): UserInputRecord | undefined {
  const input = asJsonObject(value);
  if (
    input?.version !== 1 ||
    typeof input.id !== "string" ||
    typeof input.sessionId !== "string" ||
    (input.targetRunId !== null && typeof input.targetRunId !== "string") ||
    (input.delivery !== "steer" && input.delivery !== "follow_up") ||
    typeof input.text !== "string" ||
    typeof input.admittedSeq !== "number" ||
    (input.status !== "admitted" && input.status !== "promoted" && input.status !== "cancelled") ||
    typeof input.createdAt !== "string"
  ) {
    return undefined;
  }
  return {
    version: 1,
    id: input.id,
    sessionId: input.sessionId,
    targetRunId: input.targetRunId,
    delivery: input.delivery,
    text: input.text,
    ...(Array.isArray(input.images) ? { images: structuredClone(input.images) as UserImage[] } : {}),
    ...(input.presentation && typeof input.presentation === "object" && typeof (input.presentation as UserInputPresentation).text === "string" && Array.isArray((input.presentation as UserInputPresentation).contextClipIds) && (input.presentation as UserInputPresentation).contextClipIds.every(id => typeof id === "string")
      ? { presentation: structuredClone(input.presentation) as UserInputPresentation } : {}),
    admittedSeq: input.admittedSeq,
    status: input.status,
    createdAt: input.createdAt,
    ...(typeof input.promotedAt === "string" ? { promotedAt: input.promotedAt } : {}),
    ...(typeof input.cancelledAt === "string" ? { cancelledAt: input.cancelledAt } : {}),
  };
}

function addUsage(state: AgentSessionState, usage: JsonObject | undefined): void {
  if (!usage) return;
  const input = numericUsage(usage, "input_tokens", "inputTokens");
  const output = numericUsage(usage, "output_tokens", "outputTokens");
  const total = numericUsage(usage, "total_tokens", "totalTokens") || input + output;
  state.usage.inputTokens += input;
  state.usage.outputTokens += output;
  state.usage.totalTokens += total;
}

function numericUsage(usage: JsonObject, snakeCase: string, camelCase: string): number {
  const value = usage[snakeCase] ?? usage[camelCase];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function isInterruptedPhase(phase: AgentRunPhase): boolean {
  return phase === "sampling" || phase === "executing_tools" || phase === "awaiting_approval";
}

function formatError(error: unknown): string {
  return safeDiagnostic(error);
}

function asJsonObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function jsonObjectArray(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value
        .map(asJsonObject)
        .filter((item): item is JsonObject => item !== undefined)
        .map((item) => structuredClone(item))
    : [];
}

function toolCallArray(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ToolCall[] = [];
  for (const item of value) {
    const call = asJsonObject(item);
    const arguments_ = asJsonObject(call?.arguments);
    if (!call || !arguments_ || typeof call.callId !== "string" || typeof call.name !== "string") continue;
    calls.push({
      callId: call.callId,
      name: call.name,
      arguments: structuredClone(arguments_),
      rawArguments: typeof call.rawArguments === "string" ? call.rawArguments : JSON.stringify(arguments_),
      ...(typeof call.itemId === "string" ? { itemId: call.itemId } : {}),
      ...(typeof call.parseError === "string" ? { parseError: call.parseError } : {}),
    });
  }
  return calls;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}
