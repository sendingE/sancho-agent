import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { redactLogText, unfinishedSensitiveValue } from "../security/log-redaction.js";
import { assertId, atomicWrite, missing, readRegular, withFileLock } from "./files.js";

export const OUTPUT_PREVIEW_CHARACTERS = 65_536;
export const OUTPUT_FILE_BYTES = 64 * 1024 * 1024;
export interface OutputReference {
  id: string; sessionId: string; path: string; bytes: number; receivedBytes: number;
  truncated: boolean; running: boolean; warning?: string;
}
export interface OutputMetadata extends OutputReference { version: 1; createdAt: string; pid: number }

/** Only sanitized text crosses this persistence boundary. No raw scratch files. */
export class ToolOutputStore {
  constructor(readonly home: string, readonly sessionId: string, readonly maxBytes = OUTPUT_FILE_BYTES) {
    assertId(sessionId);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > OUTPUT_FILE_BYTES) throw new Error("Invalid output file limit.");
  }
  private path(id: string, suffix: string): string { assertId(id); return join(this.home, "tool-results", this.sessionId, id + suffix); }
  capture(filter: (value: string) => string = value => value): OutputCapture { return new OutputCapture(this, filter); }
  async write(id: string, text: string, receivedBytes: number, truncated: boolean, running: boolean): Promise<OutputReference> {
    return withFileLock(join(this.home, "sessions", `${this.sessionId}.jsonl`), async () => {
      let data: Buffer = Buffer.from(text);
      if (data.length > this.maxBytes) { data = utf8Prefix(data, this.maxBytes); truncated = true; }
      const path = this.path(id, ".txt");
      await atomicWrite(this.home, path, data);
      const meta: OutputMetadata = { version: 1, id, sessionId: this.sessionId, path, bytes: data.length, receivedBytes,
        truncated, running, createdAt: new Date().toISOString(), pid: process.pid,
        ...(truncated ? { warning: "The output file reached its save limit. Subsequent output was not saved. The command kept running." } : {}) };
      await atomicWrite(this.home, this.path(id, ".json"), JSON.stringify(meta));
      return meta;
    });
  }
  async read(id: string, startLine = 1, maxLines = 200, query?: string, startColumn = 1): Promise<string> {
    assertId(id);
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(startColumn) || startColumn < 1 || !Number.isInteger(maxLines) || maxLines < 1 || maxLines > 1000 || (query?.length ?? 0) > 1000) throw new Error("Invalid output read range.");
    return withFileLock(join(this.home, "sessions", `${this.sessionId}.jsonl`), async () => {
      const meta = JSON.parse((await readRegular(this.home, this.path(id, ".json"))).toString()) as OutputMetadata;
      if (meta.version !== 1 || meta.id !== id || meta.sessionId !== this.sessionId) throw new Error("Tool output does not belong to this session.");
      const data = (await readRegular(this.home, this.path(id, ".txt"))).toString("utf8");
      const lines = data.split("\n");
      const selected: string[] = []; let characters = 0, nextLine = lines.length + 1, nextColumn = 1;
      for (let n = startLine - 1; n < lines.length && selected.length < maxLines; n++) {
        let column = n === startLine - 1 ? startColumn - 1 : 0;
        if (query) { const match = lines[n]!.indexOf(query, column); if (match < 0) continue; column = Math.max(column, match - 200); }
        const label = `${n + 1}${column ? `:${column + 1}` : ""}: `, available = OUTPUT_PREVIEW_CHARACTERS - characters - label.length - 1;
        if (available <= 0) { nextLine = n + 1; nextColumn = column + 1; break; }
        const part = lines[n]!.slice(column, column + available);
        selected.push(label + part); characters += label.length + part.length + 1;
        if (column + part.length < lines[n]!.length) { nextLine = n + 1; nextColumn = column + part.length + 1; break; }
        nextLine = n + 2; nextColumn = 1;
      }
      return `${selected.join("\n")}\n[output_id=${id}; total_lines=${lines.length}; ${meta.running ? "Running snapshot" : "Completed"}; ${meta.truncated ? "Incomplete file" : "Saved output"}; ${nextLine <= lines.length ? `More output is available. Continue with start_line=${nextLine} start_column=${nextColumn}` : "End of output"}; Supports max_lines and query. Columns count UTF-16 code units.]`;
    }).catch(error => { if (missing(error)) return "[The full output file was removed or is missing. The original conversation was kept. Do not automatically rerun the command.]"; throw error; });
  }
}

/** Bounded raw memory permits the existing whole-text redactor to see split JSON,
 * UTF-8 and credentials. Flush at completion and explicit background reads.
 * This intentionally does not put unredacted chunks on disk (unlike Pi's raw tee).
 */
