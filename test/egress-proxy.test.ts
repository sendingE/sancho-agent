import { createServer, request } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { connect as tcpConnect } from "node:net";
import * as nodeTls from "node:tls";
import { connect as tlsConnect } from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicAddress, startEgressProxy, type EgressLease, type EgressOptions, type NetworkAuthorization } from "../src/network/egress-proxy.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
const dns = vi.mocked<(hostname: string, options: { all: true }) => Promise<LookupAddress[]>>(lookup);
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  dns.mockReset();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function proxy(allow = true, allowPrivate = true) {
  const events: string[] = [];
  const lease = await startEgressProxy({ authorize: async (target) => { events.push(target.origin); return { allowed: allow, allowPrivate }; }, upstreamEnvironment: { NODE_USE_ENV_PROXY: "0" } });
  cleanup.push(() => lease.close()); return { lease, events };
}
function auth(lease: EgressLease) { const url = new URL(lease.environment.HTTP_PROXY!); return `Basic ${Buffer.from(`${url.username}:${url.password}`).toString("base64")}`; }
function get(lease: EgressLease, url: string, overrides: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((done, reject) => {
    const req = request({ host: "127.0.0.1", port: lease.port, path: url, headers: { host: new URL(url).host, "proxy-authorization": auth(lease), ...overrides }, timeout: 3000 }, (res) => {
      let body = ""; res.on("data", (chunk) => body += chunk); res.on("end", () => done({ status: res.statusCode!, body }));
    }); req.on("error", reject); req.on("timeout", () => req.destroy(new Error("test timeout"))); req.end();
  });
}
async function httpFixture() {
  const server = createServer((req, res) => { if (req.headers["proxy-authorization"]) { res.writeHead(500); res.end("credential leak"); } else res.end("fixture-ok"); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function tlsIdentity() {
  const dir = await mkdtemp(join(tmpdir(), "sancho-proxy-tls-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"),
    "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  return { key: await readFile(join(dir, "key.pem")), cert: await readFile(join(dir, "cert.pem")) };
}

async function upstreamFixture({ tunneledResponse, status = 200, tls, host = "127.0.0.1" }: {
  tunneledResponse?: string; status?: number; tls?: Awaited<ReturnType<typeof tlsIdentity>>; host?: string;
} = {}) {
  const destinations: string[] = [];
  const server = tls ? httpsServer(tls) : createServer();
  server.on("connect", (req, socket) => {
    destinations.push(req.url ?? "");
    socket.on("error", () => undefined);
    socket.once("end", () => socket.destroy());
    if (status !== 200) {
      socket.end(`HTTP/1.1 ${status} Upstream refused CONNECT\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    if (tunneledResponse !== undefined) socket.once("data", () => {
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(tunneledResponse)}\r\nConnection: close\r\n\r\n${tunneledResponse}`);
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  cleanup.push(() => new Promise<void>(done => server.close(() => done())));
  const url = `${tls ? "https" : "http"}://${host}:${(server.address() as { port: number }).port}`;
  const configured = new URL(url);
  configured.username = "test-user";
  configured.password = "test-password";
  return { destinations, environment: { HTTPS_PROXY: configured.href } };
}

async function startTestEgress(options: EgressOptions) {
  const lease = await startEgressProxy(options);
  cleanup.push(() => lease.close());
  return lease;
}

function connectStatus(lease: EgressLease, path: string): Promise<number> {
  return new Promise((done, reject) => {
    const req = request({ host: "127.0.0.1", port: lease.port, method: "CONNECT", path,
      headers: { "proxy-authorization": auth(lease) }, timeout: 3000 });
    req.on("connect", (res, socket) => { socket.destroy(); done(res.statusCode!); });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("test timeout")));
    req.end();
  });
}

describe("origin approval with a system proxy route", () => {
  const hostname = "github.example.invalid";
  const target = `${hostname}:443`;
  const origin = `https://${target}`;
  const publicAddresses = [{ address: "8.8.8.8", family: 4 }];
  const fakeAddresses = [{ address: "198.18.0.1", family: 4 }, { address: "198.19.1.2", family: 4 }];
  const allowed = { allowed: true, allowPrivate: false };

  it.each(["grant", "decline", "cancel"] as const)("handles %s at the normal origin approval before contacting the proxy", async outcome => {
    const upstream = await upstreamFixture();
    const requested = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<NetworkAuthorization>();
    const authorize = vi.fn<EgressOptions["authorize"]>().mockImplementation(async () => {
      requested.resolve();
      return reply.promise;
    });
    const lease = await startTestEgress({ authorize, upstreamEnvironment: upstream.environment });
    const connection = connectStatus(lease, target).catch((error: unknown) => error);

    await requested.promise;
    expect(lease.waitingForApproval()).toBe(true);
    expect(dns).not.toHaveBeenCalled();
    expect(upstream.destinations).toEqual([]);
    if (outcome === "cancel") await lease.close();
    reply.resolve({ ...allowed, allowed: outcome !== "decline" });

    if (outcome === "cancel") expect(await connection).toBeInstanceOf(Error);
    else expect(await connection).toBe(outcome === "grant" ? 200 : 403);
    await expect.poll(() => lease.waitingForApproval()).toBe(false);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin }), lease.signal,
      { viaSystemProxy: true });
    expect(dns).not.toHaveBeenCalled();
    expect(upstream.destinations).toEqual(outcome === "grant" ? [target] : []);
    if (outcome === "decline") expect(lease.diagnostics()).toEqual([`${origin}: permission_denied`]);
  });

  it.each([
    { label: "public DNS", addresses: publicAddresses },
    { label: "Fake-IP", addresses: fakeAddresses },
    { label: "mixed DNS", addresses: [...publicAddresses, ...fakeAddresses] },
    { label: "NXDOMAIN", addresses: null },
  ])("uses the original hostname without consulting $label from the local resolver", async ({ addresses }) => {
    const upstream = await upstreamFixture();
    if (addresses === null) dns.mockRejectedValue(Object.assign(new Error("fixture NXDOMAIN"), { code: "ENOTFOUND" }));
    else dns.mockResolvedValue(addresses);
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue(allowed);
    const lease = await startTestEgress({ authorize, upstreamEnvironment: upstream.environment });

    expect(await connectStatus(lease, target)).toBe(200);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin }), lease.signal,
      { viaSystemProxy: true });
    expect(dns).not.toHaveBeenCalled();
    expect(upstream.destinations).toEqual([target]);
  });

  it.skipIf(typeof nodeTls.setDefaultCACertificates !== "function").each(["127.0.0.1", "localhost"])("uses the original destination while authenticating the HTTPS upstream at %s", async proxyHost => {
    const tls = await tlsIdentity();
    const defaultCAs = nodeTls.getCACertificates("default");
    nodeTls.setDefaultCACertificates([...defaultCAs, tls.cert.toString("utf8")]);
    cleanup.push(async () => nodeTls.setDefaultCACertificates(defaultCAs));
    const upstream = await upstreamFixture({ tls, host: proxyHost });
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue(allowed);
    const lease = await startTestEgress({ authorize, upstreamEnvironment: upstream.environment });

    expect(await connectStatus(lease, target)).toBe(200);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin }), lease.signal,
      { viaSystemProxy: true });
    expect(dns).not.toHaveBeenCalled();
    expect(upstream.destinations).toEqual([target]);
  });

  it("keeps private and reserved address checks for literal destinations routed through a proxy", async () => {
    const upstream = await upstreamFixture();
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue(allowed);
    const lease = await startTestEgress({ authorize, upstreamEnvironment: upstream.environment });

    expect(await connectStatus(lease, "127.0.0.1:443")).toBe(403);
    authorize.mockResolvedValue({ ...allowed, allowPrivate: true });
    expect(await connectStatus(lease, "198.18.0.1:443")).toBe(403);
    expect(await connectStatus(lease, "[::ffff:198.18.0.1]:443")).toBe(403);
    expect(await connectStatus(lease, "169.254.169.254:443")).toBe(403);
    expect(await connectStatus(lease, `127.0.0.1:${lease.port}`)).toBe(403);
    expect(await connectStatus(lease, "127.0.0.1:443")).toBe(200);
    expect(dns).not.toHaveBeenCalled();
    expect(upstream.destinations).toEqual(["127.0.0.1:443"]);
  });

  it.each(["no upstream", "NO_PROXY bypass"] as const)("uses local DNS and enforces reserved address checks with %s", async route => {
    const upstream = await upstreamFixture();
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue(allowed);
    const upstreamEnvironment = route === "NO_PROXY bypass"
      ? { ...upstream.environment, NO_PROXY: hostname }
      : {};
    const lease = await startTestEgress({ authorize, upstreamEnvironment });

    for (const addresses of [fakeAddresses, [...publicAddresses, ...fakeAddresses], [{ address: "127.0.0.1", family: 4 }], []]) {
      dns.mockResolvedValueOnce(addresses);
      expect(await connectStatus(lease, target)).toBe(403);
    }
    dns.mockRejectedValueOnce(Object.assign(new Error("fixture NXDOMAIN"), { code: "ENOTFOUND" }));
    expect(await connectStatus(lease, target)).toBe(403);
    expect(authorize).toHaveBeenCalledTimes(5);
    for (const args of authorize.mock.calls) {
      expect(args).toEqual([expect.objectContaining({ origin }), lease.signal, { viaSystemProxy: false }]);
    }
    expect(dns.mock.calls).toEqual(Array.from({ length: 5 }, () => [hostname, { all: true }]));
    expect(upstream.destinations).toEqual([]);
  });

  it("connects to the locally resolved address when NO_PROXY applies and private access is explicitly allowed", async () => {
    const directOrigin = await httpFixture();
    const upstream = await upstreamFixture({ tunneledResponse: "incorrectly proxied" });
    const namedTarget = new URL(directOrigin);
    namedTarget.hostname = hostname;
    dns.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue({ ...allowed, allowPrivate: true });
    const lease = await startTestEgress({ authorize, upstreamEnvironment: { ...upstream.environment, NO_PROXY: hostname } });

    expect(await get(lease, namedTarget.href)).toEqual({ status: 200, body: "fixture-ok" });
    expect(authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin: namedTarget.origin }), lease.signal,
      { viaSystemProxy: false });
    expect(dns).toHaveBeenCalledExactlyOnceWith(hostname, { all: true });
    expect(upstream.destinations).toEqual([]);
  });

  it("does not retry directly when the system proxy refuses CONNECT", async () => {
    const directOrigin = await httpFixture();
    const upstream = await upstreamFixture({ status: 502 });
    const namedTarget = new URL(directOrigin);
    namedTarget.hostname = hostname;
    dns.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const authorize = vi.fn<EgressOptions["authorize"]>().mockResolvedValue({ ...allowed, allowPrivate: true });
    const lease = await startTestEgress({ authorize, upstreamEnvironment: upstream.environment });

    expect((await get(lease, namedTarget.href)).status).toBe(403);
    expect(upstream.destinations).toEqual([namedTarget.host]);
    expect(dns).not.toHaveBeenCalled();
    expect(lease.diagnostics()).toEqual([`${namedTarget.origin}: connection_failed`]);
  });
});

