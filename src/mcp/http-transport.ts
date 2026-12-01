import { randomUUID } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent, type Dispatcher } from "undici";
import { redact } from "../credentials/store.js";
import { publicAddress } from "../network/egress-proxy.js";
import { runtimeNetworkEnvironment } from "../network/proxy-environment.js";
import { SubscriptionNetwork } from "../network/subscription-fetch.js";
import { redactLogText, safeDiagnostic } from "../security/log-redaction.js";
import type { McpTransport } from "./stdio-transport.js";

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const MAX_DIAGNOSTICS = 30;
const MAX_REDIRECTS = 3;
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SSE_FRAME_BYTES = 16 * 1024 * 1024;

// Link-local / cloud metadata (0.0.0.0/8, 169.254.0.0/16, ::/128, fe80::/10, plus IPv4-mapped IPv6)
// is unconditionally blocked even when allowPrivate=true.
const alwaysForbidden = new BlockList();
alwaysForbidden.addSubnet("0.0.0.0", 8, "ipv4");
alwaysForbidden.addSubnet("169.254.0.0", 16, "ipv4");
alwaysForbidden.addAddress("::", "ipv6");
alwaysForbidden.addSubnet("fe80::", 10, "ipv6");

export interface HttpTransportOptions {
  url: string;
  preferSse?: boolean;
  headers?: Record<string, string>;
  allowPrivate?: boolean;
  resolveAuth?: () => Promise<{ header: string; value: string; rawToken: string } | undefined>;
  fetchImpl?: typeof fetch;
  onNotification?: (method: string, params: unknown) => void;
}

export function validateResolvedMcpAddress(
  address: string,
  family: number,
  allowPrivate: boolean,
  originLabel: string,
): void {
  const clean = address.trim();
  if (clean.includes("%")) {
    throw new Error("Scoped IPv6 zone addresses are not permitted for MCP endpoints.");
  }
  const type = family === 6 || clean.includes(":") ? "ipv6" : "ipv4";
  const mappedV4 = extractMappedIpv4(clean);
  if (
    alwaysForbidden.check(clean, type) ||
    (mappedV4 !== undefined && alwaysForbidden.check(mappedV4, "ipv4"))
  ) {
    throw new Error(`Blocked link-local or cloud metadata address (${clean}) for MCP endpoint.`);
  }
  if (!allowPrivate) {
    if (!publicAddress(clean) || (mappedV4 !== undefined && !publicAddress(mappedV4))) {
      throw new Error(
        `Blocked private/loopback MCP destination (${originLabel} -> ${clean}). Enable "Allow localhost / private network" on this server if intentional.`,
      );
    }
  }
}

export async function assertSafeMcpDestination(targetUrl: URL, allowPrivate: boolean): Promise<void> {
  if (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") {
    throw new Error("MCP endpoint must use http:// or https://.");
  }
  if (targetUrl.username || targetUrl.password) {
    throw new Error("Credentials in MCP URLs are forbidden.");
  }
  const host = targetUrl.hostname.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(host);
  if (literalFamily) {
    validateResolvedMcpAddress(host, literalFamily, allowPrivate, targetUrl.origin);
    return;
  }

  if (!allowPrivate && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new Error(
      `Blocked private/localhost MCP endpoint (${targetUrl.origin}). Enable "Allow localhost / private network" on this server if intentional.`,
    );
  }

  const env = await runtimeNetworkEnvironment();
  const proxyConfigured =
    env.NODE_USE_ENV_PROXY !== "0" &&
    Boolean(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY);
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
  const usesUpstreamProxy = proxyConfigured && !matchesNoProxy(host, targetUrl.port, noProxy);

  if (usesUpstreamProxy) {
    return;
  }

  const resolved = await lookup(host, { all: true });
  if (!resolved.length) {
    throw new Error(`Could not resolve MCP hostname: ${host}`);
  }
  for (const { address, family } of resolved) {
    validateResolvedMcpAddress(address, family, allowPrivate, targetUrl.origin);
  }
}

