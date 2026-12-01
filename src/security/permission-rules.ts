import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { domainToASCII } from "node:url";
import { isIP } from "node:net";
import { resolveSanchoHome } from "../auth/store.js";

export type PermissionResource = "file_read" | "file_write" | "command" | "shell_network" | "tool_network";
export type RuleAction = "allow" | "ask" | "deny";
export interface PermissionRule { id: string; resource: PermissionResource; target: string; action: RuleAction; allowPrivate?: boolean }
export interface PermissionRules { version: 1; rules: PermissionRule[] }
export interface NetworkTarget { scope: "shell_network" | "tool_network"; origin: string; hostname: string; port: number; protocol: "http:" | "https:" }

export function networkTarget(value: string, scope: NetworkTarget["scope"]): NetworkTarget {
  if (/[\s\\\x00-\x1f\x7f]/.test(value)) throw new Error("The network address format is invalid.");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Use an HTTP or HTTPS URL without embedded credentials.");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname || (!isIP(hostname) && (!domainToASCII(hostname) || !/^[a-z0-9.-]+$/.test(hostname)))) throw new Error("The target host is invalid.");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const authority = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  return { scope, origin: `${url.protocol}//${authority}:${port}`, hostname, port, protocol: url.protocol as NetworkTarget["protocol"] };
}

export function validateRules(value: unknown): PermissionRules {
  const input = value as PermissionRules & { upstreamDns?: string };
  if (!input || input.version !== 1 || !Array.isArray(input.rules) || input.rules.length > 256) throw new Error("The permission config requires version: 1 and at most 256 rules.");
  if (input.upstreamDns !== undefined && !["local", "trusted-proxy"].includes(input.upstreamDns)) throw new Error("upstreamDns must be local or trusted-proxy.");
  const ids = new Set<string>();
  const rules = input.rules.map((rule) => {
    if (!rule || !/^[a-zA-Z0-9_-]{1,80}$/.test(rule.id) || ids.has(rule.id) || !["file_read", "file_write", "command", "shell_network", "tool_network"].includes(rule.resource) || !["allow", "ask", "deny"].includes(rule.action) || typeof rule.target !== "string" || !rule.target || rule.target.length > 4096 || /[\x00-\x1f\x7f]/.test(rule.target)) throw new Error("A permission rule is invalid or an ID is duplicated.");
    ids.add(rule.id);
    if (rule.allowPrivate !== undefined && typeof rule.allowPrivate !== "boolean") throw new Error("allowPrivate must be a boolean.");
    let target = rule.target;
    if (rule.resource.endsWith("_network")) {
      const wildcard = /^(https?:\/\/)\*\./.test(target);
      const parsed = networkTarget(target.replace("://*.", "://wildcard."), rule.resource as NetworkTarget["scope"]);
      const url = new URL(target.replace("://*.", "://wildcard."));
      if (url.pathname !== "/" || url.search || url.hash) throw new Error("Network rules specify the protocol, host, and port only.");
      target = wildcard ? parsed.origin.replace("://wildcard.", "://*.") : parsed.origin;
      if (rule.allowPrivate && (wildcard || rule.action !== "allow")) throw new Error("Private network access requires an explicit allow rule for an exact host, without wildcards.");
    } else {
      if (rule.allowPrivate !== undefined) throw new Error("allowPrivate applies only to network rules.");
      if (rule.resource.startsWith("file_")) {
        if (isAbsolute(target) || target.split(/[\\/]/).some((part) => part === "..") || /[?*\\]/.test(target.replace(/\/\*\*$/, ""))) throw new Error("File rules use paths relative to the workspace. Recursive directory rules end with /**.");
        if (rule.action === "ask") throw new Error("File path rules support allow and deny. The default policy handles per-call prompts.");
      }
    }
    return { id: rule.id, resource: rule.resource, target, action: rule.action, ...(rule.allowPrivate !== undefined ? { allowPrivate: rule.allowPrivate } : {}) };
  });
  // Earlier versions saved this DNS preference. Routing now follows the applicable upstream.
  return { version: 1, rules };
}

export function matchNetwork(rule: PermissionRule, target: NetworkTarget): boolean {
  if (rule.resource !== target.scope) return false;
  if (!rule.target.includes("://*.") ) return rule.target === target.origin;
  const expected = networkTarget(rule.target.replace("://*.", "://wildcard."), target.scope);
  return target.protocol === expected.protocol && target.port === expected.port && target.hostname.endsWith(expected.hostname.slice("wildcard".length)) && target.hostname !== expected.hostname.slice("wildcard.".length);
}

export function matchFile(rule: PermissionRule, path: string, workspace: string): boolean {
  const base = resolve(workspace, rule.target.replace(/\/\*\*$/, ""));
  const suffix = relative(base, path);
  return path === base || (rule.target.endsWith("/**") && suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

/** User-owned configuration outside the workspace. Never read project-supplied policy. */
export class PermissionRulesStore {
  readonly directory: string;
  constructor(home = resolveSanchoHome()) { this.directory = join(home, "permissions"); }
  path(workspace: string): string { return join(this.directory, `${createHash("sha256").update(workspace).digest("hex")}.json`); }
  async read(workspace: string): Promise<PermissionRules> {
    let file;
    try { file = await open(this.path(workspace), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, rules: [] }; throw error; }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 256 * 1024) throw new Error("The permission configuration file is invalid or too large.");
      return validateRules(JSON.parse(await file.readFile("utf8")));
    } finally { await file.close(); }
  }
  async write(workspace: string, input: unknown): Promise<PermissionRules> {
    const rules = validateRules(input);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = join(this.directory, `${randomUUID()}.tmp`);
    try {
      const file = await open(temp, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(rules, null, 2) + "\n"); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path(workspace));
    } finally { await unlink(temp).catch(() => {}); }
    return rules;
  }
}