describe("controlled egress (real sockets, synthetic targets)", () => {
  it("forwards only approved requests without leaking proxy auth", async () => {
    const url = await httpFixture(), { lease, events } = await proxy();
    expect(await get(lease, url)).toEqual({ status: 200, body: "fixture-ok" }); expect(events).toEqual([url]);
    expect((await get(lease, url, { "proxy-authorization": "wrong" })).status).toBe(407);
    expect((await get(lease, url, { host: "evil.invalid" })).status).toBe(403);
  });
  it("forwards HTTP through the socket already established with the approved upstream", async () => {
    const target = await httpFixture();
    const upstream = await upstreamFixture({ tunneledResponse: "approved-upstream" });
    const lease = await startTestEgress({
      authorize: async () => ({ allowed: true, allowPrivate: true }),
      upstreamEnvironment: upstream.environment,
    });

    expect(await get(lease, target)).toEqual({ status: 200, body: "approved-upstream" });
    expect(upstream.destinations).toEqual([new URL(target).host]);
  });
  it("denies unknown, private, metadata and recursive proxy destinations", async () => {
    const url = await httpFixture(), denied = await proxy(false), guarded = await proxy(true, false), privateAllowed = await proxy();
    expect((await get(denied.lease, url)).status).toBe(403);
    expect((await get(guarded.lease, url)).status).toBe(403);
    expect((await get(privateAllowed.lease, "http://169.254.169.254")).status).toBe(403);
    for (const address of ["[::ffff:169.254.169.254]", "[fe80::1]", "239.1.2.3", "198.51.100.1"]) expect((await get(privateAllowed.lease, `http://${address}`)).status).toBe(403);
    expect((await get(privateAllowed.lease, `http://127.0.0.1:${privateAllowed.lease.port}`)).status).toBe(403);
    for (const address of ["127.0.0.1", "10.0.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "2002:7f00:1::1", "2001:db8::1"]) expect(publicAddress(address)).toBe(false);
    expect(publicAddress("1.1.1.1")).toBe(true); expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  });
  it("handles HTTPS CONNECT, validates TLS, and closes existing tunnels on revocation", async () => {
    const server = httpsServer(await tlsIdentity(), (_req, res) => res.end("tls-ok"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanup.push(() => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); });
    const targetPort = (server.address() as { port: number }).port, { lease } = await proxy();
    const socket = await new Promise<import("node:net").Socket>((done, reject) => {
      const req = request({ host: "127.0.0.1", port: lease.port, method: "CONNECT", path: `127.0.0.1:${targetPort}`, headers: { "proxy-authorization": auth(lease) } });
      req.on("connect", (res, socket) => res.statusCode === 200 ? done(socket) : reject(new Error(`HTTP ${res.statusCode}`))); req.on("error", reject); req.end();
    });
    const tls = tlsConnect({ socket, rejectUnauthorized: false });
    const response = await new Promise<string>((done, reject) => { let body = ""; tls.on("secureConnect", () => tls.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")); tls.on("data", (chunk) => body += chunk); tls.on("end", () => done(body)); tls.on("error", reject); });
    expect(response).toContain("tls-ok");
    for (const sni of [undefined, "wrong.invalid"]) {
      const rejected = await new Promise<import("node:net").Socket>((done, reject) => {
        const req = request({ host: "127.0.0.1", port: lease.port, method: "CONNECT", path: `127.0.0.1:${targetPort}`, headers: { "proxy-authorization": auth(lease) } });
        req.on("connect", (_res, socket) => done(socket)); req.on("error", reject); req.end();
      });
      if (sni) {
        const invalid = tlsConnect({ socket: rejected, servername: sni, rejectUnauthorized: false }); invalid.on("error", () => {});
        await new Promise<void>((done, reject) => { const timeout = setTimeout(() => reject(new Error("SNI bypass")), 3000); invalid.once("close", () => { clearTimeout(timeout); done(); }); invalid.once("secureConnect", () => reject(new Error("Unexpected TLS handshake"))); });
      } else {
        const closed = new Promise<void>((done, reject) => { const timeout = setTimeout(() => reject(new Error("Plaintext tunnel bypass")), 3000); rejected.once("close", () => { clearTimeout(timeout); done(); }); });
        rejected.on("error", () => {}); rejected.resume(); rejected.write("SSH-2.0-unsupported\r\n"); await closed;
      }
    }
    const held = tcpConnect(lease.port, "127.0.0.1"); await new Promise<void>((done) => held.once("connect", done));
    const stopped = new Promise<void>((done) => held.once("close", () => done())); held.on("error", () => {});
    await lease.close(); await stopped; expect(lease.signal.aborted).toBe(true);
  }, 15_000);
});
