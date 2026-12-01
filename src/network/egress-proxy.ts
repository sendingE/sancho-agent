import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { credentialUpstream } from "../credentials/upstream.js";
import { networkTarget, type NetworkTarget } from "../security/permission-rules.js";

export interface EgressLease { port: number; environment: Record<string, string>; signal: AbortSignal; waitingForApproval(): boolean; diagnostics(): string[]; close(): Promise<void> }
export interface EgressRoute { viaSystemProxy: boolean }
export interface NetworkAuthorization {
  allowed: boolean;
  allowPrivate: boolean;
}
export interface EgressOptions {
  authorize(target: NetworkTarget, signal: AbortSignal, route?: EgressRoute): Promise<NetworkAuthorization>;
  audit?(target: NetworkTarget, outcome: "connected" | "blocked", reason?: string): Promise<void>;
  signal?: AbortSignal;
  /** Only the trusted host supplies transport configuration; never tool arguments. */
  upstreamEnvironment?: NodeJS.ProcessEnv;
}

const privateRanges = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) privateRanges.addSubnet(ip, bits, "ipv4");
privateRanges.addSubnet("2001:db8::", 32, "ipv6");
privateRanges.addSubnet("192.88.99.0", 24, "ipv4");
privateRanges.addSubnet("2001::", 23, "ipv6");
privateRanges.addSubnet("2002::", 16, "ipv6");
privateRanges.addSubnet("3fff::", 20, "ipv6");
const publicV6 = new BlockList(); publicV6.addSubnet("2000::", 3, "ipv6");
const explicitPrivate = new BlockList();
for (const [ip, bits] of [["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) explicitPrivate.addSubnet(ip, bits, "ipv4");
explicitPrivate.addAddress("::1", "ipv6"); explicitPrivate.addSubnet("fc00::", 7, "ipv6");
export function publicAddress(address: string): boolean {
  return isIP(address) === 4 ? !privateRanges.check(address, "ipv4") : isIP(address) === 6 && publicV6.check(address, "ipv6") && !privateRanges.check(address, "ipv6");
}
function forbiddenAddress(address: string): boolean {
  const family = isIP(address);
  return address.includes("%") || (!publicAddress(address) && !(family && explicitPrivate.check(address, family === 4 ? "ipv4" : "ipv6")));
}

/** HTTP forward proxy + TLS CONNECT. HTTPS remains opaque after ClientHello checks. */
export async function startEgressProxy(options: EgressOptions): Promise<EgressLease> {
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const sockets = new Set<Duplex>();
  let closed = false, requests = 0, pending = 0, waiting = 0, port = 0;
  const diagnostics: string[] = [];
  const password = randomBytes(32).toString("hex");
  const authentication = Buffer.from(`Basic ${Buffer.from(`sancho:${password}`).toString("base64")}`);
  const authenticated = (headers: IncomingHttpHeaders) => {
    const actual = Buffer.from(String(headers["proxy-authorization"] ?? ""));
    return actual.length === authentication.length && timingSafeEqual(actual, authentication);
  };
  const track = <T extends Duplex>(socket: T): T => { sockets.add(socket); socket.on("error", () => {}); socket.once("close", () => sockets.delete(socket)); return socket; };
  const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 120_000, headersTimeout: 15_000 });
  server.maxConnections = 64;
  server.on("connection", (socket) => { track(socket); socket.setTimeout(120_000, () => socket.destroy()); });
  const audit = async (target: NetworkTarget, outcome: "connected" | "blocked", reason?: string) => { await options.audit?.(target, outcome, reason); };
  const authorize = async (target: NetworkTarget, route?: EgressRoute): Promise<NetworkAuthorization> => {
    controller.signal.throwIfAborted();
    waiting++;
    try {
      const decision = route ? await options.authorize(target, controller.signal, route) : await options.authorize(target, controller.signal);
      controller.signal.throwIfAborted();
      return decision;
    } finally { waiting--; }
  };
  const openTarget = async (target: NetworkTarget): Promise<Socket> => {
    if (closed || ++requests > 4096 || pending >= 16) throw new Error("Network request limit.");
    pending++;
    let connected: Socket | undefined;
    try {
      const literal = isIP(target.hostname);
      // Select the applicable route without resolving or contacting the target.
      // A routing configuration error must not override a policy denial.
      const selection = await credentialUpstream([target.origin], options.upstreamEnvironment)
        .then(upstream => ({ upstream }), (error: unknown) => ({ error }));
      const decision = await authorize(target, "upstream" in selection ? { viaSystemProxy: Boolean(selection.upstream) } : undefined);
      if (!decision.allowed) throw new Error("Network permission denied.");
      if ("error" in selection) throw selection.error;
      const { upstream } = selection;
      controller.signal.throwIfAborted();
      let address = target.hostname;
      if (!upstream || literal) {
        const addresses = literal ? [{ address, family: literal }] : await lookup(address, { all: true });
        controller.signal.throwIfAborted();
        const selected = addresses.find((item) => item.family === 4) ?? addresses[0];
        if (!selected || addresses.some(({ address }) => forbiddenAddress(address) || (!decision.allowPrivate && !publicAddress(address)))) {
          throw new Error("Private or reserved destination blocked.");
        }
        address = selected.address;
      }
      if ((address === "127.0.0.1" || address === "::1") && target.port === port) throw new Error("Proxy recursion blocked.");
      controller.signal.throwIfAborted();
      const socket = await new Promise<Socket>((resolveSocket, reject) => {
        if (!upstream) {
          const connection = track(connect({ host: address, port: target.port, signal: controller.signal }));
          connection.setTimeout(15_000, () => connection.destroy(new Error("Connection timeout.")));
          connection.once("connect", () => resolveSocket(connection)); connection.once("error", reject);
        } else {
          const proxy = new URL(upstream.url);
          const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
          const destination = `${isIP(address) === 6 ? `[${address}]` : address}:${target.port}`;
          // CONNECT's Host header names the destination; TLS authenticates the upstream proxy itself.
          const req = (proxy.protocol === "https:" ? httpsRequest : httpRequest)(proxy, { method: "CONNECT", path: destination, agent: false, signal: controller.signal,
            ...(proxy.protocol === "https:" ? { servername: isIP(proxyHost) ? "" : proxyHost } : {}),
            headers: { host: destination, ...(upstream.auth ? { "proxy-authorization": `Basic ${Buffer.from(upstream.auth).toString("base64")}` } : {}) } });
          req.setTimeout(15_000, () => req.destroy(new Error("Upstream timeout.")));
          req.once("connect", (response, socket, head) => {
            track(socket);
            if (response.statusCode !== 200 || head.length) { socket.destroy(); reject(new Error("Upstream CONNECT failed.")); }
            else resolveSocket(socket);
          });
          req.once("response", (response) => { response.destroy(); reject(new Error("Upstream rejected CONNECT.")); });
          req.once("error", reject); req.end();
        }
      });
      connected = socket;
      socket.setTimeout(120_000, () => socket.destroy());
      controller.signal.throwIfAborted();
      await audit(target, "connected");
      return socket;
    } catch (error) {
      connected?.destroy();
      const message = error instanceof Error ? error.message : "";
      const reason = message.startsWith("Private") ? "private_or_reserved_address" : message.startsWith("Network permission") ? "permission_denied" : message.startsWith("Proxy recursion") ? "proxy_recursion" : "connection_failed";
      diagnostics.push(`${target.origin}: ${reason}`); if (diagnostics.length > 8) diagnostics.shift();
      await audit(target, "blocked", reason); throw error;
    }
    finally { pending--; }
  };

  server.on("request", (req, res) => {
    void (async () => {
      if (!authenticated(req.headers)) { res.writeHead(407); res.end(); req.resume(); return; }
      const target = networkTarget(req.url ?? "", "shell_network");
      if (target.protocol !== "http:" || req.headers.upgrade || req.method === "CONNECT" || req.headers.expect) throw new Error("Unsupported HTTP request.");
      if (networkTarget(`http://${req.headers.host ?? ""}`, "shell_network").origin !== target.origin) throw new Error("Host mismatch.");
      const socket = await openTarget(target);
      if (req.destroyed || closed) { socket.destroy(); return; }
      const url = new URL(req.url!);
      const headers = { ...req.headers };
      for (const name of String(headers.connection ?? "").split(",").map((name) => name.trim().toLowerCase())) delete headers[name];
      for (const name of ["proxy-authorization", "proxy-connection", "connection", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding"]) delete headers[name];
      headers.host = url.host; headers.connection = "close";
      // Supplying an Agent makes Node ignore the per-request socket factory.
      const outgoing = httpRequest({ hostname: target.hostname, port: target.port, path: url.pathname + url.search, method: req.method, headers, createConnection: () => socket, signal: controller.signal }, (response) => {
        if (response.statusCode === 101) { response.destroy(); res.destroy(); return; }
        const responseHeaders = { ...response.headers }; delete responseHeaders["proxy-authenticate"]; delete responseHeaders["proxy-authorization"];
        res.writeHead(response.statusCode ?? 502, responseHeaders); response.pipe(res);
        response.on("error", () => res.destroy());
      });
      outgoing.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("Sancho network connection failed."); socket.destroy(); });
      res.on("close", () => { outgoing.destroy(); socket.destroy(); });
      req.pipe(outgoing);
    })().catch(() => { if (!res.headersSent) res.writeHead(403); res.end("Sancho network policy denied this request."); req.resume(); });
  });
  server.on("connect", (req, client, head) => {
    let connection: Socket | undefined;
    let established = false;
    void (async () => {
      if (!authenticated(req.headers)) { client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); return; }
      if (!req.url || /[/#?@\\]/.test(req.url)) throw new Error("Invalid CONNECT target.");
      const target = networkTarget(`https://${req.url}`, "shell_network");
      const upstream = await openTarget(target);
      connection = upstream;
      if (client.destroyed || closed) { upstream.destroy(); return; }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      established = true;
      // Reject plaintext tunnels and an SNI different from the approved destination.
      // This does not inspect application traffic inside TLS.
      await requireClientHello(client, head, target.hostname);
      if (closed) { upstream.destroy(); client.destroy(); return; }
      upstream.pipe(client); client.pipe(upstream);
      client.once("close", () => upstream.destroy()); upstream.once("close", () => client.destroy());
    })().catch(() => { connection?.destroy(); if (established) client.destroy(); else if (!client.destroyed) client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); });
  });
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("clientError", (_error, socket) => socket.destroy());
  const close = async () => {
    if (closed) return;
    closed = true; controller.abort(new Error("Network proxy stopped."));
    options.signal?.removeEventListener("abort", abort);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
  };
  const abort = () => { void close(); };
  server.on("error", abort);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); done(); }); });
    port = (server.address() as { port: number }).port;
    if (options.signal?.aborted) await close();
    controller.signal.throwIfAborted();
    const address = new URL(`http://127.0.0.1:${port}`); address.username = "sancho"; address.password = password;
    const url = address.toString();
    return { port, signal: controller.signal, close, waitingForApproval: () => waiting > 0, diagnostics: () => [...diagnostics], environment: { HTTP_PROXY: url, http_proxy: url, HTTPS_PROXY: url, https_proxy: url, ALL_PROXY: "", all_proxy: "", NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1" } };
  } catch (error) { await close(); throw error; }
}

