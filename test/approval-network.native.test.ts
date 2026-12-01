import { createServer } from "node:http";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { CredentialService } from "../src/credentials/service.js";
import { CredentialStore } from "../src/credentials/store.js";
import type { ToolExecutionContext } from "../src/core/types.js";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.unstubAllEnvs(); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-mode-network-native-"))); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace"), home = join(root, "home"); await mkdir(cwd);
  const policy = new SessionPermissionPolicy("native-mode", cwd), credentials = new CredentialService(new CredentialStore(home, { get: async () => Buffer.alloc(32, 3) })); cleanup.push(() => credentials.close());
  const events: unknown[] = [], tools = new BuiltinTools({ homeDirectory: home, permissions: policy, credentials, networkAudit: async event => { events.push(event); } });
  cleanup.push(() => tools.sandbox.stop());
  const provenance = { sessionId: policy.sessionId, runId: "fixture" };
  tools.trustWorkspace(await tools.normalizeToolCall({ callId: "trust", name: "run_command", arguments: { command: "pwd" } }, { cwd, ...provenance }));
  const approve = vi.fn<ToolExecutionContext["approve"]>(async () => false), review = vi.fn(async () => "allow" as const);
  const executor = new ToolExecutor({ tools, permissionPolicy: policy, context: { cwd, approve }, reviewApproval: review, ...provenance });
  const run = (url: string) => executor.execute([{ callId: crypto.randomUUID(), name: "run_command", arguments: { command: `/usr/bin/curl --fail --max-time 5 -sS '${url}'`, network: "outbound" } }]);
  return { policy, approve, review, events, run };
}
async function upstream() {
  const targets: string[] = [], server = createServer(); const sockets = new Set<import("node:net").Socket>();
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("connect", (request, socket) => {
    targets.push(request.url!); socket.on("error", () => {}); socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    let received = ""; socket.on("data", data => { received += data.toString(); if (received.includes("\r\n\r\n")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nfixture-ok"); });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => { for (const socket of sockets) socket.destroy(); return new Promise<void>(done => server.close(() => done())); });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv("NODE_USE_ENV_PROXY", "1");
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) vi.stubEnv(key, origin);
  for (const key of ["NO_PROXY", "no_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(key, "");
  return { targets };
}

describe.skipIf(process.platform !== "darwin")("approval modes through MXC and the real controlled proxy (loopback upstream only)", () => {
  it("Full Allow connects repeatedly without prompts; Auto still authorizes the destination separately", async () => {
    const proxy = await upstream(), f = await fixture(), url = "http://public.example.invalid/fixture";
    f.policy.setPreset("full-allow");
    for (let index = 0; index < 2; index++) expect((await f.run(url)).results[0]).toMatchObject({ ok: true, output: "fixture-ok" });
    expect(proxy.targets).toEqual(["public.example.invalid:80", "public.example.invalid:80"]); expect(f.approve).not.toHaveBeenCalled(); expect(f.review).not.toHaveBeenCalled();
    f.policy.setPreset("auto");
    expect((await f.run(url)).results[0]?.ok).toBe(false); expect(f.review).toHaveBeenCalledOnce();
    expect(f.approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "network_access" }), expect.anything(), expect.objectContaining({ network: expect.objectContaining({ origin: "http://public.example.invalid:80" }) }));
    expect(proxy.targets).toHaveLength(2); expect(f.policy.network.all).toEqual([]);
  }, 15_000);

  it("an explicit deny still blocks the Full Allow destination without contacting the upstream", async () => {
    const proxy = await upstream(), f = await fixture(); f.policy.setPreset("full-allow");
    f.policy.setRules({ version: 1, rules: [{ id: "blocked", resource: "shell_network", target: "http://blocked.example.invalid:80", action: "deny" }] });
    expect((await f.run("http://blocked.example.invalid/fixture")).results[0]?.ok).toBe(false);
    expect(proxy.targets).toEqual([]); expect(f.approve).not.toHaveBeenCalled();
  }, 10_000);

  it("Full Allow does not allow direct private-address access through the proxy", async () => {
    vi.stubEnv("NODE_USE_ENV_PROXY", "0"); for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"]) vi.stubEnv(key, "");
    const target = createServer((_request, response) => { hits++; response.end("unexpected"); }); let hits = 0;
    await new Promise<void>(done => target.listen(0, "127.0.0.1", done)); cleanup.push(() => { target.closeAllConnections(); return new Promise<void>(done => target.close(() => done())); });
    const f = await fixture(); f.policy.setPreset("full-allow");
    expect((await f.run(`http://127.0.0.1:${(target.address() as { port: number }).port}/fixture`)).results[0]?.ok).toBe(false);
    expect(hits).toBe(0); expect(f.approve).not.toHaveBeenCalled();
  }, 10_000);
});
