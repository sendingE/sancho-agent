import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { audit, candidateFiles, inspectText } from "../scripts/repository-audit.mjs";

const roots: string[] = [];
async function temporary() { const root = await mkdtemp(join(tmpdir(), "sancho-ignore-test-")); roots.push(root); return root; }
async function put(root: string, path: string, contents = "fixture") {
  const target = join(root, path); await mkdir(resolve(target, ".."), { recursive: true }); await writeFile(target, contents);
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("repository publication boundaries", () => {
  it("keeps development materials and applies root and nested ignore rules", async () => {
    const root = await temporary();
    await cp(".gitignore", join(root, ".gitignore"));
    const nested = "evals/coding-arena/public/.gitignore";
    await put(root, nested, "versions/*/validation/\n**/wheelhouse/\n");
    const keep = ["src/auth/store.ts", "test/auth.test.ts", "docs/research/report.json", "engineering-research/note.md", "examples/demo/LICENSE", "build/icon.png", "build/icon.icns", "pnpm-lock.yaml", ".env.example", ".env.production.example", "evals/coding-arena/private/host/task/cases.json", "evals/coding-arena/public/versions/v3/manifest.json", "evals/coding-arena/public/versions/v3/environments/task/Dockerfile.grader"];
    const ignored = ["node_modules/pkg/a.js", "nested/node_modules/pkg/a.js", "dist/cli.js", "release/v1/app.dmg", "build/qa/test.png", "build/icon.iconset/16.png", ".env", ".env.production", ".sancho/auth.json", "nested/auth.json", "certificate.key", "signing.p12", "nested/__pycache__/a.pyc", "evals/demo/.runtime/a.js", "evals/coding-arena/public/versions/v3/validation/result.json", "evals/coding-arena/public/versions/v3/environments/task/wheelhouse/a.whl"];
    for (const path of [...keep, ...ignored]) await put(root, path);
    const files = await candidateFiles(root);
    for (const path of keep) expect(files, path).toContain(path);
    for (const path of ignored) expect(files, path).not.toContain(path);
  });
  it("detects likely credentials without returning the value", () => {
    const value = "ghp_" + "A".repeat(40);
    const result = inspectText(`token = '${value}'`);
    expect(result).toEqual([{ rule: "github-token", line: 1 }]);
    expect(JSON.stringify(result)).not.toContain(value);
    expect(inspectText("-----BEGIN " + "RSA PRIVATE KEY-----")).toHaveLength(1);
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ scope: "synthetic-local-fixture" })).toString("base64url");
    const unsignedBearer = `${header}.${claims}.`;
    expect(inspectText(`bearer = "${unsignedBearer}"`)).toEqual([{ rule: "jwt", line: 1 }]);
  });
  it("inspects index contents even when the working copy has been sanitized", async () => {
    const root = await temporary();
    execFileSync("git", ["init", "--quiet", root]);
    await put(root, "settings.txt", "ghp_" + "A".repeat(40));
    execFileSync("git", ["-C", root, "add", "settings.txt"]);
    await put(root, "settings.txt", "clean working copy");
    expect((await audit(root, true)).findings).toContainEqual({ path: "settings.txt", rule: "github-token", line: 1 });
    expect((await audit(root)).findings).toEqual([]);
  });
  it("does not hide tracked credentials behind new ignore rules", async () => {
    const root = await temporary(); execFileSync("git", ["init", "--quiet", root]);
    await put(root, "auth.json", "{}"); execFileSync("git", ["-C", root, "add", "auth.json"]);
    await put(root, ".gitignore", "auth.json\n");
    expect((await audit(root)).findings).toContainEqual({ path: "auth.json", rule: "credential-file" });
  });
  it("scans existing working files and still audits deleted paths in the index", async () => {
    const root = await temporary();
    execFileSync("git", ["init", "--quiet", root]);
    await put(root, "notes/old.txt", "ghp_" + "A".repeat(40));
    execFileSync("git", ["-C", root, "add", "notes/old.txt"]);
    await rm(join(root, "notes/old.txt"));
    await put(root, "notes/new.txt", "replacement");

    expect((await audit(root)).paths).toEqual(["notes/new.txt"]);
    expect((await audit(root, true)).findings).toContainEqual({ path: "notes/old.txt", rule: "github-token", line: 1 });
  });
  it("accepts only the exact approved synthetic URL lines, not edited variants or other paths", async () => {
    const root = await temporary(), path = "test/log-redaction.test.ts";
    const line = (await readFile(path, "utf8")).split("\n").find(line => line.includes("const input = \"open https://fake-user:"))!;
    await put(root, path, line);
    expect((await audit(root)).findings).toEqual([]);
    expect((await audit(root)).reviewedFixtures).toHaveLength(1);
    await put(root, path, line.replace("fake-pass", "changed-pass"));
    expect((await audit(root)).findings).toContainEqual({ path, rule: "url-credential", line: 1 });
    await put(root, "src/not-a-fixture.ts", line);
    expect((await audit(root)).findings).toContainEqual({ path: "src/not-a-fixture.ts", rule: "url-credential", line: 1 });
  });
});
