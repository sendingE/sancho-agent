import { cp, mkdir, readFile, writeFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(root, "src", "desktop", "renderer");
const destination = resolve(root, "dist", "desktop", "renderer");
const icon = resolve(root, "build", "icon.png");

await mkdir(destination, { recursive: true });
await mkdir(resolve(root, "dist", "credentials"), { recursive: true });
await mkdir(resolve(root, "dist", "auth"), { recursive: true });
await cp(resolve(root, "src", "credentials", "mitm-addon.py"), resolve(root, "dist", "credentials", "mitm-addon.py"));
await mkdir(resolve(destination, "assets"), { recursive: true });
await Promise.all([
  cp(resolve(root, "src", "desktop", "preload.cjs"), resolve(root, "dist", "desktop", "preload.cjs")),
  cp(resolve(root, "src", "desktop", "context-preload.cjs"), resolve(root, "dist", "desktop", "context-preload.cjs")),
  cp(resolve(source, "index.html"), resolve(destination, "index.html")),
  cp(resolve(source, "appearance.css"), resolve(destination, "appearance.css")),
  cp(resolve(source, "styles.css"), resolve(destination, "styles.css")),
  cp(resolve(source, "context.css"), resolve(destination, "context.css")),
  cp(resolve(source, "workbench.css"), resolve(destination, "workbench.css")),
  cp(resolve(source, "context-tray.html"), resolve(destination, "context-tray.html")),
  cp(icon, resolve(destination, "assets", "icon.png")),
  sharp(icon).resize(96, 96).png().toFile(resolve(root, "dist", "auth", "sancho-auth-icon.png")),
]);

// Bundle browser dependencies locally; no CDN, Node integration or CSP exception.
await build({ entryPoints: [resolve(source, "renderer.ts"), resolve(source, "markdown.ts"), resolve(source, "context-tray.ts")],
  outdir: destination, bundle: true, format: "esm", platform: "browser", target: "es2023", sourcemap: true });
await cp(resolve(root, "node_modules/marked/LICENSE"), resolve(destination, "marked-LICENSE.txt"));

// Preserve upstream attribution even when the packager removes dependency READMEs.
const licenses = resolve(root, "dist/third-party"); await mkdir(licenses, { recursive: true });
await cp(resolve(root, "assets/licenses"), licenses, { recursive: true });
await cp(resolve(root, "node_modules/sharp/LICENSE"), resolve(licenses, "sharp-LICENSE.txt"));
const sharpPackagePath = await realpath(resolve(root, "node_modules/sharp/package.json"));
const sharpRequire = createRequire(sharpPackagePath);
const sharpPackage = JSON.parse(await readFile(sharpPackagePath, "utf8"));
const native = [];
for (const name of Object.keys(sharpPackage.optionalDependencies ?? {}).filter(name => name.startsWith("@img/sharp-libvips-"))) {
  let path; try { path = sharpRequire.resolve(`${name}/package`); } catch { continue; }
  const directory = dirname(path), prefix = name.slice("@img/".length);
  const metadata = JSON.parse(await readFile(path, "utf8"));
  await cp(path, resolve(licenses, `${prefix}-package.json`));
  await cp(resolve(directory, "README.md"), resolve(licenses, `${prefix}-notices.md`));
  await cp(resolve(directory, "versions.json"), resolve(licenses, `${prefix}-versions.json`));
  native.push({ name, version: metadata.version, license: metadata.license });
}
if (process.platform === "darwin" && !native.length) throw new Error("Missing packaged libvips license metadata.");
await writeFile(resolve(licenses, "image-runtime.json"), JSON.stringify({ sharp: sharpPackage.version, native }, null, 2) + "\n");
