import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CredentialStore, type CredentialInput } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { ToolOutputStore } from "../src/storage/tool-output.js";
import type { SandboxExecutor, SandboxRequest } from "../src/sandbox/mxc-executor.js";

const roots: string[] = [], services: CredentialService[] = [];
afterEach(async () => { for (const service of services.splice(0)) service.close(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const secret = "enrolled+only/value-48291";
const variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")];
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-output-redaction-"))); roots.push(root);
  const cwd = join(root, "workspace"), other = join(root, "other"), home = join(root, "control"); await mkdir(cwd); await mkdir(other);
  const store = new CredentialStore(home, { get: async () => Buffer.alloc(32, 9) });
  const input: CredentialInput = { id: "enrolled", label: "Synthetic only", workspace: other, env: "SYNTHETIC_ENROLLED_VALUE", header: "Authorization", prefix: "Bearer ", target: "https://example.invalid/", methods: ["GET"], secret };
  await store.save(input);
  const credentials = new CredentialService(store); services.push(credentials);
  return { root, cwd, other, home, store, credentials };
}

it("matches the existing variants across workspaces and retains an invocation matcher after key removal", async () => {
  const f = await fixture(), filter = await f.store.outputRedactor();
  expect(filter(variants.join("\n"))).toBe("[REDACTED]\n[REDACTED]\n[REDACTED]");
  expect(filter("ordinary output 你好")).toBe("ordinary output 你好");
  await f.store.remove("enrolled"); expect(filter(secret)).toBe("[REDACTED]");
});

it("redacts split foreground output before the public tool result and saved file, without exposing raw protocol streams", async () => {
  const f = await fixture(), text = `normal\n${variants.join("\n")}\n${"safe\n".repeat(15000)}`;
  let request: SandboxRequest | undefined;
  const sandbox: SandboxExecutor = { async execute(value) {
    request = value;
    for (let index = 0; index < text.length; index += 7) value.outputCapture!.append(text.slice(index, index + 7));
    const snapshot = await value.outputCapture!.snapshot(true);
    return { ok: true, output: text, stdout: text, stderr: secret, outputRef: snapshot.outputRef };
  }, processes: () => [], stop: async () => {} };
  const tools = new BuiltinTools({ homeDirectory: f.home, credentials: f.credentials, sandbox }), policy = new SessionPermissionPolicy("fixture", f.cwd); policy.setPreset("full-allow");
  const call = { callId: "fixture", name: "run_command", arguments: { command: "cat fixture-values.txt" } };
  tools.trustWorkspace(await tools.normalizeToolCall(call, { cwd: f.cwd, sessionId: "fixture", runId: "run" }));
  const approve = vi.fn(async () => false), batch = await new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "fixture", runId: "run", context: { cwd: f.cwd, approve } }).execute([call]);
  const result = batch.results[0]!;
  expect(result.ok).toBe(true); expect(approve).not.toHaveBeenCalled();
  expect(result).not.toHaveProperty("stdout"); expect(result).not.toHaveProperty("stderr");
  const saved = await readFile(result.outputRef!.path, "utf8"), publicResult = JSON.stringify(result);
  for (const value of variants) { expect(saved).not.toContain(value); expect(publicResult).not.toContain(value); }
  expect(saved).toContain("normal\n[REDACTED]"); expect(request?.environment).not.toBe("minimal");
});

it("redacts Shell execution errors and leaves ordinary results intact", async () => {
  const f = await fixture(); let fail = true;
  const sandbox: SandboxExecutor = { execute: async () => { if (fail) throw new Error(`failure: ${variants.join(" ")}`); return { ok: true, output: "ordinary result 你好" }; }, processes: () => [], stop: async () => {} };
  const tools = new BuiltinTools({ homeDirectory: f.home, credentials: f.credentials, sandbox });
  const policy = new SessionPermissionPolicy("fixture", f.cwd); policy.setPreset("full-allow");
  const call = { callId: "fixture", name: "run_command", arguments: { command: "printf normal" } };
  const normalized = await tools.normalizeToolCall(call, { cwd: f.cwd, sessionId: "fixture", runId: "run" });
  const decision = policy.check(normalized, { sessionId: "fixture", runId: "run", profile: "workspace-write" });
  const run = () => tools.execute(call, { cwd: f.cwd, approve: async () => false }, normalized, decision);
  expect(await run()).toEqual({ ok: false, output: "failure: [REDACTED] [REDACTED] [REDACTED]" });
  fail = false; expect(await run()).toEqual({ ok: true, output: "ordinary result 你好" });
});

it("keeps a failing output matcher from exposing text in process and stream presentations", async () => {
  const f = await fixture(), capture = new ToolOutputStore(f.home, "fixture").capture(() => { throw new Error("synthetic matcher failure"); });
  expect(capture.preview()).not.toContain(secret);
  capture.append(secret); expect((await capture.snapshot(true)).output).not.toContain(secret);
});

it("matches before preview truncation and withholds credentials bisected by the storage cap", async () => {
  const f = await fixture(), filter = await f.store.outputRedactor();
  const capture = new ToolOutputStore(f.home, "fixture").capture(filter);
  capture.append(`start\n${secret.slice(0, 8)}`);
  expect(capture.preview()).toBe("start\n"); expect((await capture.snapshot()).output).toBe("start\n");
  capture.append(`${secret.slice(8)}\n${"ordinary\n".repeat(9000)}`);
  const snapshot = await capture.snapshot(false, true);
  for (const value of variants) { expect(capture.preview()).not.toContain(value); expect(snapshot.output).not.toContain(value); }
  capture.append(`${secret}\n`);
  expect(capture.preview()).toContain("[REDACTED]");
  expect(capture.preview()).not.toContain(secret); expect((await capture.snapshot(true)).output).not.toContain(secret);
  const capped = new ToolOutputStore(f.home, "capped", 16).capture(filter);
  capped.append(`ok\n${secret}`);
  expect(capped.preview()).toBe("ok\n");
  const cappedOutput = await capped.snapshot(true, true);
  expect(await readFile(cappedOutput.outputRef!.path, "utf8")).toBe("ok\n");
});
