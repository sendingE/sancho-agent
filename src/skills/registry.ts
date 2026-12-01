import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { WorkspaceTrustStore, type WorkspaceTrustStatus } from "../extensions/workspace-trust-store.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";
import {
  assertPathInsideRoot,
  hasForbiddenResourceSegment,
  isForbiddenGlobalSkillTarget,
  listSkillResources,
  parseSkillMarkdown,
  readContainedRegularUtf8,
  resolveSkillResourcePath,
  sanitizeExtensionText,
  type SkillProviderDir,
  type SkillRootSpec,
  type SkillSourceId,
  type SkillTier,
} from "./discovery.js";

export type SkillStatus = "active" | "disabled" | "untrusted_locked" | "overridden" | "invalid";

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  disableModelInvocation: boolean;
  tier: SkillTier;
  provider: SkillProviderDir;
  source: SkillSourceId;
  directory: string;
  realDirectory: string;
  skillFile: string;
  resources: string[];
  enabled: boolean;
  status: SkillStatus;
  overriddenBy?: {
    id: string;
    source: SkillSourceId;
    directory: string;
  };
  error?: string;
}

export interface SkillDiagnostic {
  id: string;
  source: SkillSourceId;
  directory: string;
  kind: "invalid" | "overridden" | "untrusted_locked";
  message: string;
}

export interface SkillInspectionResult {
  workspace?: WorkspaceTrustStatus;
  skills: DiscoveredSkill[];
  activeSkills: DiscoveredSkill[];
  callableSkills: DiscoveredSkill[];
  diagnostics: SkillDiagnostic[];
}

export interface SkillDetailResult {
  skill: DiscoveredSkill;
  content?: string;
  body?: string;
  selectedResource?: string;
}

interface StoredSkillSettings {
  version: 1;
  disabledIds: string[];
}

export interface SkillRegistryOptions {
  homeDirectory?: string;
  userHomeDirectory?: string;
  trustStore?: WorkspaceTrustStore;
}

export class SkillSettingsStore {
  private readonly file: string;

  constructor(private readonly homeDirectory = resolveSanchoHome()) {
    this.file = join(this.homeDirectory, "skills-settings.json");
  }

  async disabledIds(): Promise<Set<string>> {
    try {
      const raw = (await readRegular(this.homeDirectory, this.file)).toString("utf8");
      const parsed = JSON.parse(raw) as Partial<StoredSkillSettings>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.disabledIds)) return new Set();
      return new Set(parsed.disabledIds.filter((item): item is string => typeof item === "string" && item.length > 0));
    } catch (error) {
      if (missing(error)) return new Set();
      return new Set();
    }
  }

  async setEnabled(ids: readonly string[], enabled: boolean): Promise<void> {
    if (!ids.length) return;
    await withFileLock(this.file, async () => {
      const disabled = await this.disabledIds();
      for (const id of ids) {
        if (enabled) disabled.delete(id);
        else disabled.add(id);
      }
      const payload: StoredSkillSettings = { version: 1, disabledIds: [...disabled].sort() };
      await atomicWrite(this.homeDirectory, this.file, `${JSON.stringify(payload, null, 2)}\n`);
    });
  }
}

export function resolveSkillUserHome(options: { homeDirectory?: string; userHomeDirectory?: string } = {}): string {
  if (options.userHomeDirectory) return resolve(options.userHomeDirectory);
  if (process.env.SANCHO_USER_HOME?.trim()) return resolve(process.env.SANCHO_USER_HOME.trim());
  if (options.homeDirectory !== undefined || process.env.VITEST === "true") {
    const base = options.homeDirectory ? resolve(options.homeDirectory) : resolveSanchoHome();
    return join(base, "user-home");
  }
  return homedir();
}

export class SkillRegistry {
  readonly homeDirectory: string;
  readonly userHomeDirectory: string;
  readonly trustStore: WorkspaceTrustStore;
  readonly settingsStore: SkillSettingsStore;
  private readonly invokedManualSkills = new Set<string>();

  constructor(options: SkillRegistryOptions = {}) {
    this.homeDirectory = options.homeDirectory ? resolve(options.homeDirectory) : resolveSanchoHome();
    this.userHomeDirectory = resolveSkillUserHome(options);
    this.trustStore = options.trustStore ?? new WorkspaceTrustStore(this.homeDirectory);
    this.settingsStore = new SkillSettingsStore(this.homeDirectory);
  }