export class OutputCapture {
  readonly id = randomUUID();
  private chunks: Buffer[] = [];
  private keptBytes = 0;
  private receivedBytes = 0;
  private tail = "";
  private decoder = new StringDecoder("utf8");
  private ended = false;
  private queue: Promise<unknown> = Promise.resolve();
  private last: OutputReference | undefined;
  constructor(private readonly store: ToolOutputStore, private readonly filter: (value: string) => string) {}
  /** Synchronous process views share the full-buffer matcher and incomplete
   * output guards. Never filter a raw rolling tail after slicing a credential.
   */
  preview(): string {
    try { return this.presentation().preview; }
    catch { return "[Could not redact the output. The original was withheld. The command may have run. Verify the outcome.]"; }
  }
  append(chunk: string | Buffer): void {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.receivedBytes += data.length;
    this.tail = (this.tail + this.decoder.write(data)).slice(-OUTPUT_PREVIEW_CHARACTERS);
    if (this.keptBytes < this.store.maxBytes) {
      const part = Buffer.from(data.subarray(0, this.store.maxBytes - this.keptBytes));
      this.chunks.push(part); this.keptBytes += part.length;
    }
  }
  async snapshot(finish = false, force = false): Promise<{ output: string; outputRef?: OutputReference }> {
    const operation = this.queue.then(async () => {
      if (finish && !this.ended) { this.tail = (this.tail + this.decoder.end()).slice(-OUTPUT_PREVIEW_CHARACTERS); this.ended = true; }
      let full: string, preview: string, persisted: string;
      try { ({ full, preview, persisted } = this.presentation()); }
      catch { return { output: "[Could not redact the output. The full original was neither saved nor displayed. The command may have run. Verify the outcome.]" }; }
      if (!force && !this.last && this.receivedBytes <= this.store.maxBytes && full.length <= OUTPUT_PREVIEW_CHARACTERS) return { output: preview };
      try {
        this.last = await this.store.write(this.id, persisted, this.receivedBytes, this.receivedBytes > this.keptBytes, !this.ended);
        return { output: `${preview}\n\n[Output file: ${this.last.truncated ? "Incomplete file. The save limit was reached." : this.ended ? "The complete redacted output was saved." : "Running snapshot. Incomplete output is kept in memory."} output_id=${this.id}\n${this.last.path}\nUse read_tool_output to read or search the saved output in chunks. Do not rerun the command to recover its logs.]`, outputRef: this.last };
      } catch {
        return { output: `${preview}\n\n[Could not save the full output. Only the preview was kept. The command was not rerun.]` };
      }
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private presentation(): { full: string; persisted: string; preview: string } {
    const full = utf8Prefix(Buffer.concat(this.chunks), this.keptBytes).toString("utf8");
    const safe = redactLogText(this.filter(full));
    let persisted = safe;
    // Withhold unfinished last lines/documents before any live presentation,
    // including short snapshots which do not create an output file.
    if (!this.ended) {
      if (/^[\s]*[\[{]/.test(full)) {
        try { JSON.parse(full); } catch { persisted = "[Structured output is incomplete. The full output can be saved after the command finishes.]"; }
      } else {
        const newline = full.lastIndexOf("\n"), prefix = full.slice(0, newline + 1);
        persisted = newline < 0 || !closedQuotes(prefix) ? "[The current output is incomplete. The full output can be saved after the command finishes.]" : redactLogText(this.filter(prefix));
      }
    }
    // A capped prefix can bisect a known value: omit its unfinished last line.
    if (this.receivedBytes > this.keptBytes) {
      if (/^[\s]*[\[{]/.test(full)) {
        try { JSON.parse(full); } catch { persisted = "[Structured output exceeded the save limit. It could not be fully redacted, so the body was not saved.]"; }
      } else {
        const prefix = full.slice(0, Math.max(0, full.lastIndexOf("\n") + 1));
        persisted = closedQuotes(prefix) ? redactLogText(this.filter(prefix)) : "[Output reached the save limit inside quoted content. It could not be fully redacted, so the body was not saved.]";
      }
    }
    return { full, persisted, preview: (this.ended && this.receivedBytes <= this.keptBytes ? safe : persisted).slice(-OUTPUT_PREVIEW_CHARACTERS) };
  }
}

/** Conservative guard for partial snapshots, not a new secret classifier. */
function closedQuotes(text: string): boolean {
  if (unfinishedSensitiveValue(text)) return false;
  let quote = "", escaped = false;
  for (const character of text) {
    if (escaped) { escaped = false; continue; }
    if (character === "\\") { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ""; }
    else if (character === '"' || character === "'" || character === "`") quote = character;
  }
  return !quote && !escaped;
}

function utf8Prefix(data: Buffer, maximum: number): Buffer {
  let end = Math.min(data.length, maximum);
  // Decode with streaming=true to withhold an incomplete final UTF-8 sequence.
  const decoder = new TextDecoder();
  return Buffer.from(decoder.decode(data.subarray(0, end), { stream: true }));
}
