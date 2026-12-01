import { describe, expect, it } from "vitest";
import { activityLabel } from "../src/desktop/renderer/activity.js";
import { safeWebUrl } from "../src/desktop/web-link.js";

describe("desktop activity and content boundaries", () => {
  it("shows observed activity and honest silence rather than invented progress", () => {
    const activity = { phase: "waiting_model" as const, startedAt: 1000, updatedAt: 1000 };
    expect(activityLabel(activity, false, false, 6000)).toEqual({ label: "Waiting for the model", detail: "5s" });
    expect(activityLabel(activity, false, false, 66000).detail).toContain("No new output for 65s");
    expect(activityLabel(activity, true, false, 66000)).toEqual({ label: "Waiting for your approval", detail: "1m 5s" });
    expect(activityLabel({ ...activity, phase: "executing_tool", tool: "run_command" }, false, false, 2000).label).toBe("Running run_command");
    expect(activityLabel({ ...activity, phase: "responding" }, false, false).label).toBe("Responding");
    expect(activityLabel(undefined, false, true).label).toBe("Sending");
    expect(activityLabel({ ...activity, phase: "retrying", attempt: 2 }, false, false).label).toContain("attempt 2");
  });
  it("allows only explicit HTTP(S) destinations without embedded credentials or control characters", () => {
    expect(safeWebUrl("https://example.com/docs?a=1&b=2")).toBe("https://example.com/docs?a=1&b=2");
    expect(safeWebUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,test", "https://name:secret@example.com", "//example.com", "https://exam\nple.com", "/tmp/file", "x-apple.systempreferences:test"]) {
      expect(safeWebUrl(url)).toBeUndefined();
    }
  });
});
