// Verify only files that would be included in a fresh repository. No upload.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { audit } from "./repository-audit.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const report = await audit(root);
if (report.findings.length) throw new Error("Run repo:audit and resolve findings before building a clean snapshot.");
const snapshot = await mkdtemp(join(tmpdir(), "sancho-clean-source-"));
const run = (args) => new Promise((accept, reject) => {
  const child = spawn("pnpm", args, { cwd: snapshot, env: { ...process.env, CI: "true" }, stdio: "inherit" });
  child.once("error", reject);
  child.once("exit", (code) => code === 0 ? accept() : reject(new Error(`pnpm ${args[0]} failed: ${code}`)));
});
try {
  for (const path of report.paths) {
    await mkdir(dirname(join(snapshot, path)), { recursive: true });
    await cp(join(root, path), join(snapshot, path), { preserveTimestamps: true });
  }
  // No Electron download or account-backed test is needed for build/unit checks.
  // --offline is opt-in and fails rather than downloading missing dependencies.
  await run(["install", "--frozen-lockfile", "--ignore-scripts", ...(process.argv.includes("--offline") ? ["--offline"] : [])]);
  await run(["build"]);
  await run(["test"]);
  console.log(`Clean source build and tests passed (${report.files} candidate files).`);
} finally {
  await rm(snapshot, { recursive: true, force: true });
  console.log("Removed only the temporary verification copy; workspace unchanged.");
}
