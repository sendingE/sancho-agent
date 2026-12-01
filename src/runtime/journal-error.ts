import type { AgentJournalRecord } from "./types.js";

export type JournalWriteState = "not_committed" | "committed" | "unknown";
export interface JournalFailureInfo {
  code: "journal_write_failed";
  recordId: string;
  eventType: string;
  writeState: JournalWriteState;
  storageCode: string;
  occurredAt: string;
  message: string;
}

/** No raw record payload or filesystem error text in the user-facing warning. */
export class JournalWriteError extends Error {
  readonly info: JournalFailureInfo;

  constructor(record: AgentJournalRecord, cause: unknown, writeState: JournalWriteState) {
    const code = storageCode(cause);
    const audit = record.type === "tool_audit" ? record.details : undefined;
    const result = audit?.stage === "settled" ? audit.details as Record<string, unknown> | undefined
      : record.type === "tool_execution_completed" ? record.details.result as Record<string, unknown> | undefined : undefined;
    const outcome = result?.outcome;
    const resultNote = outcome === "background_started" ? "The background process was registered as started, but its record was not fully saved. It may still be running."
      : outcome === "succeeded" || result?.ok === true ? "The tool reported success, but its result was not fully saved. Changes already made will not be rolled back automatically."
      : result?.dispatched === true || record.type === "tool_execution_completed" ? "The tool was called, but its result was not fully saved. The operation may already have had some effects."
      : "Further operations were stopped. Earlier operations may already have taken effect.";
    const detail = writeState === "committed" ? "This entry was written, but closing the journal file failed."
      : writeState === "unknown" ? `${resultNote} The outcome of writing or rolling back the journal is uncertain. Keep the original file and stop appending to it.`
      : resultNote;
    const message = `[journal_write_failed] Could not save the session journal (${code}). ${detail} New operations in this session are paused. Check free disk space and directory permissions, then restart the runtime. Verify what happened before repeating any operation.`;
    super(message, { cause });
    this.name = "JournalWriteError";
    this.info = { code: "journal_write_failed", recordId: record.id, eventType: record.type, writeState, storageCode: code, occurredAt: new Date().toISOString(), message };
  }
}

export function asJournalWriteError(error: unknown, record: AgentJournalRecord): JournalWriteError {
  // A custom journal has no transactional guarantee unless it supplies one.
  return error instanceof JournalWriteError ? error : new JournalWriteError(record, error, "unknown");
}

function storageCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "EIO", "EMFILE", "ENFILE", "EBADF"].includes(code) ? code : "Storage error";
}
