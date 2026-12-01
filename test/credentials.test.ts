import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialStore, permits, redact, type CredentialInput } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { githubRequest, publicIPv4 } from "../src/credentials/github.js";
import { appendSeatbeltRules } from "../src/sandbox/seatbelt-profile.js";
import { credentialUpstream } from "../src/credentials/upstream.js";

const roots: string[] = [], services: CredentialService[] = [];
afterEach(async () => { services.splice(0).forEach((service) => service.close()); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sancho-credentials-test-")); roots.push(root);
  const cwd = join(root, "workspace"); await mkdir(cwd);
  const store = new CredentialStore(join(root, "control"), { get: async () => Buffer.alloc(32, 7) });
  const input: CredentialInput = { id: "github", label: "Work GitHub", workspace: cwd, env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://api.github.com/repos/acme/demo/", methods: ["GET"], secret: "test-only-credential-93822" };
  const service = new CredentialService(store); services.push(service);
  return { root, cwd, store, input, service };
}
describe("credential vault and boundaries", () => {
  it("masks managed names and known aliases across workspaces, leaving ordinary env intact", async () => {
    const f = await fixture(); await f.store.save(f.input);
    const parent = { PATH: "/usr/bin", GH_TOKEN: "stale-local-value", TOKEN_ALIAS: f.input.secret, URL: `https://example.com/?key=${encodeURIComponent(f.input.secret)}`, UNMANAGED_TOKEN: "unmanaged-test-value" };
    const safe = await f.store.protectEnvironment(parent);
    expect(safe.PATH).toBe(parent.PATH);
    expect(safe.UNMANAGED_TOKEN).toBe(parent.UNMANAGED_TOKEN);
    expect(safe.GH_TOKEN).toMatch(/^sancho_unapproved_/);
    expect(safe.TOKEN_ALIAS).toMatch(/^sancho_unapproved_/);
    expect(JSON.stringify(safe)).not.toContain(f.input.secret);
    expect(parent.TOKEN_ALIAS).toBe(f.input.secret);
  });
  it("encrypts storage, lists metadata only, binds workspace and invalidates rotations", async () => {
    const f = await fixture(); const metadata = await f.store.save(f.input);
    expect(JSON.stringify(await f.store.list())).not.toContain(f.input.secret);
    expect(await readFile(join(f.store.directory, "vault.json"), "utf8")).not.toContain(f.input.secret);
    expect((await f.store.get("github", f.cwd, metadata.revision)).secret).toBe(f.input.secret);
    await expect(f.store.get("github", f.root)).rejects.toThrow("belongs to a different workspace");
    await expect(f.store.save({ ...f.input, workspace: f.root })).rejects.toThrow("a different workspace");
    await f.store.save({ ...f.input, secret: "rotated-test-token-55555" });
    await expect(f.store.get("github", f.cwd, metadata.revision)).rejects.toThrow("has changed");
    await f.store.remove("github"); expect(await f.store.list()).toEqual([]);
  });
  it("fails closed on ciphertext tampering", async () => {
    const f = await fixture(); await f.store.save(f.input);
    const path = join(f.store.directory, "vault.json");
    const value = JSON.parse(await readFile(path, "utf8")); value.tag = Buffer.alloc(16).toString("base64");
    await writeFile(path, JSON.stringify(value)); await expect(f.store.list()).rejects.toThrow("Could not decrypt the credential vault");
    await expect(f.store.protectEnvironment({ GH_TOKEN: "test-parent-value" })).rejects.toThrow("Could not decrypt the credential vault");
  });
  it("keeps the proxy installation outside credential workspaces", async () => {
    const f = await fixture(); await f.store.save(f.input);
    const directory = join(f.cwd, "venv", "bin"); await mkdir(directory, { recursive: true });
    const binary = join(directory, "mitmdump"); await writeFile(binary, "test fixture"); await chmod(binary, 0o700);
    await expect(f.store.setProxyPath(binary)).rejects.toThrow("outside the credential workspace");
    expect(await f.store.proxyPath()).toBeUndefined();
  });
  it("revokes active credential use and rejects an outdated revision", async () => {
    const f = await fixture(); const metadata = await f.store.save(f.input);
    let started!: () => void;
    const ready = new Promise<void>((done) => { started = done; });
    const use = f.service.withRecords([metadata.id], f.cwd, [metadata.revision], undefined, async (_records, signal) => {
      started();
      await new Promise<void>((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
    });
    const stopped = expect(use).rejects.toThrow("approval was revoked");
    await ready; f.service.cancelAll(); await stopped;
    await f.store.save(f.input);
    await expect(f.service.withRecords([metadata.id], f.cwd, [metadata.revision], undefined, async () => { throw new Error("must not run"); })).rejects.toThrow("has changed");
  });
  it("rejects unsafe scopes, secret formats and environment controls", async () => {
    const f = await fixture();
    for (const change of [{ env: "NODE_OPTIONS" }, { env: "HTTPS_PROXY" }, { target: "http://api.github.com/" }, { target: "https://127.0.0.1/" }, { target: "https://x.local/" }, { target: "https://api.github.com:444/" }, { header: "Host" }, { header: "Cookie" }, { methods: [] }, { secret: "token\nInjected: true" }]) await expect(f.store.save({ ...f.input, ...change })).rejects.toThrow();
    const record = await f.store.save(f.input);
    expect(permits(record, new URL("https://api.github.com/repos/acme/demo/issues"), "GET")).toBe(true);
    for (const url of ["https://api.github.com/repos/acme/other/issues", "https://api.github.com.evil.test/repos/acme/demo/", "https://api.github.com/repos/acme/demo/../other/", "https://api.github.com/repos/acme/demo/%2fother"]) expect(permits(record, new URL(url), "GET")).toBe(false);
    expect(permits(record, new URL("https://api.github.com/repos/acme/demo/issues"), "POST")).toBe(false);
  });
  it("redacts raw, URL and base64 echoes", () => {
    const token = "fake+token/12345";
    expect(redact([token, encodeURIComponent(token), Buffer.from(token).toString("base64")].join(" "), [token])).toBe("[REDACTED] [REDACTED] [REDACTED]");
  });
  it("constrains trusted GitHub operations and public DNS", () => {
    expect(githubRequest({ credential: "x", repository: "acme/demo", action: "list" }).url.origin).toBe("https://api.github.com");
    expect(() => githubRequest({ credential: "x", repository: "../evil", action: "list" })).toThrow();
    for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.0.1", "::1", "100.100.100.200"]) expect(publicIPv4(ip)).toBe(false);
    expect(publicIPv4("1.1.1.1")).toBe(true);
  });
  it("forces explicit per-call credential approval even under an allow policy, without leaking secrets", async () => {
    const f = await fixture(); await f.store.save(f.input);
    const tools = new BuiltinTools({ credentials: f.service });
    const call = { callId: "test", name: "run_command", arguments: { command: 'echo "$GH_TOKEN"', credentials: ["github"] }, rawArguments: "" };
    const normalized = await tools.normalizeToolCall(call, { cwd: f.cwd, sessionId: "s", runId: "r" });
    const policy = new SessionPermissionPolicy("s", normalized.cwd);
    expect(policy.canGrantCommand(normalized)).toBe(false);
    let explicit = false;
    const batch = await new ToolExecutor({ tools, sessionId: "s", runId: "r", permissionPolicy: { version: policy.version, check: (entry, context) => { const decision = policy.check(entry, context); return decision.outcome === "ask" ? { ...decision, outcome: "allow" } : decision; } }, context: { cwd: f.cwd, approve: async (_call, description, context) => { explicit = context?.requireExplicit === true; expect(description).toContain(f.input.target); expect(description).not.toContain(f.input.secret); return false; } } }).execute([call]);
    expect(explicit).toBe(true); expect(batch.results[0]?.output).toBe("Denied by the user.");
    expect(JSON.stringify(normalized)).not.toContain(f.input.secret);
  });
  it("rejects stale approvals, missing proxy, and background credential requests", async () => {
    const f = await fixture(); await f.store.save(f.input);
    const tools = new BuiltinTools({ credentials: f.service });
    const base = { callId: "test", name: "run_command", arguments: { command: "echo ok", credentials: ["github"] }, rawArguments: "" };
    const run = (approve: () => Promise<boolean>) => new ToolExecutor({ tools, context: { cwd: f.cwd, approve } }).execute([base]);
    expect((await run(async () => true)).results[0]?.output).toContain("mitmdump");
    expect((await run(async () => { await f.store.save(f.input); return true; })).results[0]?.output).toContain("changed");
    const bad = await tools.normalizeToolCall({ ...base, arguments: { ...base.arguments, background: true } }, { cwd: f.cwd, sessionId: "s", runId: "r" });
    expect(bad.validationErrors.join()).toContain("Background commands that use credentials are unsupported");
  });
  it("retains deny-by-default Seatbelt except the single broker port", () => {
    const base = "(version 1)\n(deny default)\n";
    const paths = { readonlyPaths: [], readwritePaths: [], deniedPaths: [] };
    expect(appendSeatbeltRules(base, paths, {})).not.toContain("allow network");
    expect(appendSeatbeltRules(base, paths, { proxyPort: 48291 })).toContain('(remote tcp "localhost:48291")');
    expect(() => appendSeatbeltRules(base, paths, { proxyPort: -1 })).toThrow();
  });
  it("uses only host-selected upstream routes and honors NO_PROXY", async () => {
    const proxy = new URL("http://127.0.0.1:7890"); proxy.username = "proxy-user"; proxy.password = "proxy-password";
    const env = { HTTPS_PROXY: proxy.href };
    const route = await credentialUpstream(["https://api.github.com/"], env);
    expect(route?.url).toBe("http://127.0.0.1:7890"); expect(route?.auth).toBe("proxy-user:proxy-password");
    const twoProxies = { ...env, HTTP_PROXY: "http://127.0.0.1:8080" };
    expect(await credentialUpstream(["http://example.com/"], twoProxies)).toMatchObject({ port: 8080 });
    expect(await credentialUpstream(["https://example.com/"], twoProxies)).toMatchObject({ port: 7890 });
    expect(await credentialUpstream(["https://api.github.com/"], { ...env, NO_PROXY: "github.com" })).toBeUndefined();
    expect(await credentialUpstream(["https://api.github.com:8443/"], { ...env, NO_PROXY: "github.com:8443" })).toBeUndefined();
    expect(await credentialUpstream(["https://api.github.com:8443/"], { ...env, NO_PROXY: "github.com:443" })).toEqual(route);
    expect(await credentialUpstream(["https://[::1]:8443/"], { ...env, NO_PROXY: "[::1]:8443" })).toBeUndefined();
    expect(await credentialUpstream(["https://api.github.com/"], { ...env, NODE_USE_ENV_PROXY: "0" })).toBeUndefined();
    await expect(credentialUpstream(["https://api.github.com/", "https://example.com/"], { ...env, NO_PROXY: "example.com" })).rejects.toThrow("mix proxied and direct");
  });
});
