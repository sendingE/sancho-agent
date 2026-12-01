// Run with ELECTRON_RUN_AS_NODE=1 <packaged app executable> this-script <app.asar>.
// Isolated fixtures only; no account, model request, or installed user app changes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const resources = await realpath(resolve(process.argv[2] ?? "dist"));
const root = await mkdtemp(join(tmpdir(), "sancho-packaged-sandbox-"));
const cwd = join(root, "workspace"); await mkdir(cwd);
const { BuiltinTools } = await import(pathToFileURL(join(resources, "dist/tools/builtin-tools.js")));
const { ToolExecutor } = await import(pathToFileURL(join(resources, "dist/runtime/tool-executor.js")));
const { CredentialStore } = await import(pathToFileURL(join(resources, "dist/credentials/store.js")));
const { CredentialService } = await import(pathToFileURL(join(resources, "dist/credentials/service.js")));
const { shellQuote } = await import(pathToFileURL(join(resources, "dist/sandbox/mxc-executor.js")));
const credentials = new CredentialService(new CredentialStore(join(root, "home"), { get: async () => Buffer.alloc(32, 11) }));
const tools = new BuiltinTools({ homeDirectory: join(root, "home"), credentials });
const executor = new ToolExecutor({ tools, context: { cwd, approve: async () => true } });
const run = async (name, args) => (await executor.execute([{ callId: crypto.randomUUID(), name, arguments: args, rawArguments: JSON.stringify(args) }])).results[0];
try {
  assert.match(await readFile(join(resources.replace(/\.asar$/, ".asar.unpacked"), "dist/credentials/mitm-addon.py"), "utf8"), /class CredentialProxy/);
  const written = await run("write_file", { path: "proof.txt", content: "sandbox verified" });
  assert.equal(written.ok, true, written.output);
  assert.equal(await readFile(join(cwd, "proof.txt"), "utf8"), "sandbox verified");
  const read = await run("read_file", { path: "proof.txt" });
  assert.equal(read.ok, true, read.output); assert.match(read.output, /sandbox verified/);
  const watchScript = `
    const fs = require("node:fs");
    const deadline = setTimeout(() => process.exit(2), 3000);
    const watch = fs.watch(".", {recursive: true}, (_, name) => {
      if (name !== "watch-proof.txt") return;
      clearTimeout(deadline);
      clearInterval(write);
      watch.close();
      console.log("watch verified");
    });
    const write = setInterval(() => fs.writeFileSync("watch-proof.txt", String(Date.now())), 100);
  `;
  const watched = await run("run_command", { command: `${shellQuote(process.execPath)} -e ${shellQuote(watchScript)}`, timeout_ms: 5000 });
  assert.equal(watched.ok, true, watched.output);
  assert.match(watched.output, /watch verified/);
  let selectedDeveloperTools = false;
  try {
    const selected = execFileSync("/usr/bin/xcode-select", ["-p"], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    await access(join(selected, "usr/lib/libxcrun.dylib"));
    selectedDeveloperTools = true;
  } catch { /* The fixture host does not have these tool shims. */ }
  if (selectedDeveloperTools) {
    const toolsVersion = await run("run_command", { command: "/usr/bin/git --version && /usr/bin/python3 --version", timeout_ms: 10000 });
    assert.equal(toolsVersion.ok, true, toolsVersion.output);
    assert.match(toolsVersion.output, /^git version /m);
    assert.match(toolsVersion.output, /^Python 3\./m);
  }
  process.stdout.write(`Packaged file watching passed. Selected developer tool startup ${selectedDeveloperTools ? "passed" : "skipped"}.\n`);
  if (resources.endsWith(".asar")) {
    const { AgentLoop } = await import(pathToFileURL(join(resources, "dist/core/agent-loop.js")));
    const toolDirectory = join(resolve(resources, ".."), "sancho-tools");
    const originalPath = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    try {
      const path = await run("run_command", { command: "command -v rg" });
      assert.equal(path.ok, true, path.output);
      assert.equal(path.output, join(toolDirectory, "rg"));
      const version = await run("run_command", { command: "rg --version", timeout_ms: 5000 });
      assert.equal(version.ok, true, version.output);
      assert.match(version.output, /^ripgrep 15\.2\.0\b/);
      const search = await run("run_command", { command: "rg 'sandbox verified' proof.txt", timeout_ms: 5000 });
      assert.equal(search.ok, true, search.output);
      assert.match(search.output, /sandbox verified/);
      for (const license of ["COPYING", "LICENSE-MIT", "UNLICENSE"]) {
        assert.ok((await readFile(join(resolve(resources, ".."), "licenses", "ripgrep", license))).length);
      }
      let modelCalls = 0;
      const loop = new AgentLoop({ cwd, tools, approve: async () => assert.fail("Prompt setup must not ask for tool approval"), provider: {
        model: "packaged-sandbox-fixture",
        async respond({ instructions }) {
          modelCalls++;
          assert.match(instructions, /system \/bin\/sh/);
          assert.match(instructions, /Sancho provides ripgrep \(rg\) on the shell PATH/);
          assert.match(instructions, /short check in run_command, such as git --version/);
          assert.match(instructions, /workspace root's \.git is read-only/);
          assert.match(instructions, /approval to connect to its destination are separate/);
          return { text: "sandbox instructions verified", outputItems: [], toolCalls: [] };
        },
      } });
      assert.equal((await loop.run("Report the test environment.")).text, "sandbox instructions verified");
      assert.equal(modelCalls, 1);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    process.stdout.write("Packaged ripgrep executed through real MXC with a minimal PATH. First model request advertised the bundled tool and sandbox rules.\n");
  }
  const outside = await run("run_command", { command: "printf forbidden > ../outside.txt" });
  assert.equal(outside.ok, false, outside.output);
  const job = await run("run_command", { command: "sleep 60", background: true });
  assert.equal(job.ok, true, job.output);
  assert.equal(tools.sandbox.processes().length, 1);
  await tools.sandbox.stop();
  assert.equal(tools.sandbox.processes().length, 0);
  const oldMarker = process.env.SANCHO_DEVELOPMENT_PROBE;
  process.env.SANCHO_DEVELOPMENT_PROBE = "inherited-development-fixture";
  try {
    const inherited = await run("run_command", { command: 'printf "%s" "$SANCHO_DEVELOPMENT_PROBE"' });
    assert.equal(inherited.ok, true, inherited.output);
    assert.equal(inherited.output, "inherited-development-fixture");
  } finally {
    if (oldMarker === undefined) delete process.env.SANCHO_DEVELOPMENT_PROBE;
    else process.env.SANCHO_DEVELOPMENT_PROBE = oldMarker;
  }
  if (resources.endsWith(".asar")) await import("./verify-packaged-credentials.mjs");
  process.stdout.write("Packaged sandbox checks passed: file worker, read/write boundary, background stop.\n");
} finally { credentials.close(); await tools.sandbox.stop(); await rm(root, { recursive: true, force: true }); }
