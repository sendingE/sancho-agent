// Read-only publication preflight. Never prints matching secret values.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readlink, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Reviewed synthetic URLs on reserved example/invalid domains, used to test
// diagnostic redaction. Match path, rule and exact line digest; changes are blocked.
const reviewedFixtures = [
  { path: "test/audit-sensitive-data.test.ts", rule: "url-credential", sha256: "cf9f924b07575fbd8287d8d11920a81d14d3feca6601deb78037afa08f5bf127" },
  { path: "test/audit-sensitive-data.test.ts", rule: "url-credential", sha256: "db5c75a29f914f8c2d13b86376b3915b97f46cd531a631be5b07f51d0fb58513" },
  { path: "test/log-redaction.test.ts", rule: "url-credential", sha256: "7978662be7ee3b44c888c95135947f45768795a8830643f9844f4eb973180ee0" },
];
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const split = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean);
const git = (args, cwd, env = gitEnv) => execFileSync("git", ["-c", "core.excludesFile=/dev/null", ...args], { cwd, env, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

export async function candidateFiles(directory) {
  directory = await realpath(directory);
  // A disposable Git directory applies the real nested .gitignore rules without
  // initializing, staging or changing anything in the user's workspace.
  const scratch = await mkdtemp(join(tmpdir(), "sancho-git-audit-"));
  try {
    git(["init", "--quiet", scratch], directory);
    const env = { ...gitEnv, GIT_DIR: join(scratch, ".git"), GIT_WORK_TREE: directory };
    return split(git(["ls-files", "--others", "--exclude-standard", "-z"], directory, env)).filter((p) => !p.startsWith(".git/"));
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export function inspectText(text) {
  const rules = [
    ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
    ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
    ["api-key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/],
    ["aws-access-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
    ["jwt", /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}\b/],
    ["jwt", /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.(?=$|[\s"'`,;)}\]])/],
    ["literal-credential", /["']?(?:access_?token|refresh_?token|api_?key|client_?secret|password)["']?\s*[:=]\s*["'][A-Za-z0-9+/_=.\-]{24,}["']/i],
    ["url-credential", /https?:\/\/[^\s/:@]+:[^\s/@]{8,}@/],
  ];
  const findings = [];
  for (const [index, line] of text.split("\n").entries()) {
    for (const [rule, pattern] of rules) if (pattern.test(line)) findings.push({ rule, line: index + 1 });
  }
  return findings;
}

export async function audit(directory, staged = false) {
  directory = await realpath(directory);
  let paths;
  if (staged) {
    const top = git(["rev-parse", "--show-toplevel"], directory).toString().trim();
    if (resolve(top) !== resolve(directory)) throw new Error("Staged audit requires this directory to be the repository root.");
    // Include the complete index, not only this commit's changed paths.
    paths = split(git(["ls-files", "-z"], directory));
  } else {
    paths = await candidateFiles(directory);
    try {
      const top = git(["rev-parse", "--show-toplevel"], directory).toString().trim();
      if (resolve(top) === resolve(directory)) {
        const deleted = new Set(split(git(["ls-files", "--deleted", "-z"], directory)));
        paths.push(...split(git(["ls-files", "-z"], directory)).filter(path => !deleted.has(path)));
      }
    } catch { /* Not yet a Git repository. */ }
  }
  paths = [...new Set(paths)].sort();
  let bytes = 0;
  const findings = [];
  const largest = [];
  const reviewed = [];
  for (const path of paths) {
    let content;
    if (staged) {
      const entry = git(["ls-files", "--stage", "--", path], directory).toString();
      if (entry.startsWith("120000") || entry.startsWith("160000")) { findings.push({ path, rule: "index-link-needs-review" }); continue; }
      const size = Number(git(["cat-file", "-s", `:${path}`], directory).toString());
      bytes += size; largest.push({ path, bytes: size });
      if (size > 10 * 1024 * 1024) { findings.push({ path, rule: "over-10-MiB-review-required" }); continue; }
      content = git(["show", `:${path}`], directory);
    } else {
      const absolute = join(directory, path);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        const target = resolve(dirname(absolute), await readlink(absolute));
        findings.push({ path, rule: relative(directory, target).startsWith("..") ? "external-symlink" : "symlink-needs-review" }); continue;
      }
      if (!info.isFile()) { findings.push({ path, rule: "non-file-needs-review" }); continue; }
      bytes += info.size; largest.push({ path, bytes: info.size });
      if (info.size > 10 * 1024 * 1024) { findings.push({ path, rule: "over-10-MiB-review-required" }); continue; }
      content = await readFile(absolute);
    }
    if (/(^|\/)(?:auth\.json|credentials\.json|openai-sign-in\.json|model-provider-keys\.json|\.env(?:\..*)?)$/.test(path) && !/\.env\.(?:example|sample|template)$|\.env\..*\.example$/.test(path)) findings.push({ path, rule: "credential-file" });
    if (/\.(?:key|p12|pfx|jks|keystore|keychain(?:-db)?)$/i.test(path)) findings.push({ path, rule: "key-file" });
    if (/(^|\/)(?:node_modules|dist|\.runtime|__pycache__)\/|^release\/|^build\/(?:qa|icon\.iconset)\//.test(path)) findings.push({ path, rule: "generated-file-in-candidates" });
    if (!content.includes(0)) {
      const text = content.toString("utf8");
      const lines = text.split("\n");
      for (const finding of inspectText(text)) {
        const sha256 = createHash("sha256").update(lines[finding.line - 1]).digest("hex");
        const target = reviewedFixtures.some((r) => r.path === path && r.rule === finding.rule && r.sha256 === sha256) ? reviewed : findings;
        target.push({ path, ...finding });
      }
    }
  }
  return { mode: staged ? "index" : "working-tree", files: paths.length, bytes, findings, reviewedFixtures: reviewed, largest: largest.sort((a, b) => b.bytes - a.bytes).slice(0, 10), paths };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await audit(root, process.argv.includes("--staged"));
    if (process.argv.includes("--list")) process.stdout.write(`${result.paths.join("\n")}\n`);
    else { const { paths, ...summary } = result; process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); }
    if (result.findings.length) process.exitCode = 1;
  } catch (error) { console.error(`Repository audit failed: ${error.message}`); process.exitCode = 1; }
}
