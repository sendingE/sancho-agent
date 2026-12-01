import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionRulesStore, validateRules, networkTarget } from "../src/security/permission-rules.js";
import { NetworkPermissions } from "../src/security/network-permissions.js";
import { SessionPermissionPolicy } from "../src/security/session-permission-policy.js";
import { BuiltinTools } from "../src/tools/builtin-tools.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const rule = (target: string, action = "allow", resource = "shell_network", extra = {}) => ({ id: Math.random().toString(36).slice(2), target, action, resource, ...extra });
describe("unified scoped permission rules", () => {
  it("normalizes origin, matches subdomains only, and separates tool/shell grants", () => {
    const policy = new NetworkPermissions(), target = networkTarget("https://API.Example.com./a", "shell_network");
    expect(target.origin).toBe("https://api.example.com:443");
    const rules = validateRules({ version: 1, rules: [rule("https://*.example.com")] });
    expect(policy.check(target, rules).action).toBe("allow");
    expect(policy.check(networkTarget("https://example.com", "shell_network"), rules).action).toBe("ask");
    expect(policy.check(networkTarget("http://api.example.com", "shell_network"), rules).action).toBe("ask");
    policy.grant(target);
    expect(policy.check(target, { version: 1, rules: [] }).action).toBe("allow");
    expect(policy.check({ ...target, scope: "tool_network" }, rules).action).toBe("ask");
    policy.revoke(); expect(policy.all).toEqual([]);
  });
  it("deny and explicit ask override allow and session grants; private access must be explicit", () => {
    const policy = new NetworkPermissions(), target = networkTarget("https://api.example.com", "shell_network"); policy.grant(target);
    const rules = validateRules({ version: 1, rules: [rule("https://*.example.com"), rule(target.origin, "deny")] });
    expect(policy.check(target, rules).action).toBe("deny");
    expect(policy.check(target, validateRules({ version: 1, rules: [rule(target.origin, "ask")] })).action).toBe("ask");
    expect(() => validateRules({ version: 1, rules: [rule("https://*.example.com", "allow", "shell_network", { allowPrivate: true })] })).toThrow();
    const embeddedCredential = new URL("https://example.com"); embeddedCredential.username = "fixture-user"; embeddedCredential.password = "fixture-password";
    for (const target of [embeddedCredential.toString(), "https://example.com/path", "https://example.com?x=1", "https://example.com\\@other.com", "file:///etc/passwd"]) expect(() => validateRules({ version: 1, rules: [rule(target)] })).toThrow();
  });
  it("limits session grants to the exact protocol, host, port and tool scope", () => {
    const policy = new NetworkPermissions(), rules = { version: 1 as const, rules: [] };
    const target = networkTarget("https://api.example.com", "shell_network");
    policy.grant(target);
    expect(policy.check(target, rules).action).toBe("allow");
    expect(new NetworkPermissions().check(target, rules).action).toBe("ask");
    expect(policy.check({ ...target, scope: "tool_network" }, rules).action).toBe("ask");
    for (const other of ["https://example.com", "http://api.example.com", "https://api.example.com:8443"]) {
      expect(policy.check(networkTarget(other, "shell_network"), rules).action).toBe("ask");
    }
    expect(policy.check(target, validateRules({ version: 1, rules: [rule(target.origin, "deny")] })).action).toBe("deny");
    policy.revoke(policy.all[0]?.id);
    expect(policy.check(target, rules).action).toBe("ask");
  });
  it("loads durable rules without restoring volatile grants and rejects corrupted configuration", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-rule-test-"))); roots.push(root);
    const store = new PermissionRulesStore(root), workspace = join(root, "project");
    expect(await store.read(workspace)).toEqual({ version: 1, rules: [] });
    await store.write(workspace, { version: 1, rules: [rule("src/**", "deny", "file_write")] });
    expect((await store.read(workspace)).rules).toHaveLength(1);
    for (const upstreamDns of ["local", "trusted-proxy"]) {
      const legacyRules = { version: 1, rules: [rule("src/**", "deny", "file_write")], upstreamDns };
      await writeFile(store.path(workspace), JSON.stringify(legacyRules));
      const loaded = await store.read(workspace);
      expect(loaded).toEqual({ version: 1, rules: legacyRules.rules });
      await store.write(workspace, loaded);
      expect(await store.read(workspace)).toEqual(loaded);
      expect(await readFile(store.path(workspace), "utf8")).not.toContain("upstreamDns");
    }
    await writeFile(store.path(workspace), "broken"); await expect(store.read(workspace)).rejects.toThrow();
  });
  it("configured file denies win over session writes and are passed to shell containment", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sancho-rule-test-"))); roots.push(root);
    await mkdir(join(root, "private")); await writeFile(join(root, "private/data"), "test");
    const tools = new BuiltinTools({ homeDirectory: join(root, "control") });
    const policy = new SessionPermissionPolicy("s", root);
    policy.setRules({ version: 1, rules: [rule("private/**", "deny", "file_write"), rule("private/**", "deny", "file_read")] }); policy.grant();
    const context = { sessionId: "s", runId: "r", profile: "workspace-write" as const };
    const file = await tools.normalizeToolCall({ callId: "r", name: "read_file", arguments: { path: "private/data" }, rawArguments: "" }, { cwd: root, ...context });
    expect(policy.check(file, context).outcome).toBe("deny");
    const command = await tools.normalizeToolCall({ callId: "x", name: "run_command", arguments: { command: "cat private/data" }, rawArguments: "" }, { cwd: root, ...context });
    expect(policy.check(command, context)).toMatchObject({ constraints: { filesystem: { deniedReads: [join(root, "private")], deniedWrites: [join(root, "private")] } } });
    tools.credentials.close();
  });
});
