import { cp, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";

/** Copy only the installed production graph, including native optional packages.
 * Nested layouts preserve version conflicts and work without pnpm's store. */
export async function copyDependencies(source: string, destination: string, ancestors = new Set<string>()): Promise<void> {
  const root = await realpath(source);
  if (ancestors.has(root)) return;
  const visited = new Set(ancestors).add(root);
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
  };
  const require = createRequire(join(root, "package.json"));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
    if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name)) throw new Error(`Invalid dependency: ${name}`);
    let packageRoot: string | undefined;
    for (const search of require.resolve.paths(name) ?? []) {
      const candidate = join(search, name);
      try { await stat(join(candidate, "package.json")); packageRoot = await realpath(candidate); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (!packageRoot) {
      if (manifest.optionalDependencies?.[name]) continue;
      throw new Error(`Missing production dependency: ${name}`);
    }
    if (visited.has(packageRoot)) continue;
    const target = join(destination, "node_modules", name);
    await mkdir(target, { recursive: true });
    const from = packageRoot;
    await cp(from, target, { recursive: true, dereference: true,
      filter: (path) => relative(from, path).split(/[\\/]/)[0] !== "node_modules" });
    await copyDependencies(from, target, visited);
  }
}

if (process.argv[1]?.endsWith("/copy-dependencies.js")) {
  const source = process.argv[2], destination = process.argv[3];
  if (!source || !destination || resolve(source) === resolve(destination)) throw new Error("Distinct source and destination required.");
  await copyDependencies(source, destination);
}