export class McpHttpTransport implements McpTransport {
  private actualKind: "streamable-http" | "sse";
  private readonly baseUrl: URL;
  private readonly network = new SubscriptionNetwork();
  private readonly directDispatcher: Dispatcher;
  private sessionId: string | undefined;
  private legacyPostUrl: URL | undefined;
  private legacyStreamAbort: AbortController | undefined;
  private readonly legacyPending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; cleanupAbort?: () => void }
  >();
  private readonly diagnosticLog: string[] = [];
  private closed = false;

  constructor(private readonly options: HttpTransportOptions) {
    this.baseUrl = new URL(options.url);
    this.actualKind = options.preferSse ? "sse" : "streamable-http";
    const allowPrivate = options.allowPrivate === true;
    const originLabel = this.baseUrl.origin;
    // Pin direct TCP connections to the DNS lookup validated at connect time (defeating DNS rebinding TOCTOU).
    this.directDispatcher = new Agent({
      connect: {
        timeout: 10_000,
        lookup: (hostname, _opts, callback) => {
          lookup(hostname, { all: true })
            .then((records: LookupAddress[]) => {
              if (!records.length) {
                callback(new Error(`Could not resolve MCP hostname: ${hostname}`), "", 4);
                return;
              }
              for (const rec of records) {
                validateResolvedMcpAddress(rec.address, rec.family, allowPrivate, originLabel);
              }
              const chosen = records[0]!;
              callback(null, chosen.address, chosen.family);
            })
            .catch((err: unknown) => {
              callback(err instanceof Error ? err : new Error(String(err)), "", 4);
            });
        },
      },
    });
  }

  get kind(): "streamable-http" | "sse" {
    return this.actualKind;
  }

  diagnostics(): string[] {
    return [...this.diagnosticLog];
  }

  async notify(method: string, params: unknown = {}): Promise<void> {
    if (this.closed) return;
    try {
      const target = this.actualKind === "sse" && this.legacyPostUrl ? this.legacyPostUrl : this.baseUrl;
      const headers = await this.buildHeaders("application/json, text/event-stream");
      const res = await this.fetchSafeSameOrigin(target, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      });
      await res.body?.cancel().catch(() => undefined);
    } catch (error) {
      await this.pushDiagnostic(`Notification ${method} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async request(
    method: string,
    params: unknown = {},
    signal?: AbortSignal,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  ): Promise<unknown> {
    throwIfAborted(signal);
    if (this.closed) throw new Error("MCP HTTP transport is closed.");

    if (this.actualKind === "sse") {
      return this.requestViaLegacySse(method, params, signal, timeoutMs);
    }

    const id = randomUUID();
    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(new Error(`MCP HTTP request timed out (${method})`)),
      timeoutMs,
    );
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    const onUserAbort = () => {
      void this.notify("notifications/cancelled", { requestId: id, reason: "Cancelled by client" });
    };
    signal?.addEventListener("abort", onUserAbort, { once: true });

    try {
      const headers = await this.buildHeaders("application/json, text/event-stream");
      const response = await this.fetchSafeSameOrigin(this.baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: combinedSignal,
      });

      // Automatic fallback from Streamable HTTP to legacy HTTP+SSE when server rejects POST on root endpoint
      if (method === "initialize" && !this.sessionId && (response.status === 404 || response.status === 405)) {
        await response.body?.cancel().catch(() => undefined);
        await this.pushDiagnostic(
          `Streamable HTTP POST returned ${response.status}; falling back to legacy HTTP+SSE transport.`,
        );
        this.actualKind = "sse";
        return await this.requestViaLegacySse(method, params, signal, timeoutMs);
      }

      const returnedSession = response.headers.get("mcp-session-id");
      if (returnedSession && /^[\x21-\x7e]{1,256}$/.test(returnedSession)) {
        this.sessionId = returnedSession;
      }

      if (!response.ok) {
        const errBody = (await readBoundedUtf8Body(response, 4096).catch(() => "")).slice(0, 500);
        await this.pushDiagnostic(`HTTP ${response.status} on ${method}: ${errBody}`);
        throw new Error(`MCP server returned HTTP ${response.status}.`);
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        return await this.consumeSseResponseForId(response, id, combinedSignal);
      }

      const text = await readBoundedUtf8Body(response, MAX_HTTP_BODY_BYTES);
      if (!text.trim()) return {};
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return unwrapJsonRpcResponse(parsed);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal.reason);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onUserAbort);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.legacyStreamAbort?.abort(new Error("MCP SSE transport closed."));
    this.legacyStreamAbort = undefined;
    for (const entry of this.legacyPending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new Error("MCP SSE transport closed."));
    }
    this.legacyPending.clear();

    if (this.actualKind === "streamable-http" && this.sessionId) {
      try {
        const headers = await this.buildHeaders("application/json");
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2000);
        t.unref();
        const res = await this.fetchSafeSameOrigin(this.baseUrl, { method: "DELETE", headers, signal: ctrl.signal });
        await res.body?.cancel().catch(() => undefined);
        clearTimeout(t);
      } catch {
        // Best-effort session termination per MCP Streamable HTTP spec.
      }
    }
    await Promise.allSettled([this.network.close(), this.directDispatcher.close()]);
  }

  private async ensureLegacySseConnected(signal?: AbortSignal): Promise<URL> {
    if (this.legacyPostUrl && this.legacyStreamAbort && !this.legacyStreamAbort.signal.aborted) {
      return this.legacyPostUrl;
    }
    const streamController = new AbortController();
    this.legacyStreamAbort = streamController;

    const connectSignal = signal
      ? AbortSignal.any([signal, streamController.signal])
      : streamController.signal;
    const headers = await this.buildHeaders("text/event-stream");
    delete headers["content-type"];
    const response = await this.fetchSafeSameOrigin(this.baseUrl, {
      method: "GET",
      headers,
      signal: connectSignal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`Legacy MCP SSE connection failed with HTTP ${response.status}.`);
    }

    let resolveEndpoint!: (url: URL) => void;
    let rejectEndpoint!: (error: Error) => void;
    const endpointReady = new Promise<URL>((res, rej) => {
      resolveEndpoint = res;
      rejectEndpoint = rej;
    });

    void this.pumpLegacySseStream(response, resolveEndpoint, rejectEndpoint);
    const postUrl = await endpointReady;
    if (postUrl.origin !== this.baseUrl.origin) {
      throw new Error(`Legacy MCP SSE endpoint origin mismatch (${postUrl.origin} !== ${this.baseUrl.origin}).`);
    }
    await assertSafeMcpDestination(postUrl, this.options.allowPrivate === true);
    this.legacyPostUrl = postUrl;
    return postUrl;
  }

  private async pumpLegacySseStream(
    response: Response,
    resolveEndpoint: (url: URL) => void,
    rejectEndpoint: (error: Error) => void,
  ): Promise<void> {
    let endpointResolved = false;
    try {
      for await (const frame of iterateSseFrames(response)) {
        if (frame.event === "endpoint") {
          const endpointUrl = new URL(frame.data.trim(), this.baseUrl);
          endpointResolved = true;
          resolveEndpoint(endpointUrl);
          continue;
        }
        if (!frame.data.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof msg.method === "string" && !("id" in msg)) {
          this.options.onNotification?.(msg.method, msg.params);
          continue;
        }
        if (typeof msg.id === "string") {
          const pending = this.legacyPending.get(msg.id);
          if (!pending) continue;
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          this.legacyPending.delete(msg.id);
          try {
            pending.resolve(unwrapJsonRpcResponse(msg));
          } catch (err) {
            pending.reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
      if (!endpointResolved) {
        rejectEndpoint(new Error("Legacy MCP SSE stream ended before sending endpoint event."));
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!endpointResolved) rejectEndpoint(err);
      for (const entry of this.legacyPending.values()) {
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(err);
      }
      this.legacyPending.clear();
    }
  }

  private async requestViaLegacySse(
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    const postUrl = await this.ensureLegacySseConnected(signal);
    const id = randomUUID();

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const onAbort = () => {
        const entry = this.legacyPending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.legacyPending.delete(id);
        void this.notify("notifications/cancelled", { requestId: id, reason: "Cancelled by client" });
        rejectReq(abortError(signal?.reason));
      };
      const timer = setTimeout(() => {
        const entry = this.legacyPending.get(id);
        if (!entry) return;
        entry.cleanupAbort?.();
        this.legacyPending.delete(id);
        rejectReq(new Error(`MCP SSE request timed out (${method})`));
      }, timeoutMs);
      const cleanupAbort = signal ? () => signal.removeEventListener("abort", onAbort) : undefined;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      this.legacyPending.set(id, {
        resolve: resolveReq,
        reject: rejectReq,
        timer,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });

      void (async () => {
        try {
          const headers = await this.buildHeaders("application/json, text/event-stream");
          const res = await this.fetchSafeSameOrigin(postUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
            ...(signal ? { signal } : {}),
          });
          if (!res.ok) {
            throw new Error(`Legacy MCP SSE POST returned HTTP ${res.status}.`);
          }
          const ct = (res.headers.get("content-type") ?? "").toLowerCase();
          const bodyText = await readBoundedUtf8Body(res, MAX_HTTP_BODY_BYTES);
          if (ct.includes("application/json") && bodyText.trim()) {
            const parsed = JSON.parse(bodyText) as Record<string, unknown>;
            if (parsed.id === id) {
              const entry = this.legacyPending.get(id);
              if (entry) {
                clearTimeout(entry.timer);
                entry.cleanupAbort?.();
                this.legacyPending.delete(id);
                entry.resolve(unwrapJsonRpcResponse(parsed));
              }
            }
          }
        } catch (err) {
          const entry = this.legacyPending.get(id);
          if (!entry) return;
          clearTimeout(entry.timer);
          entry.cleanupAbort?.();
          this.legacyPending.delete(id);
          rejectReq(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  private async consumeSseResponseForId(
    response: Response,
    expectedId: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    for await (const frame of iterateSseFrames(response)) {
      throwIfAborted(signal);
      if (!frame.data.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof parsed.method === "string" && !("id" in parsed)) {
        this.options.onNotification?.(parsed.method, parsed.params);
        continue;
      }
      if (parsed.id === expectedId) {
        await response.body?.cancel().catch(() => undefined);
        return unwrapJsonRpcResponse(parsed);
      }
    }
    throw new Error("MCP SSE stream closed without returning a response for the request.");
  }

  private async buildHeaders(accept: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept,
    };
    for (const [key, value] of Object.entries(this.options.headers ?? {})) {
      headers[key.toLowerCase()] = value;
    }
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    const auth = await this.options.resolveAuth?.();
    if (auth) {
      headers[auth.header.toLowerCase()] = auth.value;
    }
    return headers;
  }

  /**
   * Executes an HTTP request with `redirect: "manual"`, validating destination IP safety
   * on every hop and strictly forbidding cross-origin redirects (preventing SSRF and
   * custom Keychain header exfiltration).
   */
  private async fetchSafeSameOrigin(initialTarget: URL, init: RequestInit): Promise<Response> {
    let current = initialTarget;
    let currentInit: RequestInit = { ...init, redirect: "manual" };

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (current.origin !== this.baseUrl.origin) {
        throw new Error(`Refused cross-origin MCP redirect (${this.baseUrl.origin} -> ${current.origin}).`);
      }
      await assertSafeMcpDestination(current, this.options.allowPrivate === true);
      const response = await this.doSingleFetch(current, currentInit);
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new Error(`MCP server returned HTTP ${response.status} without a Location header.`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`MCP server exceeded maximum redirect limit (${MAX_REDIRECTS}).`);
      }
      const nextUrl = new URL(location, current);
      if (nextUrl.origin !== this.baseUrl.origin) {
        throw new Error(`Refused cross-origin MCP redirect (${current.origin} -> ${nextUrl.origin}).`);
      }
      if (response.status === 303 && currentInit.method !== "GET" && currentInit.method !== "HEAD") {
        const nextHeaders = { ...(currentInit.headers as Record<string, string> | undefined) };
        delete nextHeaders["content-type"];
        currentInit = { ...currentInit, method: "GET", body: null, headers: nextHeaders };
      }
      current = nextUrl;
    }
    throw new Error("MCP HTTP redirect loop aborted.");
  }

  private async doSingleFetch(targetUrl: URL, init: RequestInit): Promise<Response> {
    if (this.options.fetchImpl) {
      return this.options.fetchImpl(targetUrl.toString(), init);
    }
    const bareHost = targetUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const isLoopback =
      bareHost === "localhost" || bareHost === "127.0.0.1" || bareHost === "::1" || bareHost.startsWith("127.");
    if (isLoopback) {
      return globalThis.fetch(targetUrl.toString(), { ...init, dispatcher: this.directDispatcher } as RequestInit);
    }
    const env = await runtimeNetworkEnvironment();
    const proxyConfigured =
      env.NODE_USE_ENV_PROXY !== "0" &&
      Boolean(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY);
    const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
    if (proxyConfigured && !matchesNoProxy(bareHost, targetUrl.port, noProxy)) {
      return this.network.fetch(targetUrl.toString(), init);
    }
    return globalThis.fetch(targetUrl.toString(), { ...init, dispatcher: this.directDispatcher } as RequestInit);
  }

  private async pushDiagnostic(message: string): Promise<void> {
    const auth = await this.options.resolveAuth?.().catch(() => undefined);
    const secrets = auth?.rawToken ? [auth.rawToken] : [];
    const safe = redactLogText(redact(message.slice(0, 800), secrets));
    this.diagnosticLog.push(safe);
    if (this.diagnosticLog.length > MAX_DIAGNOSTICS) this.diagnosticLog.shift();
  }
}

function extractMappedIpv4(address: string): string | undefined {
  // Normalize via URL parser so both ::ffff:169.254.169.254 and ::ffff:a9fe:a9fe become canonical hex/quad
  const lower = address.toLowerCase();
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted?.[1] && isIP(dotted[1]) === 4) {
    return dotted[1];
  }
  try {
    const canonical = new URL(`http://[${lower}]/`).hostname.slice(1, -1);
    const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  } catch {
    // Not a bracketable IPv6 address.
  }
  return undefined;
}

