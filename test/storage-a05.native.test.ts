import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MxcExecutor, shellQuote } from "../src/sandbox/mxc-executor.js";
import { ToolOutputStore } from "../src/storage/tool-output.js";
const roots: string[] = [], executors: MxcExecutor[] = [];
afterEach(async () => { await Promise.all(executors.splice(0).map(executor => executor.stop())); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-output-native-"))); roots.push(root);
  const cwd = join(root, "project"), home = join(root, "home"); await mkdir(cwd); await mkdir(home);
  const executor = new MxcExecutor(home); executors.push(executor); return { cwd, home, executor };
}
describe.skipIf(process.platform !== "darwin")("A05 real MXC output capture (synthetic, offline)", () => {
  it("captures command output before the tail truncation and redacts before persistence", async () => {
    const f = await fixture(), capture = new ToolOutputStore(f.home, "session").capture();
    const command = `${shellQuote(process.execPath)} -e ${shellQuote('process.stdout.write("FIRST\\npassword=synthetic-secret\\n" + "line\\n".repeat(30000) + "LAST\\n")')}`;
    const result = await f.executor.execute({ cwd: f.cwd, command, timeoutMs: 10000, writable: true, outputCapture: capture });
    expect(result.ok).toBe(true); expect(result.outputRef).toBeDefined(); expect(result.output).toContain("LAST");
    const saved = await readFile(result.outputRef!.path, "utf8"); expect(saved).toContain("FIRST"); expect(saved).not.toContain("synthetic-secret"); expect(saved).toContain("LAST");
  });
  it("keeps the process running after the output cap and supports stable background readback", async () => {
    const f = await fixture(), capture = new ToolOutputStore(f.home, "session", 100).capture();
    const command = `${shellQuote(process.execPath)} -e ${shellQuote('process.stdout.write("line\\n".repeat(1000)); setTimeout(()=>{require("fs").writeFileSync("completed", "yes"); process.stdout.write("DONE\\n")}, 600)')}`;
    const started = await f.executor.execute({ cwd: f.cwd, command, timeoutMs: 10000, writable: true, background: true, outputCapture: capture });
    expect(started.outputRef?.id).toBe(capture.id);
    for (let n = 0; n < 100 && f.executor.processes()[0]?.running; n++) await new Promise(resolve => setTimeout(resolve, 30));
    const ended = await f.executor.readProcess(started.processId!); expect(ended?.running).toBe(false); expect(ended?.outputRef?.truncated).toBe(true);
    expect(await readFile(join(f.cwd, "completed"), "utf8")).toBe("yes");
    expect((await readFile(ended!.outputRef!.path)).length).toBeLessThanOrEqual(100);
  });
});
