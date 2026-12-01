import { Agent, EnvHttpProxyAgent, type Dispatcher } from "undici";
import { runtimeNetworkEnvironment } from "./proxy-environment.js";

/** Explicit per-request dispatcher; never silently fall back from a proxy to direct. */
export class SubscriptionNetwork {
  private current: { key: string; dispatcher: Dispatcher } | undefined;
  constructor(private readonly environment = () => runtimeNetworkEnvironment()) {}

  async route(): Promise<string> {
    return (await this.routeLabels()).route;
  }

  async routeLabels(): Promise<{ route: string; englishRoute: string }> {
    const env = await this.environment();
    if (env.NODE_USE_ENV_PROXY === "0") return { route: "直连（已显式关闭代理）", englishRoute: "Direct (proxy explicitly disabled)" };
    const proxy = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
    if (!proxy) return { route: "直连（未检测到 HTTP/HTTPS 代理）", englishRoute: "Direct (no HTTP/HTTPS proxy found)" };
    const url = new URL(proxy);
    // Never send proxy passwords or query parameters to the renderer.
    const endpoint = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    const hasBypass = Boolean(env.no_proxy || env.NO_PROXY);
    return { route: `代理 ${endpoint}${hasBypass ? "（含绕过规则）" : ""}`, englishRoute: `Proxy ${endpoint}${hasBypass ? " (with bypass rules)" : ""}` };
  }

  readonly fetch: typeof fetch = (input, init) => this.request(input, init, 15_000);
  // Images are non-streaming and may take minutes before response headers.
  // Keep the connection deadline, honor cancellation, and do not time out a generation after 15s.
  readonly fetchImage: typeof fetch = (input, init) => this.request(input, init);

  private async request(input: Parameters<typeof fetch>[0], init?: RequestInit, headerTimeoutMs?: number): Promise<Response> {
    const env = await this.environment();
    const httpProxy = env.http_proxy || env.HTTP_PROXY || "";
    const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy;
    const noProxy = env.no_proxy ?? env.NO_PROXY ?? "";
    const direct = env.NODE_USE_ENV_PROXY === "0" || (!httpProxy && !httpsProxy);
    const key = JSON.stringify([direct, httpProxy, httpsProxy, noProxy]);
    if (this.current?.key !== key) {
      const previous = this.current;
      this.current = {
        key,
        dispatcher: direct ? new Agent({ connect: { timeout: 10_000 } })
          : new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy, connect: { timeout: 10_000 } }),
      };
      // Graceful close waits for in-flight streams; other panes keep their current route.
      void previous?.dispatcher.close().catch(() => undefined);
    }
    const inheritedSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const deadline = new AbortController();
    const timer = headerTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(new DOMException("Connection timed out", "TimeoutError")), headerTimeoutMs);
    const signal = inheritedSignal ? AbortSignal.any([inheritedSignal, deadline.signal]) : deadline.signal;
    try {
      return await globalThis.fetch(input, { ...init, dispatcher: this.current.dispatcher, signal } as RequestInit);
    } finally {
      // A reply may stream for minutes; only impose the deadline until headers arrive.
      if (timer) clearTimeout(timer);
    }
  }

  async close(): Promise<void> { await this.current?.dispatcher.close(); }
}

export const subscriptionNetwork = new SubscriptionNetwork();
