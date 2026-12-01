import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startCredentialProxy, type ProxyLease } from "../src/credentials/proxy.js";
import { MxcExecutor, shellQuote } from "../src/sandbox/mxc-executor.js";
import type { CredentialRecord } from "../src/credentials/store.js";

const roots: string[] = [], proxies: ProxyLease[] = [], executors: MxcExecutor[] = [];
afterEach(async () => { for (const executor of executors.splice(0)) await executor.stop(); for (const proxy of proxies.splice(0)) await proxy.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const binary = process.env.SANCHO_TEST_MITMDUMP;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sancho-credential-native-")); roots.push(root);
  const home = join(root, "control"), cwd = join(root, "workspace"); await mkdir(home); await mkdir(cwd);
  const record: CredentialRecord = { id: "fixture", label: "fixture", workspace: cwd, env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://httpbin.org/", methods: ["GET"], revision: "test", secret: "sancho-test-only-not-a-real-token-942958" };
  const proxy = await startCredentialProxy(binary!, join(home, "credentials"), [record]); proxies.push(proxy);
  const executor = new MxcExecutor(home); executors.push(executor);
  const execute = (command: string) => executor.execute({ cwd, command, writable: true, timeoutMs: 20_000, credentialProxy: proxy });
  return { home, cwd, record, proxy, executor, execute };
}
describe.skipIf(process.platform !== "darwin" || !binary)("real mitmproxy + MXC boundary (opt-in)", () => {
  it("starts a private proxy, exposes only placeholders and public CA, then cleans up", async () => {
    const f = await fixture();
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = f.record.secret;
    const result = await f.execute('printf "%s" "$GH_TOKEN"').finally(() => {
      if (previous === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previous;
    });
    expect(result.ok).toBe(true); expect(result.output).toMatch(/^sancho_[a-f0-9]{64}$/); expect(result.output).not.toContain(f.record.secret);
    expect((await f.execute('cat "$SSL_CERT_FILE"')).output).toContain("BEGIN CERTIFICATE");
    expect((await f.execute('printf bad > "$SSL_CERT_FILE"')).ok).toBe(false);
    expect((await f.execute(`ls ${shellQuote(join(f.home, "credentials"))}`)).ok).toBe(false);
    await f.proxy.close();
    expect(f.proxy.signal.aborted).toBe(true);
    await expect(f.execute("echo forbidden")).rejects.toThrow();
  }, 30_000);
  it("blocks direct TCP and Unix sockets, but reaches the proxy and rejects unauthorized destinations", async () => {
    const f = await fixture(); let reached = false;
    const server = createServer((socket) => { reached = true; socket.end(); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const port = (server.address() as { port: number }).port;
      const script = `const s=require('net').connect(${port},'127.0.0.1');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(2))`;
      expect((await f.execute(`${shellQuote(process.execPath)} -e ${shellQuote(script)}`)).ok).toBe(false);
      expect(reached).toBe(false);
      const denied = await f.execute('/usr/bin/curl --max-time 5 -sS https://example.com/');
      expect(denied.ok).toBe(false); expect(denied.output).toContain("403");
      const unauthenticated = await f.execute(`/usr/bin/curl --max-time 5 -sS -x http://127.0.0.1:${f.proxy.port} https://httpbin.org/`);
      expect(unauthenticated.ok).toBe(false); expect(unauthenticated.output).toContain("407");
    } finally { await new Promise<void>((done) => server.close(() => done())); }
    const socketPath = join(f.cwd, "local.sock");
    const unix = createServer((socket) => { reached = true; socket.end(); });
    await new Promise<void>((done) => unix.listen(socketPath, done));
    try {
      const script = `const s=require('net').connect(${JSON.stringify(socketPath)});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(2))`;
      expect((await f.execute(`${shellQuote(process.execPath)} -e ${shellQuote(script)}`)).ok).toBe(false);
      expect(reached).toBe(false);
    } finally { await new Promise<void>((done) => unix.close(() => done())); }
  }, 30_000);
  it("cancels the workload when its proxy dies", async () => {
    const f = await fixture();
    const task = f.execute("sleep 30"); const assertion = expect(task).rejects.toThrow();
    setTimeout(() => void f.proxy.close(), 200);
    await assertion;
  }, 30_000);
  it.skipIf(process.env.SANCHO_TEST_PROXY_NETWORK !== "1")("injects a disposable fake token over real HTTPS, strips the server echo", async () => {
    const f = await fixture();
    const result = await f.execute('/usr/bin/curl --max-time 15 --fail-with-body -sS -H "Authorization: Bearer $GH_TOKEN" https://httpbin.org/headers');
    expect(result.ok, result.output).toBe(true);
    expect(result.output).toContain("[REDACTED]");
    expect(result.output).not.toContain(f.record.secret);
  }, 30_000);
});
