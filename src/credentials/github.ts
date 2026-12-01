import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";
import { ProxyAgent, fetch as proxyFetch } from "undici";
import { credentialUpstream, type CredentialUpstream } from "./upstream.js";
import { permits, redact, type CredentialRecord } from "./store.js";

const blocked = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["192.0.0.0", 24], ["192.0.2.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) blocked.addSubnet(address, prefix, "ipv4");
export function publicIPv4(address: string): boolean { return /^\d+\.\d+\.\d+\.\d+$/.test(address) && !blocked.check(address, "ipv4"); }
export interface GitHubIssueInput { credential: string; repository: string; action: "list" | "create"; title?: string; body?: string }
export function githubRequest(input: GitHubIssueInput): { url: URL; method: string; body?: string } {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) || input.repository.split("/").some((part) => part === "." || part === "..")) throw new Error("repository must use the owner/repo format.");
  if (!["list", "create"].includes(input.action)) throw new Error("The supported issue actions are list and create.");
  if (input.action === "create" && (!input.title?.trim() || input.title.length > 256 || (input.body?.length ?? 0) > 20_000)) throw new Error("The issue title or body is invalid.");
  return { url: new URL(`https://api.github.com/repos/${input.repository}/issues${input.action === "list" ? "?per_page=20" : ""}`), method: input.action === "list" ? "GET" : "POST", ...(input.action === "create" ? { body: JSON.stringify({ title: input.title, body: input.body ?? "" }) } : {}) };
}

/** Fixed GitHub operation, no caller-controlled host, redirect or arbitrary headers. */
export async function githubIssues(input: GitHubIssueInput, credential: CredentialRecord, signal?: AbortSignal, enforcedUpstream?: CredentialUpstream): Promise<string> {
  const spec = githubRequest(input);
  if (!permits(credential, spec.url, spec.method) || credential.header.toLowerCase() !== "authorization") throw new Error("The credential does not authorize this GitHub repository, HTTP method, or authentication header.");
  const upstream = enforcedUpstream ?? await credentialUpstream([spec.url.href]);
  const body = upstream ? await viaProxy(upstream, spec, credential, signal) : await new Promise<string>((resolveResult, reject) => {
    const req = request(spec.url, {
      method: spec.method, agent: false, ...(signal ? { signal } : {}), timeout: 30_000,
      headers: { authorization: credential.prefix + credential.secret, accept: "application/vnd.github+json", "user-agent": "Sancho", "content-type": "application/json", "x-github-api-version": "2022-11-28" },
      lookup: (hostname, options, callback) => lookup(hostname, { family: 4, all: true }, (error, addresses) => {
        if (error || !addresses.length || addresses.some((item) => !publicIPv4(item.address))) { callback(new Error("DNS resolved GitHub to a nonpublic address."), [], 4); return; }
        if (options.all) callback(null, addresses); else callback(null, addresses[0]!.address, 4);
      }),
    }, (res) => {
      if ((res.statusCode ?? 500) >= 300) { res.resume(); reject(new Error(`The GitHub request failed (HTTP ${res.statusCode}). Redirects and automatic retries of write operations are disabled.`)); return; }
      const chunks: Buffer[] = []; let bytes = 0;
      res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) req.destroy(new Error("The GitHub response exceeded the size limit.")); else chunks.push(chunk); });
      res.on("end", () => resolveResult(Buffer.concat(chunks).toString()));
      res.on("error", () => reject(new Error("The GitHub response was incomplete. The outcome of a write may be unknown. Verify it before retrying.")));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => reject(new Error("The GitHub connection failed or was cancelled. The outcome of a write may be unknown. Verify it before retrying.")));
    req.end(spec.body);
  });
  const parsed: unknown = JSON.parse(redact(body, [credential.secret]));
  const project = (value: unknown) => {
    const item = value as Record<string, unknown>;
    return { number: item.number, title: item.title, url: item.html_url, state: item.state };
  };
  return JSON.stringify(Array.isArray(parsed) ? parsed.map(project) : project(parsed));
}

async function viaProxy(upstream: CredentialUpstream, spec: ReturnType<typeof githubRequest>, credential: CredentialRecord, signal?: AbortSignal): Promise<string> {
  const dispatcher = new ProxyAgent({ uri: upstream.url, ...(upstream.auth ? { token: `Basic ${Buffer.from(upstream.auth).toString("base64")}` } : {}), connect: { timeout: 10_000 } });
  try {
    const response = await proxyFetch(spec.url, { dispatcher, method: spec.method, redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
      headers: { authorization: credential.prefix + credential.secret, accept: "application/vnd.github+json", "user-agent": "Sancho", "content-type": "application/json", "x-github-api-version": "2022-11-28" }, ...(spec.body ? { body: spec.body } : {}) });
    if (response.status >= 300) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    const chunks: Uint8Array[] = []; let bytes = 0;
    for await (const chunk of response.body ?? []) { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) throw new Error("response too large"); chunks.push(chunk); }
    return Buffer.concat(chunks).toString();
  } catch { throw new Error("The GitHub request failed or was cancelled. Redirects and automatic retries of write operations are disabled. Verify the remote outcome before retrying."); }
  finally { await dispatcher.destroy(); }
}
