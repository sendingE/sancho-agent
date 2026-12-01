/** Process-local delivery identity. This is not a durable journal or replay cursor. */
export interface SessionSyncPoint {
  runtimeId: string;
  sequence: number;
  /** Orders two snapshots captured without an intervening notification. */
  snapshot: number;
}

export function syncPoint(value: unknown): SessionSyncPoint | undefined {
  if (!value || typeof value !== "object") return;
  const point = value as Partial<SessionSyncPoint>;
  if (typeof point.runtimeId !== "string" || !point.runtimeId || !Number.isSafeInteger(point.sequence)
    || point.sequence! < 0 || !Number.isSafeInteger(point.snapshot) || point.snapshot! < 0) return;
  return point as SessionSyncPoint;
}
