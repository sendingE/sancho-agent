import { execFile as execFileCallback } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFile = promisify(execFileCallback);
const temporaryDirectories: string[] = [];
const projectRoot = resolve(import.meta.dirname, "..");

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("standalone installer", () => {
  it("launches the real compiled CLI through the managed symlink chain", async () => {
    const root = await temporaryDirectory("sancho-installer-real-cli-");
    const home = join(root, "home");
    const binDirectory = join(home, ".local", "bin");
    const environment = installerEnvironment({
      home,
      binDirectory,
      sanchoHome: join(home, ".sancho"),
      profile: join(home, ".zprofile"),
    });
    await mkdir(home, { recursive: true });

    await execFile("sh", [join(projectRoot, "install.sh"), "--source", projectRoot], { env: environment, timeout: 20_000 });

    const manifest = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8")) as { version: string };
    expect(await runInstalled(binDirectory)).toBe(manifest.version);
    const installed = join(home, ".sancho/packages/standalone/current");
    expect(await readFile(join(installed, "LICENSE"))).toEqual(await readFile(join(projectRoot, "LICENSE")));
    if (process.platform === "darwin") {
      const proof = await execFile(process.execPath, [join(projectRoot, "scripts/verify-packaged-sandbox.mjs"), installed]);
      expect(proof.stdout).toContain("Packaged sandbox checks passed");
    }
  }, 30_000); // Copying the native production graph can exceed 5 s on hosted CI.

  it("installs, upgrades, launches, and safely uninstalls a managed command", async () => {
    const root = await temporaryDirectory("sancho-installer-");
    const fixture = join(root, "fixture");
    const home = join(root, "home");
    const binDirectory = join(home, ".local", "bin");
    const sanchoHome = join(home, ".sancho");
    const profile = join(home, ".zprofile");
    await mkdir(home, { recursive: true });
    await createFixture(fixture, "9.8.7");
    const environment = installerEnvironment({ home, binDirectory, sanchoHome, profile });

    const first = await execFile("sh", [join(projectRoot, "install.sh"), "--source", fixture], { env: environment });

    expect(first.stdout).toContain("Sancho 9.8.7 installed successfully.");
    expect(await runInstalled(binDirectory)).toBe("9.8.7");
    expect((await lstat(join(binDirectory, "sancho"))).isSymbolicLink()).toBe(true);
    expect((await stat(join(sanchoHome, "packages", "standalone", "releases", "9.8.7", "dist", "cli.js"))).mode & 0o111).not.toBe(0);
    expect(await readFile(profile, "utf8")).toContain("# >>> Sancho installer >>>");

    await createFixture(fixture, "9.8.8");
    const second = await execFile("sh", [join(projectRoot, "install.sh"), "--source", fixture], { env: environment });

    expect(second.stdout).toContain("Sancho 9.8.8 installed successfully.");
    expect(await runInstalled(binDirectory)).toBe("9.8.8");
    expect(await readFile(join(sanchoHome, "packages", "standalone", "current", "package.json"), "utf8")).toContain(
      '"version":"9.8.8"',
    );

    await writeFile(join(sanchoHome, "auth.json"), "preserve credentials", "utf8");
    const removed = await execFile("sh", [join(projectRoot, "uninstall.sh")], { env: environment });

    expect(removed.stdout).toContain("Credentials and session history remain");
    await expect(lstat(join(binDirectory, "sancho"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(sanchoHome, "packages", "standalone"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(sanchoHome, "auth.json"), "utf8")).toBe("preserve credentials");
    expect(await readFile(profile, "utf8")).not.toContain("Sancho installer");
  });

  it("rejects an archive when its checksum does not match", async () => {
    const root = await temporaryDirectory("sancho-installer-checksum-");
    const home = join(root, "home");
    const archive = join(root, "invalid.tar.gz");
    await mkdir(home, { recursive: true });
    await writeFile(archive, "not an archive", "utf8");
    const environment = installerEnvironment({
      home,
      binDirectory: join(home, ".local", "bin"),
      sanchoHome: join(home, ".sancho"),
      profile: join(home, ".profile"),
    });

    await expect(
      execFile(
        "sh",
        [join(projectRoot, "install.sh"), "--archive", archive, "--sha256", "0".repeat(64)],
        { env: environment },
      ),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("Archive checksum mismatch") });
  });
});

interface InstallerEnvironmentOptions {
  home: string;
  binDirectory: string;
  sanchoHome: string;
  profile: string;
}

function installerEnvironment(options: InstallerEnvironmentOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: options.home,
    SHELL: "/bin/zsh",
    SANCHO_INSTALL_DIR: options.binDirectory,
    SANCHO_HOME: options.sanchoHome,
    SANCHO_PROFILE: options.profile,
    SANCHO_SKIP_BUILD: "true",
    PATH: process.env.PATH,
  };
}

async function createFixture(path: string, version: string): Promise<void> {
  const cliPath = join(path, "dist", "cli.js");
  await rm(path, { recursive: true, force: true });
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(join(path, "package.json"), JSON.stringify({ name: "sancho-agent", version }), "utf8");
  await writeFile(join(path, "README.md"), "fixture\n", "utf8");
  await writeFile(cliPath, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${version}\n`)});\n`, "utf8");
  await chmod(cliPath, 0o755);
}

async function runInstalled(binDirectory: string): Promise<string> {
  const result = await execFile(join(binDirectory, "sancho"), ["--version"], { env: process.env });
  return result.stdout.trim();
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}
