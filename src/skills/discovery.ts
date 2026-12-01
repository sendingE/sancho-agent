import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, relative, resolve, sep } from "node:path";

export const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_RESOURCES = 200;
const MAX_RESOURCE_DEPTH = 5;
const SKIPPED_RESOURCE_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "dist"]);
const SENSITIVE_BASENAMES = new Set([".env", ".env.local", ".env.production", ".npmrc", ".DS_Store"]);

export type SkillTier = "project" | "global";
export type SkillProviderDir = ".sancho" | ".agents" | ".claude";
export type SkillSourceId =
  | "project:.sancho"
  | "project:.agents"
  | "project:.claude"
  | "global:.sancho"
  | "global:.agents"
  | "global:.claude";

export interface SkillRootSpec {
  tier: SkillTier;
  provider: SkillProviderDir;
  source: SkillSourceId;
  rootPath: string;
  workspaceRoot?: string;
}

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  body: string;
}

export type ParseSkillResult =
  | { ok: true; value: ParsedSkillFrontmatter }
  | { ok: false; error: string };

/**
 * Strip hidden bidirectional overrides, zero-width characters, and ASCII C0/C1 controls
 * while preserving LF and TAB in multi-line Markdown bodies.
 */
export function sanitizeExtensionText(input: string, singleLine = false): string {
  const cleaned = input
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "");
  return singleLine ? cleaned.replace(/[\t\n]+/g, " ").replace(/\s+/g, " ").trim() : cleaned;
}

export function validSkillName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

export function parseSkillMarkdown(raw: string, fallbackName: string): ParseSkillResult {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { ok: false, error: "SKILL.md must start with YAML frontmatter delimited by ---." };
  }
  let endIndex = -1;
  for (let index = 1; index < lines.length; index++) {
    if (lines[index]?.trim() === "---") {
      endIndex = index;
      break;
    }
  }
  if (endIndex < 1) {
    return { ok: false, error: "SKILL.md YAML frontmatter is missing a closing --- delimiter." };
  }

  const frontmatterLines = lines.slice(1, endIndex);
  const parsed = parseSimpleYamlMap(frontmatterLines);
  if (!parsed.ok) return parsed;

  const rawName = parsed.values.get("name");
  const name = sanitizeExtensionText(typeof rawName === "string" && rawName.trim() ? rawName : fallbackName, true);
  if (!validSkillName(name)) {
    return {
      ok: false,
      error: `Invalid skill name "${name}". Use 1-64 letters, digits, dots, underscores, or hyphens.`,
    };
  }

  const rawDescription = parsed.values.get("description");
  const description = typeof rawDescription === "string" ? sanitizeExtensionText(rawDescription, true) : "";
  if (!description) {
    return { ok: false, error: "SKILL.md frontmatter requires a non-empty description." };
  }

  const disableRaw = parsed.values.get("disable-model-invocation") ?? parsed.values.get("disableModelInvocation");
  let disableModelInvocation = false;
  if (disableRaw !== undefined) {
    if (typeof disableRaw === "boolean") disableModelInvocation = disableRaw;
    else if (typeof disableRaw === "string" && /^(?:true|false)$/i.test(disableRaw.trim())) {
      disableModelInvocation = disableRaw.trim().toLowerCase() === "true";
    } else {
      return { ok: false, error: "disable-model-invocation must be a boolean (true or false)." };
    }
  }

  const body = sanitizeExtensionText(lines.slice(endIndex + 1).join("\n")).trim();
  return {
    ok: true,
    value: {
      name,
      description: description.slice(0, 1024),
      disableModelInvocation,
      body,
    },
  };
}

