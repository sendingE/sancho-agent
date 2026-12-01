import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolExecutionContext } from "../src/core/types.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { CredentialStore } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import { startEgressProxy } from "../src/network/egress-proxy.js";
import { shellQuote } from "../src/sandbox/mxc-executor.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-network-native-"))); cleanup.push(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), control = join(root, "control"), fakeHome = join(root, "home"); await mkdir(cwd); await mkdir(control); await mkdir(fakeHome);
  const oldEnv = process.env; process.env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: fakeHome, LANG: "en_US.UTF-8", NODE_USE_ENV_PROXY: "0" };
  cleanup.push(async () => { process.env = oldEnv; });
  const policy = new SessionPermissionPolicy("s", cwd), audit: unknown[] = [];
  const store = new CredentialStore(control, { get: async () => Buffer.alloc(32, 25) });
  const tools = new BuiltinTools({ homeDirectory: control, permissions: policy, credentials: new CredentialService(store), networkAudit: async (event) => { audit.push(event); } });
  cleanup.push(async () => { await tools.sandbox.stop(); tools.credentials.close(); });
  const approve = vi.fn<ToolExecutionContext["approve"]>(async () => true);
  const run = async (command: string, extra = {}, signal?: AbortSignal) => (await new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "s", runId: "r", context: { cwd, approve, ...(signal ? { signal } : {}) } }).execute([{ callId: "c", name: "run_command", rawArguments: "", arguments: { command, ...extra } }])).results[0]!;
  return { cwd, control, policy, tools, store, run, audit, approve };
}
async function server() {
  const instance = createServer((_req, res) => res.end("network-fixture-ok"));
  await new Promise<void>((done) => instance.listen(0, "127.0.0.1", done));
  cleanup.push(() => { instance.closeAllConnections(); return new Promise<void>((done) => instance.close(() => done())); });
  const port = (instance.address() as { port: number }).port;
  return { port, origin: `http://127.0.0.1:${port}` };
}

