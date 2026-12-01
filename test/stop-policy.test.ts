import { describe, expect, it } from "vitest";
import { ActiveRunClock, AgentLimitError, StopPolicy } from "../src/runtime/stop-policy.js";

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

describe("run budgets", () => {
  it("defaults to 60 minutes and 100 model calls, retaining the token guard", () => {
    const policy = new StopPolicy();
    expect(policy.maxElapsedMs).toBe(3_600_000);
    expect(policy.maxTurns).toBe(100);
    expect(policy.maxTotalTokens).toBe(500_000);
    expect(() => policy.assertCanStartTurn(100, 0, usage, undefined, 3_599_999)).not.toThrow();
    expect(() => policy.assertCanStartTurn(101, 0, usage, undefined, 0)).toThrow(AgentLimitError);
    expect(() => policy.assertCanStartTurn(1, 0, usage, undefined, 3_600_000)).toThrow(AgentLimitError);
    expect(() => policy.assertCanStartTurn(1, 0, { ...usage, totalTokens: 500_000 }, undefined, 0)).toThrow(AgentLimitError);
  });

  it("honors explicit tighter budgets and cancellation", () => {
    const policy = new StopPolicy({ maxTurns: 2, maxElapsedMs: 1_000, maxTotalTokens: 10 });
    expect(() => policy.assertCanStartTurn(3, 0, usage, undefined, 0)).toThrow("2 model turns");
    expect(() => policy.assertCanStartTurn(1, 0, usage, undefined, 1_000)).toThrow("1000ms");
    expect(() => policy.assertCanStartTurn(1, 0, { ...usage, totalTokens: 10 }, undefined, 0)).toThrow("10 total tokens");
    expect(() => policy.assertCanStartTurn(1, 0, usage, AbortSignal.abort(new Error("stopped")), 0)).toThrow("stopped");
  });

  it("excludes overlapping waits once, then resumes active time", async () => {
    let now = 0;
    const clock = new ActiveRunClock(() => now);
    now = 100;
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = clock.excludeWait(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
    now = 200;
    const second = clock.excludeWait(() => new Promise<void>((resolve) => { finishSecond = resolve; }));
    now = 1_000_000;
    finishFirst(); await first;
    expect(clock.elapsedMs).toBe(100);
    now += 100;
    finishSecond(); await second;
    now += 250;
    expect(clock.elapsedMs).toBe(350);
  });

  it("resumes its clock even when approval fails", async () => {
    let now = 0;
    const clock = new ActiveRunClock(() => now);
    await expect(clock.excludeWait(async () => { now = 500; throw new Error("cancelled"); })).rejects.toThrow("cancelled");
    now = 700;
    expect(clock.elapsedMs).toBe(200);
  });
});