function parseSimpleYamlMap(
  lines: readonly string[],
): { ok: true; values: Map<string, string | boolean> } | { ok: false; error: string } {
  const values = new Map<string, string | boolean>();
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      index++;
      continue;
    }
    if (/^\s/.test(line)) {
      return { ok: false, error: `Unexpected indentation in YAML frontmatter at line ${index + 2}.` };
    }
    if (line.includes("\t")) {
      return { ok: false, error: `Tabs are not allowed in YAML frontmatter indentation at line ${index + 2}.` };
    }
    const colon = line.indexOf(":");
    if (colon <= 0) {
      return { ok: false, error: `Expected key: value in YAML frontmatter at line ${index + 2}.` };
    }
    const key = line.slice(0, colon).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      return { ok: false, error: `Invalid YAML frontmatter key "${key}" at line ${index + 2}.` };
    }
    const rest = line.slice(colon + 1).trim();

    if (rest === "|" || rest === "|-" || rest === "|+" || rest === ">" || rest === ">-" || rest === ">+") {
      const folded = rest.startsWith(">");
      index++;
      const block: string[] = [];
      let baseIndent = 0;
      while (index < lines.length) {
        const next = lines[index]!;
        if (!next.trim()) {
          block.push("");
          index++;
          continue;
        }
        const indent = next.match(/^ +/)?.[0].length ?? 0;
        if (indent === 0) break;
        if (baseIndent === 0) baseIndent = indent;
        block.push(next.slice(Math.min(indent, baseIndent)));
        index++;
      }
      values.set(key, folded ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim());
      continue;
    }

    if (!rest) {
      // Nested mapping or list under an optional key (such as metadata or allowed-tools): skip indented block.
      index++;
      while (index < lines.length) {
        const next = lines[index]!;
        if (!next.trim() || next.trim().startsWith("#") || /^[ ]+/.test(next)) {
          index++;
          continue;
        }
        break;
      }
      continue;
    }

    const scalar = parseYamlScalar(rest, index + 2);
    if (!scalar.ok) return scalar;
    values.set(key, scalar.value);
    index++;
  }

  return { ok: true, values };
}

function parseYamlScalar(
  raw: string,
  lineNumber: number,
): { ok: true; value: string | boolean } | { ok: false; error: string } {
  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"') || (raw.endsWith('\\"') && !raw.endsWith('\\\\"'))) {
      return { ok: false, error: `Unclosed double-quoted string in YAML frontmatter at line ${lineNumber}.` };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === "string"
        ? { ok: true, value: parsed }
        : { ok: false, error: `Expected string scalar at line ${lineNumber}.` };
    } catch {
      return { ok: false, error: `Invalid escape sequence in YAML frontmatter at line ${lineNumber}.` };
    }
  }
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'")) {
      return { ok: false, error: `Unclosed single-quoted string in YAML frontmatter at line ${lineNumber}.` };
    }
    return { ok: true, value: raw.slice(1, -1).replace(/''/g, "'") };
  }
  if (raw.startsWith("[") || raw.startsWith("{")) {
    // Reject broken inline collections while ignoring valid inline arrays/objects on non-core fields.
    const closer = raw.startsWith("[") ? "]" : "}";
    if (!raw.endsWith(closer)) {
      return { ok: false, error: `Unclosed collection in YAML frontmatter at line ${lineNumber}.` };
    }
    return { ok: true, value: raw };
  }
  const withoutComment = raw.replace(/\s+#.*$/, "").trim();
  if (/^(?:true|false)$/i.test(withoutComment)) {
    return { ok: true, value: withoutComment.toLowerCase() === "true" };
  }
  return { ok: true, value: withoutComment };
}

export function assertPathInsideRoot(root: string, candidate: string, label = "Skill path"): void {
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    throw new Error(`${label} escapes its allowed directory.`);
  }
}

export function isForbiddenGlobalSkillTarget(realDir: string, sanchoHome?: string): boolean {
  const userHome = resolve(homedir());
  if (
    realDir === "/" ||
    realDir === "/Users" ||
    realDir === "/etc" ||
    realDir.startsWith("/etc/") ||
    realDir === "/var" ||
    realDir === "/private" ||
    realDir === "/private/etc" ||
    realDir.startsWith("/private/etc/") ||
    realDir === "/private/var"
  ) {
    return true;
  }
  if (realDir === userHome) return true;
  for (const sensitive of [".ssh", ".aws", ".gnupg", ".kube", "Library"]) {
    const target = join(userHome, sensitive);
    if (realDir === target || realDir.startsWith(`${target}${sep}`)) return true;
  }
  if (sanchoHome) {
    const resolvedSancho = resolve(sanchoHome);
    const allowedSkillsRoot = join(resolvedSancho, "skills");
    if (
      (realDir === resolvedSancho || realDir.startsWith(`${resolvedSancho}${sep}`)) &&
      realDir !== allowedSkillsRoot &&
      !realDir.startsWith(`${allowedSkillsRoot}${sep}`)
    ) {
      return true;
    }
  }
  return false;
}

