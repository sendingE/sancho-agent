// Sign a prepared App on the protected preview runner. Do not print credential
// command output or publish from this script.
import { execFileSync, spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createPrivateKey, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cleanSigningEnv } from "./build-environment.mjs";
import { appTree, compareAppTrees } from "./installer-inventory.mjs";

const repository = "sendingE/sancho-agent";
const profile = "sancho-preview";
const signingInputs = ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER", "APPLE_TEAM_ID"];
const shaPattern = /^[a-f0-9]{40}$/;
const identifierPattern = /^[A-Z0-9]{10}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

export function assertSigningContext(env, platform = process.platform, arch = process.arch, kernel = release()) {
  if (platform !== "darwin" || arch !== "arm64" || !kernel.startsWith("24.") ||
      env.RUNNER_ENVIRONMENT !== "github-hosted" || env.GITHUB_ACTIONS !== "true" ||
      env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF !== "refs/heads/main" ||
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" || !shaPattern.test(env.GITHUB_SHA ?? "") ||
      env.SANCHO_PREVIEW_SHA !== env.GITHUB_SHA || !isAbsolute(env.RUNNER_TEMP ?? "")) {
    throw new Error("Preview signing requires the approved main commit on a GitHub-hosted macOS 15 Apple Silicon runner.");
  }
}

export function readSigningInputs(env) {
  if (signingInputs.some(name => !env[name])) throw new Error("Release Environment is missing one or more signing Secrets.");
  if (!identifierPattern.test(env.APPLE_TEAM_ID) || !identifierPattern.test(env.APPLE_API_KEY_ID) ||
      !uuidPattern.test(env.APPLE_API_ISSUER)) throw new Error("Apple Team ID, Key ID or Issuer ID has an invalid format.");
  const encoded = env.CSC_LINK.replace(/\s/g, "");
  const p12 = Buffer.from(encoded, "base64");
  if (!encoded || p12.length > 1024 * 1024 || p12.toString("base64") !== encoded) {
    throw new Error("CSC_LINK must be the Base64 contents of a P12 file.");
  }
  const key = createPrivateKey(env.APPLE_API_KEY_P8);
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("APPLE_API_KEY_P8 must be the raw contents of an Apple P-256 API key.");
  }
  return { p12, p12Password: env.CSC_KEY_PASSWORD, p8: env.APPLE_API_KEY_P8,
    keyId: env.APPLE_API_KEY_ID, issuer: env.APPLE_API_ISSUER, team: env.APPLE_TEAM_ID };
}

export function selectIdentity(output, team) {
  if (!identifierPattern.test(team ?? "")) throw new Error("Invalid expected signing team.");
  const matches = [...output.matchAll(/\b([A-Fa-f0-9]{40}) "Developer ID Application: [^"\r\n]+ \(([A-Z0-9]{10})\)"/g)]
    .filter(match => match[2] === team);
  if (matches.length !== 1) throw new Error("Expected one valid Developer ID Application identity for APPLE_TEAM_ID.");
  return matches[0][1];
}

function captured(env) {
  return (command, args, timeout = 120_000) => execFileSync(command, args, {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 4 * 1024 * 1024,
  });
}

function safeFailure(error) {
  const detail = `${error.message ?? ""}\n${error.stderr?.toString() ?? ""}`;
  if (/missing one or more signing Secrets/i.test(detail)) return "Check all six Release Environment Secrets.";
  if (/invalid format|contents of a P12|invalid expected|ERR_OSSL|decoder|P-256 API key/i.test(detail)) return "Check the signing or notarization Secret formats.";
  if (/MAC verification failed|MAC verify failure|invalid password/i.test(detail)) return "Check the P12 export password.";
  if (/expected one valid Developer ID/i.test(detail)) return "Check that the P12 contains a valid Developer ID Application identity for the configured Team ID.";
  if (/timestamp service|timestamp request/i.test(detail)) return "Apple secure timestamp service failed.";
  if (/401|unauthorized|403|forbidden/i.test(detail)) return "Apple denied notarization authentication or access.";
  if (/ETIMEDOUT|timed out/i.test(detail)) return "The operation timed out.";
  return "See the failed stage above. Raw diagnostics are withheld.";
}

function checkAppMetadata(run, app) {
  const executable = join(app, "Contents/MacOS/Sancho");
  const key = name => run("/usr/libexec/PlistBuddy", ["-c", `Print :${name}`, join(app, "Contents/Info.plist")]).trim();
  if (key("CFBundleIdentifier") !== "dev.sancho.agent" || !/^15(?:\.0){0,2}$/.test(key("LSMinimumSystemVersion")) ||
      run("/usr/bin/lipo", ["-archs", executable]).trim() !== "arm64") {
    throw new Error("The prepared App has different bundle metadata or architecture than expected.");
  }
}

function verifyArtifact(run, env, item, kind, team) {
  const app = kind === "app";
  run("/usr/bin/codesign", ["--verify", "--strict", ...(app ? ["--deep"] : []), item]);
  const display = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", item], {
    env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, maxBuffer: 1024 * 1024,
  });
  const details = display.stderr ?? "";
  if (display.status !== 0 || !details.split(/\r?\n/).includes(`TeamIdentifier=${team}`) ||
      !/^Authority=Developer ID Application:/m.test(details) || !/^Timestamp=/m.test(details) ||
      (app && !/^.*flags=.*\bruntime\b/m.test(details))) {
    throw new Error("Signature does not match the expected Developer ID and signing policy.");
  }
  run("/usr/bin/xcrun", ["stapler", "validate", item]);
  run("/usr/sbin/spctl", ["--assess", "--type", app ? "execute" : "open", ...(app ? [] : ["--context", "context:primary-signature"]), item]);
}

