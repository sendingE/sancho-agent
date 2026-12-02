import { redactLogText, unfinishedSensitiveValue } from "../security/log-redaction.js";

export const FAILED_PREVIEW_BYTES = 8 * 1024;
const MAX_SESSIONS = 32;

export interface FailedAttemptPreview {
  readonly runId: string;
  readonly attemptId: string;
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * Host-local display cache. Never journal these records or add them to the
 * agent conversation. The oldest entry is dropped when the cap is reached.
 */
export class FailedAttemptPreviews {
  private readonly entries = new Map<string, FailedAttemptPreview>();

  capture(sessionId: string, runId: string, attemptId: string, partial: string): FailedAttemptPreview | undefined {
    // Taking a bounded input prefix also bounds the work of the text redactor.
    const ending = partial.length > FAILED_PREVIEW_BYTES;
    let prefix = partial.slice(0, FAILED_PREVIEW_BYTES);
    if (ending && /[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
    if (!prefix.trim()) return undefined;
    // Truncated JSON or a streamed quote may end inside a credential value.
    // The redactor is not a guarantee that arbitrary secrets are identifiable.
    let safe = "[Preview omitted.]";
    try {
      if (!unfinishedSensitiveValue(prefix)) safe = redactLogText(prefix);
    } catch { /* View sanitization must not alter the retry path. */ }
    const bytes = Buffer.from(safe, "utf8");
    let last = Math.min(bytes.length, FAILED_PREVIEW_BYTES);
    while (last < bytes.length && (bytes[last]! & 0xc0) === 0x80) last--;
    const preview: FailedAttemptPreview = { runId, attemptId, text: bytes.subarray(0, last).toString("utf8"),
      truncated: ending || last < bytes.length };
    this.entries.delete(sessionId);
    this.entries.set(sessionId, preview);
    if (this.entries.size > MAX_SESSIONS) this.entries.delete(this.entries.keys().next().value!);
    return preview;
  }

  get(sessionId: string, runId: string | null | undefined): FailedAttemptPreview | undefined {
    const preview = this.entries.get(sessionId);
    return preview?.runId === runId ? preview : undefined;
  }

  clear(sessionId: string): void { this.entries.delete(sessionId); }
}