describe.skipIf(process.platform !== "darwin")("full network boundary through MXC", () => {
  it("sends the approved hostname to the configured proxy from the real command sandbox", async () => {
    const f = await fixture();
    const origin = "http://sancho-upstream-test.invalid:8080";
    const connected: string[] = [];
    const sockets = new Set<Duplex>();
    const upstream = createServer();
    upstream.on("connect", (request, socket) => {
      connected.push(request.url ?? "");
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.once("data", () => {
        const body = "upstream-fixture-ok";
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      });
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
    cleanup.push(() => { for (const socket of sockets) socket.destroy(); return new Promise<void>((done) => upstream.close(() => done())); });
    const port = (upstream.address() as { port: number }).port;
    process.env.NODE_USE_ENV_PROXY = "1";
    process.env.HTTP_PROXY = `http://127.0.0.1:${port}`;
    const result = await f.run(`/usr/bin/curl --fail --max-time 5 -sS ${origin}/`, { network: "outbound" });
    expect(result).toMatchObject({ ok: true, output: "upstream-fixture-ok" });
    expect(connected).toEqual(["sancho-upstream-test.invalid:8080"]);
    const confirmations = f.approve.mock.calls.filter(([call]) => call.name === "network_access");
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.[2]).toMatchObject({ network: { origin }, networkViaSystemProxy: true });
  }, 10_000);
  it("allows an explicit local target via proxy but blocks NO_PROXY, raw TCP and UDP bypass", async () => {
    const f = await fixture(), target = await server();
    f.policy.setRules({ version: 1, rules: [{ id: "local", resource: "shell_network", target: target.origin, action: "allow", allowPrivate: true }] });
    expect(await f.run(`/usr/bin/curl --fail --max-time 5 -sS ${target.origin}`, { network: "outbound" })).toMatchObject({ ok: true, output: "network-fixture-ok" });
    expect((await f.run(`/usr/bin/curl --noproxy '*' --max-time 2 -sS ${target.origin}`, { network: "outbound" })).ok).toBe(false);
    for (const script of [
      `require('net').connect(${target.port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(42))`,
      `require('dgram').createSocket('udp4').send('probe',${target.port},'127.0.0.1',e=>process.exit(e?42:0))`,
    ]) expect((await f.run(`${shellQuote(process.execPath)} -e ${shellQuote(script)}`, { network: "outbound", timeout_ms: 2000 })).ok).toBe(false);
    f.policy.setRules({ version: 1, rules: [{ id: "blocked", resource: "shell_network", target: target.origin, action: "deny" }] });
    expect((await f.run(`/usr/bin/curl --fail --max-time 5 -sS ${target.origin}`, { network: "outbound" })).ok).toBe(false);
    expect(f.audit).toContainEqual(expect.objectContaining({ outcome: "deny", origin: target.origin }));
  }, 15_000);
  it("enforces user file denies inside arbitrary shell programs, not only file tools", async () => {
    const f = await fixture(); await mkdir(join(f.cwd, "private")); await writeFile(join(f.cwd, "private/data"), "fixture-secret");
    f.policy.setRules({ version: 1, rules: [{ id: "read", resource: "file_read", target: "private/**", action: "deny" }] });
    expect((await f.run("cat private/data")).ok).toBe(false);
    expect((await f.run("printf changed > private/data")).ok).toBe(false);
    expect((await f.run("mv private/data public-secret.txt")).ok).toBe(false);
    expect((await f.run("ln private/data public-link.txt && cat public-link.txt")).ok).toBe(false);
    expect(await readFile(join(f.cwd, "private/data"), "utf8")).toBe("fixture-secret");
    expect((await f.run("printf allowed > public.txt")).ok).toBe(true);
  });
  it("excludes interactive network approval wait from execution timeout", async () => {
    const f = await fixture(), target = await server();
    const proxy = await startEgressProxy({ authorize: async () => { await new Promise((done) => setTimeout(done, 1500)); return { allowed: true, allowPrivate: true }; }, upstreamEnvironment: { NODE_USE_ENV_PROXY: "0" } }); cleanup.push(() => proxy.close());
    const result = await f.tools.sandbox.execute({ cwd: f.cwd, command: `/usr/bin/curl --fail --max-time 8 -sS ${target.origin}`, writable: true, timeoutMs: 1000, network: "outbound", networkProxy: proxy });
    expect(result.ok, result.output).toBe(true); expect(result.output).toBe("network-fixture-ok");
  }, 10_000);
  it("kills a retained sandbox workload when its network proxy closes", async () => {
    const f = await fixture();
    const proxy = await startEgressProxy({ authorize: async () => ({ allowed: false, allowPrivate: false }), upstreamEnvironment: { NODE_USE_ENV_PROXY: "0" } }); cleanup.push(() => proxy.close());
    await f.tools.sandbox.execute({ cwd: f.cwd, command: "sleep 60", writable: true, timeoutMs: 1000, background: true, network: "outbound", networkProxy: proxy });
    expect(f.tools.sandbox.processes()[0]?.running).toBe(true);
    await proxy.close(); await expect.poll(() => f.tools.sandbox.processes()[0]?.running).toBe(false);
  });
  it("S01 keeps allowed outbound connections available to retained work after its Turn is cancelled and the approval mode changes", async () => {
    const f = await fixture(), allowed = await server(), denied = await server(), ask = await server();
    const rules = { version: 1, rules: [
      { id: "allow-fixture", resource: "shell_network", target: allowed.origin, action: "allow", allowPrivate: true },
      { id: "deny-fixture", resource: "shell_network", target: denied.origin, action: "deny" },
    ] };
    f.policy.setRules(rules);
    const controller = new AbortController();
    const execute = vi.spyOn(f.tools.sandbox, "execute");
    await writeFile(join(f.cwd, "background.sh"), [
      "while [ ! -f go ]; do sleep 0.05; done",
      `/usr/bin/curl --fail --max-time 3 -sS ${allowed.origin} > allowed.txt 2>/dev/null; echo $? > allowed.code`,
      `/usr/bin/curl --fail --max-time 3 -sS ${denied.origin} >/dev/null 2>&1; echo $? > denied.code`,
      `/usr/bin/curl --fail --max-time 3 -sS ${ask.origin} >/dev/null 2>&1; echo $? > ask.code`,
      "while [ ! -f revoked ]; do sleep 0.05; done",
      `/usr/bin/curl --fail --max-time 3 -sS ${allowed.origin} >/dev/null 2>&1; echo $? > revoked.code`,
      "while :; do sleep 0.1; done",
    ].join("\n"));
    const started = await f.run("sh ./background.sh", { network: "outbound", background: true }, controller.signal);
    expect(started.ok, started.output).toBe(true);
    const lease = execute.mock.calls[0]?.[0].networkProxy;
    expect(lease?.signal.aborted).toBe(false);
    const approvalsAtLaunch = f.approve.mock.calls.length;
    controller.abort();
    f.policy.setPreset("auto-edit");
    await writeFile(join(f.cwd, "go"), "");
    const read = (name: string) => readFile(join(f.cwd, name), "utf8").then(text => text.trim()).catch(() => "");
    await expect.poll(() => read("ask.code"), { timeout: 5000 }).toMatch(/^\d+$/);
    expect(await read("allowed.code")).toBe("0");
    expect(await read("allowed.txt")).toBe("network-fixture-ok");
    expect(await read("denied.code")).toMatch(/^[1-9]\d*$/);
    expect(await read("ask.code")).toMatch(/^[1-9]\d*$/);
    expect(f.approve).toHaveBeenCalledTimes(approvalsAtLaunch);
    expect(f.tools.sandbox.processes()).toEqual([expect.objectContaining({ running: true })]);
    f.policy.setRules(rules); // Same rule, new revision: existing proxy authorization is invalidated.
    await writeFile(join(f.cwd, "revoked"), "");
    await expect.poll(() => read("revoked.code"), { timeout: 5000 }).toMatch(/^[1-9]\d*$/);
    expect(await f.tools.sandbox.stopBackground?.()).toBe(1);
    expect(lease?.signal.aborted).toBe(true);
    expect(f.tools.sandbox.processes()).toEqual([]);
  }, 12_000);
  it.skipIf(!process.env.SANCHO_TEST_MITMDUMP || process.env.SANCHO_TEST_PROXY_NETWORK !== "1")("chains synthetic credential MITM through the network policy proxy", async () => {
    const binary = process.env.SANCHO_TEST_MITMDUMP!, f = await fixture();
    delete process.env.NODE_USE_ENV_PROXY;
    f.policy.setRules({ version: 1, rules: [{ id: "httpbin", resource: "shell_network", target: "https://httpbin.org", action: "allow" }] });
    await f.store.setProxyPath(binary);
    const secret = "fake-network-chain-token-72439";
    await f.store.save({ id: "fixture", label: "fixture", workspace: f.cwd, env: "FIXTURE_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://httpbin.org/", methods: ["GET"], secret });
    const result = await f.run('/usr/bin/curl --fail --max-time 20 -sS -H "Authorization: Bearer $FIXTURE_TOKEN" https://httpbin.org/headers', { credentials: ["fixture"], timeout_ms: 30000 });
    expect(result.ok, result.output).toBe(true); expect(result.output).toContain("[REDACTED]"); expect(result.output).not.toContain(secret);
  }, 40_000);
});
