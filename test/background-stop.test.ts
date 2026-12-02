import { describe, expect, it, vi } from "vitest";
import { MxcExecutor } from "../src/sandbox/mxc-executor.js";

/** Test-only stand-ins for registered MXC handles; no real PID or sandbox is touched. */
function register(executor: MxcExecutor, id: string, options: { retained?: boolean; running?: boolean; waitOk?: boolean; done?: Promise<boolean>; close?: () => Promise<void> } = {}) {
  const entry = {
    view: { id, command: "fixture", output: "", running: options.running ?? true },
    retained: options.retained ?? true,
    done: options.done ?? Promise.resolve(options.waitOk ?? true),
    completionConfirmed: options.waitOk,
    handle: { kill: vi.fn() },
    ...(options.close ? { networkProxy: { close: options.close } } : {}),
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

  it("continues reporting an unconfirmed retained exit instead of printing an empty-registry result", async () => {
    const executor = new MxcExecutor();
    const unconfirmed = register(executor, "process-1", { running: false, waitOk: false });
    for (let i = 0; i < 2; i++) await expect(executor.stopBackground()).rejects.toThrow("Could not confirm that 1 other processes stopped: process-1.");
    expect(unconfirmed.handle.kill).not.toHaveBeenCalled();
  });

  it("revokes the selected process lease before its exit acknowledgment and leaves other sessions alone", async () => {
    const executor = new MxcExecutor(), other = new MxcExecutor();
    let exited!: (ok: boolean) => void;
    const done = new Promise<boolean>(resolve => { exited = resolve; });
    const revoke = vi.fn(async () => {});
    const selected = register(executor, "process-1", { done, close: revoke });
    const sameIdElsewhere = register(other, "process-1", { close: vi.fn(async () => {}) });
    let stopped = false;
    const pending = executor.stopBackground().then(count => { stopped = true; return count; });
    try {
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
      expect(selected.handle.kill).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
      expect(sameIdElsewhere.handle.kill).not.toHaveBeenCalled();
      expect(sameIdElsewhere.networkProxy?.close).not.toHaveBeenCalled();
    } finally { exited(true); }
    await expect(pending).resolves.toBe(1);
  });

  it("attempts revocation when one handle cannot be stopped, and never clears a later registration", async () => {
    const executor = new MxcExecutor();
    const close = vi.fn(async () => {});
    const failed = register(executor, "failed", { close });
    failed.handle.kill.mockImplementation(() => { throw new Error("fixture failure"); });
    const successful = register(executor, "success");
    const stopping = executor.stop();
    const later = register(executor, "next");
    await expect(stopping).rejects.toThrow("Could not confirm");
    expect(close).toHaveBeenCalledTimes(1);
    expect(successful.handle.kill).toHaveBeenCalledTimes(1);
    expect(later.handle.kill).not.toHaveBeenCalled();
    expect(executor.processes().map(process => process.id)).toEqual(["failed", "next"]);
  });

  it("reports the unconfirmed background handle without abandoning it at the observation bound", async () => {
    const executor = new MxcExecutor();
    let exited!: (ok: boolean) => void;
    const done = new Promise<boolean>(resolve => { exited = resolve; });
    const close = vi.fn(async () => {});
    const slow = register(executor, "process-1", { done, close });
    register(executor, "process-2");
    try {
      await expect(executor.stopBackground(2)).rejects.toThrow("Stopped 1 background processes. Could not confirm that 1 other processes stopped: process-1. Stop is still being tracked.");
      expect(executor.processes().map(process => process.id)).toEqual(["process-1"]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(slow.handle.kill).toHaveBeenCalledTimes(1);
    } finally { exited(true); }
    await vi.waitFor(() => expect(executor.processes()).toEqual([]));
  });

  it("revokes the executor's registered leases without waiting for process settlement", async () => {
    const executor = new MxcExecutor(), other = new MxcExecutor();
    let exited!: (ok: boolean) => void;
    const done = new Promise<boolean>(resolve => { exited = resolve; });
    const close = vi.fn(async () => {}), otherClose = vi.fn(async () => {});
    register(executor, "process-1", { done, close });
    register(other, "process-1", { close: otherClose });
    try {
      await executor.revokeProcessLeases();
      expect(close).toHaveBeenCalledTimes(1);
      expect(executor.processes().map(process => process.id)).toEqual(["process-1"]);
      expect(otherClose).not.toHaveBeenCalled();
    } finally { exited(true); }
    await executor.stop();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
