import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Arch } from "electron-builder";
import { cleanSigningEnv } from "./build-environment.mjs";

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
export async function downloadVerified(url, destination, expectedHash) {
  await run("/usr/bin/curl", ["--disable", "--fail", "--show-error", "--silent", "--location", "--proto", "=https", "--proto-redir", "=https", "--max-time", "90", "--output", destination, url], { env: cleanSigningEnv(process.env) });
  if (createHash("sha256").update(await readFile(destination)).digest("hex") !== expectedHash) throw new Error("Credential proxy source did not match its pinned SHA-256.");
}
export default async function bundleCredentialProxy({ electronPlatformName, arch, appOutDir, packager }) {
  if (electronPlatformName !== "darwin") return;
  if (Arch[arch] !== process.arch) throw new Error("Build the credential proxy on a matching macOS architecture.");
  const contents = join(appOutDir, `${packager.appInfo.productFilename}.app`, "Contents");
  const notices = join(contents, "Resources/licenses/mitmproxy");
  const scratch = await mkdtemp(join(tmpdir(), "sancho-build-credential-proxy-"));
  const pythonDistribution = JSON.parse(await readFile(join(root, "scripts/credential-proxy-python.json"), "utf8"));
  const pythonRelease = pythonDistribution.releases[Arch[arch]];
  const options = { cwd: root, maxBuffer: 20 * 1024 * 1024, timeout: 240_000,
    env: { ...cleanSigningEnv(process.env), PYTHONPATH: "", PYTHONHOME: "", PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" } };
  try {
    const pythonArchive = join(scratch, "python.tar.gz");
    await downloadVerified(pythonRelease.url, pythonArchive, pythonRelease.sha256);
    await run("/usr/bin/tar", ["-xzf", pythonArchive, "-C", scratch], options);
    const python = join(scratch, "python/bin/python3.13");
    await run(python, ["-c", `import platform; assert platform.python_version() == '${pythonDistribution.version}'`], options);
    await run(python, ["-m", "venv", join(scratch, "venv")], options);
    const builder = join(scratch, "venv/bin/python");
    await run(builder, ["-m", "pip", "install", "--disable-pip-version-check", "--require-hashes", "--only-binary", ":all:", "-r", join(root, "scripts/mitmproxy-requirements.txt"), "-r", join(root, "scripts/credential-proxy-build-requirements.txt")], options);
    await run(builder, ["-m", "pip", "check"], options);
    const entry = join(scratch, "mitmdump.py");
    await writeFile(entry, "from mitmproxy.tools.main import mitmdump\nmitmdump()\n");
    const spec = join(scratch, "proxy.spec");
    await writeFile(spec, `from PyInstaller.utils.hooks import copy_metadata, collect_submodules\na = Analysis([${JSON.stringify(entry)}], datas=copy_metadata('mitmproxy', recursive=True), hiddenimports=collect_submodules('urwid'))\npyz = PYZ(a.pure)\nexe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='mitmdump', console=True, upx=False)\ncoll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name='proxy')\napp = BUNDLE(coll, name='SanchoCredentialProxy.app', bundle_identifier='dev.sancho.credential-proxy', version='12.3.1')\n`);
    await run(builder, ["-m", "PyInstaller", "--noconfirm", "--clean", "--distpath", join(scratch, "dist"), "--workpath", join(scratch, "work"), spec], options);
    const destination = join(contents, "Frameworks/SanchoCredentialProxy.app");
    await mkdir(dirname(destination), { recursive: true });
    await cp(join(scratch, "dist/SanchoCredentialProxy.app"), destination, { recursive: true, verbatimSymlinks: true });
    await cp(join(root, "assets/licenses/mitmproxy"), notices, { recursive: true });
    await cp(join(scratch, "python/lib/python3.13/LICENSE.txt"), join(notices, "Python-LICENSE.txt"));
    const inventory = JSON.parse(await readFile(join(notices, "inventory.json"), "utf8"));
    for (const files of [...inventory.components.map(component => component.files), inventory.extraFiles]) {
      for (const file of files) if (createHash("sha256").update(await readFile(join(notices, file.path))).digest("hex") !== file.sha256) throw new Error(`Credential proxy notice changed: ${file.path}`);
    }
    for (const source of inventory.correspondingSources) {
      const target = join(notices, "source-archives", source.filename); await mkdir(dirname(target), { recursive: true });
      await downloadVerified(source.url, target, source.sha256);
    }
    const { stdout } = await run(builder, [join(root, "scripts/credential-proxy-inventory.py"), join(notices, "installed-package-notices")], options);
    const manifest = JSON.parse(stdout);
    manifest.pythonDistribution = { ...pythonDistribution, architecture: Arch[arch], archiveSha256: pythonRelease.sha256 };
    manifest.architecture = Arch[arch];
    manifest.runtimeLockSha256 = createHash("sha256").update(await readFile(join(root, "scripts/mitmproxy-requirements.txt"))).digest("hex");
    manifest.buildLockSha256 = createHash("sha256").update(await readFile(join(root, "scripts/credential-proxy-build-requirements.txt"))).digest("hex");
    await writeFile(join(notices, "distribution.json"), JSON.stringify(manifest, null, 2) + "\n");
    // sign-desktop.mjs gives only this helper the PyInstaller entitlements.
    // The release pipeline then verifies and notarizes the complete parent App.
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
