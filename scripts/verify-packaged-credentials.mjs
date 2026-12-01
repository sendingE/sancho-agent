// Headless: ELECTRON_RUN_AS_NODE=1 <candidate App executable> this-script <app.asar>.
// Synthetic vault only. Never configure a proxy path or use an external runtime.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.env.SANCHO_TEST_MITMDUMP, undefined, "Bundled acceptance must not configure an external runtime");
const asar = resolve(process.argv[2]);
assert.ok(asar.endsWith("/Contents/Resources/app.asar"));
const contents = dirname(dirname(asar));
const load = path => import(pathToFileURL(join(asar, "dist", path)).href);
const { CredentialStore } = await load("credentials/store.js");
const { CredentialService } = await load("credentials/service.js");
const { BuiltinTools } = await load("tools/builtin-tools.js");
const { ToolExecutor } = await load("runtime/tool-executor.js");
const { startCredentialProxy } = await load("credentials/proxy.js");
const { shellQuote } = await load("sandbox/mxc-executor.js");
const root = await mkdtemp(join(tmpdir(), "sancho-bundled-credentials-"));
const cwd = join(root, "workspace"); await mkdir(cwd);
const home = join(root, "home");
const credentials = new CredentialService(new CredentialStore(home, { get: async () => Buffer.alloc(32, 17) }));
const oldPath = process.env.PATH;
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
let tools, lease;
const closed = [];
try {
  const binary = await credentials.store.proxyPath();
  assert.equal(binary, join(contents, "Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump"));
  assert.equal(await credentials.store.configuredProxyPath(), undefined);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(contents, "Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump")], { stdio: "pipe" });
  if (process.env.SANCHO_RELEASE_SIGNED === "1") {
    const signingTeam = process.env.SANCHO_RELEASE_TEAM;
    assert.match(signingTeam ?? "", /^[A-Z0-9]{10}$/, "A signed release must declare its expected Team ID");
    const { spawnSync } = await import("node:child_process");
    const details = spawnSync("/usr/bin/codesign", ["--display", "--verbose=2", binary], { encoding: "utf8" });
    assert.equal(details.status, 0); assert.match(details.stderr, new RegExp(`^TeamIdentifier=${signingTeam}$`, "m"));
    assert.match(details.stderr, /flags=.*runtime/); assert.match(details.stderr, /^Timestamp=/m);
    const entitlements = execFileSync("/usr/bin/codesign", ["--display", "--entitlements", ":-", binary], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    for (const key of ["allow-jit", "allow-unsigned-executable-memory", "disable-library-validation"]) assert.ok(entitlements.includes(`<key>com.apple.security.cs.${key}</key>`));
  }
  const version = execFileSync(binary, ["--version"], { env: { PATH: process.env.PATH, LANG: "en_US.UTF-8" }, encoding: "utf8" });
  assert.match(version, /^Mitmproxy:\s+12\.3\.1(?: binary)?$/m);
  assert.match(version, /^Python:\s+3\.13\.\d+$/m);
  const notices = join(contents, "Resources/licenses/mitmproxy");
  const inventory = JSON.parse(await readFile(join(notices, "inventory.json"), "utf8"));
  assert.ok(inventory.components.some(component => component.name === "mitmproxy-rs"));
  for (const source of inventory.correspondingSources) assert.equal(createHash("sha256").update(await readFile(join(notices, "source-archives", source.filename))).digest("hex"), source.sha256);
  const receipt = JSON.parse(await readFile(join(notices, "distribution.json"), "utf8"));
  assert.equal(receipt.python, "3.13.18");
  assert.ok(receipt.installedPackageNotices.length >= 40);
  for (const file of receipt.installedPackageNotices) assert.equal(createHash("sha256").update(await readFile(join(notices, "installed-package-notices", file.path))).digest("hex"), file.sha256);
  assert.ok((await readFile(join(notices, "Python-LICENSE.txt"))).length);
  const probe = join(root, "inventory.py");
  await writeFile(probe, `import importlib.metadata, json, pyasn1, urwid, sys, ssl\nfrom mitmproxy import ctx\ndef running():\n    print('SANCHO_FROZEN='+json.dumps({'python':sys.version.split()[0], 'pyasn1':pyasn1.__version__, 'urwid':urwid.__version__, 'openssl':ssl.OPENSSL_VERSION, 'packages':{d.metadata['Name']:d.version for d in importlib.metadata.distributions()}, 'executable':sys.executable, 'path':sys.path}), flush=True)\n    ctx.master.shutdown()\n`);
  const probed = execFileSync(binary, ["--quiet", "--listen-host", "127.0.0.1", "--listen-port", "0", "--set", `confdir=${join(root, "inventory-ca")}`, "--scripts", probe], { env: { PATH: process.env.PATH, HOME: root, LANG: "en_US.UTF-8" }, encoding: "utf8", timeout: 20_000 });
  const actual = JSON.parse(probed.split("\n").find(line => line.startsWith("SANCHO_FROZEN=")).slice("SANCHO_FROZEN=".length));
  assert.equal(actual.python, "3.13.18"); assert.equal(actual.pyasn1, "0.6.5"); assert.equal(actual.urwid, "4.0.13");
  // mitmproxy's explicit addon loader temporarily adds the script's directory.
  // It is this isolated probe directory, never the deleted build venv or PATH.
  assert.equal(actual.executable, binary); assert.ok(actual.path.every(path => path === root || path.startsWith(resolve(dirname(binary), ".."))), JSON.stringify(actual.path));
  assert.equal(actual.packages.mitmproxy, "12.3.1");
  process.stdout.write(`Frozen runtime verified: Python ${actual.python}, pyasn1 ${actual.pyasn1}, urwid ${actual.urwid}, ${Object.keys(actual.packages).length} distribution records; no build venv on sys.path.\n`);
  await credentials.store.save({ id: "bundled", label: "Synthetic packaged fixture", workspace: cwd, env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://httpbin.org/", methods: ["GET"], secret: "sancho-bundled-synthetic-token-684922" });
  tools = new BuiltinTools({ homeDirectory: home, credentials });
  const execute = tools.sandbox.execute.bind(tools.sandbox);
  tools.sandbox.execute = async options => {
    if (options.credentialProxy) closed.push(options.credentialProxy);
    return execute(options);
  };
  let approvals = 0;
  let allow = false;
  const executor = new ToolExecutor({ tools, context: { cwd, approve: async (_call, _description, context) => {
    if (context?.requireExplicit) approvals++;
    return allow;
  } } });
  const run = command => executor.execute([{ callId: crypto.randomUUID(), name: "run_command", arguments: { command, credentials: ["bundled"] }, rawArguments: "" }]).then(batch => batch.results[0]);
  const refused = await run('printf "%s" "$GH_TOKEN"');
  assert.equal(refused.ok, false);
  assert.equal(closed.length, 0);
  assert.deepEqual((await readdir(credentials.store.directory)).filter(name => name.startsWith("proxy-")), []);
  allow = true;
  const result = await run('printf "%s\\n" "$GH_TOKEN"; /bin/cat "$SSL_CERT_FILE"');
  assert.equal(result.ok, true, result.output);
  assert.match(result.output, /^sancho_[a-f0-9]{64}\n-----BEGIN CERTIFICATE-----/);
  assert.ok(!result.output.includes("sancho-bundled-synthetic-token-684922"));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].signal.aborted, true);
  const roundtrip = await run('/usr/bin/curl --max-time 20 --fail-with-body -sS -H "Authorization: Bearer $GH_TOKEN" https://httpbin.org/headers');
  assert.equal(roundtrip.ok, true, roundtrip.output);
  assert.match(roundtrip.output, /\[REDACTED\]/); assert.ok(!roundtrip.output.includes("sancho-bundled-synthetic-token-684922"));
  const denied = await run('/usr/bin/curl --max-time 5 -sS https://example.com/');
  assert.equal(denied.ok, false); assert.match(denied.output, /403/);
  const modified = await run(`printf bad > ${shellQuote(binary)}`);
  assert.equal(modified.ok, false, modified.output);
  assert.equal(await credentials.store.configuredProxyPath(), undefined);
  assert.ok(approvals >= 4, `Expected fresh explicit approvals, saw ${approvals}`);
  assert.ok(closed.every(proxy => proxy.signal.aborted));
  assert.deepEqual((await readdir(credentials.store.directory)).filter(name => name.startsWith("proxy-")), []);

  const record = await credentials.store.get("bundled", cwd);
  const abort = new AbortController();
  lease = await startCredentialProxy(binary, credentials.store.directory, [record], abort.signal);
  const pending = tools.sandbox.execute({ cwd, command: "sleep 30", writable: true, timeoutMs: 40_000, credentialProxy: lease });
  const stopped = assert.rejects(pending);
  abort.abort();
  await stopped;
  await lease.close(); lease = undefined;
  await assert.rejects(startCredentialProxy(join(root, "missing-mitmdump"), credentials.store.directory, [record]), /failed to start/);
  assert.deepEqual((await readdir(credentials.store.directory)).filter(name => name.startsWith("proxy-")), []);
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(contents, "Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump")], { stdio: "pipe" });
  if (process.env.SANCHO_QA_RECEIPT) await writeFile(process.env.SANCHO_QA_RECEIPT, JSON.stringify({ frozen: { python: actual.python, openssl: actual.openssl, packages: actual.packages }, noConfiguredPath: true, minimalPath: true, noBuildVenv: true, approvals, completedChecks: ["addon-ca-placeholder", "approval-denied-no-start", "https-injection-response-redaction", "destination-denied", "runtime-write-denied", "cancellation", "startup-failure", "cleanup"], signedRelease: process.env.SANCHO_RELEASE_SIGNED === "1" }, null, 2) + "\n");
  process.stdout.write("Bundled credential checks passed: no configured path/external runtime, real addon/CA/MXC, explicit approval, destination/write denial, cancellation, startup failure and cleanup.\n");
} finally {
  await lease?.close(); credentials.close(); await tools?.sandbox.stop();
  if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  await rm(root, { recursive: true, force: true });
}
