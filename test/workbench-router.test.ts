import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkbenchBackend } from "../src/workbench/backend.js";
import type { OpenSession, SessionSummary } from "../src/workbench/session.js";
import { WorkbenchRouter } from "../src/workbench/router.js";
import { agentEnvironment } from "../src/workbench/executable.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("Workbench backend routing", () => {
  it("keeps native requests intact and combines external session views with the native runtime identity", async () => {
    const home = await mkdtemp(join(tmpdir(), "sancho-router-test-"));
    roots.push(home);
    const nativeSession = {
      id: "workbench-11111111-1111-1111-1111-111111111111", cwd: home, title: "Native", active: false, phase: "idle",
      createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z",
    } satisfies SessionSummary;
    const initialized = { server: { runtimeId: "native-instance" }, sessions: [nativeSession], auth: { loggedIn: false } };
    let nativeIdentity: object | undefined;
    const native: WorkbenchBackend = {
      onNotification: undefined, recoveryIdentity: () => nativeIdentity,
      start: vi.fn(async () => { nativeIdentity = {}; }), stop: vi.fn(async () => { nativeIdentity = undefined; }),
      request: vi.fn(async method => {
        if (method === "initialize") return initialized;
        if (method === "session/list") return { sessions: [nativeSession] };
        return { native: method };
      }),
    };
    const connect = vi.fn(async () => ({
      remoteSessionId: "codex-thread", capabilities: {}, send: async () => "completed" as const,
      cancel: async () => {}, close: async () => {},
    }));
    const router = new WorkbenchRouter(native, home, { codex: { connect } });
    const receive = vi.fn();
    router.onNotification = receive;
    try {
      expect(router.recoveryIdentity()).toBeUndefined();
      await router.start(home);
      expect(native.start).toHaveBeenCalledWith(home);
      expect(router.recoveryIdentity()).toBeDefined();
      expect(router.recoveryIdentity()).toBe(nativeIdentity);
      expect(await router.request("initialize")).toEqual(initialized);
      expect(await router.request("workbench/agents")).toEqual([{ id: "codex", label: "Codex", command: "codex" }]);

      const opened = await router.request("workbench/session/create", { agent: "codex", cwd: home, executable: process.execPath }) as OpenSession;
      expect(opened.session.backend).toBe("codex");
      expect(opened.sync?.runtimeId).toBe("native-instance");
      expect(router.recoveryIdentity()).toBe(nativeIdentity);
      expect(connect).not.toHaveBeenCalled();
      expect(await router.request("session/open", { sessionId: opened.session.id })).toMatchObject({ session: opened.session });
      expect(await router.request("session/list")).toMatchObject({ sessions: [opened.session, nativeSession] });
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ method: "session/updated" }));

      const nativeParams = { sessionId: nativeSession.id, preset: "manual" };
      expect(await router.request("session/permissions/set_preset", nativeParams)).toEqual({ native: "session/permissions/set_preset" });
      expect(native.request).toHaveBeenLastCalledWith("session/permissions/set_preset", nativeParams);
      await expect(router.request("session/permissions/set_preset", { ...nativeParams, sessionId: opened.session.id })).rejects.toThrow("does not expose");
      expect(native.request).toHaveBeenLastCalledWith("session/permissions/set_preset", nativeParams);
      await expect(router.request("session/open", { sessionId: "workbench-22222222-2222-2222-2222-222222222222" }))
        .rejects.toThrow("No saved session");
      expect(native.request).not.toHaveBeenCalledWith("session/open", expect.anything());
      expect((await router.request("initialize") as typeof initialized).auth).toEqual(initialized.auth);
    } finally { await router.stop(); }
    expect(native.stop).toHaveBeenCalledTimes(1);
    expect(router.recoveryIdentity()).toBeUndefined();
  });

  it("inherits native profile location without giving a child Workbench or unrelated API credentials", () => {
    vi.stubEnv("SANCHO_HOME", "/fixture/sancho");
    vi.stubEnv("CODEX_HOME", "/fixture/codex");
    vi.stubEnv("OPENAI_API_KEY", "test-only-key");
    vi.stubEnv("PATH", ".:/usr/bin");
    try {
      const env = agentEnvironment("/opt/test/bin/codex");
      expect(env.CODEX_HOME).toBe("/fixture/codex");
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.SANCHO_HOME).toBeUndefined();
      expect(env.PATH?.split(":")).toContain("/opt/test/bin");
      expect(env.PATH?.split(":")).not.toContain(".");
    } finally { vi.unstubAllEnvs(); }
  });
});
