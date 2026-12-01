import { describe, expect, it } from "vitest";
import { activityLabel, isSessionBusy, queuesComposerInput } from "../src/desktop/renderer/activity.js";
import type { TimedAgentActivity } from "../src/core/types.js";

const activity = (phase: TimedAgentActivity["phase"]): TimedAgentActivity => ({ phase, startedAt: 1000, updatedAt: 1000 });

describe("C04 desktop execution presentation", () => {
  it("locks configuration for a business turn, manual compaction, or unsettled stop", () => {
    expect(isSessionBusy({ activeRunId: "run" })).toBe(true);
    expect(isSessionBusy({ activeRunId: null, activeCompactionId: "manual" })).toBe(true);
    expect(isSessionBusy({ activeRunId: null }, activity("stopping"))).toBe(true);
    expect(isSessionBusy({ activeRunId: null, activeCompactionId: null })).toBe(false);
  });

  it("queues manual-maintenance and stopping input but keeps automatic-compaction input as steer", () => {
    expect(queuesComposerInput({ activeCompactionId: "manual" }, activity("compacting"))).toBe(true);
    expect(queuesComposerInput({ activeCompactionId: null }, activity("compacting"))).toBe(false);
    expect(queuesComposerInput({ queuePaused: true })).toBe(true);
    expect(queuesComposerInput({}, activity("stopping"))).toBe(true);
    expect(queuesComposerInput({}, activity("waiting_model"))).toBe(false);
  });

  it("shows stop as pending, not completed or waiting for approval", () => {
    const state = activityLabel(activity("stopping"), true, false, 66000);
    expect(state.label).toBe("Stopping after the current operation finishes");
    expect(state.detail).toContain("Stop requested");
    expect(state.detail).toContain("Saved changes will not be rolled back");
    expect(state.detail).not.toContain("keep waiting or stop");
  });

  it("updates retry countdown without claiming the next request has begun", () => {
    const retry = { ...activity("retrying"), purpose: "summary" as const, attempt: 2, delayMs: 5000 };
    expect(activityLabel(retry, false, false, 3000).label).toContain("in at least 3s");
    expect(activityLabel(retry, false, false, 7000).label).toBe("Waiting to retry summary (attempt 2)");
    expect(activityLabel(activity("waiting_model"), false, false, 7000).label).toBe("Waiting for the model");
  });
});
