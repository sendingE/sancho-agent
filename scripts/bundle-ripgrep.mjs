import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Arch } from "electron-builder";

const run = promisify(execFile);
const version = "15.2.0";
// Official upstream release archive checksums. Never use the build host's PATH rg.
const releases = {
  arm64: ["aarch64-apple-darwin", "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4"],
  x64: ["x86_64-apple-darwin", "af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1"],
};

export default async function bundleRipgrep({ electronPlatformName, arch, appOutDir, packager }) {
  if (electronPlatformName !== "darwin") return;
  const release = releases[Arch[arch]];
  if (!release) throw new Error(`No macOS ripgrep distribution for ${Arch[arch]}.`);
  const [target, expectedHash] = release;
  const name = `ripgrep-${version}-${target}`;
  const url = `https://github.com/BurntSushi/ripgrep/releases/download/${version}/${name}.tar.gz`;
  const resources = join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents", "Resources");
  const binaryDirectory = join(resources, "sancho-tools");
  const licenseDirectory = join(resources, "licenses", "ripgrep");
  const scratch = await mkdtemp(join(tmpdir(), "sancho-ripgrep-"));
  try {
    const archive = join(scratch, `${name}.tar.gz`);
    await run("/usr/bin/curl", ["--disable", "--fail", "--show-error", "--silent", "--location", "--proto", "=https",
      "--proto-redir", "=https", "--max-time", "90", "--output", archive, url]);
    const hash = createHash("sha256").update(await readFile(archive)).digest("hex");
    if (hash !== expectedHash) throw new Error(`ripgrep ${version} for ${target} did not match its pinned SHA-256.`);
    await mkdir(binaryDirectory, { recursive: true });
    await mkdir(licenseDirectory, { recursive: true });
    for (const file of ["rg", "COPYING", "LICENSE-MIT", "UNLICENSE"]) {
      const { stdout } = await run("/usr/bin/tar", ["-xOf", archive, `${name}/${file}`], { encoding: "buffer", maxBuffer: 20 * 1024 * 1024 });
      await writeFile(join(file === "rg" ? binaryDirectory : licenseDirectory, file), stdout, { mode: file === "rg" ? 0o755 : 0o644 });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
