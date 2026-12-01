import { constants, type Stats } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";

/** MXC's inheritDefaultEnvironment means backend defaults, not process.env. */
export function workloadEnvironment(parent: NodeJS.ProcessEnv, workspace: string, scratch: string, binary: string): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(parent).filter((entry): entry is [string, string] => entry[1] !== undefined));
  return {
    ...environment,
    PATH: parent.PATH ?? `/usr/bin:/bin:/usr/sbin:/sbin:${dirname(binary)}:/opt/homebrew/bin:/usr/local/bin`,
    HOME: parent.HOME ?? homedir(),
    TMPDIR: scratch,
    ELECTRON_RUN_AS_NODE: "1",
    GIT_OPTIONAL_LOCKS: "0",
    // Git fails at startup when a host global config exists but is outside
    // the sandbox. Keep repository settings available without reading it.
    GIT_CONFIG_GLOBAL: "/dev/null",
    // Project-local caches survive individual commands, without making the user's
    // home writable. User/global npmrc may contain unbrokered tokens.
    npm_config_cache: join(workspace, "node_modules/.cache/sancho/npm"),
    NPM_CONFIG_CACHE: join(workspace, "node_modules/.cache/sancho/npm"),
    npm_config_userconfig: join(scratch, "user.npmrc"),
    NPM_CONFIG_USERCONFIG: join(scratch, "user.npmrc"),
    npm_config_globalconfig: join(scratch, "global.npmrc"),
    NPM_CONFIG_GLOBALCONFIG: join(scratch, "global.npmrc"),
    npm_config_store_dir: join(workspace, "node_modules/.cache/sancho/pnpm/store"),
    NPM_CONFIG_STORE_DIR: join(workspace, "node_modules/.cache/sancho/pnpm/store"),
    npm_config_cache_dir: join(workspace, "node_modules/.cache/sancho/pnpm/cache"),
    NPM_CONFIG_CACHE_DIR: join(workspace, "node_modules/.cache/sancho/pnpm/cache"),
    npm_config_state_dir: join(workspace, "node_modules/.cache/sancho/pnpm/state"),
    NPM_CONFIG_STATE_DIR: join(workspace, "node_modules/.cache/sancho/pnpm/state"),
  };
}

/** Toolchains remain read-only. A broad PATH entry must not expose the home/root. */
export function toolchainReadPaths(environment: Record<string, string>, home = homedir()): string[] {
  const paths = (environment.PATH ?? "").split(delimiter).filter((path) => isAbsolute(path));
  return [...new Set([...paths, join(home, ".nvm/versions/node"), join(home, ".volta/tools/image/node"), join(home, ".local/share/pnpm")])]
    .map((path) => resolve(path)).filter((path) => boundedToolchainPath(path, home));
}

export function boundedToolchainPath(path: string, home = homedir()): boolean {
  const broad = new Set(["/", "/Users", "/Volumes", "/private", "/private/tmp", "/tmp", "/var", "/private/var", home]);
  return !broad.has(path) && !home.startsWith(`${path}/`) && !/^\/Users\/[^/]+$/.test(path);
}

const toolPackages: Readonly<Record<string, readonly string[]>> = {
  cargo: [],
  git: [],
  node: [],
  python: [],
  python3: [],
  rustc: [],
  npm: ["npm", "corepack"],
  npx: ["npm", "corepack"],
  corepack: ["corepack"],
  pnpm: ["pnpm", "@pnpm/exe", "corepack"],
  pnpx: ["pnpm", "@pnpm/exe", "corepack"],
  yarn: ["yarn", "@yarnpkg/cli-dist", "corepack"],
  yarnpkg: ["yarn", "@yarnpkg/cli-dist", "corepack"],
};

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

function macSystemAlias(path: string): string {
  return process.platform === "darwin" && /^\/(?:var|tmp|etc)\//.test(path) ? `/private${path}` : path;
}

async function isRustupShim(target: string, targetStat: Stats): Promise<boolean> {
  if (basename(target) === "rustup") return true;
  try {
    const rustup = await stat(join(dirname(target), "rustup"));
    return rustup.isFile() && rustup.dev === targetStat.dev && rustup.ino === targetStat.ino;
  } catch {
    return false;
  }
}

