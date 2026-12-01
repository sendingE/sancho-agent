import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Resolve afresh: Finder and long-lived hosts must not depend on shell setup. */
export async function runtimeNetworkEnvironment(
  inherited: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  readSystemProxy: () => Promise<string> = async () =>
    (await execFileAsync("/usr/sbin/scutil", ["--proxy"], { timeout: 3000, maxBuffer: 128 * 1024 })).stdout,
): Promise<NodeJS.ProcessEnv> {
  const environment = { ...inherited };
  const explicitlyConfigured = Boolean(environment.HTTPS_PROXY || environment.https_proxy || environment.HTTP_PROXY || environment.http_proxy);
  // Respect an explicit opt-out or proxy override, including its NO_PROXY list.
  if (platform === "darwin" && !explicitlyConfigured && environment.NODE_USE_ENV_PROXY !== "0") {
    const system = parseSystemProxy(await readSystemProxy());
    if (system.https) environment.HTTPS_PROXY = system.https;
    if (system.http) environment.HTTP_PROXY = system.http;
  }
  if (environment.NODE_USE_ENV_PROXY === undefined && (environment.HTTPS_PROXY || environment.https_proxy || environment.HTTP_PROXY || environment.http_proxy)) {
    environment.NODE_USE_ENV_PROXY = "1";
  }
  return environment;
}

export function parseSystemProxy(text: string): { http?: string; https?: string } {
  const options = new Map<string, string>();
  let depth = 0;
  for (const line of text.split("\n")) {
    if (depth === 1) {
      const match = /^\s*(\w+)\s*:\s*(.*?)\s*$/.exec(line);
      if (match?.[1] && match[2]) options.set(match[1], match[2]);
    }
    depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
  }
  if (options.get("ProxyAutoConfigEnable") === "1") {
    throw new Error("A macOS PAC proxy is configured. Set an explicit HTTPS_PROXY for Sancho; automatic PAC resolution is not supported yet.");
  }
  const result: { http?: string; https?: string } = {};
  for (const [scheme, key] of [["http", "HTTP"], ["https", "HTTPS"]] as const) {
    if (options.get(`${key}Enable`) !== "1") continue;
    const host = options.get(`${key}Proxy`) ?? "";
    const port = Number(options.get(`${key}Port`));
    if (!/^[A-Za-z0-9._:\[\]-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`macOS ${key} proxy address is invalid.`);
    }
    const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    // macOS Secure Web Proxy uses HTTP CONNECT, not TLS to the proxy itself.
    result[scheme] = `http://${authority}:${port}`;
  }
  if (!result.http && !result.https && options.get("SOCKSEnable") === "1") {
    throw new Error("Only a macOS SOCKS proxy is enabled. Enable its HTTP/HTTPS proxy port for Sancho.");
  }
  return result;
}