function matchesNoProxy(hostname: string, port: string, noProxyRaw: string): boolean {
  if (!noProxyRaw.trim()) return false;
  const host = hostname.toLowerCase();
  for (const rawRule of noProxyRaw.split(",")) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    const [ruleHostRaw, rulePort] = rule.startsWith("[")
      ? [rule.slice(1, rule.indexOf("]")), rule.slice(rule.indexOf("]") + 2)]
      : rule.split(":");
    if (rulePort && port && rulePort !== port) continue;
    const ruleHost = (ruleHostRaw ?? "").replace(/^\.+/, "");
    if (!ruleHost) continue;
    if (host === ruleHost || host.endsWith(`.${ruleHost}`)) return true;
  }
  return false;
}

async function readBoundedUtf8Body(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP HTTP response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function* iterateSseFrames(response: Response): AsyncGenerator<{ event: string; data: string }> {
  if (!response.body) return;
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];
  let dataBytes = 0;

  const flushLine = (rawLine: string): { event: string; data: string } | undefined => {
    const line = rawLine.replace(/\r$/, "");
    if (line === "") {
      if (!dataLines.length && currentEvent === "message") return undefined;
      const frame = { event: currentEvent, data: dataLines.join("\n") };
      currentEvent = "message";
      dataLines = [];
      dataBytes = 0;
      return frame;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") currentEvent = value || "message";
    else if (field === "data") {
      dataBytes += Buffer.byteLength(value, "utf8");
      if (dataBytes > MAX_SSE_FRAME_BYTES) {
        throw new Error("MCP SSE event exceeded 16 MiB limit.");
      }
      dataLines.push(value);
    }
    return undefined;
  };

  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      buffer += decoder.decode(chunk, { stream: true });
      if (buffer.length > MAX_SSE_FRAME_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("MCP SSE line exceeded 16 MiB limit.");
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const emitted = flushLine(line);
        if (emitted) yield emitted;
        newline = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const emitted = flushLine(buffer);
    if (emitted) yield emitted;
  }
  const trailing = flushLine("");
  if (trailing) yield trailing;
}

function unwrapJsonRpcResponse(parsed: Record<string, unknown>): unknown {
  if (parsed.error && typeof parsed.error === "object") {
    const errObj = parsed.error as { code?: unknown; message?: unknown };
    throw new Error(`MCP error (${String(errObj.code ?? "rpc")}): ${safeDiagnostic(String(errObj.message ?? "Unknown MCP error"))}`);
  }
  return parsed.result;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortError(signal.reason);
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(reason === undefined ? "MCP HTTP request aborted." : String(reason));
  err.name = "AbortError";
  return err;
}
