import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCall } from "../src/core/types.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("BuiltinTools", () => {
  it.skipIf(process.platform !== "darwin")("requires approval before writing", async () => {
    const cwd = await temporaryDirectory();
    const tools = new BuiltinTools();
    const call = toolCall("write_file", { path: "result.txt", content: "created" });

    const denied = await execute(tools, call, cwd, false);
    const accepted = await execute(tools, call, cwd, true);

    expect(denied).toEqual({ ok: false, output: "Denied by the user." });
    expect(accepted.ok).toBe(true);
    expect(await readFile(join(cwd, "result.txt"), "utf8")).toBe("created");
  });

  it("blocks paths outside the workspace", async () => {
    const cwd = await temporaryDirectory();
    const tools = new BuiltinTools();
    const result = await execute(tools, toolCall("read_file", { path: "../outside.txt" }), cwd, true);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("outside the current workspace");
  });

  it("does not follow a writable symlink outside the workspace", async () => {
    const cwd = await temporaryDirectory();
    const outside = await temporaryDirectory();
    const outsideFile = join(outside, "outside.txt");
    await writeFile(outsideFile, "untouched", "utf8");
    await symlink(outsideFile, join(cwd, "linked.txt"));
    const tools = new BuiltinTools();

    const result = await execute(
      tools,
      toolCall("write_file", { path: "linked.txt", content: "changed" }),
      cwd,
      true,
    );

    expect(result.ok).toBe(false);
    expect(result.output).toContain("outside the current workspace");
    expect(await readFile(outsideFile, "utf8")).toBe("untouched");
  });
});

function toolCall(name: string, arguments_: Record<string, unknown>): ToolCall {
  return { callId: "call-1", name, arguments: arguments_, rawArguments: JSON.stringify(arguments_) };
}

async function execute(tools: BuiltinTools, call: ToolCall, cwd: string, approved: boolean) {
  const batch = await new ToolExecutor({
    tools,
    context: { cwd, approve: async () => approved },
  }).execute([call]);
  return batch.results[0]!;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sancho-tools-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
