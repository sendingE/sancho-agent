import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { access, chmod, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { bundledCredentialProxy } from "./runtime.js";

export interface CredentialMetadata {
  id: string;
  label: string;
  workspace: string;
  env: string;
  header: string;
  prefix: string;
  target: string;
  methods: string[];
  revision: string;
}
export interface CredentialRecord extends CredentialMetadata { secret: string }
export interface CredentialInput {
  id: string; label: string; workspace: string; env: string; header: string;
  prefix: string; target: string; methods: string[]; secret: string;
}
interface Vault { version: 1; records: CredentialRecord[]; mitmdump?: string }
export interface VaultKeyProvider { get(create: boolean): Promise<Buffer> }

/** Secrets never appear in argv, shell command lines, tool definitions or RPC results. */
export class MacKeychainKey implements VaultKeyProvider {
  private readonly service: string;
  constructor(home: string) { this.service = `dev.sancho.credentials.${createHash("sha256").update(resolve(home)).digest("hex").slice(0, 24)}`; }
  async get(create: boolean): Promise<Buffer> {
    if (process.platform !== "darwin") throw new Error("The credential vault requires macOS Keychain. Plaintext storage is disabled.");
    const found = await security(["find-generic-password", "-s", this.service, "-a", "vault-v1", "-w"]);
    if (found.code === 0) {
      const key = Buffer.from(found.output.trim(), "base64");
      if (key.length !== 32) throw new Error("The Sancho credential vault key in Keychain is invalid.");
      return key;
    }
    if (!create || found.code !== 44) throw new Error("Could not read the Sancho vault key. Unlock Keychain. Sancho will not create a replacement key over existing data.");
    const key = randomBytes(32);
    // security's interactive input avoids exposing the key in the process list.
    const saved = await security(["-i"], `add-generic-password -s ${this.service} -a vault-v1 -w ${key.toString("base64")}\n`);
    if (saved.code !== 0) throw new Error("Could not save the vault key to Keychain.");
    const verify = await security(["find-generic-password", "-s", this.service, "-a", "vault-v1", "-w"]);
    if (verify.code !== 0 || verify.output.trim() !== key.toString("base64")) throw new Error("Could not verify the vault key after saving it to Keychain.");
    return key;
  }
}
function security(argv: string[], input?: string): Promise<{ code: number; output: string }> {
  return new Promise((resolveResult, reject) => {
    const child = spawn("/usr/bin/security", argv, { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    child.stdout.on("data", (data: Buffer) => { if (output.length < 4096) output += data.toString(); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => child.kill(), 30_000);
    child.once("error", () => { clearTimeout(timer); reject(new Error("Could not start the macOS Keychain service.")); });
    child.once("close", (code) => { clearTimeout(timer); resolveResult({ code: code ?? -1, output }); });
  });
}

/** AES-GCM vault; its key lives only in Keychain. Sandbox denies the entire home. */
export class CredentialStore {
  readonly directory: string;
  private readonly file: string;
  private readonly keyProvider: VaultKeyProvider;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly home = resolveSanchoHome(), keyProvider?: VaultKeyProvider) {
    this.directory = join(home, "credentials");
    this.file = join(this.directory, "vault.json");
    this.keyProvider = keyProvider ?? new MacKeychainKey(home);
  }
  async list(workspace?: string): Promise<CredentialMetadata[]> {
    const resolved = workspace ? await realpath(workspace) : undefined;
    return (await this.read()).records.filter((entry) => !resolved || entry.workspace === resolved).map(({ secret: _secret, ...metadata }) => metadata);
  }
  async get(id: string, workspace: string, revision?: string): Promise<CredentialRecord> {
    const root = await realpath(workspace);
    const record = (await this.read()).records.find((entry) => entry.id === id && entry.workspace === root);
    if (!record || (revision && record.revision !== revision)) throw new Error("The credential is missing, belongs to a different workspace, or has changed. Approve the request again.");
    return record;
  }
  async save(input: CredentialInput): Promise<CredentialMetadata> {
    const record = await validateCredential(input);
    await this.mutate((vault) => {
      if (vault.records.some((item) => item.id === record.id && item.workspace !== record.workspace)) throw new Error("This credential ID is already used by a different workspace. Choose another ID.");
      if (vault.mitmdump) assertSeparateProxy(vault.mitmdump, record.workspace);
      vault.records = [...vault.records.filter((item) => item.id !== record.id), record];
    });
    const { secret: _secret, ...metadata } = record;
    return metadata;
  }
  async remove(id: string): Promise<void> { await this.mutate((vault) => { vault.records = vault.records.filter((item) => item.id !== id); }); }
  async configuredProxyPath(): Promise<string | undefined> { return (await this.read()).mitmdump; }
  async proxyPath(): Promise<string | undefined> { return await this.configuredProxyPath() ?? await bundledCredentialProxy(); }
  /** Snapshot enrolled values without exposing them to tool metadata. Keep the
   * invocation's matcher alive for retained process output even after removal.
   * The same raw/URL/base64 variants already protect inherited environments.
   */
  async outputRedactor(): Promise<(text: string) => string> {
    const secrets = (await this.read()).records.map(record => record.secret);
    return text => redact(text, secrets);
  }
  /** Enrolment protects inherited values even without an approved proxy call.
   * All workspaces are included: an unrelated project must not inherit another
   * project's saved secret. Only the per-call proxy can make a placeholder usable.
   */
  async protectEnvironment(parent: Record<string, string>): Promise<Record<string, string>> {
    const environment = { ...parent };
    const records = (await this.read()).records;
    for (const record of records) {
      const placeholder = `sancho_unapproved_${randomUUID().replaceAll("-", "")}`;
      for (const [name, value] of Object.entries(environment)) {
        let replaced = value;
        for (const secret of new Set([record.secret, encodeURIComponent(record.secret), Buffer.from(record.secret).toString("base64")])) replaced = replaced.split(secret).join(placeholder);
        environment[name] = replaced;
      }
      if (record.env in environment) environment[record.env] = placeholder;
    }
    return environment;
  }
  async protectedProxyPaths(): Promise<string[]> {
    const path = await this.proxyPath();
    return path ? [resolve(dirname(path), "..")] : [];
  }
  async setProxyPath(path: string): Promise<void> {
    if (path === "") { await this.mutate((vault) => { delete vault.mitmdump; }); return; }
    if (!path.startsWith("/")) throw new Error("mitmdump requires an absolute path.");
    const actual = await realpath(path);
    if (!(await stat(actual)).isFile()) throw new Error("Select the mitmdump executable.");
    await access(actual, constants.X_OK);
    await this.mutate((vault) => {
      for (const record of vault.records) assertSeparateProxy(actual, record.workspace);
      vault.mitmdump = actual;
    });
  }
  private async read(): Promise<Vault> {
    let raw: string;
    try { raw = await readFile(this.file, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, records: [] }; throw error; }
    try {
      const envelope = JSON.parse(raw) as { iv: string; tag: string; data: string };
      const decipher = createDecipheriv("aes-256-gcm", await this.keyProvider.get(false), Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const vault = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString()) as Vault;
      if (vault.version !== 1 || !Array.isArray(vault.records)) throw new Error("schema");
      return vault;
    } catch { throw new Error("Could not decrypt the credential vault. Check Keychain. The existing file was kept."); }
  }
  private mutate(change: (vault: Vault) => void): Promise<void> {
    const task = this.queue.catch(() => {}).then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700);
      // Cross-process exclusion: never silently recover an unknown active writer.
      let lock;
      try { lock = await open(join(this.directory, "write.lock"), "wx", 0o600); }
      catch { throw new Error("The vault is being written or a previous write was interrupted. Retry after the other operation finishes."); }
      const temporary = join(this.directory, `.vault-${randomUUID()}.tmp`);
      try {
        const vault = await this.read();
        change(vault);
        const key = await this.keyProvider.get(true), iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const data = Buffer.concat([cipher.update(JSON.stringify(vault)), cipher.final()]);
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify({ iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") })); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, this.file);
      } finally { await unlink(temporary).catch(() => {}); await lock.close(); await unlink(join(this.directory, "write.lock")); }
    });
    this.queue = task;
    return task;
  }
}

function assertSeparateProxy(binary: string, workspace: string): void {
  const runtime = resolve(dirname(binary), "..");
  if (runtime === workspace || runtime.startsWith(`${workspace}/`) || workspace.startsWith(`${runtime}/`)) throw new Error("Install mitmdump and its environment in a separate trusted directory outside the credential workspace.");
}

export async function validateCredential(input: CredentialInput): Promise<CredentialRecord> {
  if (!input || !/^[a-z][a-z0-9_-]{0,47}$/.test(input.id)) throw new Error("Credential IDs accept lowercase letters, digits, underscores, and hyphens.");
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(input.env) || /^(PATH|HOME|TMPDIR|SHELL|ENV|BASH_ENV|ZDOTDIR|IFS|CDPATH|NODE_|PYTHON|DYLD_|LD_|SSL_|CURL_|GIT_|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SANCHO_)/.test(input.env)) throw new Error("Credentials cannot be injected into process-control or proxy environment variables.");
  if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(input.header) || /^(host|connection|proxy-.*|content-.*|transfer-encoding|cookie|set-cookie|upgrade|trailer|te)$/i.test(input.header)) throw new Error("This authentication header is unsupported. Use Authorization or X-Api-Key.");
  if (typeof input.secret !== "string" || input.secret.length < 8 || input.secret.length > 4096 || /[^\x21-\x7e]/.test(input.secret)) throw new Error("Use a printable ASCII token of 8–4096 characters. Private keys and multiline credentials are unsupported.");
  if (typeof input.prefix !== "string" || input.prefix.length > 32 || /[^\x20-\x7e]/.test(input.prefix)) throw new Error("The authentication prefix is invalid.");
  let target: URL;
  try { target = new URL(input.target); } catch { throw new Error("Enter the full HTTPS target URL, including a path prefix."); }
  if (target.protocol !== "https:" || target.port || target.username || target.password || target.search || target.hash || !/^[a-z0-9.-]+$/.test(target.hostname) || !target.hostname.includes(".") || /^[\d.]+$/.test(target.hostname) || /(^|\.)(localhost|local|internal)$/.test(target.hostname) || /[%\\]/.test(input.target) || !target.pathname.endsWith("/")) throw new Error("Use a public HTTPS hostname on port 443 and a path prefix ending in /. Wildcards, IP addresses, and encoded paths are unsupported.");
  if (!Array.isArray(input.methods) || !input.methods.length || input.methods.some((method) => !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method))) throw new Error("Select allowed HTTP methods.");
  const workspace = await realpath(input.workspace);
  if (typeof input.label !== "string" || !input.label.trim() || input.label.length > 80) throw new Error("Enter a name of at most 80 characters.");
  return { id: input.id, label: input.label.trim(), workspace, env: input.env, header: input.header, prefix: input.prefix, target: target.href, methods: [...new Set(input.methods)], revision: randomUUID(), secret: input.secret };
}

export function permits(record: CredentialMetadata, url: URL, method: string): boolean {
  const target = new URL(record.target);
  return url.origin === target.origin && !url.username && !url.password && !/%|\\/.test(url.pathname) && url.pathname.startsWith(target.pathname) && record.methods.includes(method);
}
export function redact(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) for (const value of new Set([secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")])) text = text.split(value).join("[REDACTED]");
  return text;
}
