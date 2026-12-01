import { syncPoint, type SessionSyncPoint } from "../runtime-host/session-sync.js";

export const SYNC_BUFFER_EVENTS = 512;
export const SYNC_BUFFER_BYTES = 4 * 1024 * 1024;
export type SyncStatus = "syncing" | "synced" | "failed" | "disconnected";
export interface SessionNotification { method: string; params?: unknown }
export interface SessionSnapshot { session: { id: string }; sync?: SessionSyncPoint }
export interface SyncDiagnostic {
  code: "start" | "ready" | "old" | "foreign_runtime" | "gap" | "overflow" | "reread" | "failed" | "disconnected";
  sequence?: number;
  buffered?: number;
}

export function notificationSession(message: SessionNotification): string | undefined {
  const p = message.params as { sessionId?: unknown; session?: { id?: unknown } } | undefined;
  return typeof p?.sessionId === "string" ? p.sessionId : typeof p?.session?.id === "string" ? p.session.id : undefined;
}

/** One view, one cursor. Only in-flight attachment traffic is buffered, never historical replay. */
export class SessionSynchronizer<T extends SessionSnapshot> {
  private generation = 0;
  private sessionId: string | undefined;
  private point: SessionSyncPoint | undefined;
  private buffer: SessionNotification[] = [];
  private bytes = 0;
  private overflow = false;
  private read: (() => Promise<T>) | undefined;
  private status: SyncStatus = "syncing";

  constructor(private readonly options: {
    runtimeId: () => string | undefined;
    snapshot: (snapshot: T) => void;
    event: (message: SessionNotification) => void;
    status: (status: SyncStatus) => void;
    diagnostic?: (event: SyncDiagnostic) => void;
  }) {}

  get ready(): boolean { return this.status === "synced"; }
  get attached(): boolean { return this.sessionId !== undefined; }

  async connect(sessionId: string, read: () => Promise<T>, rereadOnly = false): Promise<boolean> {
    const generation = ++this.generation;
    if (sessionId !== this.sessionId) this.point = undefined;
    this.sessionId = sessionId; this.read = read;
    this.clearBuffer(); this.setStatus("syncing"); this.log("start");
    for (let retry = rereadOnly ? 1 : 0; retry <= 1; retry++) {
      if (retry) { this.clearBuffer(); this.log("reread"); }
      let snapshot: T;
      try { snapshot = await read(); }
      catch { if (generation === this.generation) this.fail(); return false; }
      if (generation !== this.generation) return false;
      const point = syncPoint(snapshot.sync);
      let gap = this.overflow || snapshot.session.id !== sessionId || !point || point.runtimeId !== this.options.runtimeId();
      if (!gap && point && this.point && (point.sequence < this.point.sequence
        || (point.sequence === this.point.sequence && point.snapshot < this.point.snapshot))) gap = true;
      if (!gap && point) {
        this.point = point;
        try {
          this.options.snapshot(snapshot);
          const buffered = this.buffer; this.clearBuffer();
          for (const message of buffered) if (!this.apply(message)) { gap = true; break; }
        } catch { this.fail(); return false; }
      }
      if (!gap) { this.setStatus("synced"); this.log("ready"); return true; }
      this.log("gap");
    }
    this.fail(); return false;
  }

  accept(message: SessionNotification): void {
    if (notificationSession(message) !== this.sessionId || this.status === "disconnected" || this.status === "failed") return;
    const point = syncPoint((message.params as { sync?: unknown } | undefined)?.sync);
    if (point && point.runtimeId !== this.options.runtimeId()) { this.log("foreign_runtime"); return; }
    // session/opened is a response mirror for other clients, not a live change.
    if (message.method === "session/opened") return;
    if (this.status === "syncing") {
      if (this.overflow) return;
      const bytes = new TextEncoder().encode(JSON.stringify(message)).byteLength;
      if (this.buffer.length >= SYNC_BUFFER_EVENTS || this.bytes + bytes > SYNC_BUFFER_BYTES) {
        this.log("overflow"); this.clearBuffer(); this.overflow = true; return;
      }
      this.buffer.push(message); this.bytes += bytes; return;
    }
    try {
      if (!this.apply(message) && this.read && this.sessionId) void this.connect(this.sessionId, this.read, true);
    } catch { this.fail(); }
  }

  disconnect(): void {
    this.generation++; this.clearBuffer(); this.setStatus("disconnected"); this.log("disconnected");
  }

  dispose(): void { this.generation++; this.clearBuffer(); this.read = undefined; this.sessionId = undefined; }

  private apply(message: SessionNotification): boolean {
    const point = syncPoint((message.params as { sync?: unknown } | undefined)?.sync);
    if (!point || !this.point) return false;
    if (point.runtimeId !== this.options.runtimeId()) { this.log("foreign_runtime"); return true; }
    const full = message.method === "session/updated";
    if (point.sequence < this.point.sequence || (point.sequence === this.point.sequence
      && (!full || point.snapshot <= this.point.snapshot))) { this.log("old"); return true; }
    if (!full && point.sequence !== this.point.sequence + 1) return false;
    this.point = point;
    if (full) this.options.snapshot(message.params as T);
    else this.options.event(message);
    return true;
  }

  private clearBuffer(): void { this.buffer = []; this.bytes = 0; this.overflow = false; }
  private setStatus(status: SyncStatus): void { this.status = status; this.options.status(status); }
  private fail(): void { this.log("failed"); this.clearBuffer(); this.setStatus("failed"); }
  private log(code: SyncDiagnostic["code"]): void {
    this.options.diagnostic?.({ code, ...(this.point ? { sequence: this.point.sequence } : {}), buffered: this.buffer.length });
  }
}