function notarize(run, archive, stapleTarget, keychain, kind) {
  const payload = JSON.parse(run("/usr/bin/xcrun", ["notarytool", "submit", archive, "--keychain-profile", profile,
    "--keychain", keychain, "--wait", "--timeout", "30m", "--output-format", "json"], 31 * 60_000));
  if (uuidPattern.test(payload.id ?? "") && ["Accepted", "Invalid", "In Progress", "Rejected"].includes(payload.status)) {
    console.log(`Apple ${kind} submission ${payload.id}: ${payload.status}`);
  }
  if (payload.status !== "Accepted") throw new Error("Apple did not accept the submitted software.");
  run("/usr/bin/xcrun", ["stapler", "staple", stapleTarget]);
}

async function verifyInstalledCopy(run, env, app, dmg, team) {
  const parent = await mkdtemp(join(await realpath(env.RUNNER_TEMP), "sancho-preview-verification-"));
  const mount = join(parent, "volume"), copied = join(parent, "Installed.app");
  let mounted = false;
  try {
    await mkdir(mount);
    run("/usr/bin/hdiutil", ["verify", dmg]);
    run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg]);
    mounted = true;
    try {
      run("/usr/bin/ditto", [join(mount, "Sancho.app"), copied]);
    } finally {
      for (let retry = 0; ; retry++) {
        try {
          run("/usr/bin/hdiutil", ["detach", mount]);
          mounted = false;
          break;
        } catch (error) {
          if (error.status !== 16 || retry === 3) throw error;
          await delay(1000 * (retry + 1));
        }
      }
    }
    verifyArtifact(run, env, copied, "app", team);
    compareAppTrees(await appTree(app), await appTree(copied));
  } finally {
    if (!mounted) await rm(parent, { recursive: true, force: true });
  }
}

