// Read-only final-App inventory. Run using the candidate Electron in Node mode
// so app.asar reads resolve through the same filesystem adapter as the product.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { lstat, open, readFile, readdir, readlink, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
const require = createRequire(import.meta.url);
// Hash physical archive bytes while retaining normal fs for logical ASAR reads.
const physical = process.versions.electron ? require("original-fs") : require("node:fs");

const macho = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
export function validateInstallerMetadata(actual, expected) {
  if (actual.version !== expected.version) throw new Error("Installer App version differs from its release version.");
  if (!/^15(?:\.0){0,2}$/.test(actual.minimumMacOS)) throw new Error("The first installer must declare macOS 15.0 as its minimum.");
  if (actual.architectures.join(",") !== "arm64") throw new Error("The first installer must contain an arm64 main executable.");
  for (const field of ["electron", "node", "chromium"]) if (actual[field] !== expected[field]) throw new Error(`Unexpected packaged ${field} version.`);
}
export function nativeComponentFamily(path) {
  if (/\/Frameworks\/SanchoCredentialProxy\.app\//.test(path)) return "credential-proxy";
  if (/\/sancho-tools\/rg$/.test(path)) return "ripgrep";
  if (/\/dist\/sandbox\/bin\/sancho-mxc-profile$/.test(path)) return "mxc-profile";
  if (/\/node_modules\/(?:@koromix\/)?koffi(?:[-/])/.test(path)) return "koffi";
  if (/\/node_modules\/@microsoft\/mxc-sdk\//.test(path)) return "mxc-sdk";
  if (/\/node_modules\/(?:@img\/sharp[^/]*|sharp)\//.test(path)) return "sharp-libvips";
  if (/\/node_modules\/node-pty\//.test(path)) return "node-pty";
  if (/^Contents\/(?:MacOS\/Sancho$|Frameworks\/(?:Electron|Sancho Helper|Mantle|ReactiveObjC|Squirrel))/.test(path)) return "electron-chromium";
  throw new Error("Unclassified native component requires a notice review: " + path);
}
export async function sha256(path) {
  const hash = createHash("sha256"); for await (const bytes of physical.createReadStream(path)) hash.update(bytes); return hash.digest("hex");
}
export async function appTree(app) {
  const root = await realpath(app), files = {}, links = {};
  async function walk(prefix) {
    for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name, path = join(root, relative);
      if (entry.isDirectory()) await walk(relative);
      else if (entry.isSymbolicLink()) {
        const target = await realpath(path);
        if (target !== root && !target.startsWith(root + "/")) throw new Error("Packaged symlink escapes the App: " + relative);
        links[relative] = await readlink(path);
      } else if (entry.isFile()) files[relative] = { sha256: await sha256(path), mode: (await lstat(path)).mode & 0o777 };
      else throw new Error("Unsupported packaged filesystem entry: " + relative);
    }
  }
  await walk(""); return { files, links };
}
export function compareAppTrees(expected, actual) {
  for (const kind of ["files", "links"]) {
    const a = Object.keys(expected[kind]).sort(), b = Object.keys(actual[kind]).sort();
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("Installer App file set differs from the verified App.");
    for (const path of a) if (JSON.stringify(expected[kind][path]) !== JSON.stringify(actual[kind][path])) throw new Error("Installer App content differs: " + path);
  }
}
export async function inventoryApp(app, expected) {
  const root = await realpath(app), resources = join(root, "Contents/Resources"), asar = join(resources, "app.asar");
  if (await realpath(process.execPath) !== await realpath(join(root, "Contents/MacOS/Sancho"))) throw new Error("Run acceptance using the actual candidate App executable.");
  const pkg = JSON.parse(await readFile(join(asar, "package.json"), "utf8"));
  const plist = key => execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, join(root, "Contents/Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const metadata = { version: plist("CFBundleShortVersionString"), minimumMacOS: plist("LSMinimumSystemVersion"),
    architectures: execFileSync("/usr/bin/lipo", ["-archs", join(root, "Contents/MacOS/Sancho")], { encoding: "utf8" }).trim().split(/\s+/),
    electron: process.versions.electron, node: process.versions.node, chromium: process.versions.chrome };
  validateInstallerMetadata(metadata, expected);
  // electron-builder removes development dependencies and build configuration
  // from package.json. Inspect actual process versions and Info.plist above.
  if (pkg.version !== expected.version) throw new Error("Packaged manifest disagrees with the release version.");
  const tree = await appTree(root), native = [];
  for (const [relative, file] of Object.entries(tree.files)) {
    const path = join(root, relative), handle = await physical.promises.open(path, "r"), bytes = Buffer.alloc(4);
    let count; try { count = (await handle.read(bytes, 0, 4, 0)).bytesRead; } finally { await handle.close(); }
    if (count !== 4 || !macho.has(bytes.readUInt32BE())) continue;
    const family = nativeComponentFamily(relative);
    const architectures = execFileSync("/usr/bin/lipo", ["-archs", path], { encoding: "utf8" }).trim().split(/\s+/);
    // node-pty publishes CPU-specific prebuilds in one package and selects
    // process.platform/process.arch at runtime. Inventory the unused x64 copy
    // as shipped data; its presence does not make the App an Intel build.
    const nonTargetPrebuild = family === "node-pty" && /\/prebuilds\/darwin-x64\//.test(relative);
    if (!architectures.includes("arm64") && !nonTargetPrebuild) throw new Error("Required native component lacks arm64: " + relative);
    // otool-classic interprets a name ending in '(GPU)' as archive(member).
    // Pass a real read-only descriptor so normal Electron helper names work.
    const descriptor = physical.openSync(path, "r");
    let libraries;
    try {
      libraries = execFileSync("/usr/bin/otool", ["-L", "/dev/fd/3"], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe", descriptor] }).split("\n").filter(line => /^\s+\S/.test(line)).map(line => line.trim().replace(/ \(compatibility version.*$/, ""));
    } finally { physical.closeSync(descriptor); }
    native.push({ path: relative, family, architectures, loadableOnTarget: architectures.includes("arm64"), sha256: file.sha256, libraries });
  }
  if (!native.length) throw new Error("No native components were inventoried.");
  const notices = [];
  async function required(candidates) {
    for (const path of candidates) {
      try { const bytes = await readFile(join(root, path)); if (!bytes.length) throw new Error("Empty required notice: " + path); notices.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length }); return; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    throw new Error("Required notice/source is missing: " + candidates.join(" or "));
  }
  const dist = "Contents/Resources/app.asar/dist/third-party";
  for (const path of ["Contents/Resources/licenses/electron/LICENSE", "Contents/Resources/licenses/electron/LICENSES.chromium.html", `${dist}/image-runtime.json`, `${dist}/sharp-LICENSE.txt`, `${dist}/sharp-libvips-darwin-arm64-notices.md`, `${dist}/LGPL-3.0.txt`, `${dist}/GPL-3.0.txt`, `${dist}/image-runtime-notices.md`, `${dist}/mxc-profile-NOTICES.txt`, `${dist}/mxc-sdk-1.0.0-MIT.txt`, "Contents/Resources/licenses/ripgrep/COPYING", "Contents/Resources/licenses/ripgrep/LICENSE-MIT", "Contents/Resources/licenses/ripgrep/UNLICENSE"]) await required([path]);
  const families = new Set(native.map(component => component.family));
  if (families.has("koffi")) await required(["Contents/Resources/app.asar/node_modules/koffi/LICENSE.txt", "Contents/Resources/app.asar/node_modules/koffi/LICENSE"]);
  if (families.has("node-pty")) await required(["Contents/Resources/app.asar/node_modules/node-pty/LICENSE", "Contents/Resources/app.asar/node_modules/node-pty/LICENSE.md"]);
  if (!families.has("credential-proxy")) throw new Error("The default credential runtime is missing from the App.");
  const proxyRoot = join(resources, "licenses/mitmproxy");
  const inventory = JSON.parse(await readFile(join(proxyRoot, "inventory.json"), "utf8"));
  const distribution = JSON.parse(await readFile(join(proxyRoot, "distribution.json"), "utf8"));
  for (const file of [...inventory.components.flatMap(component => component.files), ...inventory.extraFiles]) {
    if (await sha256(join(proxyRoot, file.path)) !== file.sha256) throw new Error("Credential notice hash mismatch: " + file.path);
  }
  for (const source of inventory.correspondingSources) if (await sha256(join(proxyRoot, "source-archives", source.filename)) !== source.sha256) throw new Error("Corresponding source hash mismatch: " + source.name);
  for (const file of distribution.installedPackageNotices) if (await sha256(join(proxyRoot, "installed-package-notices", file.path)) !== file.sha256) throw new Error("Installed notice hash mismatch: " + file.path);
  return { metadata, native, notices, proxy: { python: distribution.python, sourceCount: inventory.correspondingSources.length, noticeCount: distribution.installedPackageNotices.length }, tree };
}
