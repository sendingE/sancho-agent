import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { createInterface } from "node:readline";
import type { CredentialRecord } from "./store.js";
import { credentialUpstream, type CredentialUpstream } from "./upstream.js";
import { recordTemporaryOwner, forgetTemporaryOwner } from "../storage/temporary-owner.js";

export interface ProxyLease {
  port: number;
  environment: Record<string, string>;
  ca: string;
  readonlyPaths: string[];
  signal: AbortSignal;
  close(): Promise<void>;
}

export async function startCredentialProxy(binary: string, directory: string, records: CredentialRecord[], signal?: AbortSignal, enforcedUpstream?: CredentialUpstream): Promise<ProxyLease> {
  signal?.throwIfAborted();
  const upstream = enforcedUpstream ?? await credentialUpstream(records.map((record) => record.target));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const run = await mkdtemp(join(directory, "proxy-"));
  const nonce = randomBytes(32).toString("hex");
  const mapped = records.map((record) => ({ ...record, placeholder: `sancho_${randomBytes(32).toString("hex")}` }));
  const addon = fileURLToPath(new URL("./mitm-addon.py", import.meta.url)).replace(/\.asar([\\/])/, ".asar.unpacked$1");
  const controller = new AbortController();
  const child = spawn(binary, ["--quiet", "--listen-host", "127.0.0.1", "--listen-port", "0", "--mode", upstream ? `upstream:${upstream.url}` : "regular", "--set", `confdir=${run}`, "--set", "connection_strategy=lazy", "--set", "upstream_cert=false", "--set", "rawtcp=false", "--set", "websocket=false", "--set", "http2=false", "--set", "body_size_limit=2m", "--set", "termlog_verbosity=error", "--set", "flow_detail=0", "--set", "ssl_insecure=false", "--set", "onboarding=false", "--scripts", addon], {
    env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: run, LANG: "en_US.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["pipe", "pipe", "ignore", "pipe"],
  });
  const finished = new Promise<void>((done) => { child.once("close", () => done()); child.once("error", () => done()); });
  const fail = () => controller.abort(new Error("The credential proxy stopped. Direct network access and exposure of real credentials are disabled."));
  child.once("error", fail); child.once("exit", fail);
  await recordTemporaryOwner(dirname(directory), run, "proxy", child.pid ?? null);
  const abort = () => { fail(); child.kill("SIGTERM"); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  child.stdin!.on("error", () => {});
  const configuration = child.stdio[3] as Writable;
  configuration.on("error", fail);
  configuration.end(JSON.stringify({ nonce, records: mapped, upstream }));
  let closed = false;
  const close = async () => {
    if (closed) return finished;
    closed = true;
    signal?.removeEventListener("abort", abort);
    child.stdin!.end(); child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
    await finished; clearTimeout(timer);
    await rm(run, { recursive: true, force: true });
    await forgetTemporaryOwner(dirname(directory), run);
  };
  try {
    const port = await new Promise<number>((resolvePort, reject) => {
      const lines = createInterface({ input: child.stdout! });
      const stop = () => { clearTimeout(timer); lines.close(); controller.signal.removeEventListener("abort", failed); };
      const failed = () => { stop(); reject(new Error("mitmproxy failed to start or was cancelled. Verify that version 12.3.1 is installed.")); };
      const timer = setTimeout(() => { stop(); reject(new Error("mitmproxy timed out during startup.")); }, 15_000);
      controller.signal.addEventListener("abort", failed, { once: true });
      lines.on("line", (line) => {
        try {
          const event = JSON.parse(line) as { ready?: boolean; port?: number };
          if (event.ready && Number.isInteger(event.port) && event.port! > 0 && event.port! < 65536) { stop(); resolvePort(event.port!); }
        } catch { /* Never forward proxy logs to the model or user logs. */ }
      });
      if (controller.signal.aborted) failed();
    });
    child.stdout!.resume();
    const ca = await readFile(join(run, "mitmproxy-ca-cert.pem"), "utf8");
    controller.signal.throwIfAborted(); signal?.throwIfAborted();
    const proxyUrl = new URL(`http://127.0.0.1:${port}`);
    proxyUrl.username = "sancho"; proxyUrl.password = nonce;
    const proxy = proxyUrl.href;
    return { port, ca, environment: { HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, ALL_PROXY: "", all_proxy: "", NO_PROXY: "", no_proxy: "", ...Object.fromEntries(mapped.map((record) => [record.env, record.placeholder])) },
      readonlyPaths: [resolve(dirname(binary), "..")], signal: controller.signal, close };
  } catch (error) { await close(); throw error; }
}
