import { chmod, mkdir, open, readFile, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { atomicWrite, leaseSession, withFileLock, safePath } from "../storage/files.js";
import { resolveSanchoHome } from "../auth/store.js";
import type { AgentJournalRecord } from "./types.js";
import { JournalWriteError } from "./journal-error.js";
import { redactJournalRecord } from "./journal-redaction.js";
import { randomUUID } from "node:crypto";
import { isUserInputEvent, localTitleRecord } from "./session-title.js";

export interface EventJournal {
  readonly sessionId: string;
  readonly writeFailure?: JournalWriteError | undefined;
  read(): Promise<AgentJournalRecord[]>;
  /** Optional provenance for interpreting omissions during restart recovery. */
  readForRecovery?(): Promise<JournalRecoveryRead>;
  /** Capture a read-only projection before the next journal write can start. Callback must be synchronous. */
  capture?<T>(project: (records: AgentJournalRecord[]) => T): Promise<T>;
  append(record: AgentJournalRecord): Promise<void>;
  clear(): Promise<void>;
  replace?(record: AgentJournalRecord): Promise<void>;
  activate?(workspace?: string): Promise<void>;
  readonly cleanupLeaseId?: string;
  release?(): Promise<void>;
}

export interface JournalRecoveryRead {
  records: AgentJournalRecord[];
  /** Valid record count preceding the last line skipped for malformed JSON. */
  recordsBeforeLastGap: number | null;
}

export function teamWorkerParentSessionId(records: readonly AgentJournalRecord[]): string | undefined {
  for (const record of records) {
    if (record.type === "team_session" && record.details.relation === "child" && typeof record.details.parentSessionId === "string") {
      return record.details.parentSessionId;
    }
    if (record.type === "session_reset" && typeof record.details.teamParentSessionId === "string") return record.details.teamParentSessionId;
  }
}

export class MemoryEventJournal implements EventJournal {
  private records: AgentJournalRecord[] = [];

  constructor(readonly sessionId: string) {
    assertSessionId(sessionId);
  }

  async read(): Promise<AgentJournalRecord[]> {
    return structuredClone(this.records);
  }

  async readForRecovery(): Promise<JournalRecoveryRead> {
    return { records: await this.read(), recordsBeforeLastGap: null };
  }

  async capture<T>(project: (records: AgentJournalRecord[]) => T): Promise<T> {
    return project(structuredClone(this.records));
  }

  async append(record: AgentJournalRecord): Promise<void> {
    assertRecordSession(record, this.sessionId);
    const saved = structuredClone(record);
    if (localTitleRecord([saved]) && this.records.some(item => isUserInputEvent(item.type))) delete saved.details.sessionTitle;
    this.records.push(saved);
  }

  async clear(): Promise<void> {
    this.records = [];
  }

  async replace(record: AgentJournalRecord): Promise<void> {
    assertRecordSession(record, this.sessionId);
    this.records = [structuredClone(record)];
  }
}

export interface FileEventJournalOptions {
  sessionId: string;
  directory?: string;
  onWriteFailure?: (error: JournalWriteError) => void;
}

interface FileQueue { tail: Promise<void>; failure?: JournalWriteError }
// Same-process ordering plus a cooperative filesystem lock shared with A05 cleanup.
const queues = new Map<string, FileQueue>();

export class FileEventJournal implements EventJournal {
  readonly cleanupLeaseId = `${process.pid}-${randomUUID()}`;
  private lease: Promise<() => Promise<void>> | undefined;
  get cleanupLeaseHome(): string { return basename(this.directory) === "sessions" ? dirname(this.directory) : this.directory; }
  async activate(workspace?: string): Promise<void> {
    await (this.lease ??= leaseSession(this.cleanupLeaseHome, this.sessionId, this.filePath, { id: this.cleanupLeaseId, ...(workspace ? { workspace } : {}) }));
  }
  async release(): Promise<void> { const lease = this.lease; this.lease = undefined; if (lease) await (await lease)(); }
  readonly sessionId: string;
  readonly directory: string;
  readonly filePath: string;
  private readonly queue: FileQueue;
  private readonly onWriteFailure: FileEventJournalOptions["onWriteFailure"];
  get writeFailure(): JournalWriteError | undefined { return this.queue.failure; }

  constructor(options: FileEventJournalOptions) {
    assertSessionId(options.sessionId);
    this.sessionId = options.sessionId;
    this.onWriteFailure = options.onWriteFailure;
    this.directory = options.directory ?? join(resolveSanchoHome(), "sessions");
    this.filePath = resolve(this.directory, `${this.sessionId}.jsonl`);
    this.queue = queues.get(this.filePath) ?? { tail: Promise.resolve() };
    queues.set(this.filePath, this.queue);
  }

  read(): Promise<AgentJournalRecord[]> { return this.serialize(() => this.readFile()); }

  readForRecovery(): Promise<JournalRecoveryRead> { return this.serialize(() => this.readRecoveryFile()); }

  capture<T>(project: (records: AgentJournalRecord[]) => T): Promise<T> {
    return this.serialize(async () => project(await this.readFile()));
  }

  private async readFile(): Promise<AgentJournalRecord[]> {
    return (await this.readRecoveryFile()).records;
  }

  private async readRecoveryFile(): Promise<JournalRecoveryRead> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return { records: [], recordsBeforeLastGap: null };
      throw error;
    }

    const records: AgentJournalRecord[] = [];
    let firstMalformedLine: number | undefined;
    let recordsBeforeLastGap: number | null = null;
    for (const [index, line] of contents.split("\n").entries()) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // A malformed physical line must not hide later, independently saved
        // records. Keep the original bytes; never print the line's contents.
        firstMalformedLine ??= index + 1;
        recordsBeforeLastGap = records.length;
        continue;
      }
      if (!isJournalRecord(value)) {
        throw new Error(`Invalid Sancho session journal record at ${this.filePath}:${index + 1}.`);
      }
      assertRecordSession(value, this.sessionId);
      records.push(value);
    }
    // Preserve the existing error for wholly unreadable journals. Returning []
    // here would make SessionController initialize an apparently new session.
    if (records.length === 0 && firstMalformedLine !== undefined) {
      throw new Error(
        `Invalid Sancho session journal at ${this.filePath}:${firstMalformedLine}: malformed JSON.`,
      );
    }
    return { records, recordsBeforeLastGap };
  }

  async append(record: AgentJournalRecord): Promise<void> {
    assertRecordSession(record, this.sessionId);
    const saved = structuredClone(record);
    let appendCommitted = false, operationStarted = false;
    return this.serialize(async () => {
      if (this.queue.failure) throw this.queue.failure;
      operationStarted = true;
      let handle: FileHandle | undefined;
      let originalSize: number | undefined;
      let writeAttempted = false;
      let committed = false;
      let failure: JournalWriteError | undefined;
      try {
        if (localTitleRecord([saved])) {
          // The controller may have opened before another Host saved its first
          // input. Decide inside the existing append lock, never from that cache.
          try { if ((await this.readFile()).some(item => isUserInputEvent(item.type))) delete saved.details.sessionTitle; }
          // Keep the candidate if history is unreadable: a first attachment's
          // null marker must survive. Readers only use the actual first input,
          // so a later candidate can never rename an earlier input or manual title.
          catch { /* Preserve the original append and its input metadata. */ }
        }
        const line = `${JSON.stringify(redactJournalRecord(saved))}\n`;
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700);
        handle = await open(this.filePath, "a+", 0o600);
        // All permission/metadata checks precede the append.
        await handle.chmod(0o600);
        originalSize = (await handle.stat()).size;
        let separator = "";
        if (originalSize > 0) {
          const lastByte = Buffer.alloc(1);
          const { bytesRead } = await handle.read(lastByte, 0, 1, originalSize - 1);
          if (bytesRead === 1 && lastByte[0] !== 0x0a) separator = "\n";
        }
        writeAttempted = true;
        // Keep any incomplete tail intact, but never join the new record to it.
        // Separator and record share A02's original-size rollback boundary.
        await handle.writeFile(separator + line, "utf8");
        await handle.sync();
        committed = true;
        appendCommitted = true;
      } catch (error) {
        let state: "not_committed" | "unknown" = "not_committed";
        if (writeAttempted && handle && originalSize !== undefined) {
          try { await handle.truncate(originalSize); await handle.sync(); }
          catch { state = "unknown"; }
        }
        failure = new JournalWriteError(saved, error, state);
      } finally {
        if (handle) {
          try { await handle.close(); }
          catch (error) { failure ??= new JournalWriteError(saved, error, committed ? "committed" : "unknown"); }
        }
      }
      if (failure) {
        this.queue.failure = failure;
        // Notifications are best effort; a UI callback cannot replace or hide
        // the storage error that the caller must receive.
        try { this.onWriteFailure?.(failure); } catch { /* preserve storage error */ }
        throw failure;
      }
    }).catch(error => {
      if (error instanceof JournalWriteError) throw error;
      const failure = new JournalWriteError(saved, error, appendCommitted ? "committed" : operationStarted ? "unknown" : "not_committed");
      this.queue.failure = failure;
      try { this.onWriteFailure?.(failure); } catch { /* preserve storage failure */ }
      throw failure;
    });
  }

  async clear(): Promise<void> {
    return this.serialize(async () => {
      if (this.queue.failure) throw this.queue.failure;
      try { await unlink(this.filePath); }
      catch (error) { if (!isNodeError(error, "ENOENT")) throw error; }
    });
  }

  async replace(record: AgentJournalRecord): Promise<void> {
    assertRecordSession(record, this.sessionId);
    const saved = structuredClone(record);
    return this.serialize(async () => {
      if (this.queue.failure) throw this.queue.failure;
      await atomicWrite(this.directory, this.filePath, `${JSON.stringify(redactJournalRecord(saved))}\n`);
    }).catch(error => {
      if (error instanceof JournalWriteError) throw error;
      const failure = new JournalWriteError(saved, error, "unknown");
      this.queue.failure = failure;
      try { this.onWriteFailure?.(failure); } catch { /* preserve storage failure */ }
      throw failure;
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.tail.then(() => withFileLock(this.filePath, async () => { await safePath(this.directory, this.filePath); return operation(); }));
    this.queue.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

function assertSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
    throw new Error("Session id must use 1-128 letters, numbers, underscores, or hyphens.");
  }
}

function assertRecordSession(record: AgentJournalRecord, sessionId: string): void {
  if (record.sessionId !== sessionId) {
    throw new Error(`Session journal record does not belong to ${sessionId}.`);
  }
}

function isJournalRecord(value: unknown): value is AgentJournalRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<AgentJournalRecord>;
  return (
    record.version === 1 &&
    typeof record.id === "string" &&
    typeof record.sessionId === "string" &&
    typeof record.timestamp === "string" &&
    typeof record.type === "string" &&
    Boolean(record.details) &&
    typeof record.details === "object"
  );
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
