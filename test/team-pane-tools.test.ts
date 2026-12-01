import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { JsonObject } from "../src/core/types.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { TeamPaneBridge, teamPaneRequestMethod } from "../src/runtime-host/team-pane-bridge.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

it("keeps team tools behind the desktop callback, user approval and read-only preset", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-team-permission-")));
  try {
    const policy = new SessionPermissionPolicy("parent", root);
    const run = vi.fn(async () => ({ ok: true, output: "team fixture result" }));
    const approve = vi.fn(async () => false);
    const tools = new BuiltinTools({ homeDirectory: join(root, "home"), teamPaneTool: run });
    const executor = new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "parent", runId: "origin-turn",
      context: { cwd: root, approve } });
    const call = (name: string, args: JsonObject) => ({ name, callId: "call", rawArguments: JSON.stringify(args), arguments: args });
    const spawn = call("team_spawn", { title: "Review", task: "Check the README." });
    expect(new BuiltinTools({ homeDirectory: join(root, "home") }).definitions().map(tool => tool.name))
      .not.toContain("team_spawn");
    expect((await executor.execute([spawn])).results[0]).toEqual({ ok: false, output: "Denied by the user." });
    expect(approve).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ requireExplicit: true }));
    expect(run).not.toHaveBeenCalled();
    policy.setPreset("workspace-edits");
    approve.mockResolvedValue(true);
    expect((await executor.execute([spawn])).results[0]?.ok).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith("team_spawn", expect.objectContaining({
      provenance: { sessionId: "parent", runId: "origin-turn", toolCallId: "call" },
      normalizedArgs: { title: "Review", task: "Check the README.", direction: "columns" },
    }), undefined);
    policy.setPreset("read-only");
    expect((await executor.execute([spawn])).results[0]).toMatchObject({ ok: false, output: expect.stringContaining("restricted_profile") });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await executor.execute([call("team_wait", { child_session_id: "owned-child", wait_ms: 0 })])).results[0]?.ok).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    expect((await executor.execute([call("team_spawn", { title: "Try", task: "Check a file.", cwd: "/tmp/elsewhere" })])).results[0])
      .toMatchObject({ ok: false, output: expect.stringContaining("invalid_tool_call") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("settles each private pane request once and never forwards the task", async () => {
  const emit = vi.fn<(method: string, value: unknown) => void>();
  const bridge = new TeamPaneBridge(emit);
  const fixture = { parentSessionId: "parent", childSessionId: "child", cwd: "/tmp/test", direction: "rows" as const,
    task: "Only the child can receive this." };
  const pending = bridge.attach(fixture);
  const [method, value] = emit.mock.calls[0]!;
  const request = value as { requestId: string };
  expect(method).toBe(teamPaneRequestMethod);
  expect(request).not.toHaveProperty("task");
  expect(bridge.accept({ requestId: request.requestId, attached: "true" })).toEqual({ accepted: false });
  expect(bridge.accept({ requestId: request.requestId, attached: true })).toEqual({ accepted: true });
  await pending;
  expect(bridge.accept({ requestId: request.requestId, attached: true })).toEqual({ accepted: false });

  const stop = new AbortController();
  const cancelled = bridge.attach(fixture, stop.signal);
  const stopped = expect(cancelled).rejects.toThrow("cancelled");
  const stoppedId = (emit.mock.calls[1]![1] as { requestId: string }).requestId;
  stop.abort();
  await stopped;
  expect(bridge.accept({ requestId: stoppedId, attached: true })).toEqual({ accepted: false });
});
