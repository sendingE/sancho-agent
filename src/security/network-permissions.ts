import { createHash } from "node:crypto";
import { matchNetwork, type NetworkTarget, type PermissionRules } from "./permission-rules.js";

export interface NetworkGrant { id: string; scope: NetworkTarget["scope"]; origin: string }
export interface NetworkDecision { action: "allow" | "ask" | "deny"; allowPrivate: boolean; source: string }
export const networkGrant = (target: NetworkTarget): NetworkGrant => ({ id: `network-${createHash("sha256").update(`${target.scope}:${target.origin}`).digest("hex")}`, scope: target.scope, origin: target.origin });

export class NetworkPermissions {
  private grants = new Map<string, NetworkGrant>();
  get all(): NetworkGrant[] { return [...this.grants.values()].map((grant) => ({ ...grant })); }
  grant(target: NetworkTarget): void {
    const grant = networkGrant(target);
    if (this.grants.size >= 256 && !this.grants.has(grant.id)) throw new Error("The session has reached its network grant limit.");
    this.grants.set(grant.id, grant);
  }
  revoke(id?: string): void { if (id) this.grants.delete(id); else this.grants.clear(); }
  check(target: NetworkTarget, rules: PermissionRules): NetworkDecision {
    const matches = rules.rules.filter((rule) => matchNetwork(rule, target));
    if (matches.some((rule) => rule.action === "deny")) return { action: "deny", allowPrivate: false, source: "rule" };
    if (matches.some((rule) => rule.action === "ask")) return { action: "ask", allowPrivate: false, source: "rule" };
    const allow = matches.filter((rule) => rule.action === "allow");
    if (allow.length) return { action: "allow", allowPrivate: allow.some((rule) => rule.allowPrivate), source: "rule" };
    if (this.grants.has(networkGrant(target).id)) return { action: "allow", allowPrivate: false, source: "session" };
    return { action: "ask", allowPrivate: false, source: "default" };
  }
}
