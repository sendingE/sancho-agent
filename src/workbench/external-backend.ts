import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { WorkspaceBackupStore } from "../backup/store.js";
import { ClipStore } from "../context/clip-store.js";
import { imagePolicyForModel } from "../context/image-policy.js";
import type { UserImage } from "../runtime/types.js";
import { redactLogText, safeDiagnostic } from "../security/log-redaction.js";
import type { ExternalAgentCapabilities, ExternalAgentDriver, ExternalAgentEvent, ExternalAgentId, ExternalAgentSession } from "./external-agent.js";
import { ExternalAgentError } from "./external-agent.js";
import { agentEnvironment, externalAgents, findAgentExecutable, isExternalAgent } from "./executable.js";
import { ExternalSessionStore, type ExternalSessionRecord, type QueuedExternalInput } from "./external-store.js";
import type { OpenSession, SessionSummary, TranscriptItem, WorkbenchApproval } from "./session.js";

interface LiveSession {
  record: ExternalSessionRecord;
  savingTranscript?: TranscriptItem[];
  tail: Promise<unknown>;
  job?: Promise<void>;
  connection?: ExternalAgentSession;
  connectionAbort?: AbortController;
  stopping: boolean;
  cancelTimer?: NodeJS.Timeout;
  started: boolean;
  approvalKeys: Map<string, string>;
  responding: Set<string>;
  approvals: Map<string, WorkbenchApproval>;
  toolIds: Map<string, string>;
  streamingText: string;
  sequence: number;
  snapshot: number;
}

export class ExternalBackend {
  readonly #store: ExternalSessionStore;
  readonly #clips: ClipStore;
  readonly #backups: WorkspaceBackupStore;
  readonly #sessions = new Map<string, Promise<LiveSession>>();
  #closing = false;

  constructor(private readonly options: {
    home: string;
    runtimeId(): string;
    drivers: Partial<Record<ExternalAgentId, ExternalAgentDriver>>;
    emit(method: string, params: unknown): void;
    resolveExecutable?: typeof findAgentExecutable;
    stopConfirmationMs?: number;
  }) {
    this.#store = new ExternalSessionStore(options.home);
    this.#clips = new ClipStore(options.home);
    this.#backups = new WorkspaceBackupStore(join(options.home, "workbench"));
  }

  available() {
    return Object.entries(externalAgents).flatMap(([id, agent]) =>
      isExternalAgent(id) && this.options.drivers[id] ? [{ id, ...agent }] : []);
  }

  owns(id: string): Promise<boolean> {
    return this.#sessions.has(id) ? Promise.resolve(true) : this.#store.has(id);
  }