function requireClientHello(socket: Duplex, head: Buffer, hostname: string): Promise<void> {
  return new Promise((done, reject) => {
    let buffer = head, settled = false;
    const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); socket.removeListener("data", data); socket.removeListener("close", closed); socket.pause(); if (error) reject(error); else { socket.unshift(buffer); done(); } };
    const closed = () => finish(new Error("TLS client disconnected."));
    const timer = setTimeout(() => finish(new Error("TLS ClientHello timeout.")), 10_000);
    const data = (chunk: Buffer) => { buffer = Buffer.concat([buffer, chunk]); check(); };
    const check = () => {
      try {
        if (buffer.length > 65536) throw new Error("TLS header too large.");
        if (buffer.length < 5) return;
        if (buffer[0] !== 22 || buffer[1] !== 3) throw new Error("Only TLS CONNECT is supported.");
        const end = 5 + buffer.readUInt16BE(3);
        if (buffer.length < end) return;
        if (buffer[5] !== 1) throw new Error("Expected TLS ClientHello.");
        let offset = 43;
        offset += 1 + buffer.readUInt8(offset);
        offset += 2 + buffer.readUInt16BE(offset);
        offset += 1 + buffer.readUInt8(offset);
        const extensionsEnd = offset + 2 + buffer.readUInt16BE(offset); offset += 2;
        if (extensionsEnd > end) throw new Error("Fragmented ClientHello unsupported.");
        let sni: string | undefined;
        while (offset + 4 <= extensionsEnd) {
          const type = buffer.readUInt16BE(offset), length = buffer.readUInt16BE(offset + 2); offset += 4;
          if (offset + length > extensionsEnd) throw new Error("Invalid TLS extensions.");
          if (type === 0) { if (buffer[offset + 2] !== 0) throw new Error("Invalid SNI."); const size = buffer.readUInt16BE(offset + 3); if (size + 5 > length) throw new Error("Invalid SNI length."); sni = buffer.subarray(offset + 5, offset + 5 + size).toString("ascii").toLowerCase().replace(/\.$/, ""); }
          offset += length;
        }
        if ((!isIP(hostname) && sni !== hostname) || (sni && sni !== hostname)) throw new Error("TLS SNI differs from approved target.");
        finish();
      } catch { finish(new Error("CONNECT TLS validation failed.")); }
    };
    socket.on("data", data); socket.once("close", closed); socket.resume(); check();
  });
}
