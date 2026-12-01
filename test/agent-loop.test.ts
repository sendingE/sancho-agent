import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentLoop } from "../src/core/agent-loop.js";
import type { ModelProvider, ProviderRequest, ProviderTurn } from "../src/core/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("AgentLoop", () => {
  it("describes host tool checks and the root clone restriction without probing before the first model request", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sancho-loop-test-"));
    temporaryDirectories.push(cwd);
    const provider = new ScriptedProvider([finalTurn("done")]);
    const approve = vi.fn(async () => false);
    const loop = new AgentLoop({ provider, cwd, approve });
    await loop.run("Explain this environment.");
    expect(approve).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(1);
    const instructions = provider.requests[0]?.instructions;
    expect(instructions).toContain("This build uses any rg available from the host");
    expect(instructions).toContain("short check in run_command, such as git --version");
    expect(instructions).toContain("command -v does not confirm it can start in the sandbox");
    expect(instructions).toContain("Do not attempt git clone into the workspace root");
    expect(instructions).toContain("Approval to run a command and approval to connect to its destination are separate");
  });

  it.skipIf(process.platform !== "darwin")("excludes approval waiting and gives a continuation a fresh budget without clearing history", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const cwd = await mkdtemp(join(tmpdir(), "sancho-loop-test-"));
    temporaryDirectories.push(cwd);
    const call = { callId: "write-1", name: "write_file", arguments: { path: "note.txt", content: "done" }, rawArguments: '{"path":"note.txt","content":"done"}' };
    const provider = new ScriptedProvider([
      { text: "", outputItems: [{ type: "function_call", call_id: call.callId, name: call.name, arguments: call.rawArguments }], toolCalls: [call] },
      finalTurn("written"), finalTurn("continued"),
    ]);
    const loop = new AgentLoop({ provider, cwd, maxElapsedMs: 1_000, approve: async () => { now += 900_000; return true; } });
    expect((await loop.run("Write the note.")).text).toBe("written");
    now += 10_000;
    expect((await loop.run("Continue from the existing results.")).text).toBe("continued");
    expect(provider.requests[2]?.input).toContainEqual(expect.objectContaining({ type: "function_call_output", call_id: call.callId }));
  });

  it("counts model time and can continue after reaching the active-time limit", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const cwd = await mkdtemp(join(tmpdir(), "sancho-loop-test-"));
    temporaryDirectories.push(cwd);
    const provider = new ScriptedProvider([finalTurn("unfinished"), finalTurn("finished")]);
    const loop = new AgentLoop({ provider, cwd, maxElapsedMs: 1_000, approve: async () => false,
      completionGuard: ({ turn }) => { if (turn.text === "finished") return true; now += 1_001; return false; },
    });
    await expect(loop.run("Work on the task.")).rejects.toThrow("1000ms");
    expect(provider.requests).toHaveLength(1);
    expect((await loop.run("Continue remaining work.")).text).toBe("finished");
    expect(provider.requests[1]?.input).toContainEqual(expect.objectContaining({ role: "assistant" }));
  });

  it.skipIf(process.platform !== "darwin")("executes a function call, feeds the result back, and stops on final text", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sancho-loop-test-"));
    temporaryDirectories.push(cwd);
    await writeFile(join(cwd, "note.txt"), "hello from tool\n", "utf8");
    const provider = new ScriptedProvider([
      {
        outputItems: [
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "read_file",
            arguments: '{"path":"note.txt"}',
          },
        ],
        toolCalls: [
          {
            callId: "call_1",
            itemId: "fc_1",
            name: "read_file",
            arguments: { path: "note.txt" },
            rawArguments: '{"path":"note.txt"}',
          },
        ],
        text: "",
      },
      {
        outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
        toolCalls: [],
        text: "done",
      },
    ]);
    const approve = vi.fn(async () => true);
    const loop = new AgentLoop({ provider, cwd, approve });
    const result = await loop.run("Read the note.");

    expect(approve).toHaveBeenCalledOnce();
    expect(result).toEqual({ text: "done", iterations: 2 });
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.input).toContainEqual(
      expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
    );
    const toolOutput = provider.requests[1]?.input.find((item) => item.type === "function_call_output");
    expect(String(toolOutput?.output)).toContain("hello from tool");
  });

  it("allows a completion guard to continue a turn with feedback", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "sancho-loop-test-"));
    temporaryDirectories.push(cwd);
    const provider = new ScriptedProvider([finalTurn("not verified"), finalTurn("verified")]);
    const loop = new AgentLoop({
      provider,
      cwd,
      approve: async () => false,
      completionGuard: ({ turn }) =>
        turn.text === "verified" ? true : { stop: false, feedback: "Verify the result before finishing." },
    });

    const result = await loop.run("Complete and verify the task.");

    expect(result).toEqual({ text: "verified", iterations: 2 });
    expect(provider.requests[1]?.input).toContainEqual(
      expect.objectContaining({ role: "developer", content: expect.any(Array) }),
    );
  });
});

function finalTurn(text: string): ProviderTurn {
  return {
    outputItems: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
    toolCalls: [],
    text,
  };
}

class ScriptedProvider implements ModelProvider {
  readonly model = "test-model";
  readonly requests: ProviderRequest[] = [];

  constructor(private readonly turns: ProviderTurn[]) {}

  async respond(request: ProviderRequest): Promise<ProviderTurn> {
    this.requests.push(structuredClone(request));
    const turn = this.turns.shift();
    if (!turn) throw new Error("No scripted turn remains.");
    return turn;
  }
}
