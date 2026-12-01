import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverToolchainReads, workloadEnvironment, toolchainReadPaths } from "../src/sandbox/environment.js";
import { appendSeatbeltRules } from "../src/sandbox/seatbelt-profile.js";

describe("developer workload environment", () => {
  it("inherits host values without mutating them, pins internal and cache overrides", () => {
    const parent = { PATH: "/custom/bin:/usr/bin", HOME: "/Users/test", PROJECT_FLAG: "hello", API_TOKEN: "unmanaged-test-only", TMPDIR: "/tmp/host", NPM_CONFIG_CACHE: "/unsafe/cache", GIT_CONFIG_GLOBAL: "/Users/test/.gitconfig" };
    const environment = workloadEnvironment(parent, "/project", "/scratch", "/node/bin/node");
    expect(environment).toMatchObject({ PATH: parent.PATH, HOME: parent.HOME, PROJECT_FLAG: "hello", API_TOKEN: parent.API_TOKEN, TMPDIR: "/scratch", NPM_CONFIG_CACHE: "/project/node_modules/.cache/sancho/npm", ELECTRON_RUN_AS_NODE: "1" });
    expect(parent.TMPDIR).toBe("/tmp/host");
    expect(environment.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(parent.GIT_CONFIG_GLOBAL).toBe("/Users/test/.gitconfig");
  });
  it("does not turn a broad PATH into a root or home read grant", () => {
    const paths = toolchainReadPaths({ PATH: "/:/Users:/Users/test:/Users/test/tools/bin:.:relative:/tmp" }, "/Users/test");
    expect(paths).toContain("/Users/test/tools/bin");
    for (const path of ["/", "/Users", "/Users/test", "/tmp", ".", "relative"]) expect(paths).not.toContain(path);
  });
  it("follows the selected npm, pnpm, Corepack and Yarn shims into their specific package roots", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "sancho-toolchain-"));
    try {
      const home = join(root, "home");
      const workspace = join(root, "project");
      const prefix = join(root, "install");
      const bin = join(prefix, "bin");
      const packages = join(prefix, "lib", "node_modules");
      const corepackCache = join(home, ".cache", "node", "corepack");
      await Promise.all([mkdir(bin, { recursive: true }), mkdir(corepackCache, { recursive: true })]);
      for (const [command, pkg, entry] of [
        ["npm", "npm", "bin/npm-cli.js"], ["pnpm", "pnpm", "bin/pnpm.cjs"],
        ["corepack", "corepack", "dist/corepack.js"], ["yarn", "corepack", "dist/yarn.js"],
      ] as const) {
        const target = join(packages, pkg, entry);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, "#!/bin/sh\n", { mode: 0o700 });
        await symlink(target, join(bin, command));
      }
      const node = join(root, "standalone", "node");
      await mkdir(dirname(node));
      await writeFile(node, "#!/bin/sh\n", { mode: 0o700 });
      await symlink(node, join(bin, "node"));
      const { paths } = await discoverToolchainReads({ PATH: bin }, workspace, home);
      expect(new Set(paths)).toEqual(new Set([bin, join(packages, "npm"), join(packages, "pnpm"), join(packages, "corepack"), corepackCache, node]));
      const customCache = join(home, "arbitrary-data");
      await mkdir(customCache);
      const { paths: withCacheOverride } = await discoverToolchainReads({ PATH: bin, COREPACK_HOME: customCache }, workspace, home);
      expect(withCacheOverride).not.toContain(customCache);
      expect(withCacheOverride).not.toContain(corepackCache);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("rejects home and workspace aliases and an unrelated executable target", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "sancho-toolchain-"));
    try {
      const home = join(root, "home");
      const workspace = join(root, "project");
      const bin = join(root, "install", "bin");
      const privateFile = join(home, "private-data");
      await Promise.all([mkdir(home), mkdir(workspace), mkdir(bin, { recursive: true })]);
      await writeFile(privateFile, "fixture only", { mode: 0o700 });
      const homeAlias = join(root, "alias", "bin");
      const workspaceAlias = join(workspace, "bin");
      await mkdir(dirname(homeAlias));
      await symlink(home, homeAlias);
      await symlink(bin, workspaceAlias);
      await symlink(privateFile, join(bin, "npm"));
      const { paths } = await discoverToolchainReads({ PATH: [homeAlias, workspaceAlias, bin].join(delimiter) }, workspace, home);
      expect(paths).toEqual([bin]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("reads Rustup settings and verified installed toolchains only for selected Rustup shims", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "sancho-rustup-"));
    try {
      const home = join(root, "home");
      const workspace = join(root, "project");
      const bin = join(home, ".cargo", "bin");
      const rustup = join(bin, "rustup");
      const rustupHome = join(home, ".rustup");
      const toolchain = join(rustupHome, "toolchains", "stable-test");
      await Promise.all([mkdir(bin, { recursive: true }), mkdir(join(toolchain, "bin"), { recursive: true }), mkdir(workspace)]);
      await writeFile(rustup, "#!/bin/sh\n", { mode: 0o700 });
      await link(rustup, join(bin, "cargo"));
      await symlink("rustup", join(bin, "rustc"));
      await writeFile(join(rustupHome, "settings.toml"), "fixture only");
      await writeFile(join(toolchain, "bin", "rustc"), "#!/bin/sh\n", { mode: 0o700 });
      const standalone = join(root, "standalone", "bin");
      await mkdir(standalone, { recursive: true });
      for (const tool of ["cargo", "rustc"]) await writeFile(join(standalone, tool), "#!/bin/sh\n", { mode: 0o700 });
      await mkdir(join(rustupHome, "toolchains", "uninstalled"));
      expect(await discoverToolchainReads({ PATH: bin }, workspace, home)).toEqual({
        paths: [bin, join(rustupHome, "settings.toml"), toolchain],
        directoryEntries: [join(rustupHome, "toolchains")],
      });
      const earlier = `${standalone}${delimiter}${bin}`;
      expect(await discoverToolchainReads({ PATH: earlier }, workspace, home)).toEqual({ paths: [standalone, bin], directoryEntries: [] });

      const customHome = join(root, "rustup-custom");
      const customToolchain = join(customHome, "toolchains", "stable-test");
      await mkdir(join(customToolchain, "bin"), { recursive: true });
      await writeFile(join(customToolchain, "bin", "rustc"), "#!/bin/sh\n", { mode: 0o700 });
      await writeFile(join(customHome, "settings.toml"), "fixture only");
      expect(await discoverToolchainReads({ PATH: bin, RUSTUP_HOME: customHome }, workspace, home)).toEqual({
        paths: [bin, join(customHome, "settings.toml"), customToolchain],
        directoryEntries: [join(customHome, "toolchains")],
      });
      const alias = join(workspace, "rustup-alias");
      await symlink(customHome, alias);
      expect(await discoverToolchainReads({ PATH: bin, RUSTUP_HOME: alias }, workspace, home)).toEqual({ paths: [bin], directoryEntries: [] });
      expect(await discoverToolchainReads({ PATH: bin, RUSTUP_HOME: home }, workspace, home)).toEqual({ paths: [bin], directoryEntries: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps direct networking distinct from credential proxy access", () => {
    const base = "(version 1)\n(deny default)\n";
    const files = { readonlyPaths: [], readwritePaths: [], deniedPaths: [] };
    expect(() => appendSeatbeltRules(base, files, { network: "outbound" })).toThrow();
    const proxy = appendSeatbeltRules(base, files, { proxyPort: 12345, network: "outbound" });
    expect(proxy).toContain('(remote tcp "localhost:12345")');
    expect(proxy).not.toContain("allow network-inbound");
    const server = appendSeatbeltRules(base, files, { network: "server" });
    expect(server).toContain("(local tcp)");
    expect(server).not.toContain('(remote ip "*:*")');
  });
});
