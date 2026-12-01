import { access, mkdtemp, mkdir, readFile, rm, stat, writeFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/credentials/store.js";
import { CredentialService } from "../src/credentials/service.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";
import { ToolExecutor } from "../src/runtime/tool-executor.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import type { JsonObject } from "../src/core/types.js";

const roots: string[] = [], instances: BuiltinTools[] = [], restore: (() => void)[] = [];
const online = process.env.SANCHO_TEST_DEVELOPMENT_NETWORK === "1";
afterEach(async () => {
  for (const tools of instances.splice(0)) { await tools.sandbox.stop(); tools.credentials.close(); }
  restore.splice(0).forEach((fn) => fn());
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-dev-test-"))); roots.push(root);
  const cwd = join(root, "workspace"), home = join(root, "fake-home"), control = join(root, "control");
  await mkdir(cwd); await mkdir(home); await mkdir(control);
  const store = new CredentialStore(control, { get: async () => Buffer.alloc(32, 19) });
  const secret = "synthetic-managed-secret-29854";
  await store.save({ id: "test", label: "test only", workspace: cwd, env: "TEST_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://example.com/", methods: ["GET"], secret });
  // Never use real user secrets, npmrc or proxy credentials in install tests.
  const parent = process.env;
  // CI installs pnpm separately from Node. Preserve only its executable directory,
  // not the caller's entire environment or package-manager configuration.
  const pnpmBin = online ? dirname(execFileSync("/usr/bin/which", ["pnpm"], { encoding: "utf8" }).trim()) : undefined;
  const toolPath = [dirname(process.execPath), pnpmBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].filter(Boolean).join(":");
  process.env = { PATH: toolPath, HOME: home, LANG: "en_US.UTF-8", DEV_FLAG: "inherited", TEST_TOKEN: secret, ALIAS_TOKEN: secret };
  restore.push(() => { process.env = parent; });
  const tools = new BuiltinTools({ homeDirectory: control, credentials: new CredentialService(store) }); instances.push(tools);
  const policy = new SessionPermissionPolicy("test", cwd);
  // Explicit fixture opt-in for the host's Fake-IP system proxy. Production defaults remain strict.
  policy.setRules({ version: 1, rules: [] });
  const approvals: { network: unknown; explicit: boolean }[] = [];
  const run = async (command: string, args: JsonObject = {}, approved = true) => {
    const batch = await new ToolExecutor({ tools, permissionPolicy: policy, sessionId: "test", runId: "test", context: { cwd, approve: async (_call, _description, context) => {
      approvals.push({ network: context?.normalizedCall.normalizedArgs.network, explicit: context?.requireExplicit === true }); return approved;
    } } }).execute([{ callId: "dev", name: "run_command", rawArguments: "", arguments: { command, ...args } }]);
    return batch.results[0]!;
  };
  return { root, cwd, home, control, tools, policy, run, approvals, secret };
}

describe.skipIf(process.platform !== "darwin")("development workflows through real approvals + MXC", () => {
  it("runs the macOS Git and Python shims using the selected developer tools", async ({ skip }) => {
    try {
      const developer = execFileSync("/usr/bin/xcode-select", ["-p"], {
        encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      await access(join(developer, "usr/lib/libxcrun.dylib"));
    } catch {
      skip(true, "The host has no selected Xcode or Command Line Tools with libxcrun.");
      return;
    }
    const f = await fixture();
    const globalGitConfig = join(f.home, ".gitconfig");
    await writeFile(globalGitConfig, "[user]\n\tname = untrusted-global-fixture\n");
    const result = await f.run("/usr/bin/git --version && /usr/bin/python3 --version && /usr/bin/curl --version");
    expect(result.ok, result.output).toBe(true);
    expect(result.output).toMatch(/^git version \d+\./m);
    expect(result.output).toMatch(/^Python 3\./m);
    expect(result.output).toMatch(/^curl \d+\./m);
    const config = await f.run("/usr/bin/git config --global --list");
    expect(config.ok, config.output).toBe(true);
    expect(config.output).not.toContain("untrusted-global-fixture");
    expect(await readFile(globalGitConfig, "utf8")).toContain("untrusted-global-fixture");
    const childRepository = await f.run("/usr/bin/git init --quiet nested && /usr/bin/git -C nested status --porcelain");
    expect(childRepository.ok, childRepository.output).toBe(true);
    await access(join(f.cwd, "nested", ".git", "HEAD"));
  }, 15_000);

  it("runs the installed Rustup proxies and checks a dependency-free Cargo project offline", async ({ skip }) => {
    const hostPath = process.env.PATH ?? "/usr/bin:/bin";
    const rustupHome = process.env.RUSTUP_HOME ?? join(homedir(), ".rustup");
    const f = await fixture();
    try {
      const rustup = execFileSync("/usr/bin/which", ["rustup"], { env: { PATH: hostPath }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const rustupStat = await stat(rustup);
      const bin = dirname(rustup);
      const commands = await Promise.all([stat(join(bin, "rustc")), stat(join(bin, "cargo"))]);
      if (commands.some(command => command.dev !== rustupStat.dev || command.ino !== rustupStat.ino)) {
        skip(true, "The host Rustup installation has no rustc and cargo proxies.");
        return;
      }
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUSTUP_HOME: rustupHome, CARGO_HOME: join(f.cwd, "cargo-home") };
      const active = execFileSync(rustup, ["show", "active-toolchain"], {
        cwd: f.cwd, env: { ...env, RUSTUP_AUTO_INSTALL: "0" }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      }).trim().split(/\s+/)[0]!;
      await Promise.all([access(join(rustupHome, "toolchains", active, "bin", "rustc")), access(join(rustupHome, "toolchains", active, "bin", "cargo"))]);
      process.env = env;
    } catch {
      skip(true, "The host has no active, installed Rustup toolchain with Rust and Cargo.");
      return;
    }
    await mkdir(join(f.cwd, "src"));
    await writeFile(join(f.cwd, "Cargo.toml"), '[package]\nname = "sancho-rust-fixture"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeFile(join(f.cwd, "src", "main.rs"), "fn main() {}\n");
    const result = await f.run("rustc --version && cargo --version && cargo check --offline");
    expect(result.ok, result.output).toBe(true);
    expect(result.output).toMatch(/^rustc \d+\./m);
    expect(result.output).toMatch(/^cargo \d+\./m);
  }, 15_000);

  it("inherits development values and masks enrolled env/aliases without requesting credentials", async () => {
    const f = await fixture();
    const result = await f.run("node -e 'console.log(JSON.stringify({flag:process.env.DEV_FLAG,home:process.env.HOME,token:process.env.TEST_TOKEN,alias:process.env.ALIAS_TOKEN}))'");
    expect(result.ok, result.output).toBe(true);
    expect(JSON.parse(result.output)).toMatchObject({ flag: "inherited", home: f.home });
    expect(result.output).toContain("sancho_unapproved_"); expect(result.output).not.toContain(f.secret);
  });
  it("runs npm scripts and a loopback-bound dev server; stops it and denies Unix sockets", async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, "package.json"), JSON.stringify({ name: "sancho-dev-fixture", version: "1.0.0", scripts: { dev: "node server.cjs" } }));
    await writeFile(join(f.cwd, "server.cjs"), "const fs=require('fs');require('http').createServer((q,s)=>s.end('sancho-dev-ok')).listen(0,'127.0.0.1',function(){fs.writeFileSync('port.txt',String(this.address().port));});");
    const result = await f.run("npm run dev", { network: "server", background: true });
    expect(result.ok, result.output).toBe(true);
    await expect.poll(async () => readFile(join(f.cwd, "port.txt"), "utf8").catch(() => ""), { timeout: 10_000 }).not.toBe("");
    const port = Number(await readFile(join(f.cwd, "port.txt"), "utf8"));
    expect(await (await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) })).text()).toBe("sancho-dev-ok");
    expect(f.approvals.at(-1)).toEqual({ network: "server", explicit: true });
    const noListen = await f.run("node -e 'require(\"net\").createServer().listen(0,\"127.0.0.1\",()=>process.exit(0)).on(\"error\",()=>process.exit(42))'", { network: "outbound", timeout_ms: 2000 });
    expect(noListen.ok, noListen.output).toBe(false);
    const server = createServer((socket) => socket.end());
    const path = join(f.cwd, "host.sock"); await new Promise<void>((done) => server.listen(path, done));
    try {
      const unix = await f.run(`node -e 'require("net").connect(${JSON.stringify(path)}).on("connect",()=>process.exit(0)).on("error",()=>process.exit(42))'`, { network: "outbound", timeout_ms: 2000 });
      expect(unix.ok).toBe(false);
    } finally { await new Promise<void>((done) => server.close(() => done())); }
    await f.tools.sandbox.stop();
    await expect(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
  }, 30_000);
  it.skipIf(!online)("installs a pinned registry dependency, runs lifecycle scripts under MXC and reuses npm cache offline", async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, "package.json"), JSON.stringify({ name: "sancho-install-fixture", version: "1.0.0", scripts: { postinstall: "node postinstall.cjs" }, dependencies: { "is-number": "7.0.0" } }));
    await writeFile(join(f.cwd, "postinstall.cjs"), `const fs=require('fs');let blocked=false;try{fs.writeFileSync(${JSON.stringify(join(f.root, "escape.txt"))},'bad')}catch{blocked=true}if(!blocked)process.exit(42);fs.writeFileSync('installed.txt',process.env.DEV_FLAG);`);
    const denied = await f.run("npm install --no-audit --no-fund --registry=https://registry.npmjs.org", { network: "outbound" }, false);
    expect(denied.ok).toBe(false);
    const installed = await f.run("npm install --no-audit --no-fund --fetch-retries=0 --fetch-timeout=20000 --registry=https://registry.npmjs.org", { network: "outbound", timeout_ms: 60000 });
    expect(installed.ok, installed.output).toBe(true);
    expect(await readFile(join(f.cwd, "installed.txt"), "utf8")).toBe("inherited");
    expect(f.approvals.at(-1)).toEqual({ network: "outbound", explicit: true });
    expect((await f.run("node -e 'if(!require(\"is-number\")(42))process.exit(1)' ")).ok).toBe(true);
    // Remove only this test dependency; keep the package-manager cache.
    await rm(join(f.cwd, "node_modules/is-number"), { recursive: true });
    const cached = await f.run("npm install --offline --no-audit --no-fund --registry=https://registry.npmjs.org");
    expect(cached.ok, cached.output).toBe(true);
    await expect(readFile(join(f.root, "escape.txt"))).rejects.toThrow();
  }, 150_000);
  it("binds network permission to the approved call and rejects direct egress plus a credential proxy", async () => {
    const f = await fixture();
    const call = { callId: "test", name: "run_command", rawArguments: "", arguments: { command: "echo ok", network: "outbound" } };
    const normalized = await f.tools.normalizeToolCall(call, { cwd: f.cwd, sessionId: "test", runId: "test" });
    expect(f.policy.canGrantCommand(normalized)).toBe(false);
    const decision = f.policy.check(normalized, { sessionId: "test", runId: "test", profile: "workspace-write" });
    const changed = await f.tools.execute({ ...call, arguments: { ...call.arguments, network: "server" } }, { cwd: f.cwd, approve: async () => true }, normalized, decision);
    expect(changed.ok).toBe(false);
    expect((await f.run("echo no", { credentials: ["test"], network: "outbound" })).ok).toBe(false);
  });
  it.skipIf(!online)("installs with pnpm using a project-local persistent store", async () => {
    const f = await fixture();
    await writeFile(join(f.cwd, "package.json"), JSON.stringify({ name: "sancho-pnpm-fixture", version: "1.0.0", dependencies: { "is-number": "7.0.0" } }));
    const install = await f.run("pnpm install --fetch-retries=0 --fetch-timeout=20000 --registry=https://registry.npmjs.org", { network: "outbound", timeout_ms: 60000 });
    expect(install.ok, install.output).toBe(true);
    expect((await f.run("node -e 'if(!require(\"is-number\")(42))process.exit(1)' ")).ok).toBe(true);
    const offline = await f.run("pnpm install --offline --registry=https://registry.npmjs.org");
    expect(offline.ok, offline.output).toBe(true);
  }, 90_000);
});
