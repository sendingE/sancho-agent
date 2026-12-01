import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
// JS test launcher stays outside application/renderer bundles.
// @ts-expect-error repository scripts are plain ESM, without declarations
import { desktopTestPlan } from "../scripts/desktop-test-mode.mjs";
const exec = promisify(execFile), roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const quietEnv = () => { const env = { ...process.env }; delete env.SANCHO_QA_VISIBLE; return env; };

it("does not infer local permission to open windows from CI or unrelated environment flags", () => {
  expect(desktopTestPlan([], {}).visible).toBe(false);
  expect(desktopTestPlan([], { CI: "true", SANCHO_QA_NATIVE_DRAG: "1" }).visible).toBe(false);
  expect(desktopTestPlan([], { SANCHO_QA_VISIBLE: "0" }).visible).toBe(false);
});
it("passes only explicit opt-in and preserves packaged/restore script arguments", () => {
  const plan = desktopTestPlan(["--visible", "scripts/test.mjs", "/QA App/Resources/app.asar", "--restore"], { SAFE: "value" });
  expect(plan.visible).toBe(true); expect(plan.argv).toEqual(["scripts/test.mjs", "/QA App/Resources/app.asar", "--restore"]);
  expect(plan.env).toMatchObject({ SAFE: "value", SANCHO_QA_VISIBLE: "1" });
  expect(desktopTestPlan(["scripts/test.mjs"], { SANCHO_QA_VISIBLE: "1" }).visible).toBe(true);
});
it("actual Node launcher rejects before Electron/fixture execution with a clear nonzero result", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-test-visibility-")); roots.push(root);
  const script = join(root, "must-not-run.mjs"), marker = join(root, "ran.txt");
  await writeFile(script, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'ran');`);
  await expect(exec(process.execPath, [resolve("scripts/run-desktop-ui-test.mjs"), script], { env: quietEnv() }))
    .rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("No Electron test was started") });
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
it("the direct-script guard stops evaluation before fixture work, and opt-in permits it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-test-direct-guard-")); roots.push(root);
  const marker = join(root, "ran.txt"), guard = pathToFileURL(resolve("scripts/desktop-test-guard.mjs")).href;
  const source = `await import(${JSON.stringify(guard)});const fs=await import('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'explicit');`;
  await expect(exec(process.execPath, ["--input-type=module", "-e", source], { env: quietEnv() })).rejects.toMatchObject({ code: 2 });
  await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await exec(process.execPath, ["--input-type=module", "-e", source], { env: { ...quietEnv(), SANCHO_QA_VISIBLE: "1" } });
  expect(await readFile(marker, "utf8")).toBe("explicit");
});
it("guards every current Electron UI entrypoint before importing application code", async () => {
  let guarded = 0;
  for (const name of await readdir("scripts")) {
    if (!name.endsWith(".mjs")) continue;
    const source = await readFile(join("scripts", name), "utf8");
    if (!/from ["']electron["']/.test(source)) continue;
    expect(source.split("\n")[0], name).toBe('import "./desktop-test-guard.mjs";'); guarded++;
  }
  expect(guarded).toBeGreaterThanOrEqual(21);
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  const uiCommands = Object.entries(pkg.scripts).filter(([, value]) => String(value).includes("scripts/") && /(?:ui-test|restore-test)\.mjs/.test(String(value)));
  expect(uiCommands.length).toBeGreaterThan(10);
  for (const [name, command] of uiCommands) { expect(command, name).toContain("node scripts/run-desktop-ui-test.mjs"); expect(command, name).not.toMatch(/(?:^|&& )electron scripts\//); }
  expect(pkg.scripts.test).toContain("vitest run"); expect(pkg.scripts.test).not.toContain("electron");
});
it("dedicated CI desktops opt in explicitly while normal app startup stays separate", async () => {
  const workflows = (await readdir(".github/workflows")).filter(name => ["ci.yml", "release-macos.yml", "source-checks.yml"].includes(name));
  expect(workflows.length).toBeGreaterThan(0);
  for (const workflow of workflows) {
    expect(await readFile(join(".github/workflows", workflow), "utf8")).toContain('SANCHO_QA_VISIBLE: "1"');
  }
  const source = await readFile("src/desktop/main.ts", "utf8"); expect(source).not.toContain("desktop-test-guard");
});
