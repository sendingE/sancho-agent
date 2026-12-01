import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import type { ToolCall } from "../src/core/types.js";

const roots: string[] = [], toolsToStop: BuiltinTools[] = [], services: CredentialService[] = [];
afterEach(async () => { for (const tools of toolsToStop.splice(0)) await tools.sandbox.stop(); for (const service of services.splice(0)) service.close(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const secret = "enrolled+native/value-72491", variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")];
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-output-native-"))); roots.push(root);
  const cwd = join(root, "workspace"), home = join(root, "control"); await mkdir(cwd);
  const store = new CredentialStore(home, { get: async () => Buffer.alloc(32, 8) });
  await store.save({ id: "fixture", label: "Synthetic only", workspace: cwd, env: "ISSUE9_FIXTURE_ENROLLED", header: "Authorization", prefix: "Bearer ", target: "https://example.invalid/", methods: ["GET"], secret });
  const credentials = new CredentialService(store); services.push(credentials);
  const tools = new BuiltinTools({ homeDirectory: home, credentials }); toolsToStop.push(tools);
  const policy = new SessionPermissionPolicy("fixture", cwd); policy.setPreset("full-allow");
  tools.trustWorkspace(await tools.normalizeToolCall({ callId: "trust", name: "run_command", arguments: { command: "pwd" } }, { cwd, sessionId: "fixture", runId: "run" }));
  const run = async (name: string, args: ToolCall["arguments"]) => (await new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "fixture", runId: "run", context: { cwd, approve: async () => false } }).execute([{ callId: crypto.randomUUID(), name, arguments: args }])).results[0]!;
  return { root, cwd, home, store, tools, run };
}
const exists = (path: string) => access(path).then(() => true, () => false);

describe.skipIf(process.platform !== "darwin")("ordinary Shell output through real MXC", () => {
  it("redacts foreground variants and saved output, preserves inherited ordinary values and file-worker decoding", async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, "fixture-values.txt"), `normal\n${variants.join("\n")}\n${"safe\n".repeat(15000)}END\n`);
    const oldManaged = process.env.ISSUE9_FIXTURE_ENROLLED, oldOrdinary = process.env.ISSUE9_FIXTURE_ORDINARY;
    process.env.ISSUE9_FIXTURE_ENROLLED = secret; process.env.ISSUE9_FIXTURE_ORDINARY = "ordinary-inherited-value";
    try {
      const result = await f.run("run_command", { command: "cat fixture-values.txt; cat fixture-values.txt >&2; printf '%s\\n' \"$ISSUE9_FIXTURE_ORDINARY\" \"$ISSUE9_FIXTURE_ENROLLED\"" });
      expect(result.ok).toBe(true); expect(result).not.toHaveProperty("stdout"); expect(result).not.toHaveProperty("stderr");
      expect(result.output).toContain("ordinary-inherited-value"); expect(result.output).toContain("sancho_unapproved_");
      const saved = await readFile(result.outputRef!.path, "utf8");
      for (const value of variants) { expect(JSON.stringify(result)).not.toContain(value); expect(saved).not.toContain(value); }
      expect(saved).toContain("normal\n[REDACTED]\n[REDACTED]\n[REDACTED]");
      const stored = await f.run("read_tool_output", { output_id: result.outputRef!.id, start_line: 1, max_lines: 5 });
      expect(stored.output).toContain("[REDACTED]"); expect(stored.output).not.toContain(secret);
      await writeFile(join(f.cwd, "plain.txt"), "ordinary JSON \"你好\"\n");
      const file = await f.run("read_file", { path: "plain.txt" });
      expect(file.ok).toBe(true); expect(file.output).toContain('ordinary JSON "你好"');
    } finally {
      if (oldManaged === undefined) delete process.env.ISSUE9_FIXTURE_ENROLLED; else process.env.ISSUE9_FIXTURE_ENROLLED = oldManaged;
      if (oldOrdinary === undefined) delete process.env.ISSUE9_FIXTURE_ORDINARY; else process.env.ISSUE9_FIXTURE_ORDINARY = oldOrdinary;
    }
  });

  it("withholds split live output and keeps subsequent process views and saved snapshots redacted after vault removal", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "fixture-value.txt"), secret);
    const command = ["printf 'READY-NORMAL\\n'", "head -c 10 fixture-value.txt", "printf ready > ready", "while [ ! -f continue ]; do sleep 0.03; done", "tail -c +11 fixture-value.txt", "printf '\\nDONE-NORMAL\\n'", "while [ ! -f release ]; do sleep 0.03; done"].join("; ");
    const started = await f.run("run_command", { command, background: true }); expect(started.ok).toBe(true);
    const id = started.processId!;
    await expect.poll(() => exists(join(f.cwd, "ready"))).toBe(true);
    await expect.poll(() => f.tools.sandbox.processes()[0]?.output).toContain("READY-NORMAL");
    for (let attempt = 0; attempt < 3; attempt++) {
      const listed = f.tools.sandbox.processes(), read = await f.run("read_process", { process_id: id });
      expect(JSON.stringify(listed)).not.toContain(secret.slice(0, 10)); expect(read.output).not.toContain(secret.slice(0, 10));
    }
    await f.store.remove("fixture"); await writeFile(join(f.cwd, "continue"), "");
    await expect.poll(() => f.tools.sandbox.processes()[0]?.output).toContain("DONE-NORMAL");
    const read = await f.run("read_process", { process_id: id }), process = JSON.parse(read.output);
    expect(process.output).toContain("[REDACTED]"); expect(JSON.stringify(f.tools.sandbox.processes())).not.toContain(secret);
    expect(read.output).not.toContain(secret); expect(await readFile(process.outputRef.path, "utf8")).not.toContain(secret);
  });
});