async function signPreview(app, destination, signing, env) {
  const run = captured(env);
  const scratch = await mkdtemp(join(await realpath(env.RUNNER_TEMP), "sancho-preview-signing-"));
  const keychain = join(scratch, "preview.keychain-db");
  const password = randomBytes(32).toString("hex");
  let existingKeychains, keychainCreated = false;
  let stage = "Prepare the temporary keychain";
  try {
    const certificate = join(scratch, "signing.p12"), notaryKey = join(scratch, "notary.p8");
    await writeFile(certificate, signing.p12, { mode: 0o600, flag: "wx" });
    await writeFile(notaryKey, signing.p8, { mode: 0o600, flag: "wx" });
    run("/usr/bin/security", ["create-keychain", "-p", password, keychain]);
    keychainCreated = true;
    run("/usr/bin/security", ["set-keychain-settings", "-lut", "7200", keychain]);
    run("/usr/bin/security", ["unlock-keychain", "-p", password, keychain]);
    existingKeychains = [...run("/usr/bin/security", ["list-keychains", "-d", "user"]).matchAll(/"([^"\r\n]+)"/g)].map(match => match[1]);
    run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...existingKeychains, keychain]);
    stage = "Import and verify the Apple signing identity";
    run("/usr/bin/security", ["import", certificate, "-k", keychain, "-P", signing.p12Password, "-T", "/usr/bin/codesign", "-f", "pkcs12"]);
    run("/usr/bin/security", ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain]);
    const identity = selectIdentity(run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning", keychain]), signing.team);
    await rm(certificate);
    stage = "Authenticate with the Apple notary service";
    run("/usr/bin/xcrun", ["notarytool", "store-credentials", profile, "--key", notaryKey, "--key-id", signing.keyId,
      "--issuer", signing.issuer, "--keychain", keychain, "--validate"]);
    await rm(notaryKey);

    stage = "Sign the prepared application and its helpers";
    const builderRequire = createRequire(require.resolve("electron-builder"));
    const entitlements = join(dirname(builderRequire.resolve("app-builder-lib/package.json")), "templates", "entitlements.mac.plist");
    const { default: signDesktop } = await import("./sign-desktop.mjs");
    await signDesktop({ app, identity, keychain, identityValidation: false, platform: "darwin", type: "distribution",
      preEmbedProvisioningProfile: false, optionsForFile: () => ({ entitlements, hardenedRuntime: true }) });
    stage = "Notarize and verify the application";
    const zip = join(scratch, "Sancho.app.zip");
    run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip]);
    notarize(run, zip, app, keychain, "App");
    verifyArtifact(run, env, app, "app", signing.team);

    stage = "Build, sign and notarize the disk image";
    const stageDir = join(scratch, "image"), dmg = join(scratch, "Sancho.dmg");
    await mkdir(stageDir);
    run("/usr/bin/ditto", [app, join(stageDir, "Sancho.app")]);
    await symlink("/Applications", join(stageDir, "Applications"));
    run("/usr/bin/hdiutil", ["create", "-srcfolder", stageDir, "-volname", "Sancho", "-fs", "HFS+", "-format", "UDZO", dmg]);
    run("/usr/bin/codesign", ["--force", "--sign", identity, "--keychain", keychain, "--timestamp", dmg]);
    notarize(run, dmg, dmg, keychain, "DMG");
    verifyArtifact(run, env, dmg, "dmg", signing.team);
    stage = "Verify the installed copy against the signed application";
    await verifyInstalledCopy(run, env, app, dmg, signing.team);
    stage = "Save the verified disk image";
    await copyFile(dmg, destination, constants.COPYFILE_EXCL);
    console.log("Developer ID signatures, notarization tickets, Gatekeeper, and the mounted App copy were verified.");
  } catch (error) {
    console.error(`${stage} failed. ${safeFailure(error)}`);
    process.exitCode = 1;
  } finally {
    // Restore the runner's search list even if keychain deletion or cleanup fails.
    try {
      if (existingKeychains) run("/usr/bin/security", ["list-keychains", "-d", "user", "-s", ...existingKeychains]);
    } finally {
      try {
        if (keychainCreated) run("/usr/bin/security", ["delete-keychain", keychain]);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
}

async function main(args) {
  assertSigningContext(process.env);
  let signing;
  try {
    signing = readSigningInputs(process.env);
  } catch (error) {
    console.error(`Validate Apple signing Secrets failed. ${safeFailure(error)}`);
    process.exitCode = 1;
    return;
  }
  // The in-process signer also spawns commands. Strip the original credentials
  // from its environment before loading it, in addition to our own subprocesses.
  const env = { ...cleanSigningEnv(process.env), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  process.env.PATH = env.PATH;
  const run = captured(env);
  try {
    if (args.length !== 2 || args.some(path => !isAbsolute(path)) || basename(args[0]) !== "Sancho.app" ||
        !args[1].endsWith(".dmg") || run("/usr/bin/git", ["-C", root, "rev-parse", "HEAD"]).trim() !== env.GITHUB_SHA) {
      throw new Error("Invalid preview source or artifact paths.");
    }
    const [app, destination] = args.map(path => resolve(path));
    if (await realpath(app) !== app || !(await lstat(app)).isDirectory() ||
        destination.startsWith(app + "/") || await realpath(dirname(destination)) !== dirname(destination)) {
      throw new Error("Preview inputs and output must resolve to regular directories.");
    }
    checkAppMetadata(run, app);
    await signPreview(app, destination, signing, env);
  } catch {
    console.error("Preview signing could not prepare the requested paths or finish cleanup. Raw diagnostics are withheld.");
    process.exitCode = 1;
  } finally {
    signing.p12.fill(0);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch(() => {
    console.error("Refused to sign outside the protected preview workflow.");
    process.exitCode = 1;
  });
}
