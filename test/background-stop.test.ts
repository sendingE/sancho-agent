import { describe, expect, it, vi } from "vitest";
import { MxcExecutor } from "../src/sandbox/mxc-executor.js";

/** Test-only stand-ins for registered MXC handles; no real PID or sandbox is touched. */
function register(executor: MxcExecutor, id: string, options: { retained?: boolean; running?: boolean; waitOk?: boolean } = {}) {
  const entry = {
    view: { id, command: "fixture", output: "", running: options.running ?? true },
    retained: options.retained ?? true,
    done: Promise.resolve(options.waitOk ?? true),
    handle: { kill: vi.fn() },
  };
  (Reflect.get(executor, "active") as Map<string, typeof entry>).set(id, entry);
  return entry;
}

describe("S01 background-only stop", () => {
  it("still attempts other retained programs if a kill fails and does not confirm a failed wait", async () => {
    const executor = new MxcExecutor();
    const cannotKill = register(executor, "failed-kill"), cannotWait = register(executor, "failed-wait", { waitOk: false });
    cannotKill.handle.kill.mockImplementation(() => { throw new Error("fixture kill error"); });
    const successful = register(executor, "successful");
    const foreground = register(executor, "foreground", { retained: false });
    const completed = register(executor, "already-ended", { running: false });
    const stopping = executor.stopBackground();
    const later = register(executor, "registered-after-request");
    await expect(stopping).rejects.toThrow("Stopped 1 background processes. Could not confirm that 2 other processes stopped");
    for (const entry of [cannotKill, cannotWait, successful]) expect(entry.handle.kill).toHaveBeenCalledTimes(1);
    for (const entry of [foreground, completed, later]) expect(entry.handle.kill).not.toHaveBeenCalled();
    expect(executor.processes().map(process => process.id)).toEqual(["failed-kill", "failed-wait", "foreground", "already-ended", "registered-after-request"]);
  });
});