  rootsFor(workspaceRealPath?: string): SkillRootSpec[] {
    const roots: SkillRootSpec[] = [];
    if (workspaceRealPath) {
      roots.push(
        { tier: "project", provider: ".sancho", source: "project:.sancho", rootPath: join(workspaceRealPath, ".sancho", "skills"), workspaceRoot: workspaceRealPath },
        { tier: "project", provider: ".agents", source: "project:.agents", rootPath: join(workspaceRealPath, ".agents", "skills"), workspaceRoot: workspaceRealPath },
        { tier: "project", provider: ".claude", source: "project:.claude", rootPath: join(workspaceRealPath, ".claude", "skills"), workspaceRoot: workspaceRealPath },
      );
    }
    roots.push(
      { tier: "global", provider: ".sancho", source: "global:.sancho", rootPath: join(this.homeDirectory, "skills") },
      { tier: "global", provider: ".agents", source: "global:.agents", rootPath: join(this.userHomeDirectory, ".agents", "skills") },
      { tier: "global", provider: ".claude", source: "global:.claude", rootPath: join(this.userHomeDirectory, ".claude", "skills") },
    );
    return roots;
  }

  async inspect(cwd?: string): Promise<SkillInspectionResult> {
    const workspace = cwd ? await this.trustStore.status(cwd) : undefined;
    const workspaceRealPath = workspace && workspace.workspaceIdentity !== "unavailable" ? workspace.workspace : undefined;
    const disabled = await this.settingsStore.disabledIds();
    const specs = this.rootsFor(workspaceRealPath);

    const discovered: DiscoveredSkill[] = [];
    for (const spec of specs) {
      const entries = await this.scanRoot(spec, workspace?.trusted ?? false, disabled);
      discovered.push(...entries);
    }

    const winners = new Map<string, DiscoveredSkill>();
    const diagnostics: SkillDiagnostic[] = [];

    for (const skill of discovered) {
      if (skill.status === "invalid") {
        diagnostics.push({
          id: skill.id,
          source: skill.source,
          directory: skill.directory,
          kind: "invalid",
          message: skill.error ?? "Invalid SKILL.md",
        });
        continue;
      }
      if (skill.status === "untrusted_locked") {
        diagnostics.push({
          id: skill.id,
          source: skill.source,
          directory: skill.directory,
          kind: "untrusted_locked",
          message: "Workspace extensions are locked until this directory is trusted.",
        });
        continue;
      }
      const existing = winners.get(skill.name);
      if (existing) {
        skill.status = "overridden";
        skill.overriddenBy = {
          id: existing.id,
          source: existing.source,
          directory: existing.directory,
        };
        diagnostics.push({
          id: skill.id,
          source: skill.source,
          directory: skill.directory,
          kind: "overridden",
          message: `Overridden by ${existing.source} (${existing.directory}).`,
        });
        continue;
      }
      winners.set(skill.name, skill);
      skill.status = skill.enabled ? "active" : "disabled";
    }

    const callableSkills = discovered.filter((skill) => skill.status === "active");
    const activeSkills = callableSkills.filter((skill) => !skill.disableModelInvocation);
    return {
      ...(workspace ? { workspace } : {}),
      skills: discovered,
      activeSkills,
      callableSkills,
      diagnostics,
    };
  }

  async setEnabled(target: string, enabled: boolean, cwd?: string): Promise<SkillInspectionResult> {
    const inspection = await this.inspect(cwd);
    const exact = inspection.skills.find((item) => item.id === target);
    const matching = exact
      ? [exact.id]
      : inspection.skills.filter((item) => item.name === target && item.status !== "invalid").map((item) => item.id);
    if (!matching.length) {
      throw new Error(`Skill not found: ${target}`);
    }
    await this.settingsStore.setEnabled(matching, enabled);
    return this.inspect(cwd);
  }