export async function readContainedRegularUtf8(
  allowedRoot: string,
  targetPath: string,
  extraAllowedRoot?: string,
): Promise<{ realPath: string; content: string }> {
  const realRoot = await realpath(allowedRoot);
  if (extraAllowedRoot) {
    const outerRoot = await realpath(extraAllowedRoot);
    assertPathInsideRoot(outerRoot, realRoot, "Skill directory");
  }
  let realTarget: string;
  try {
    realTarget = await realpath(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`Skill file does not exist: ${basename(targetPath)}`);
    }
    throw error;
  }
  assertPathInsideRoot(realRoot, realTarget, "Skill file");
  if (extraAllowedRoot) {
    const outerRoot = await realpath(extraAllowedRoot);
    assertPathInsideRoot(outerRoot, realTarget, "Skill file");
  }
  const handle = await open(realTarget, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("Skill resource must be an unlinked regular UTF-8 file.");
    if (info.size > MAX_SKILL_FILE_BYTES) {
      throw new Error(`Skill file exceeds the ${MAX_SKILL_FILE_BYTES}-byte limit.`);
    }
    const bytes = await handle.readFile();
    if (bytes.includes(0)) throw new Error("Binary skill files cannot be read as UTF-8 text.");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { realPath: realTarget, content };
  } finally {
    await handle.close();
  }
}

const ALLOWED_ENV_TEMPLATE_NAMES = new Set([".env.example", ".env.sample", ".env.template"]);

export function hasForbiddenResourceSegment(relativePosixPath: string): boolean {
  for (const part of relativePosixPath.split("/")) {
    if (SENSITIVE_BASENAMES.has(part)) return true;
    if (part.startsWith(".env.") && !ALLOWED_ENV_TEMPLATE_NAMES.has(part.toLowerCase())) return true;
  }
  return false;
}

export async function resolveSkillResourcePath(
  realSkillDirectory: string,
  requestedRelativePath: string,
  workspaceRealRoot?: string,
): Promise<{ relativePath: string; realPath: string }> {
  const trimmed = requestedRelativePath.trim();
  if (!trimmed) throw new Error("Resource path cannot be empty.");
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realSkillDirectory, trimmed);
  assertPathInsideRoot(realSkillDirectory, candidate, "Skill resource path");
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`Skill resource not found: ${trimmed}`);
    }
    throw error;
  }
  assertPathInsideRoot(realSkillDirectory, realTarget, "Skill resource path");
  if (workspaceRealRoot) {
    assertPathInsideRoot(workspaceRealRoot, realTarget, "Workspace skill resource path");
  }
  const info = await stat(realTarget);
  if (!info.isFile()) throw new Error(`Skill resource is not a regular file: ${trimmed}`);
  const rel = relative(realSkillDirectory, realTarget).split(sep).join(posix.sep);
  // Block non-.env secret files (e.g. id_rsa, credentials.json) here; .env* and .npmrc
  // flow into ToolEffects.reads so checkSafetyRules records safety_rule_sensitive_file.
  for (const part of rel.split("/")) {
    if (["id_rsa", "id_ed25519", "credentials.json", "auth.json"].includes(part)) {
      throw new Error(`Access to sensitive skill file is blocked: ${rel}`);
    }
  }
  return { relativePath: rel, realPath: realTarget };
}

export async function listSkillResources(
  realSkillDirectory: string,
  workspaceRealRoot?: string,
): Promise<string[]> {
  const found: string[] = [];
  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > MAX_RESOURCE_DEPTH || found.length >= MAX_SKILL_RESOURCES) return;
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= MAX_SKILL_RESOURCES) break;
      if (SKIPPED_RESOURCE_DIRS.has(entry.name) || SENSITIVE_BASENAMES.has(entry.name) || entry.name.startsWith(".env.")) {
        continue;
      }
      const candidate = join(currentDir, entry.name);
      let realCandidate: string;
      try {
        const linkInfo = await lstat(candidate);
        if (linkInfo.isSymbolicLink()) {
          realCandidate = await realpath(candidate);
        } else {
          realCandidate = candidate;
        }
        assertPathInsideRoot(realSkillDirectory, realCandidate);
        if (workspaceRealRoot) assertPathInsideRoot(workspaceRealRoot, realCandidate);
        const targetInfo = await stat(realCandidate);
        if (targetInfo.isDirectory()) {
          await walk(realCandidate, depth + 1);
        } else if (targetInfo.isFile()) {
          const rel = relative(realSkillDirectory, realCandidate).split(sep).join(posix.sep);
          if (rel !== "SKILL.md") found.push(rel);
        }
      } catch {
        // Ignore broken or out-of-root symlinks during resource listing; explicit reads still fail closed.
      }
    }
  };
  await walk(realSkillDirectory, 0);
  return found.sort();
}
