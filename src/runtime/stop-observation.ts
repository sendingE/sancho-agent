export interface StopObservation {
  /** This describes local settlement, never rollback or remote termination. */
  outcome: "settled" | "failed" | "unconfirmed";
  pendingProcessIds: string[];
}

/** Observation deadline only: it neither abandons nor escalates cancellation. */
export const stopObservationTimeoutMs = 5_000;

export async function observeStop(
  settled: Promise<unknown>,
  pendingProcesses: () => string[],
  timeoutMs = stopObservationTimeoutMs,
): Promise<StopObservation> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<"unconfirmed">(resolve => {
      timer = setTimeout(() => resolve("unconfirmed"), timeoutMs);
    });
    const outcome = await Promise.race([
      deadline,
      settled.then(() => "settled" as const, (error: unknown) => error instanceof Error && error.name === "AbortError"
        ? "settled" as const
        : "failed" as const),
    ]);
    const pendingProcessIds = pendingProcesses();
    return { outcome: outcome === "settled" && pendingProcessIds.length ? "unconfirmed" : outcome, pendingProcessIds };
  } finally { if (timer) clearTimeout(timer); }
}
