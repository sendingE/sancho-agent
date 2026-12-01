import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") process.exit(0);

const target = { arm64: "aarch64-apple-darwin", x64: "x86_64-apple-darwin" }[process.arch];
if (!target) throw new Error(`No macOS MXC profile generator target for ${process.arch}.`);

const root = fileURLToPath(new URL("../", import.meta.url));
const name = "sancho-mxc-profile";
const targetDir = join(root, ".cache", "mxc-profile");
const manifest = join(root, "native", "mxc-profile", "Cargo.toml");

function cargo(command, args, stdio = "inherit") {
  const result = spawnSync("cargo", [command, "--locked", "--manifest-path", manifest, ...args], {
    cwd: root, stdio, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error?.code === "ENOENT") {
    throw new Error("Building Sancho from source on macOS requires Rust and Cargo on PATH.");
  }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`MXC profile generator cargo ${command} failed for ${target} (${result.signal ?? result.status}).`);
  return result.stdout;
}

function stage(output, write) {
  const staged = `${output}.${randomUUID()}.tmp`;
  mkdirSync(dirname(output), { recursive: true });
  try {
    write(staged);
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true });
  }
}

// These two crates omit their root licenses from the registry tarballs. The
// fallback texts come from the revisions recorded in their .cargo_vcs_info.json.
const upstreamLicenses = new Map([
  ["flatbuffers@25.12.19", "flatbuffers-25.12.19-Apache-2.0.txt"],
  ["mxc-sdk@1.0.0", "mxc-sdk-1.0.0-MIT.txt"],
]);

function dependencyNotices({ packages, resolve }) {
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
  const included = new Set([resolve.root]);
  for (const id of included) {
    for (const dependency of nodes.get(id).deps) {
      if (dependency.dep_kinds.some(({ kind }) => kind !== "dev")) included.add(dependency.pkg);
    }
  }
  included.delete(resolve.root);
  const sections = ["Sancho MXC profile generator third-party notices", `Target: ${target}`];
  const dependencies = packages.filter(({ id }) => included.has(id))
    .sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
  for (const dependency of dependencies) {
    const { name, version, license, license_file: licenseFile, manifest_path: manifestPath } = dependency;
    const directory = realpathSync(dirname(manifestPath));
    const files = readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(?:licen[cs]e|notice|copyright|copying|unlicense)(?:[._-].+)?$/i.test(entry.name))
      .map((entry) => relative(directory, join(entry.parentPath, entry.name)));
    if (licenseFile) files.push(licenseFile);
    const entries = [...new Set(files)].sort().map((file) => {
      if (!/^[\w.+-]+(?:\/[\w.+-]+)*$/.test(file) || file.split("/").includes("..")) {
        throw new Error(`Invalid Cargo license path for ${name}@${version}.`);
      }
      const path = realpathSync(join(directory, file));
      if (!path.startsWith(`${directory}/`)) throw new Error(`Cargo license escaped ${name}@${version}.`);
      return [file, path];
    });
    const upstream = upstreamLicenses.get(`${name}@${version}`);
    if (upstream) entries.push([upstream, join(root, "assets", "licenses", upstream)]);
    if (!entries.length) throw new Error(`No license or notice files found for ${name}@${version}.`);

    sections.push(`${name} ${version} — ${license?.replace(/\s+/g, " ") ?? "see license files"}`);
    for (const [file, path] of entries) sections.push(`${file}\n\n${readFileSync(path, "utf8").trimEnd()}`);
  }
  return sections.join("\n\n") + "\n";
}

cargo("build", ["--release", "--target", target, "--target-dir", targetDir, "--bin", name]);
const metadata = JSON.parse(cargo("metadata", ["--offline", "--filter-platform", target, "--format-version", "1"], ["ignore", "pipe", "inherit"]));
const notices = dependencyNotices(metadata);
stage(join(root, "dist", "third-party", "mxc-profile-NOTICES.txt"), (path) => writeFileSync(path, notices));
stage(join(root, "dist", "sandbox", "bin", name), (path) => {
  copyFileSync(join(targetDir, target, "release", name), path);
  chmodSync(path, 0o755);
});