  async lists(): Promise<SessionSummary[]> {
    const sessions = await Promise.all((await this.#store.ids()).map(async id => {
      try { return this.summary(await this.load(id)); }
      catch { return undefined; } // A damaged external session leaves the other sessions usable.
    }));
    return sessions.filter((session): session is SessionSummary => Boolean(session));
  }

  async create(values: Record<string, unknown>): Promise<OpenSession> {
    if (this.#closing) throw new Error("Workbench is shutting down.");
    const { agent } = values;
    if (!isExternalAgent(agent) || !this.options.drivers[agent]) throw new Error("Choose an available agent.");
    const folder = stringValue(values.cwd, "workspace folder");
    if (!isAbsolute(folder)) throw new Error("Choose an absolute workspace folder.");
    const cwd = await realpath(folder);
    if (!(await stat(cwd)).isDirectory()) throw new Error("The workspace is not a directory.");
    const configured = typeof values.executable === "string" && values.executable.trim() ? values.executable.trim() : undefined;
    const executable = await (this.options.resolveExecutable ?? findAgentExecutable)(agent, configured);
    const timestamp = new Date().toISOString();
    const record: ExternalSessionRecord = {
      version: 1, id: `workbench-${randomUUID()}`, agent, cwd, executable,
      title: externalAgents[agent].label, phase: "idle", paused: false,
      createdAt: timestamp, updatedAt: timestamp, transcript: [], pending: [],
    };
    await this.#store.write(record);
    const session = this.live(record);
    this.#sessions.set(record.id, Promise.resolve(session));
    this.publish(session);
    return this.describe(session);
  }

  async request(id: string, method: string, values: Record<string, unknown>): Promise<unknown> {
    if (this.#closing) throw new Error("Workbench is shutting down.");
    const session = await this.load(id);
    switch (method) {
      case "session/open":
      case "session/create": {
        if (typeof values.cwd === "string" && values.cwd !== session.record.cwd && await realpath(values.cwd) !== session.record.cwd) {
          throw new Error("The session belongs to a different workspace.");
        }
        return this.describe(session);
      }
      case "session/rename":
        return this.mutate(session, async () => {
          await this.save(session, { ...session.record, title: Array.from(stringValue(values.title, "title")).slice(0, 80).join("") });
          this.publish(session);
          return this.describe(session);
        });
      case "turn/start":
      case "turn/queue":
        return this.enqueue(session, values);
      case "turn/steer":
        return this.steer(session, values);
      case "turn/cancel":
        return this.cancel(session, values.runId);
      case "session/queue/resume":
        return this.mutate(session, async () => {
          if (session.record.active) throw new Error("Wait for the active turn to finish.");
          await this.save(session, { ...session.record, paused: false });
          this.publish(session);
          this.pump(session);
          return { accepted: true };
        });
      case "workbench/queue/remove":
        return this.mutate(session, async () => {
          const pending = session.record.pending.filter(input => input.id !== values.inputId);
          if (pending.length === session.record.pending.length) throw new Error("This message is no longer queued.");
          await this.save(session, { ...session.record, pending });
          this.publish(session);
          return { removed: true };
        });
      case "approval/respond":
        return this.approve(session, values);
      case "workbench/backup/capture": {
        const requestId = randomUUID();
        return this.#backups.capture({ workspace: session.record.cwd, sessionId: id, runId: requestId, callId: requestId, tool: "workbench_snapshot" });
      }
      case "backup/status": return this.#backups.status(session.record.cwd);
      case "backup/configure": {
        const mode = values.mode;
        if (mode !== "auto" && mode !== "on" && mode !== "off") throw new Error("Choose a backup mode.");
        return this.#backups.configure(session.record.cwd, mode);
      }
      case "backup/list": return this.#backups.list(session.record.cwd);
      case "backup/inspect": return this.#backups.inspect(session.record.cwd, stringValue(values.id, "backup ID"));
      default: throw new Error(`${externalAgents[session.record.agent].label} does not expose this operation in Workbench.`);
    }
  }

  async stop(): Promise<void> {
    this.#closing = true;
    await Promise.allSettled([...this.#sessions.values()].map(async entry => {
      const session = await entry;
      session.connectionAbort?.abort();
      try { await session.connection?.close(); }
      finally { await session.job; await session.tail; }
    }));
  }

  private load(id: string): Promise<LiveSession> {
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    const entry = this.#store.read(id).then(async record => {
      if (record.active) {
        delete record.active;
        record.phase = "failed";
        record.paused = record.pending.length > 0;
        record.transcript.push(item("notice", "Workbench closed before the agent confirmed the turn. Check the native session before repeating it."));
        await this.#store.write(record);
      }
      if (record.steering) {
        delete record.steering;
        record.transcript.push(item("notice", "Workbench closed before the agent acknowledged the added instruction. Check the native session before repeating it."));
        await this.#store.write(record);
      }
      // A queue left after app exit never sends on restore alone.
      if (record.pending.length) record.paused = true;
      return this.live(record);
    });
    this.#sessions.set(id, entry);
    void entry.catch(() => { if (this.#sessions.get(id) === entry) this.#sessions.delete(id); });
    return entry;
  }

  private live(record: ExternalSessionRecord): LiveSession {
    return {
      record, tail: Promise.resolve(), stopping: false, started: false, approvalKeys: new Map(),
      approvals: new Map(), responding: new Set(), toolIds: new Map(), streamingText: "", sequence: 0, snapshot: 0,
    };
  }

  private mutate<T>(session: LiveSession, operation: () => Promise<T>): Promise<T> {
    const next = session.tail.then(operation);
    session.tail = next.catch(() => undefined);
    return next;
  }

  private async save(session: LiveSession, record: ExternalSessionRecord): Promise<void> {
    record.updatedAt = new Date().toISOString();
    // Session saves are serialized, but the driver still delivers live
    // output while a write awaits disk. Keep both transcript views in sync.
    session.savingTranscript = record.transcript;
    try {
      await this.#store.write(record);
      session.record = record;
    } finally { delete session.savingTranscript; }
  }

  private updateTranscript(session: LiveSession, update: (transcript: TranscriptItem[]) => void): void {
    const current = session.record.transcript;
    update(current);
    if (session.savingTranscript && session.savingTranscript !== current) update(session.savingTranscript);
  }

  private appendTranscript(session: LiveSession, entry: TranscriptItem): void {
    this.updateTranscript(session, transcript => { transcript.push(entry); });
  }

  private summary(session: LiveSession): SessionSummary {
    const { record } = session;
    const phase = session.approvals.size ? "awaiting_approval" : record.active ? "sampling" : record.phase;
    return {
      id: record.id, title: record.title, cwd: record.cwd, createdAt: record.createdAt, updatedAt: record.updatedAt,
      phase, active: Boolean(record.active), backend: record.agent,
    };
  }

  private describe(session: LiveSession): OpenSession {
    const summary = this.summary(session);
    return {
      sync: { runtimeId: this.options.runtimeId(), sequence: session.sequence, snapshot: ++session.snapshot },
      session: summary,
      state: { activeRunId: session.record.active?.id ?? null, phase: summary.phase, queuePaused: session.record.paused },
      transcript: structuredClone(session.record.transcript),
      streamingText: session.streamingText,
      config: { provider: session.record.agent, model: externalAgents[session.record.agent].label, reasoningEffort: null },
      pendingApprovals: [...session.approvals.values()],
      external: {
        capabilities: session.connection?.capabilities ?? {},
        pending: session.record.pending.map(input => ({ id: input.id, text: input.presentation.text })),
        stopping: session.stopping,
      },
    };
  }

  private publish(session: LiveSession): void {
    session.sequence++;
    this.options.emit("session/updated", this.describe(session));
  }

  private event(session: LiveSession, method: string, values: Record<string, unknown>): void {
    this.options.emit(method, {
      sessionId: session.record.id, ...values,
      sync: { runtimeId: this.options.runtimeId(), sequence: ++session.sequence, snapshot: session.snapshot },
    });
  }

  private async input(values: Record<string, unknown>): Promise<QueuedExternalInput> {
    const message = typeof values.message === "string" ? values.message : "";
    let text = message;
    const ids = (values.contextClipIds ?? []) as unknown;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("Invalid Context Tray attachment.");
    const original = values.contextOriginalImageIds ?? [];
    if (!Array.isArray(original) || original.some(id => !ids.includes(id))) throw new Error("Invalid original image attachment.");
    const images: UserImage[] = [];
    const textIds: string[] = [];
    for (const id of ids) {
      const clip = await this.#clips.get(id as string);
      if (clip.removedAt) throw new Error("An attached Context Tray item was removed. Restore it or remove the attachment.");
      if (clip.image) images.push({ ...clip.image, ...(original.includes(id) ? { sendOriginal: true } : {}) });
      else if (clip.text !== undefined) {
        textIds.push(clip.id);
        text += `${text ? "\n\n" : ""}[Reference: ${clip.title}]\n${clip.text}`;
      }
    }
    if (!text.trim() && !images.length) throw new Error("Message cannot be empty.");
    return { id: randomUUID(), text, images, presentation: { text: message, contextClipIds: textIds } };
  }

  private async enqueue(session: LiveSession, values: Record<string, unknown>) {
    const input = await this.input(values);
    return this.mutate(session, async () => {
      const record = session.record;
      if (this.#closing) throw new Error("Workbench is shutting down.");
      if (input.images.length && session.connection?.capabilities.image === false) throw new Error("This agent does not accept images.");
      await this.save(session, { ...record, pending: [...record.pending, input] });
      this.publish(session);
      this.pump(session);
      return { accepted: true, messageId: input.id };
    });
  }

  private pump(session: LiveSession): void {
    if (session.job || this.#closing || session.record.paused || !session.record.pending.length) return;
    const job = this.runNext(session).catch(error => {
      session.record.phase = "failed";
      session.record.paused = true;
      this.clearCancelTimer(session);
      this.appendTranscript(session, item("notice", `Could not save session state. The queue is paused. ${safeDiagnostic(error)}`));
      delete session.record.active;
      this.publish(session);
    }).finally(() => {
      delete session.job;
      this.pump(session);
    });
    session.job = job;
  }

  private async runNext(session: LiveSession): Promise<void> {
    const input = await this.mutate(session, async () => {
      const record = session.record;
      const [next, ...pending] = record.pending;
      if (!next || record.paused || this.#closing) return undefined;
      const user: TranscriptItem = { id: `input-${next.id}`, kind: "user", timestamp: new Date().toISOString(),
        text: next.presentation.text, images: next.images, presentation: next.presentation };
      await this.save(session, { ...record, pending, active: next, transcript: [...record.transcript, user] });
      this.publish(session);
      return next;
    });
    if (!input) return;

    let phase: ExternalSessionRecord["phase"] = "completed";
    let pendingAgain = false;
    let notice: string | undefined;
    let provisionalId: string | undefined;
    let definitelyUnsent = true;
    let completedWithoutSession = false;
    try {
      if (this.#closing || session.stopping) {
        phase = "aborted";
        pendingAgain = this.#closing;
      } else {
        const connection = await this.connect(session);
        if (connection.remoteSessionIdProvisional && session.record.remoteSessionId === undefined) {
          provisionalId = connection.remoteSessionId;
        }
        const prepared = await this.prepare(input, connection.capabilities);
        if (provisionalId !== undefined) {
          await this.mutate(session, async () => {
            if (this.#closing || session.stopping || session.connection !== connection) return;
            // Commit the ID before any possible delivery so crash recovery
            // can reconnect to the same native conversation.
            await this.save(session, { ...session.record, remoteSessionId: connection.remoteSessionId });
          });
        }
        if (session.stopping || this.#closing) {
          phase = "aborted";
          pendingAgain = this.#closing;
        } else {
          if (session.connection !== connection) throw new ExternalAgentError("The agent disconnected before sending.", "not_started");
          session.started = true;
          definitelyUnsent = false;
          const result = await connection.send(prepared);
          if (result === "cancelled") phase = "aborted";
          completedWithoutSession = result === "completed_without_session";
        }
      }
    } catch (error) {
      definitelyUnsent ||= error instanceof ExternalAgentError && error.delivery === "not_started";
      phase = (session.stopping || this.#closing) && definitelyUnsent ? "aborted" : "failed";
      pendingAgain = definitelyUnsent && (phase === "failed" || this.#closing);
      if (!definitelyUnsent) await this.retireConnection(session);
      if (phase === "failed") {
        notice = definitelyUnsent
          ? `The agent did not start this message. The queue is paused. ${safeDiagnostic(error)}`
          : `The agent did not confirm a successful turn. This message will not be sent again automatically. ${safeDiagnostic(error)}`;
      }
    }

    if (provisionalId !== undefined && definitelyUnsent) await this.retireConnection(session);

    await this.mutate(session, async () => {
      const record = session.record;
      this.flush(session);
      this.clearApprovals(session);
      session.toolIds.clear();
      const next: ExternalSessionRecord = {
        ...record, phase, paused: (record.paused || phase !== "completed") && (pendingAgain || record.pending.length > 0),
        pending: pendingAgain ? [input, ...record.pending] : record.pending,
        transcript: pendingAgain ? record.transcript.filter(message => message.id !== `input-${input.id}`) : [...record.transcript],
      };
      if (notice) next.transcript.push(item("notice", notice));
      delete next.active;
      if (provisionalId !== undefined && (definitelyUnsent || completedWithoutSession) && next.remoteSessionId === provisionalId) {
        delete next.remoteSessionId;
      }
      await this.save(session, next);
      // Stop can arrive while the terminal record is being written. Preserve
      // the queue pause even if the tool reported a successful completion.
      if (session.stopping && session.record.pending.length && !session.record.paused) {
        await this.save(session, { ...session.record, paused: true });
      }
      this.clearCancelTimer(session);
      session.stopping = false;
      session.started = false;
      this.publish(session);
    });
  }

  private async prepare(input: QueuedExternalInput, capabilities: ExternalAgentCapabilities) {
    if (input.images.length && !capabilities.image) throw new ExternalAgentError("This agent does not accept images.", "not_started");
    return {
      text: input.text,
      images: await Promise.all(input.images.map(async image => {
        const prepared = await this.#clips.prepareForModel(image, imagePolicyForModel("external"));
        const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(prepared.url);
        if (!match?.[1] || !match[2]) throw new Error("Could not prepare the attached image.");
        return { mimeType: match[1], data: match[2] };
      })),
    };
  }

  private async steer(session: LiveSession, values: Record<string, unknown>): Promise<unknown> {
    const runId = stringValue(values.runId, "turn ID");
    const input = await this.input(values);
    return this.mutate(session, async () => {
      const connection = session.connection;
      const steer = connection?.steer;
      const isCurrent = () => !this.#closing && session.connection === connection
        && session.started && !session.stopping && session.record.active?.id === runId;
      if (!connection?.capabilities.steer || !steer || !isCurrent()) {
        throw new Error("This turn is no longer available for steering. Your draft was kept.");
      }
      const prepared = await this.prepare(input, connection.capabilities);
      if (!isCurrent()) throw new Error("This turn is no longer available for steering. Your draft was kept.");
      const user: TranscriptItem = { id: `input-${input.id}`, kind: "user", timestamp: new Date().toISOString(),
        text: input.presentation.text, images: input.images, presentation: input.presentation };
      await this.save(session, { ...session.record, steering: { id: input.id, runId },
        transcript: [...session.record.transcript, user] });
      let notStarted: Error | undefined;
      let uncertain: string | undefined;
      try {
        if (!isCurrent()) throw new ExternalAgentError("This turn ended before steering. Your draft was kept.", "not_started");
        await steer.call(connection, prepared);
      } catch (error) {
        if (error instanceof ExternalAgentError && error.delivery === "not_started") notStarted = error;
        else uncertain = `The agent did not acknowledge the added instruction. Check the native session before repeating it. ${safeDiagnostic(error)}`;
      }
      const next = { ...session.record };
      delete next.steering;
      if (notStarted) next.transcript = next.transcript.filter(message => message.id !== user.id);
      if (uncertain) {
        next.transcript = [...next.transcript, item("notice", uncertain)];
        next.paused = true;
      }
      try { await this.save(session, next); }
      catch (error) {
        // The pre-admission record still exists. Avoid reporting the action
        // as unsent after a successful or ambiguous transport handoff.
        session.record.paused = true;
        this.appendTranscript(session, item("notice", `Could not save the steering result. ${safeDiagnostic(error)}`));
        this.publish(session);
        if (notStarted) throw notStarted;
        return { accepted: true, messageId: input.id };
      }
      this.publish(session);
      if (notStarted) throw notStarted;
      return { accepted: true, messageId: input.id };
    });
  }

  private async connect(session: LiveSession): Promise<ExternalAgentSession> {
    if (this.#closing || session.stopping) throw new ExternalAgentError("The turn was stopped before connecting.", "not_started");
    if (session.connection) return session.connection;
    const { record } = session;
    const driver = this.options.drivers[record.agent];
    if (!driver) throw new Error("This agent is unavailable in this version of Workbench.");
    const controller = new AbortController();
    session.connectionAbort = controller;
    let connection: ExternalAgentSession | undefined;
    try {
      connection = await driver.connect({
        executable: record.executable, cwd: record.cwd, localSessionId: record.id, env: agentEnvironment(record.executable),
        ...(record.remoteSessionId ? { remoteSessionId: record.remoteSessionId } : {}),
        signal: controller.signal,
        emit: event => {
          if (session.connectionAbort === controller) this.receive(session, event);
        },
      });
      controller.signal.throwIfAborted();
      if (session.connectionAbort !== controller) throw new Error("The agent disconnected before initialization finished.");
      await this.mutate(session, async () => {
        if (this.#closing || session.stopping || session.connectionAbort !== controller || controller.signal.aborted) throw new Error("The agent connection was cancelled.");
        if (record.remoteSessionId && connection!.remoteSessionId !== record.remoteSessionId) throw new Error("The agent opened a different session. No message was sent.");
        if (!record.remoteSessionId && !connection!.remoteSessionIdProvisional) {
          await this.save(session, { ...session.record, remoteSessionId: connection!.remoteSessionId });
        }
        if (this.#closing || session.stopping || session.connectionAbort !== controller || controller.signal.aborted) throw new Error("The agent disconnected while saving the session.");
        session.connection = connection!;
        this.publish(session);
      });
      return connection;
    } catch (error) {
      if (session.connectionAbort === controller) delete session.connectionAbort;
      await connection?.close();
      throw error;
    }
  }

  private async retireConnection(session: LiveSession): Promise<void> {
    const current = session.connection;
    session.connectionAbort?.abort();
    delete session.connection;
    delete session.connectionAbort;
    this.clearApprovals(session);
    await current?.close().catch(() => undefined);
  }

  private async cancel(session: LiveSession, expected: unknown) {
    const active = session.record.active?.id;
    if (!active || (expected && expected !== active)) return { cancelled: false };
    if (session.stopping) return { cancelled: true, runId: active };
    session.stopping = true;
    // Pause immediately so a natural completion racing the cancel cannot
    // dispatch the next input ahead of the user's stop request.
    session.record.paused = true;
    this.publish(session);
    try {
      if (session.started) {
        await session.connection?.cancel();
        if (session.record.active?.id === active && session.connection) {
          session.cancelTimer = setTimeout(() => {
            if (session.record.active?.id !== active) return;
            this.appendTranscript(session, item("notice", "The agent did not confirm the stop request. Workbench closed its connection. Check the native session and any background processes."));
            void this.retireConnection(session);
          }, this.options.stopConfirmationMs ?? 20_000);
          session.cancelTimer.unref();
        }
      } else session.connectionAbort?.abort();
    } catch (error) {
      if (session.record.active?.id === active) {
        session.stopping = false;
        this.publish(session);
      }
      throw error;
    }
    return { cancelled: true, runId: active };
  }

  private clearCancelTimer(session: LiveSession): void {
    if (session.cancelTimer) clearTimeout(session.cancelTimer);
    delete session.cancelTimer;
  }

  private async approve(session: LiveSession, values: Record<string, unknown>) {
    const id = stringValue(values.approvalId, "approval ID");
    const choice = stringValue(values.optionId, "approval option");
    const approval = session.approvals.get(id);
    const connection = session.connection;
    if (session.stopping || this.#closing || session.responding.has(id) || approval?.runId !== session.record.active?.id
        || !approval?.externalOptions?.some(option => option.id === choice) || !connection?.respondApproval) {
      throw new Error("The approval is no longer pending or the option is unavailable.");
    }
    const original = [...session.approvalKeys].find(([, local]) => local === id)?.[0];
    if (!original) throw new Error("The approval is no longer pending.");
    session.responding.add(id);
    try {
      await connection.respondApproval(original, choice);
      if (session.approvalKeys.get(original) === id) this.resolveApproval(session, original);
      return { ok: true };
    } finally { session.responding.delete(id); }
  }

  private receive(session: LiveSession, event: ExternalAgentEvent): void {
    if (event.kind === "disconnect") {
      delete session.connection;
      delete session.connectionAbort;
      this.clearApprovals(session);
      if (session.record.active) this.publish(session);
      return;
    }
    if (event.kind === "approval") {
      const runId = session.record.active?.id;
      if (!runId || session.approvalKeys.has(event.id)) return;
      const approvalId = randomUUID();
      const request: WorkbenchApproval = {
        approvalId, sessionId: session.record.id, runId, description: event.title,
        call: { callId: event.id, name: "external_agent", arguments: {}, rawArguments: "{}" },
        presentation: { title: event.title, workspace: session.record.cwd, workspaceName: basename(session.record.cwd),
          sessionWriteAllowed: false, ...(event.detail === undefined ? {} : { command: event.detail }) },
        externalOptions: event.options,
      };
      session.approvalKeys.set(event.id, approvalId);
      session.approvals.set(approvalId, request);
      this.event(session, "approval/requested", { ...request });
      return;
    }
    if (event.kind === "approval_resolved") { this.resolveApproval(session, event.id); return; }
    if (!session.record.active) return;
    if (event.kind === "text") {
      session.streamingText += event.text;
      this.event(session, "turn/text_delta", { delta: event.text });
    } else if (event.kind === "tool") {
      this.flush(session);
      const id = session.toolIds.get(event.id) ?? randomUUID();
      session.toolIds.set(event.id, id);
      const tool: TranscriptItem = { ...item("tool", event.detail === undefined ? undefined : redactLogText(event.detail)), id, callId: id, name: redactLogText(event.title),
        ...(event.status === "running" ? {} : { ok: event.status === "completed" }) };
      this.updateTranscript(session, transcript => {
        const previous = transcript.findIndex(entry => entry.id === id);
        if (previous === -1) transcript.push(tool);
        else transcript[previous] = tool;
      });
      this.publish(session);
    } else if (event.kind === "notice") {
      this.flush(session);
      this.appendTranscript(session, item("notice", redactLogText(event.message)));
      this.publish(session);
    }
  }

  private flush(session: LiveSession): void {
    if (!session.streamingText) return;
    this.appendTranscript(session, item("assistant", redactLogText(session.streamingText)));
    session.streamingText = "";
  }

  private resolveApproval(session: LiveSession, key: string): void {
    const approvalId = session.approvalKeys.get(key);
    if (!approvalId) return;
    session.approvalKeys.delete(key);
    session.approvals.delete(approvalId);
    this.event(session, "approval/resolved", { approvalId });
  }

  private clearApprovals(session: LiveSession): void {
    for (const key of session.approvalKeys.keys()) this.resolveApproval(session, key);
  }
}

function item(kind: TranscriptItem["kind"], text?: string): TranscriptItem {
  return { id: randomUUID(), kind, timestamp: new Date().toISOString(), ...(text === undefined ? {} : { text }) };
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing ${field}.`);
  return value.trim();
}