  async readDetail(target: string, cwd?: string, resourcePath?: string): Promise<SkillDetailResult> {
    const inspection = await this.inspect(cwd);
    const skill =
      inspection.skills.find((item) => item.id === target) ??
      inspection.skills.find((item) => item.name === target && item.status === "active") ??
      inspection.skills.find((item) => item.name === target);
    if (!skill) throw new Error(`Skill not found: ${target}`);
    if (skill.status === "untrusted_locked") {
      return { skill };
    }
    const workspaceRoot = skill.tier === "project" ? inspection.workspace?.workspace : undefined;
    if (resourcePath) {
      const resolved = await resolveSkillResourcePath(skill.realDirectory, resourcePath, workspaceRoot);
      if (hasForbiddenResourceSegment(resolved.relativePath)) {
        throw new Error(`Access to sensitive skill file is blocked: ${resolved.relativePath}`);
      }
      const { content } = await readContainedRegularUtf8(skill.realDirectory, resolved.realPath, workspaceRoot);
      return {
        skill,
        content: sanitizeExtensionText(content),
        selectedResource: resolved.relativePath,
      };
    }
    if (skill.status === "invalid") {
      return { skill };
    }
    const { content } = await readContainedRegularUtf8(skill.realDirectory, skill.skillFile, workspaceRoot);
    const parsed = parseSkillMarkdown(content, skill.name);
    return {
      skill,
      content: sanitizeExtensionText(content),
      ...(parsed.ok ? { body: parsed.value.body } : {}),
    };
  }

  async formatInstructionsBlock(cwd: string): Promise<string> {
    const { activeSkills } = await this.inspect(cwd);
    if (!activeSkills.length) return "";
    const entries = activeSkills.map(
      (skill) =>
        `  <skill name="${escapeXmlAttr(skill.name)}" source="${escapeXmlAttr(skill.source)}">${escapeXmlText(skill.description)}</skill>`,
    );
    return [
      "<available_skills>",
      "Each skill below provides task-specific instructions and optional reference files.",
      "Progressive loading rules:",
      "- When the user's request matches a skill, call `load_skill` with its `name` to read its SKILL.md instructions before acting.",
      "- Call `read_skill_resource` only for specific relative files referenced by that skill.",
      "- Skills never bypass permissions or the MXC Seatbelt sandbox: run any referenced scripts only via `run_command` when needed.",
      ...entries,
      "</available_skills>",
    ].join("\n");
  }

  async resolveToolRead(
    mode: "skill" | "resource",
    name: string,
    cwd: string,
    resourcePath?: string,
  ): Promise<{ skill: DiscoveredSkill; realPath: string; relativePath: string }> {
    const inspection = await this.inspect(cwd);
    const candidates = inspection.skills.filter((item) => item.name === name);
    if (!candidates.length) {
      throw new Error(`Unknown skill: ${name}`);
    }
    const active = candidates.find((item) => item.status === "active");
    if (!active) {
      const locked = candidates.find((item) => item.status === "untrusted_locked");
      if (locked) {
        throw new Error(`Skill "${name}" belongs to an untrusted workspace (${cwd}). Trust workspace extensions in Extensions -> Skills first.`);
      }
      const disabled = candidates.find((item) => item.status === "disabled");
      if (disabled) {
        throw new Error(`Skill "${name}" is disabled.`);
      }
      const invalid = candidates.find((item) => item.status === "invalid");
      if (invalid) {
        throw new Error(`Skill "${name}" has an invalid SKILL.md: ${invalid.error ?? "parse error"}`);
      }
      throw new Error(`Skill "${name}" is unavailable.`);
    }
    if (active.disableModelInvocation && (mode === "skill" || !this.invokedManualSkills.has(active.id))) {
      throw new Error(
        `Skill "${name}" sets disable-model-invocation: true and can only be invoked explicitly by the user with /skill ${name}.`,
      );
    }
    const workspaceRoot = active.tier === "project" ? inspection.workspace?.workspace : undefined;
    if (mode === "skill") {
      const { realPath } = await readContainedRegularUtf8(active.realDirectory, active.skillFile, workspaceRoot);
      return { skill: active, realPath, relativePath: "SKILL.md" };
    }
    const resolved = await resolveSkillResourcePath(active.realDirectory, resourcePath ?? "", workspaceRoot);
    return { skill: active, realPath: resolved.realPath, relativePath: resolved.relativePath };
  }

  async executeLoadSkill(name: string, cwd: string): Promise<string> {
    const { skill, realPath } = await this.resolveToolRead("skill", name, cwd);
    const workspaceRoot = skill.tier === "project" ? (await this.trustStore.status(cwd)).workspace : undefined;
    const { content } = await readContainedRegularUtf8(skill.realDirectory, realPath, workspaceRoot);
    const parsed = parseSkillMarkdown(content, skill.name);
    if (!parsed.ok) throw new Error(`Skill "${name}" is invalid: ${parsed.error}`);
    const resourcesNote = skill.resources.length
      ? `\n\nAvailable skill resources (read via read_skill_resource with name="${skill.name}"):\n${skill.resources.map((item) => `- ${item}`).join("\n")}`
      : "";
    return `# Skill: ${skill.name} (${skill.source})\nDirectory: ${skill.realDirectory}\n\n${parsed.value.body}${resourcesNote}`;
  }