async function rustupReadPaths(path: string, canGrant: (path: string) => boolean): Promise<{ paths: string[]; toolchains: string } | undefined> {
  if (!isAbsolute(path)) return undefined;
  const requested = resolve(path);
  if (!canGrant(requested)) return undefined;
  try {
    const home = await realpath(requested);
    if (home !== macSystemAlias(requested) || !canGrant(home)) return undefined;
    const settings = join(home, "settings.toml");
    const toolchains = join(home, "toolchains");
    if (await realpath(settings) !== settings || !(await stat(settings)).isFile() || await realpath(toolchains) !== toolchains) return undefined;
    const installations = await readdir(toolchains, { withFileTypes: true });
    const roots = await Promise.all(installations.filter(entry => entry.isDirectory()).map(async entry => {
      const root = join(toolchains, entry.name);
      try {
        if (!canGrant(root) || await realpath(root) !== root) return undefined;
        const rustc = join(root, "bin", "rustc");
        if (await realpath(rustc) !== rustc || !(await stat(rustc)).isFile()) return undefined;
        await access(rustc, constants.X_OK);
        return root;
      } catch { return undefined; }
    }));
    const installed = roots.filter(root => root !== undefined);
    return installed.length ? { paths: [settings, ...installed], toolchains } : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve trusted host tool paths before making the read-only Seatbelt grants. */
export async function discoverToolchainReads(
  environment: Readonly<Record<string, string | undefined>>,
  workspace: string,
  home = homedir(),
): Promise<{ paths: string[]; directoryEntries: string[] }> {
  const requestedWorkspace = resolve(workspace);
  const [realHome, realWorkspace] = await Promise.all([
    realpath(home).catch(() => resolve(home)),
    realpath(workspace).catch(() => requestedWorkspace),
  ]);
  const canGrant = (path: string) => boundedToolchainPath(path, home) && boundedToolchainPath(path, realHome)
    && !/^\/Volumes\/[^/]+$/.test(path)
    && !within(path, requestedWorkspace) && !within(path, realWorkspace)
    && !within(requestedWorkspace, path) && !within(realWorkspace, path);

  const searchPaths = (environment.PATH ?? "").split(delimiter).filter(isAbsolute).map(path => resolve(path));
  const grants = new Set<string>();
  const directories = new Map<string, string>();
  const candidates = toolchainReadPaths({ PATH: environment.PATH ?? "" }, home);
  for (const candidate of candidates) {
    if (!canGrant(candidate)) continue;
    try {
      const canonical = await realpath(candidate);
      // Keep normal macOS aliases and narrow bin-to-bin aliases. Never turn an
      // alias named "bin" into read access to an unrelated directory tree.
      if (canonical !== macSystemAlias(candidate)
        && !(["bin", "sbin"].includes(basename(candidate)) && basename(canonical) === basename(candidate))) continue;
      if (!canGrant(canonical) || !(await stat(canonical)).isDirectory()) continue;
      directories.set(candidate, canonical);
      grants.add(canonical);
    } catch { /* A stale PATH entry grants nothing. */ }
  }

  // Unix global installs link <prefix>/bin/<tool> to its package under
  // <prefix>/lib/node_modules. Its CLI loads sibling files at runtime.
  // Trust that layout and the expected package name, never an arbitrary
  // symlink target's parent directory.
  let usesCorepack = false;
  let usesRustup = false;
  for (const [command, packageNames] of Object.entries(toolPackages)) {
    for (const candidate of searchPaths) {
      const directory = directories.get(candidate);
      if (!directory) continue;
      const executable = join(directory, command);
      try {
        await access(executable, constants.X_OK);
        const target = await realpath(executable);
        const targetStat = await stat(target);
        if (!targetStat.isFile()) continue;
        if ((command === "cargo" || command === "rustc") && canGrant(target) && await isRustupShim(target, targetStat)) {
          usesRustup = true;
          if (!within(target, directory)) grants.add(target);
        }
        if (canGrant(target) && !within(target, directory)) {
          const packageBase = join(dirname(directory), "lib", "node_modules");
          const packageRoot = packageNames.map(name => join(packageBase, name))
            .find(path => within(target, path));
          if (basename(directory) === "bin" && packageRoot && canGrant(packageRoot)) {
            grants.add(packageRoot);
            usesCorepack ||= basename(packageRoot) === "corepack";
          } else if (basename(target) === command) grants.add(target);
        }
        // Multiple versions can be present. Match the first runnable PATH entry.
        break;
      } catch { /* Continue in PATH order when a shim is absent or broken. */ }
    }
  }
  // Corepack's default cache contains previously installed package-manager code.
  // Keep it read-only and avoid granting an arbitrary directory supplied as a cache override.
  if (usesCorepack && environment.COREPACK_HOME === undefined && environment.XDG_CACHE_HOME === undefined) {
    const cache = join(realHome, ".cache", "node", "corepack");
    try {
      if (canGrant(cache) && await realpath(cache) === cache && (await stat(cache)).isDirectory()) grants.add(cache);
    } catch { /* A clean Corepack installation has no cache. */ }
  }
  const rustupHome = environment.RUSTUP_HOME ?? join(realHome, ".rustup");
  const rustup = usesRustup ? await rustupReadPaths(rustupHome, canGrant) : undefined;
  if (rustup) for (const path of rustup.paths) grants.add(path);
  // Rustup opens this parent directory before opening an installed toolchain
  // relative to its descriptor. This is an exact directory entry grant.
  return { paths: [...grants], directoryEntries: rustup ? [rustup.toolchains] : [] };
}
