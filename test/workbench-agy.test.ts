import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agyDriver } from "../src/workbench/drivers/agy.js";
import type { ExternalAgentEvent, ExternalAgentSession } from "../src/workbench/external-agent.js";

const fixture = fileURLToPath(new URL("./fixtures/workbench-agy.fixture.cjs", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
const input = { text: "Fixture question", images: [] };

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function smoke(mode: string, remoteSessionId?: string) {
  const cwd = await mkdtemp(join(tmpdir(), "sancho-fake-agy-"));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  // The adapter passes the exact argv ["acp"]. Node runs this file from cwd.
  await copyFile(fixture, join(cwd, "acp"));
  const log = join(cwd, "fixture.jsonl");
  const events: ExternalAgentEvent[] = [];
  const options = {
    executable: process.execPath,
    cwd,
    env: { AGY_FIXTURE_MODE: mode, AGY_FIXTURE_LOG: log },
    signal: new AbortController().signal,
    emit: (event: ExternalAgentEvent) => events.push(event),
    localSessionId: "fixture-workbench-id",
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
  };
  return {
    cwd, events,
    async connect(): Promise<ExternalAgentSession> {
      const session = await agyDriver.connect(options);
      cleanups.push(() => session.close());
      return session;
    },
    async wire(): Promise<unknown[]> {
      const raw = await readFile(log, "utf8");
      return raw.trim().split("\n").map(line => JSON.parse(line) as unknown);
    },
  };
}

describe("Antigravity ACP driver", () => {
  it("negotiates capabilities, streams replies, and forwards explicit permission choices without offering desktop files or terminals", async () => {
    const stub = await smoke("approval");
    const session = await stub.connect();
    const image = { mimeType: "image/png", data: "AA==" };
    const turn = session.send({ ...input, images: [image] });
    const approval = await vi.waitFor(() => {
      const event = stub.events.find(item => item.kind === "approval");
      expect(event).toMatchObject({ title: "Review configuration", detail: expect.stringContaining("/workspace/config.md") });
      return event!;
    });
    expect(session.capabilities).toEqual({ approvals: true, steer: true, image: true });
    await expect(session.respondApproval!(approval.id, "not-offered")).rejects.toThrow("did not offer");
    await session.respondApproval!(approval.id, "allow");
    await expect(turn).resolves.toBe("completed");
    expect(await stub.wire()).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: "initialize", params: expect.objectContaining({ protocolVersion: 1, clientCapabilities: { session: { notices: {} } } }) }),
      expect.objectContaining({ method: "session/new", params: { cwd: stub.cwd, mcpServers: [] } }),
      expect.objectContaining({ method: "session/prompt", params: { sessionId: "antigravity-session", prompt: [{ type: "text", text: input.text }, { type: "image", ...image }] } }),
      expect.objectContaining({ id: "permission-a", result: { outcome: { outcome: "selected", optionId: "allow" } } }),
      expect.objectContaining({ id: "terminal-a", error: expect.objectContaining({ code: -32601 }) }),
      expect.objectContaining({ id: "fs-a", error: expect.objectContaining({ code: -32601 }) }),
    ]));
    expect(stub.events).toContainEqual({ kind: "thought", text: "Private reasoning" });
    expect(stub.events).toContainEqual({ kind: "text", text: "Current answer" });
    expect(stub.events).not.toContainEqual({ kind: "text", text: "Another session" });
    expect(stub.events).toContainEqual({ kind: "approval_resolved", id: approval.id });
    expect(stub.events).toContainEqual(expect.objectContaining({ kind: "tool", id: "tool-a", title: "Review configuration", status: "completed" }));
  });

  it.each(["cancel", "remote-cancel"])("dismisses pending permission when cancellation comes from %s", async mode => {
    const stub = await smoke(mode);
    const session = await stub.connect();
    const turn = session.send(input);
    const approval = await vi.waitFor(() => {
      const event = stub.events.find(item => item.kind === "approval");
      expect(event).toBeDefined();
      return event!;
    });
    if (mode === "cancel") await session.cancel();
    await expect(turn).resolves.toBe("cancelled");
    await expect(session.respondApproval!(approval.id, "allow")).rejects.toThrow("expired");
    expect(await stub.wire()).toContainEqual(expect.objectContaining({ id: "permission-a", result: { outcome: { outcome: "cancelled" } } }));
    if (mode === "cancel") expect(await stub.wire()).toContainEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "antigravity-session" } });
  });

  it.each(["resume", "resume-fallback", "load"])("restores an existing session without duplicating its local transcript via %s", async mode => {
    const stub = await smoke(mode, "persisted-agy-id");
    const session = await stub.connect();
    expect(session.remoteSessionId).toBe("persisted-agy-id");
    expect(stub.events).toEqual([]);
    await expect(session.send(input)).resolves.toBe("completed");
    const methods = (await stub.wire()).map(value => (value as { method: string }).method);
    const restoreMethods = mode === "resume-fallback" ? ["session/resume", "session/load"] : [`session/${mode}`];
    expect(methods).toEqual(["initialize", ...restoreMethods, "session/prompt"]);
    expect(stub.events).not.toContainEqual({ kind: "text", text: "Earlier history" });
  });

  it("does not fork a new session when the saved remote ID no longer resolves", async () => {
    const stub = await smoke("resume-failure", "lost-id");
    await expect(stub.connect()).rejects.toMatchObject({ code: -32002 });
    expect(await stub.wire()).toHaveLength(2);
  });

  it("keeps the active turn attached to a concurrent steering prompt", async () => {
    const stub = await smoke("steer");
    const session = await stub.connect();
    const settled = vi.fn();
    const first = session.send(input).then(settled);
    await vi.waitFor(() => expect(stub.events).toContainEqual({ kind: "text", text: "first prompt open" }));
    await session.steer!({ text: "Follow up", images: [] });
    await vi.waitFor(() => expect(stub.events).toContainEqual({ kind: "text", text: "steering prompt open" }));
    expect(settled).not.toHaveBeenCalled();
    await session.cancel();
    await first;
    expect(settled).toHaveBeenCalledWith("cancelled");
  });

  it("preserves an unsent image draft and leaves authentication with the Antigravity CLI", async () => {
    const stub = await smoke("no-image");
    const session = await stub.connect();
    await expect(session.send({ text: "", images: [{ mimeType: "image/png", data: "AA==" }] })).rejects.toMatchObject({ delivery: "not_started" });
    expect(await stub.wire()).toHaveLength(2);
    const unauthenticated = await smoke("auth");
    await expect(unauthenticated.connect()).rejects.toThrow("agy acp --login");
    expect(await unauthenticated.wire()).toHaveLength(2);
  });
});