  async executeReadSkillResource(
    name: string,
    resourcePath: string,
    cwd: string,
    startLine = 1,
    maxLines = 500,
  ): Promise<string> {
    const { skill, realPath, relativePath } = await this.resolveToolRead("resource", name, cwd, resourcePath);
    const workspaceRoot = skill.tier === "project" ? (await this.trustStore.status(cwd)).workspace : undefined;
    const { content } = await readContainedRegularUtf8(skill.realDirectory, realPath, workspaceRoot);
    const lines = sanitizeExtensionText(content).split("\n");
    const start = Math.min(Math.max(1, startLine), Math.max(1, lines.length));
    const slice = lines.slice(start - 1, start - 1 + maxLines);
    const numbered = slice.map((line, idx) => `${start + idx}: ${line}`).join("\n");
    const more = start - 1 + slice.length < lines.length
      ? `\n\n[Showing lines ${start}-${start - 1 + slice.length} of ${lines.length} in ${relativePath}]`
      : "";
    return numbered + more;
  }

  async expandSlashCommand(
    rawInput: string,
    cwd: string,
  ): Promise<{ invoked: false } | { invoked: true; skillName: string; expandedMessage: string }> {
    const trimmed = rawInput.trim();
    if (trimmed === "/skill" || trimmed === "/skill:") {
      throw new Error("Usage: /skill <name> [instructions]");
    }
    const match = /^\/skill(?:\s+|:)([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
    if (!match) return { invoked: false };
    const skillName = match[1]!.trim();
    const extraPrompt = (match[2] ?? "").trim();

    const inspection = await this.inspect(cwd);
    const candidates = inspection.skills.filter((item) => item.name === skillName);
    if (!candidates.length) {
      const available = inspection.callableSkills.map((item) => item.name);
      const hint = available.length ? ` Available: ${available.join(", ")}.` : "";
      throw new Error(`Skill "${skillName}" not found.${hint}`);
    }
    const active = candidates.find((item) => item.status === "active");
    if (!active) {
      if (candidates.some((item) => item.status === "untrusted_locked")) {
        throw new Error(
          `Skill "${skillName}" is locked until this workspace is trusted in Extensions → Skills.`,
        );
      }
      if (candidates.some((item) => item.status === "disabled")) {
        throw new Error(
          `Skill "${skillName}" is disabled. Enable it in Extensions → Skills or the CLI.`,
        );
      }
      const invalid = candidates.find((item) => item.status === "invalid");
      throw new Error(
        `Invalid SKILL.md for skill "${skillName}": ${invalid?.error ?? "Parse error"}.`,
      );
    }

    const workspaceRoot = active.tier === "project" ? inspection.workspace?.workspace : undefined;
    const { content } = await readContainedRegularUtf8(active.realDirectory, active.skillFile, workspaceRoot);
    const parsed = parseSkillMarkdown(content, active.name);
    if (!parsed.ok) {
      throw new Error(`Could not read skill "${skillName}": ${parsed.error}`);
    }
    const resourcesBlock = active.resources.length
      ? `\nAvailable skill resources (use read_skill_resource with name="${active.name}"):\n${active.resources.map((item) => `- ${item}`).join("\n")}`
      : "";
    const userTask = extraPrompt || `Apply the "${active.name}" skill to assist with the current workspace.`;
    const expandedMessage = [
      `<skill_invocation name="${escapeXmlAttr(active.name)}" source="${escapeXmlAttr(active.source)}" directory="${escapeXmlAttr(active.realDirectory)}">`,
      parsed.value.body,
      resourcesBlock,
      "</skill_invocation>",
      "",
      userTask,
    ]
      .filter((part) => part !== "")
      .join("\n");

    this.invokedManualSkills.add(active.id);
    return { invoked: true, skillName: active.name, expandedMessage };
  }

  private async scanRoot(
    spec: SkillRootSpec,
    workspaceTrusted: boolean,
    disabled: ReadonlySet<string>,
  ): Promise<DiscoveredSkill[]> {
    let entries;
    try {
      if (spec.tier === "project" && !workspaceTrusted) {
        const rootLink = await lstat(spec.rootPath);
        if (rootLink.isSymbolicLink() || !rootLink.isDirectory()) return [];
      }
      entries = await readdir(spec.rootPath, { withFileTypes: true });
    } catch (error) {
      if (missing(error) || (error as NodeJS.ErrnoException)?.code === "ENOTDIR") return [];
      return [];
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const results: DiscoveredSkill[] = [];

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const directory = join(spec.rootPath, entry.name);
      const id =
        spec.tier === "project"
          ? `project:${spec.workspaceRoot}:${spec.provider}:${entry.name}`
          : `global:${spec.provider}:${entry.name}`;
      const enabled = !disabled.has(id);

      if (spec.tier === "project" && !workspaceTrusted) {
        // Do not follow symlinks or parse untrusted project files before workspace trust is granted;
        // only record existence if SKILL.md is present as a directory entry.
        const hasSkillMd = await hasUntrustedSkillEntry(directory);
        if (!hasSkillMd) continue;
        results.push({
          id,
          name: entry.name,
          description: "Locked until workspace extensions are trusted.",
          disableModelInvocation: false,
          tier: spec.tier,
          provider: spec.provider,
          source: spec.source,
          directory,
          realDirectory: directory,
          skillFile: join(directory, "SKILL.md"),
          resources: [],
          enabled,
          status: "untrusted_locked",
        });
        continue;
      }

      let realDirectory: string;
      try {
        realDirectory = await realpath(directory);
        const dirInfo = await stat(realDirectory);
        if (!dirInfo.isDirectory()) continue;
        if (spec.tier === "project" && spec.workspaceRoot) {
          assertPathInsideRoot(spec.workspaceRoot, realDirectory, "Workspace skill directory");
        } else if (spec.tier === "global" && isForbiddenGlobalSkillTarget(realDirectory, this.homeDirectory)) {
          throw new Error("Global skill directory points to a protected host location.");
        }
      } catch (error) {
        const hasCandidate = await hasUntrustedSkillEntry(directory);
        if (!hasCandidate) continue;
        results.push({
          id,
          name: entry.name,
          description: "",
          disableModelInvocation: false,
          tier: spec.tier,
          provider: spec.provider,
          source: spec.source,
          directory,
          realDirectory: directory,
          skillFile: join(directory, "SKILL.md"),
          resources: [],
          enabled,
          status: "invalid",
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      const skillFile = join(realDirectory, "SKILL.md");
      try {
        await stat(join(directory, "SKILL.md"));
      } catch (error) {
        if (missing(error)) continue;
      }

      try {
        const { content } = await readContainedRegularUtf8(realDirectory, skillFile, spec.workspaceRoot);
        const parsed = parseSkillMarkdown(content, entry.name);
        if (!parsed.ok) {
          results.push({
            id,
            name: entry.name,
            description: "",
            disableModelInvocation: false,
            tier: spec.tier,
            provider: spec.provider,
            source: spec.source,
            directory,
            realDirectory,
            skillFile,
            resources: [],
            enabled,
            status: "invalid",
            error: parsed.error,
          });
          continue;
        }
        const resources = await listSkillResources(realDirectory, spec.workspaceRoot);
        results.push({
          id,
          name: parsed.value.name,
          description: parsed.value.description,
          disableModelInvocation: parsed.value.disableModelInvocation,
          tier: spec.tier,
          provider: spec.provider,
          source: spec.source,
          directory,
          realDirectory,
          skillFile,
          resources,
          enabled,
          status: enabled ? "active" : "disabled",
        });
      } catch (error) {
        results.push({
          id,
          name: entry.name,
          description: "",
          disableModelInvocation: false,
          tier: spec.tier,
          provider: spec.provider,
          source: spec.source,
          directory,
          realDirectory,
          skillFile,
          resources: [],
          enabled,
          status: "invalid",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return results;
  }
}

async function hasUntrustedSkillEntry(directory: string): Promise<boolean> {
  try {
    const dirLink = await lstat(directory);
    if (dirLink.isSymbolicLink() || !dirLink.isDirectory()) return false;
    const entries = await readdir(directory);
    if (!entries.includes("SKILL.md")) return false;
    const fileLink = await lstat(join(directory, "SKILL.md"));
    return !fileLink.isSymbolicLink() && fileLink.isFile();
  } catch {
    return false;
  }
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
