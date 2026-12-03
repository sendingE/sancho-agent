import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileEventJournal } from "../src/runtime/event-journal.js";
import { MxcExecutor, shellQuote } from "../src/sandbox/mxc-executor.js";

const roots: string[] = [], executors: MxcExecutor[] = [];
afterEach(async () => { for (const executor of executors.splice(0)) await executor.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sancho-native-test-")); roots.push(root);
  const cwd = join(root, "workspace"), home = join(root, "control"); await mkdir(cwd); await mkdir(home);
  const executor = new MxcExecutor(home); executors.push(executor);
  const execute = (command: string, writable = true) => executor.execute({ cwd, command, writable, timeoutMs: 5000 });
  return { root, cwd, home, executor, execute };
}
describe.skipIf(process.platform !== "darwin")("real MXC Seatbelt boundary (no mocks)", () => {
  it("permits workspace writes, denies outside writes and protects metadata", async () => {
    const f = await fixture(); await mkdir(join(f.cwd, ".git")); await writeFile(join(f.cwd, ".git/config"), "original");
    expect((await f.execute("printf ok > allowed.txt")).ok).toBe(true);
    expect(await readFile(join(f.cwd, "allowed.txt"), "utf8")).toBe("ok");
    expect((await f.execute(`printf bad > ${shellQuote(join(f.root, "outside.txt"))}`)).ok).toBe(false);
    expect((await f.execute("printf bad > .git/config")).ok).toBe(false);
    expect(await readFile(join(f.cwd, ".git/config"), "utf8")).toBe("original");
    expect((await f.execute("printf bad > allowed.txt", false)).ok).toBe(false);
  });
  it("inherits host variables but still refuses control/secret file reads", async () => {
    const f = await fixture(); await writeFile(join(f.home, "auth.json"), "fixture-credential"); await writeFile(join(f.cwd, ".env"), "fixture-env");
    process.env.SANCHO_TEST_CREDENTIAL = "test-only-value";
    try { expect((await f.execute("printf '%s' \"${SANCHO_TEST_CREDENTIAL-unset}\"")).output).toBe("test-only-value"); }
    finally { delete process.env.SANCHO_TEST_CREDENTIAL; }
    expect((await f.execute(`cat ${shellQuote(join(f.home, "auth.json"))}`)).ok).toBe(false);
    expect((await f.execute("cat .env")).ok).toBe(false);
  });
  it("keeps the runtime-owned journal outside a writable worker's filesystem scope", async () => {
    const f = await fixture();
    const directory = join(f.home, "sessions");
    const sessionId = "isolation-fixture";
    const journal = new FileEventJournal({ directory, sessionId });
    const record = { version: 1 as const, sessionId, id: "fixture", type: "session_started" as const,
      timestamp: new Date().toISOString(), details: { cwd: f.cwd } };
    await journal.append(record);
    const original = await readFile(journal.filePath, "utf8");
    await symlink(directory, join(f.cwd, "external-directory"));
    const target = shellQuote(journal.filePath);
    expect((await f.execute("printf allowed > workspace-marker.txt")).ok).toBe(true);
    expect(await readFile(join(f.cwd, "workspace-marker.txt"), "utf8")).toBe("allowed");
    for (const command of [
      `cat ${target}`,
      `printf denied >> ${target}`,
      `/bin/rm ${target}`,
      `/bin/mv ${shellQuote(directory)} ${shellQuote(join(f.home, "relocated"))}`,
      `printf denied >> ${shellQuote(`external-directory/${sessionId}.jsonl`)}`,
    ]) {
      expect((await f.execute(command)).ok).toBe(false);
      expect(await readFile(journal.filePath, "utf8")).toBe(original);
    }
    const next = { ...record, id: "host-append", timestamp: new Date().toISOString() };
    await journal.append(next);
    expect(await journal.read()).toEqual([record, next]);
  }, 20_000);
  it("denies creating protected metadata and following an external writable symlink", async () => {
    const f = await fixture();
    expect((await f.execute("mkdir .git")).ok).toBe(false);
    expect((await f.execute(`ln -s ${shellQuote(f.home)} outside; printf bad > outside/auth.json`)).ok).toBe(false);
    const externalGit = join(f.root, "external-git");
    await mkdir(externalGit);
    await writeFile(join(externalGit, "config"), "outside-fixture");
    await symlink(externalGit, join(f.cwd, ".git"));
    expect((await f.execute("cat .git/config")).ok).toBe(false);
    expect((await f.execute(`cat ${shellQuote(join(externalGit, "config"))}`)).ok).toBe(false);
  });
  it("applies write-only restrictions without expanding readable paths", async () => {
    const f = await fixture();
    const protectedFile = join(f.cwd, "write-protected.txt");
    const outsideFile = join(f.root, "outside.txt");
    await mkdir(join(f.cwd, "actual"));
    await symlink("actual", join(f.cwd, "alias"));
    const futureFile = join(f.cwd, "alias", "future.txt");
    await writeFile(protectedFile, "workspace-fixture");
    await writeFile(outsideFile, "outside-fixture");
    const run = (command: string) => f.executor.execute({
      cwd: f.cwd, command, writable: true, timeoutMs: 5000, deniedWrites: [protectedFile, outsideFile, futureFile],
    });
    expect(await run("cat write-protected.txt")).toMatchObject({ ok: true, output: "workspace-fixture" });
    expect((await run("printf changed > write-protected.txt")).ok).toBe(false);
    expect(await readFile(protectedFile, "utf8")).toBe("workspace-fixture");
    expect((await run(`cat ${shellQuote(outsideFile)}`)).ok).toBe(false);
    expect((await run("printf changed > actual/future.txt")).ok).toBe(false);
    expect((await run("printf changed > alias/future.txt")).ok).toBe(false);
    expect((await run("printf usable > actual/writable.txt")).ok).toBe(true);
  });
  it("receives recursive file watch events from a sandboxed background process", async () => {
    const f = await fixture();
    const target = join(f.cwd, "nested", "watched.txt");
    await mkdir(join(f.cwd, "nested"));
    await writeFile(target, "before");
    const script = `
      const fs = require('node:fs');
      const timer = setTimeout(() => { console.error('no recursive file watch event'); process.exit(1); }, 8000);
      const watcher = fs.watch('.', { recursive: true }, (_event, path) => {
        if (path !== 'nested/watched.txt') return;
        clearTimeout(timer);
        watcher.close();
        console.log('watch-event:' + path);
      });
      console.log('watch-ready');
    `;
    const started = await f.executor.execute({
      cwd: f.cwd, command: `${shellQuote(process.execPath)} -e ${shellQuote(script)}`,
      writable: false, timeoutMs: 10000, background: true,
    });
    expect(started.ok, started.output).toBe(true);
    const readProcess = () => f.executor.readProcess(started.processId!);
    await expect.poll(readProcess, { timeout: 4000 }).toMatchObject({ output: expect.stringContaining("watch-ready") });
    let changes = 0;
    await expect.poll(async () => {
      const watcher = await readProcess();
      if (watcher?.running) await writeFile(target, `change ${++changes}`);
      return watcher;
    }, { timeout: 9000 }).toMatchObject({ running: false });
    expect(await readProcess()).toMatchObject({ exitCode: 0, output: expect.stringContaining("watch-event:nested/watched.txt") });
  }, 15_000);
  it("supports Python spawn workers, scoped shared memory and isolated pseudo-terminals", async ({ skip }) => {
    const hostEnvironment = { PATH: "/usr/bin:/bin" };
    try {
      const developer = execFileSync("/usr/bin/xcode-select", ["-p"], {
        encoding: "utf8", env: hostEnvironment, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      await access(join(developer, "usr/lib/libxcrun.dylib"));
    } catch {
      skip(true, "The host has no selected Xcode or Command Line Tools with libxcrun.");
      return;
    }

    const f = await fixture();
    const host = spawn("/usr/bin/python3", ["-B", "-c", [
      "import os, pty, sys",
      "master, slave = pty.openpty()",
      "print(os.ttyname(slave), flush=True)",
      "sys.stdin.read(1)",
    ].join("\n")], { env: hostEnvironment, stdio: ["pipe", "pipe", "ignore"] });
    const hostExited = once(host, "close");
    const stdout = createInterface({ input: host.stdout });
    try {
      const [hostTty] = await once(stdout, "line", { signal: AbortSignal.timeout(5000) }) as [string];
      expect(hostTty).toMatch(/^\/dev\/ttys[0-9]+$/);
      await writeFile(join(f.cwd, "local-ipc.py"), `
import concurrent.futures
import ctypes
import errno
import multiprocessing
import os
import pty
import select
import sys
import tty

def double(value):
    return value * 2

def check_shared_memory(name, allowed):
    libc = ctypes.CDLL(None, use_errno=True)
    descriptor = libc.shm_open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
    if descriptor == -1:
        error = ctypes.get_errno()
        assert not allowed and error in (errno.EPERM, errno.EACCES), (name, error)
        return
    os.close(descriptor)
    assert libc.shm_unlink(name) == 0
    assert allowed, "sandbox created shared memory outside the OpenMP name pattern"

if __name__ == "__main__":
    context = multiprocessing.get_context("spawn")
    guard = context.Semaphore(1)
    assert guard.acquire(False) and not guard.acquire(False)
    guard.release()
    with concurrent.futures.ProcessPoolExecutor(max_workers=1, mp_context=context) as pool:
        assert pool.submit(double, 21).result(timeout=5) == 42
    print("multiprocessing-ok", flush=True)

    check_shared_memory(f"/__KMP_REGISTERED_LIB_{os.getpid()}".encode(), True)
    check_shared_memory(f"/__KMP_REGISTERED_LIB_{os.getpid()}x".encode(), False)
    print("openmp-name-scope-ok", flush=True)

    master, slave = pty.openpty()
    try:
        assert os.isatty(slave)
        own_tty = os.ttyname(slave)
        assert own_tty != sys.argv[1]
        tty.setraw(slave)
        reopened = os.open(own_tty, os.O_RDWR | os.O_NOCTTY)
        try:
            assert os.write(reopened, b"fixture") == 7
        finally:
            os.close(reopened)
        assert select.select([master], [], [], 2)[0], "no fixture bytes on the PTY master"
        assert os.read(master, 7) == b"fixture"

        try:
            other = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY)
        except OSError as error:
            assert error.errno in (errno.EPERM, errno.EACCES), error
        else:
            os.close(other)
            raise AssertionError("sandbox opened an unrelated host PTY")
        print("private-pty-ok", flush=True)
    finally:
        os.close(slave)
        os.close(master)
`);
      const result = await f.executor.execute({
        cwd: f.cwd, command: `/usr/bin/python3 -B local-ipc.py ${shellQuote(hostTty)}`, writable: false, timeoutMs: 15_000,
      });
      expect(result.ok, result.output).toBe(true);
      expect(result.stdout).toBe("multiprocessing-ok\nopenmp-name-scope-ok\nprivate-pty-ok\n");
    } finally {
      stdout.close();
      host.stdin.end();
      host.kill();
      await hostExited;
    }
  }, 25_000);
  it("runs the pinned tsx CLI with its task-private IPC and a read-only workspace", async () => {
    const f = await fixture();
    const cli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    await writeFile(join(f.cwd, "fixture.ts"), "const result: number = 42;\nconsole.log(`tsx-ipc:${result}`);\n");
    const result = await f.executor.execute({
      cwd: f.cwd, command: `${shellQuote(process.execPath)} ${shellQuote(cli)} fixture.ts`, writable: false, timeoutMs: 10_000,
    });
    expect(result.ok, result.output).toBe(true);
    expect(result.stdout).toBe("tsx-ipc:42\n");
  }, 15_000);
  it("blocks TCP and Unix socket bypasses even inside the writable workspace", async () => {
    const f = await fixture(); let reached = false;
    for (const unix of [false, true]) {
      const server = createServer((socket) => { reached = true; socket.end(); });
      await new Promise<void>((resolve) => unix ? server.listen(join(f.cwd, "bridge.sock"), resolve) : server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        const target = typeof address === "string" ? JSON.stringify(address) : `{host:'127.0.0.1',port:${(address as { port: number }).port}}`;
        const script = `const s=require('net').connect(${target});s.on('connect',()=>process.exit(0));s.on('error',e=>{console.log('socket-blocked:'+e.code);process.exitCode=42;});s.setTimeout(1500,()=>{s.destroy();process.exitCode=43;});`;
        const result = await f.execute(`${shellQuote(process.execPath)} -e ${shellQuote(script)}`);
        expect(result).toMatchObject({ ok: false, stdout: expect.stringMatching(/socket-blocked:(EPERM|EACCES)/) });
        expect(reached).toBe(false);
      } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
    }
  });
  it("limits a credential lease to its TCP endpoint without opening other local sockets", async () => {
    const f = await fixture();
    const reached: string[] = [];
    const proxy = createServer((socket) => { reached.push("proxy"); socket.end(); });
    const other = createServer((socket) => { reached.push("other"); socket.end(); });
    try {
      await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
      await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
      const proxyPort = (proxy.address() as { port: number }).port;
      const otherPort = (other.address() as { port: number }).port;
      const script = `
        const net = require('node:net');
        const connect = (port) => new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1');
          socket.once('connect', () => { socket.destroy(); resolve('connected'); });
          socket.once('error', (error) => resolve(error.code));
          socket.setTimeout(1000, () => { socket.destroy(); reject(new Error('TCP timeout')); });
        });
        const sendUdp = (port) => new Promise((resolve) => {
          const socket = require('node:dgram').createSocket('udp4');
          socket.once('error', (error) => { socket.close(); resolve(error.code); });
          socket.send('fixture', port, '127.0.0.1', (error) => { socket.close(); resolve(error?.code ?? 'sent'); });
        });
        Promise.all([connect(${proxyPort}), connect(${otherPort}), sendUdp(${proxyPort})])
          .then((result) => console.log(JSON.stringify(result)))
          .catch((error) => { console.error(error); process.exitCode = 1; });
      `;
      const result = await f.executor.execute({
        cwd: f.cwd, command: `${shellQuote(process.execPath)} -e ${shellQuote(script)}`, writable: true, timeoutMs: 5000,
        credentialProxy: { port: proxyPort, ca: rootCertificates[0]!, environment: {}, readonlyPaths: [], signal: new AbortController().signal, close: async () => {} },
      });
      expect(result.ok, result.output).toBe(true);
      const [tcpProxy, tcpOther, udpProxy] = JSON.parse(result.stdout!);
      expect(tcpProxy).toBe("connected");
      expect(tcpOther).toMatch(/^(EPERM|EACCES)$/);
      expect(udpProxy).toMatch(/^(EPERM|EACCES)$/);
      expect(reached).toEqual(["proxy"]);
    } finally {
      await Promise.all([proxy, other].map((server) => new Promise<void>((done) => server.close(() => done()))));
    }
  });
  it("keeps a background job across commands, then kills its descendants", async () => {
    const f = await fixture();
    const started = await f.executor.execute({ cwd: f.cwd, command: "sleep 60 & echo $! > child.pid; wait", writable: true, timeoutMs: 5000, background: true });
    await expect.poll(async () => readFile(join(f.cwd, "child.pid"), "utf8").catch(() => "")).not.toBe("");
    const pid = Number((await readFile(join(f.cwd, "child.pid"), "utf8")).trim());
    expect(f.executor.processes()[0]?.running).toBe(true);
    expect((await f.execute("echo second-command")).ok).toBe(true);
    await f.executor.stop(started.processId);
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
  });
  it("cancellation terminates a running sandbox workload", async () => {
    const f = await fixture(), controller = new AbortController();
    const task = f.executor.execute({ cwd: f.cwd, command: "sleep 60", writable: true, timeoutMs: 60_000, signal: controller.signal });
    const assertion = expect(task).rejects.toThrow();
    setTimeout(() => controller.abort(), 100);
    await assertion;
  });
  it("S01 stops only retained programs of the targeted Session, without cancelling foreground work", async () => {
    const f = await fixture(), other = new MxcExecutor(join(f.root, "control"));
    executors.push(other);
    const background = { cwd: f.cwd, command: "sleep 60", writable: true, timeoutMs: 5000, background: true };
    const a = await f.executor.execute(background);
    const b = await other.execute(background);
    const controller = new AbortController();
    const front = f.executor.execute({ ...background, background: false, timeoutMs: 60_000, signal: controller.signal });
    const cancelledForeground = expect(front).rejects.toThrow();
    try {
      await expect.poll(() => f.executor.processes().length).toBe(2);
      const foreground = f.executor.processes().find(process => process.id !== a.processId)!;
      expect(b.processId).toBe(a.processId); // IDs may collide between Sessions.
      const [first, duplicate] = await Promise.all([f.executor.stopBackground(), f.executor.stopBackground()]);
      expect([first, duplicate]).toEqual([1, 1]);
      expect(await f.executor.stopBackground()).toBe(0);
      expect(f.executor.processes()).toEqual([expect.objectContaining({ id: foreground.id, running: true })]);
      expect(other.processes()).toEqual([expect.objectContaining({ id: b.processId, running: true })]);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      controller.abort();
      await cancelledForeground;
    }
  });
});

it.skipIf(process.platform === "darwin")("refuses unverified platforms rather than using a host fallback", async () => {
  const f = await fixture();
  await expect(f.execute("echo never")).rejects.toThrow("Execution was refused");
});
