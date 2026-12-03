import { describe, expect, it, vi } from "vitest";
import { RendererRecovery } from "../src/desktop/renderer-recovery.js";

function setup() {
  let owner: object | undefined = {};
  let current = true;
  const reload = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const fallback = vi.fn<(state: "retry" | "runtime-gone" | "reload-failed") => Promise<boolean>>().mockResolvedValue(false);
  const recovery = new RendererRecovery({ current: () => current, runtime: () => owner, reload, fallback });
  return { reload, fallback, recovery, get owner() { return owner; }, set owner(value) { owner = value; }, close: () => { current = false; },
    crash: () => recovery.recover("crashed", owner) };
}

describe("automatic workbench renderer recovery", () => {
  it("reloads once; further crashes offer manual recovery", async () => {
    const env = setup();
    await env.crash();
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.fallback).not.toHaveBeenCalled();
    await env.crash();
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.fallback).toHaveBeenCalledWith("retry");
  });

  it("does not reload a different or missing Runtime Host", async () => {
    const env = setup(), original = env.owner;
    env.owner = {};
    await env.recovery.recover("crashed", original);
    env.owner = undefined;
    await env.crash();
    expect(env.reload).not.toHaveBeenCalled();
    expect(env.fallback.mock.calls).toEqual([["runtime-gone"], ["runtime-gone"]]);
  });

  it("does not reload on clean exit or after window destruction", async () => {
    const env = setup();
    await env.recovery.recover("clean-exit", env.owner);
    env.close();
    await env.crash();
    expect(env.reload).not.toHaveBeenCalled();
    expect(env.fallback).not.toHaveBeenCalled();
  });

  it("does not retry a launch or integrity failure unattended", async () => {
    const env = setup();
    await env.recovery.recover("launch-failed", env.owner);
    await env.recovery.recover("integrity-failure", env.owner);
    expect(env.reload).not.toHaveBeenCalled();
    expect(env.fallback.mock.calls).toEqual([["retry"], ["retry"]]);
  });

  it("does not loop when a renderer crashes during the automatic reload", async () => {
    const env = setup();
    env.reload.mockImplementationOnce(async () => { void env.crash(); });
    await env.crash();
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.fallback.mock.calls).toEqual([["retry"]]);
  });

  it("rechecks ownership after manual confirmation", async () => {
    const env = setup();
    env.reload.mockRejectedValueOnce(new Error("fixture load failed"));
    env.fallback.mockImplementationOnce(async () => { env.owner = {}; return true; });
    await env.crash();
    expect(env.reload).toHaveBeenCalledTimes(1);
    expect(env.fallback.mock.calls).toEqual([["retry"], ["runtime-gone"]]);
  });

  it("only makes an extra attempt after manual confirmation", async () => {
    const env = setup();
    env.reload.mockRejectedValue(new Error("fixture load failed"));
    env.fallback.mockResolvedValueOnce(true);
    await env.crash();
    expect(env.reload).toHaveBeenCalledTimes(2);
    expect(env.fallback.mock.calls).toEqual([["retry"], ["reload-failed"]]);
  });
});
