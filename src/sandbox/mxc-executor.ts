import { accessSync, constants } from "node:fs";
import { lstat, mkdtemp, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { ContainerRequest, MxcProcess } from "@microsoft/mxc-sdk/v1";
import { resolveSanchoHome } from "../auth/store.js";
import { generateSeatbeltProfile } from "./seatbelt-profile.js";
import type { ProxyLease } from "../credentials/proxy.js";
import { boundedToolchainPath, discoverToolchainReads, workloadEnvironment } from "./environment.js";
import type { EgressLease } from "../network/egress-proxy.js";
import type { OutputCapture, OutputReference } from "../storage/tool-output.js";
import { recordTemporaryOwner, forgetTemporaryOwner } from "../storage/temporary-owner.js";
import { observeStop } from "../runtime/stop-observation.js";

export type SandboxNetwork = "deny" | "outbound" | "server";
export interface SandboxRequest { cwd: string; command: string; timeoutMs: number; writable: boolean; input?: string; background?: boolean; onBackgroundRetained?: () => void; signal?: AbortSignal; outputLimit?: number; outputCapture?: OutputCapture; credentialProxy?: ProxyLease; networkProxy?: EgressLease; deniedReads?: string[]; deniedWrites?: string[]; network?: SandboxNetwork; environment?: "inherit" | "minimal" }
export interface SandboxResult { ok: boolean; output: string; stdout?: string; stderr?: string; processId?: string; outputRef?: OutputReference }
export interface SandboxProcess { id: string; command: string; running: boolean; output: string; exitCode?: number; outputRef?: OutputReference }
export interface SandboxExecutor {
  readonly bundledRipgrepDirectory?: string;
  execute(request: SandboxRequest): Promise<SandboxResult>;
  processes(): SandboxProcess[];
  /** Only registered foreground work; this is not proof that all descendants are known. */
  observeForegroundProcesses?(): () => string[];
  revokeProcessLeases?(): Promise<void>;
  readProcess?(id: string): Promise<SandboxProcess | undefined>;
  stop(id?: string): Promise<void>;
  stopBackground?(): Promise<number>;
}
interface ActiveProcess {
  view: SandboxProcess;
  handle: MxcProcess;
  done: Promise<boolean>;
  capture?: OutputCapture;
  retained: boolean;
  networkProxy?: EgressLease;
  requestStop?: () => void;
  stopping?: Promise<void>;
  completionConfirmed?: boolean;
  leaseClose?: Promise<void>;
}
const MAX_OUTPUT = 64 * 1024;
const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
export const shellQuote = quote;
let nativeSetup: Promise<void> | undefined;

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function restrictionPaths(path: string): Promise<string[]> {
  let prefix = path;
  let links = 0;
  const suffix: string[] = [];
  while (true) {
    try {
      const target = join(await realpath(prefix), ...suffix);
      return target === path ? [path] : [path, target];
    } catch (error) {
      if (!missingPath(error)) throw error;
      // Keep restrictions on files that do not exist yet, including those
      // under an existing directory symlink.
      const entry = await lstat(prefix).catch((cause: unknown) => {
        if (!missingPath(cause)) throw cause;
      });
      if (entry?.isSymbolicLink()) {
        if (++links > 40) throw new Error("Could not resolve a sandbox-protected path. Execution was refused.");
        prefix = resolve(await realpath(dirname(prefix)), await readlink(prefix));
      } else {
        if (prefix === dirname(prefix)) throw new Error("Could not resolve a sandbox-protected path. Execution was refused.");
        suffix.unshift(basename(prefix));
        prefix = dirname(prefix);
      }
    }
  }
}

function configureNativeLibrary(): Promise<void> {
  return nativeSetup ??= (async () => {
    const require = createRequire(import.meta.url);
    const sdkRoot = dirname(require.resolve("@microsoft/mxc-sdk/package.json"));
    // dlopen cannot read inside ASAR, even when Electron's fs APIs can.
    // Pin the SDK override to the installed package; never accept a tool-supplied library.
    const unpacked = sdkRoot.replace(/\.asar([\\/])/, ".asar.unpacked$1");
    const directory = await realpath(join(unpacked, "bin", process.arch === "arm64" ? "arm64" : "x64"));
    await stat(join(directory, "libmxc_ffi.dylib"));
    process.env.MXC_FFI_DIR = directory;
  })();
}

/** One owner per Session. Only MXC can launch tool workloads; no host fallback. */
export class MxcExecutor implements SandboxExecutor {
  readonly bundledRipgrepDirectory?: string;
  private readonly active = new Map<string, ActiveProcess>();
  private sequence = 0;

  constructor(private readonly protectedHome = resolveSanchoHome(), private readonly protectedPaths: () => Promise<string[]> = async () => [], private readonly protectEnvironment: (environment: Record<string, string>) => Promise<Record<string, string>> = async (environment) => environment) {
    const archive = dirname(runtimeRoot);
    if (process.platform === "darwin" && basename(archive) === "app.asar") {
      const directory = join(dirname(archive), "sancho-tools");
      try {
        accessSync(join(directory, "rg"), constants.X_OK);
        this.bundledRipgrepDirectory = directory;
      } catch { /* An unpackaged build or an older bundle uses host tools. */ }
    }
  }

  async execute(request: SandboxRequest): Promise<SandboxResult> {
    if (request.networkProxy && request.credentialProxy) throw new Error("Only one controlled outbound proxy can be used.");
    if (request.network === "outbound" && !request.networkProxy) throw new Error("Network execution requires a controlled proxy. Execution was refused.");
    const networkSignal = request.networkProxy?.signal ?? request.credentialProxy?.signal;
    if (networkSignal) request = { ...request, signal: AbortSignal.any([networkSignal, ...(request.signal ? [request.signal] : [])]) };
    if (request.credentialProxy) {
      if (request.background) throw new Error("Background commands that use credentials are unsupported.");
      if (request.network && request.network !== "deny") throw new Error("The credential proxy cannot be enabled together with direct network permissions.");
      request = { ...request, signal: AbortSignal.any([request.credentialProxy.signal, ...(request.signal ? [request.signal] : [])]) };
    }
    request.signal?.throwIfAborted();
    if (request.background && this.active.size >= 16) throw new Error("The background process limit has been reached. Stop and clean up existing processes first.");
    if (process.platform !== "darwin") throw new Error("This version supports macOS MXC Seatbelt. Other platforms refuse execution without falling back to host commands.");
    const workspace = await realpath(request.cwd);
    if (["/", "/Users", "/Volumes", "/System", "/Library", "/usr", "/bin", "/sbin", "/private", "/private/etc", "/private/var", "/private/tmp", "/private/var/folders", homedir()].includes(workspace)) throw new Error("Open a specific project directory. System directories and entire home directories cannot be writable workspaces.");
    const control = await realpath(this.protectedHome).catch(() => resolve(this.protectedHome));
    if (workspace === control || workspace.startsWith(`${control}/`) || control.startsWith(`${workspace}/`)) throw new Error("Keep SANCHO_HOME and the project in separate directories. The workspace and the Sancho data directory cannot contain one another.");
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "sancho-sandbox-")));
    await recordTemporaryOwner(this.protectedHome, scratch, "sandbox", null);
    let handle: MxcProcess | undefined;
    let keep = false;
    try {
      await configureNativeLibrary();
      const sdk = await import("@microsoft/mxc-sdk/v1");
      if (!sdk.getPlatformSupport().availableMethods.includes("seatbelt")) throw new Error("MXC Seatbelt is unavailable. Execution was refused.");
      const config = await this.configuration(request, workspace, scratch);
      request.signal?.throwIfAborted();
      handle = await sdk.spawn(config, { telemetry: { enabled: false } });
      await recordTemporaryOwner(this.protectedHome, scratch, "sandbox", handle.id || null);
      if (handle.warnings.length) throw new Error(`MXC reported warnings while applying restrictions: ${handle.warnings.join("; ")}`);
      const view: SandboxProcess = { id: `process-${++this.sequence}`, command: request.command, running: true, output: "" };
      const outputLimit = request.outputLimit ?? MAX_OUTPUT;
      let stdout = "", stderr = "";
      const append = (chunk: Buffer | string) => { request.outputCapture?.append(chunk); view.output = (view.output + chunk.toString()).slice(-outputLimit); };
      handle.standardOutput?.on("data", (chunk: Buffer | string) => { stdout = (stdout + chunk.toString()).slice(-outputLimit); append(chunk); });
      handle.standardError?.on("data", (chunk: Buffer | string) => { stderr = (stderr + chunk.toString()).slice(-outputLimit); append(chunk); });
      handle.standardInput?.on("error", () => {});
      handle.standardInput?.end(request.input ?? "");
      const processHandle = handle;
      let elapsed = 0, lastTick = performance.now(), executionTimedOut = false;
      const deadline = request.networkProxy && !request.background ? setInterval(() => {
        const now = performance.now();
        if (!request.networkProxy!.waitingForApproval()) elapsed += now - lastTick;
        lastTick = now;
        if (elapsed >= request.timeoutMs) { executionTimedOut = true; try { processHandle.kill(); } catch { /* Already exited. */ } }
      }, 100) : undefined;
      let terminationRequested = false, exitAcknowledged = false;
      const requestStop = () => {
        if (terminationRequested || exitAcknowledged) return;
        processHandle.kill();
        terminationRequested = true;
      };
      const abort = () => {
        try { requestStop(); }
        catch { append("\nCould not request sandbox process termination."); }
      };
      networkSignal?.addEventListener("abort", abort, { once: true });
      request.signal?.addEventListener("abort", abort, { once: true });
      if (request.signal?.aborted) abort();
      const done = processHandle.wait().then((result) => {
        exitAcknowledged = true;
        view.exitCode = result.exitCode;
        if (result.timedOut || executionTimedOut) append("\nSandbox command timed out (approval wait excluded).");
        return true;
      }).catch((error: unknown) => { view.exitCode = -1; append(`\nSandbox execution failed: ${String(error)}`); return false; }).finally(async () => {
        if (deadline) clearInterval(deadline);
        request.signal?.removeEventListener("abort", abort);
        networkSignal?.removeEventListener("abort", abort);
        // Output or filesystem cleanup failure must not keep a process-owned
        // proxy alive. Always attempt the independent cleanup operations.
        const results = await Promise.allSettled([
          Promise.resolve().then(() => processHandle.dispose()),
          Promise.resolve().then(() => request.background ? request.networkProxy?.close() : undefined),
          Promise.resolve().then(async () => {
            if (request.outputCapture) Object.assign(view, await request.outputCapture.snapshot(true));
          }),
          rm(scratch, { recursive: true, force: true }).then(() => forgetTemporaryOwner(this.protectedHome, scratch)),
        ]);
        // Publish the final view only once the stored output is available (or
        // known to have failed), even while observing process exit separately.
        view.running = false;
        if (results.some(result => result.status === "rejected")) throw new Error("Sandbox process cleanup could not be confirmed.");
      });
      // Retained work may complete without any reader. Keep the promise
      // inspectable for stop requests without an unhandled rejection.
      if (request.background) void done.catch(() => undefined);
      const entry: ActiveProcess = { view, handle: processHandle, done, retained: false,
        requestStop: () => {
          networkSignal?.removeEventListener("abort", abort);
          requestStop();
        },
        ...(request.networkProxy ? { networkProxy: request.networkProxy } : {}),
        ...(request.outputCapture ? { capture: request.outputCapture } : {}) };
      this.active.set(view.id, entry);
      void done.then(confirmed => { entry.completionConfirmed = confirmed; }, () => { entry.completionConfirmed = false; });
      keep = true;
      if (request.background) {
        // A turn cancellation must not later kill a deliberately retained job.
        // Session shutdown/revocation uses stop() and remains authoritative.
        request.signal?.throwIfAborted();
        request.signal?.removeEventListener("abort", abort);
        entry.retained = true;
        request.onBackgroundRetained?.();
        const saved = request.outputCapture ? await request.outputCapture.snapshot(false, true) : undefined;
        return { ok: true, output: `Background sandboxed process started: ${view.id}. Use read_process for output or stop_process to stop it. Network permission: ${request.network ?? "deny"}.${saved ? `\n${saved.output}` : ""}`, processId: view.id, ...(saved?.outputRef ? { outputRef: saved.outputRef } : {}) };
      }
      await done;
      this.active.delete(view.id);
      request.signal?.throwIfAborted();
      return { ok: view.exitCode === 0, output: view.output.trimEnd() || `Command exited with code ${view.exitCode}.`,
        ...(!request.outputCapture ? { stdout, stderr } : {}),
        ...(view.outputRef ? { outputRef: view.outputRef } : {}) };
    } catch (error) {
      try { handle?.kill(); } catch { /* The exit callback may already have disposed it. Preserve the original error. */ }
      throw error;
    } finally {
      if (!keep) { handle?.dispose(); await request.networkProxy?.close(); await rm(scratch, { recursive: true, force: true }); await forgetTemporaryOwner(this.protectedHome, scratch); }
      else if (!request.background) await request.networkProxy?.close();
    }
  }

  private processView(item: ActiveProcess): SandboxProcess {
    return { ...item.view, output: item.capture ? item.capture.preview() : item.view.output };
  }
  processes(): SandboxProcess[] { return [...this.active.values()].map(item => this.processView(item)); }
  observeForegroundProcesses(): () => string[] {
    const current = [...this.active.values()].filter(item => !item.retained);
    return () => current.filter(item => !item.retained && item.completionConfirmed !== true).map(item => item.view.id);
  }
  async readProcess(id: string): Promise<SandboxProcess | undefined> {
    const item = this.active.get(id);
    if (!item) return undefined;
    if (item.capture && item.view.running) Object.assign(item.view, await item.capture.snapshot());
    // snapshot() already produces safe text plus its output-file instructions.
    return { ...item.view };
  }
  async revokeProcessLeases(): Promise<void> {
    // Close registered routes on lifetime revocation even if a different
    // operation delays process/journal cleanup. A later stop retries failures.
    await Promise.allSettled([...this.active.values()].map(entry => this.closeProcessLease(entry)));
  }

  private closeProcessLease(entry: ActiveProcess): Promise<void> {
    return entry.leaseClose ??= Promise.resolve().then(() => entry.networkProxy?.close()).catch((error: unknown) => {
      delete entry.leaseClose;
      throw error;
    });
  }

  async stop(id?: string): Promise<void> {
    const entries = id ? [this.active.get(id)].filter((value) => value !== undefined) : [...this.active.values()];
    if (id && !entries.length) throw new Error("The background process does not exist or belongs to a different session.");
    const stopped = await this.stopRegistered(entries);
    if (stopped !== entries.length) throw new Error(`Stopped ${stopped} sandbox processes. Could not confirm that ${entries.length - stopped} other processes stopped.`);
  }

  /** Snapshot retained jobs not known to have settled; leave foreground work and future launches untouched. */
  async stopBackground(observationTimeoutMs?: number): Promise<number> {
    const entries = [...this.active.values()].filter((entry) => entry.retained
      && (entry.view.running || entry.stopping || entry.completionConfirmed === false));
    const remaining = new Set(entries.map(entry => entry.view.id));
    const failed = new Set<string>();
    let stopped = 0;
    const settlement = this.stopRegistered(entries, (entry, confirmed) => {
      remaining.delete(entry.view.id);
      if (confirmed) stopped++;
      else failed.add(entry.view.id);
    });
    await observeStop(settlement, () => [...remaining], observationTimeoutMs);
    if (stopped !== entries.length) {
      const notConfirmed = [...failed, ...remaining].join(", ");
      const pending = remaining.size ? " Stop is still being tracked." : "";
      throw new Error(`Stopped ${stopped} background processes. Could not confirm that ${entries.length - stopped} other processes stopped: ${notConfirmed}.${pending}`);
    }
    return stopped;
  }

  private async stopRegistered(entries: ActiveProcess[], onResult?: (entry: ActiveProcess, confirmed: boolean) => void): Promise<number> {
    const results = await Promise.allSettled(entries.map((entry) => {
      if (!entry.stopping) {
        entry.stopping = Promise.resolve().then(async () => {
          // Revoke the entry's network lease at the stop boundary, not only
          // after a possibly uncooperative child reports its exit.
          const revoke = this.closeProcessLease(entry);
          try {
            if (entry.view.running) {
              if (entry.requestStop) entry.requestStop();
              else entry.handle.kill();
            }
          } finally { await revoke; }
          if (!await entry.done) throw new Error("Sandbox process exit was not confirmed.");
          if (this.active.get(entry.view.id) === entry) this.active.delete(entry.view.id);
        }).finally(() => { delete entry.stopping; });
      }
      return entry.stopping.then(() => { onResult?.(entry, true); }, (error: unknown) => {
        onResult?.(entry, false);
        throw error;
      });
    }));
    return results.filter((result) => result.status === "fulfilled").length;
  }

  private async configuration(request: SandboxRequest, workspace: string, scratch: string): Promise<ContainerRequest> {
    const binary = await realpath(process.execPath);
    const inherited = request.environment !== "minimal";
    const parent = process.env;
    const environment = inherited ? await this.protectEnvironment(workloadEnvironment(parent, workspace, scratch, binary)) : {
      PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${dirname(binary)}`, HOME: scratch, TMPDIR: scratch,
      LANG: "en_US.UTF-8", ELECTRON_RUN_AS_NODE: "1", GIT_OPTIONAL_LOCKS: "0",
    };
    if (inherited) {
      if (this.bundledRipgrepDirectory) environment.PATH = `${this.bundledRipgrepDirectory}${delimiter}${environment.PATH}`;
      await writeFile(join(scratch, "user.npmrc"), "", { mode: 0o400 });
      await writeFile(join(scratch, "global.npmrc"), "", { mode: 0o400 });
    }
    const readonly = [runtimeRoot, resolve(runtimeRoot, "../dist"), resolve(runtimeRoot, "../node_modules"), resolve(runtimeRoot, "../package.json"), dirname(binary), "/opt/homebrew", "/usr/local", ...await this.protectedPaths()];
    // Node distribution includes lib/node_modules/npm alongside bin/node.
    // This also supports setup-node installations outside nvm/Homebrew.
    const nodeRoot = resolve(dirname(binary), "..");
    if (!process.versions.electron && boundedToolchainPath(nodeRoot)) readonly.push(nodeRoot);
    // Include package resources for Electron's run-as-node file worker; never give them write access.
    if (process.resourcesPath) readonly.push(process.resourcesPath);
    if (process.versions.electron) readonly.push(resolve(dirname(binary), "../Frameworks"), resolve(dirname(binary), "../Resources"));
    if (inherited && this.bundledRipgrepDirectory) readonly.push(this.bundledRipgrepDirectory);
    const denied = [resolve(this.protectedHome), join(homedir(), ".ssh"), join(homedir(), ".aws"), join(homedir(), ".gnupg"),
      join(homedir(), "Library/Keychains"), join(workspace, ".sancho"), "/private/var/run", "/var/run", "/run"];
    for (const name of [".env", ".env.local", ".env.production", ".npmrc"]) denied.push(join(workspace, name));
    // MXC resolves existing roots; canonicalize aliases while retaining future denied paths.
    const existing = async (paths: string[]) => (await Promise.all(paths.map(async (path) => { try { return await realpath(path); } catch { return undefined; } }))).filter((path): path is string => Boolean(path));
    // Recheck canonical paths, including symlinks in PATH, before granting reads.
    const toolchain = inherited ? await discoverToolchainReads(environment, workspace) : undefined;
    if (toolchain) readonly.push(...toolchain.paths);
    const git = join(workspace, ".git");
    const protectedExtensionPaths = [
      git,
      join(workspace, ".mcp.json"),
      join(workspace, ".claude"),
      join(workspace, ".agents"),
    ];
    const reads = [...await existing(readonly), ...(!request.writable ? [workspace] : [])];
    const writes = [scratch, ...(request.writable ? [workspace] : [])];
    const denies = (await Promise.all([...denied, "/Library/Keychains"].map(restrictionPaths))).flat();
    let proxyEnvironment: Record<string, string> = request.networkProxy?.environment ?? {};
    if (request.credentialProxy) {
      const proxy = request.credentialProxy;
      if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) throw new Error("The proxy port is invalid.");
      proxy.signal.throwIfAborted();
      const certificate = join(scratch, "sancho-proxy-ca.pem");
      await writeFile(certificate, proxy.ca, { mode: 0o400 });
      reads.push(certificate, ...await existing(proxy.readonlyPaths));
      proxyEnvironment = { ...proxy.environment, NODE_USE_ENV_PROXY: "1", SSL_CERT_FILE: certificate, REQUESTS_CA_BUNDLE: certificate, CURL_CA_BUNDLE: certificate, NODE_EXTRA_CA_CERTS: certificate };
    }
    const filesystem = { readwritePaths: writes, readonlyPaths: reads, deniedPaths: denies };
    const profileOverride = await generateSeatbeltProfile(filesystem, {
      proxyPort: request.credentialProxy?.port ?? request.networkProxy?.port,
      network: request.network,
      ...(inherited ? { privateIpcDirectory: scratch } : {}),
      ...(toolchain ? { readonlyDirectoryEntries: toolchain.directoryEntries } : {}),
      deniedReads: (await Promise.all((request.deniedReads ?? []).map(restrictionPaths))).flat(),
      deniedWrites: (await Promise.all([...protectedExtensionPaths, ...(request.deniedWrites ?? [])].map(restrictionPaths))).flat(),
    }, request.signal);
    return {
      // The pinned MXC renderer produced the base. The Node API carries the
      // combined policy without regenerating it and dropping Sancho's rules.
      containment: { type: "seatbelt", config: { keychainAccess: false, guiAccess: false, nestedPty: false, profileOverride } },
      command: `/bin/sh -c ${quote(request.command)}`,
      workingDirectory: workspace,
      timeoutMs: request.background || request.networkProxy ? 0 : request.timeoutMs,
      filesystem,
      network: { egress: { default: "deny" }, ingress: { default: "deny", hostLoopback: "deny" } },
      ui: { disable: true, clipboard: "none", allowInputInjection: false },
      environment: { ...environment, ...proxyEnvironment },
      inheritDefaultEnvironment: false,
    };
  }
}
