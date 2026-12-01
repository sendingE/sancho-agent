import { runtimeNetworkEnvironment } from "../network/proxy-environment.js";

export interface CredentialUpstream { url: string; host: string; port: number; auth?: string }
/** Inherit only the user's transport choice, never the workload's environment. */
export async function credentialUpstream(targets: string[], environment?: NodeJS.ProcessEnv): Promise<CredentialUpstream | undefined> {
  const env = environment ?? await runtimeNetworkEnvironment();
  if (env.NODE_USE_ENV_PROXY === "0") return undefined;
  const httpProxy = env.http_proxy || env.HTTP_PROXY;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY;
  const destinations = targets.map((target) => new URL(target));
  // One egress request addresses one origin. For a legacy multi-target
  // credential lease, keep the existing single upstream for the batch.
  const isHttp = destinations.length === 1 && destinations[0]?.protocol === "http:";
  const configured = isHttp ? httpProxy || httpsProxy : httpsProxy || httpProxy;
  if (!configured) return undefined;
  const exceptions = (env.no_proxy ?? env.NO_PROXY ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  const bypass = destinations.map((url) => {
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return exceptions.some((entry) => {
      if (entry === "*") return true;
      const authority = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry) ?? /^([^:]+)(?::(\d+))?$/.exec(entry);
      if (authority?.[2] && authority[2] !== port) return false;
      const domain = (authority?.[1] ?? entry).replace(/^\*?\./, "").replace(/\.$/, "");
      return host === domain || host.endsWith(`.${domain}`);
    });
  });
  if (bypass.every(Boolean)) return undefined;
  if (bypass.some(Boolean)) throw new Error("These credential targets mix proxied and direct NO_PROXY routes. Use separate calls.");
  const proxy = new URL(configured);
  if (!["http:", "https:"].includes(proxy.protocol) || proxy.search || proxy.hash || proxy.pathname !== "/") throw new Error("Credential traffic supports HTTP or HTTPS upstream proxies only.");
  const auth = proxy.username || proxy.password ? `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}` : undefined;
  if (auth && /[\r\n]/.test(auth)) throw new Error("The upstream proxy authentication format is invalid.");
  proxy.username = ""; proxy.password = "";
  return { url: proxy.href.replace(/\/$/, ""), host: proxy.hostname, port: Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)), ...(auth ? { auth } : {}) };
}
