import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { atomicWrite, missing, readRegular, withFileLock } from "../storage/files.js";

export interface WorkspaceTrustEntry {
  workspace: string;
  workspaceIdentity: string;
  trustedAt: string;
  /** SHA-256 digests of project MCP config files (.sancho/mcp.json, .mcp.json) at trust/save time. */
  mcpDigests?: Record<string, string>;
}

export interface WorkspaceTrustStatus {
  workspace: string;
  workspaceIdentity: string;
  trusted: boolean;
  trustedAt?: string;
  mcpDigests?: Record<string, string>;
}

interface StoredWorkspaceTrust {
  version: 1;
  workspaces: WorkspaceTrustEntry[];
}

export class WorkspaceTrustStore {
  private readonly file: string;

  constructor(private readonly homeDirectory = resolveSanchoHome()) {
    this.file = join(this.homeDirectory, "workspace-trust.json");
  }

  async status(cwd: string): Promise<WorkspaceTrustStatus> {
    const resolved = await resolveDirectoryIdentity(cwd);
    if (!resolved) {
      return { workspace: resolve(cwd), workspaceIdentity: "unavailable", trusted: false };
    }
    const entries = await this.readEntries();
    const match = entries.find(
      (entry) => entry.workspace === resolved.workspace && entry.workspaceIdentity === resolved.workspaceIdentity,
    );
    return {
      workspace: resolved.workspace,
      workspaceIdentity: resolved.workspaceIdentity,
      trusted: Boolean(match),
      ...(match ? { trustedAt: match.trustedAt } : {}),
      ...(match?.mcpDigests ? { mcpDigests: { ...match.mcpDigests } } : {}),
    };
  }

  async isTrusted(cwd: string): Promise<boolean> {
    return (await this.status(cwd)).trusted;
  }

  async setTrusted(cwd: string, trusted: boolean): Promise<WorkspaceTrustStatus> {
    const resolved = await resolveDirectoryIdentity(cwd);
    if (!resolved) {
      throw new Error(`Workspace directory is unavailable: ${cwd}`);
    }
    return withFileLock(this.file, async () => {
      const current = (await this.readEntries()).filter((entry) => entry.workspace !== resolved.workspace);
      let trustedAt: string | undefined;
      let mcpDigests: Record<string, string> | undefined;
      if (trusted) {
        trustedAt = new Date().toISOString();
        mcpDigests = await snapshotProjectMcpDigests(resolved.workspace);
        current.push({
          workspace: resolved.workspace,
          workspaceIdentity: resolved.workspaceIdentity,
          trustedAt,
          mcpDigests,
        });
      }
      const payload: StoredWorkspaceTrust = { version: 1, workspaces: current };
      await atomicWrite(this.homeDirectory, this.file, `${JSON.stringify(payload, null, 2)}\n`);
      return {
        workspace: resolved.workspace,
        workspaceIdentity: resolved.workspaceIdentity,
        trusted,
        ...(trustedAt ? { trustedAt } : {}),
        ...(mcpDigests ? { mcpDigests } : {}),
      };
    });
  }

  /**
   * Updates the recorded `.sancho/mcp.json` digest when Sancho itself saves/removes a project
   * MCP server in an already-trusted workspace. External edits to `.mcp.json` or `.sancho/mcp.json`
   * do not go through this method and therefore require explicit re-trust.
   */
  async refreshSanchoProjectMcpDigestIfTrusted(cwd: string): Promise<void> {
    const resolved = await resolveDirectoryIdentity(cwd);
    if (!resolved) return;
    await withFileLock(this.file, async () => {
      const entries = await this.readEntries();
      const match = entries.find(
        (entry) => entry.workspace === resolved.workspace && entry.workspaceIdentity === resolved.workspaceIdentity,
      );
      if (!match) return;
      const latest = await snapshotProjectMcpDigests(resolved.workspace);
      const nextDigests: Record<string, string> = { ...(match.mcpDigests ?? {}) };
      if (latest[".sancho/mcp.json"]) {
        nextDigests[".sancho/mcp.json"] = latest[".sancho/mcp.json"];
      } else {
        delete nextDigests[".sancho/mcp.json"];
      }
      match.mcpDigests = nextDigests;
      await atomicWrite(this.homeDirectory, this.file, `${JSON.stringify({ version: 1, workspaces: entries }, null, 2)}\n`);
    });
  }

  async list(): Promise<WorkspaceTrustEntry[]> {
    return this.readEntries();
  }

  private async readEntries(): Promise<WorkspaceTrustEntry[]> {
    try {
      const raw = (await readRegular(this.homeDirectory, this.file)).toString("utf8");
      const parsed = JSON.parse(raw) as Partial<StoredWorkspaceTrust>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.workspaces)) return [];
      return parsed.workspaces.filter(
        (item): item is WorkspaceTrustEntry =>
          Boolean(
            item &&
              typeof item === "object" &&
              typeof item.workspace === "string" &&
              item.workspace.length > 0 &&
              typeof item.workspaceIdentity === "string" &&
              item.workspaceIdentity.length > 0 &&
              typeof item.trustedAt === "string",
          ),
      );
    } catch (error) {
      if (missing(error)) return [];
      // Fail closed if the trust file is damaged or replaced with a symlink.
      return [];
    }
  }
}

export async function snapshotProjectMcpDigests(realWorkspace: string): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  for (const rel of [".sancho/mcp.json", ".mcp.json"] as const) {
    const hash = await hashContainedFile(realWorkspace, join(realWorkspace, rel));
    if (hash) digests[rel] = hash;
  }
  return digests;
}

export async function hashContainedFile(realRoot: string, filePath: string): Promise<string | undefined> {
  try {
    const parentReal = await realpath(dirname(filePath));
    if (parentReal !== realRoot && !parentReal.startsWith(`${realRoot}/`)) return undefined;
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024) return undefined;
      const bytes = await handle.readFile();
      return createHash("sha256").update(bytes).digest("hex");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function resolveDirectoryIdentity(cwd: string): Promise<{ workspace: string; workspaceIdentity: string } | undefined> {
  try {
    const workspace = await realpath(cwd);
    const info = await stat(workspace);
    if (!info.isDirectory()) return undefined;
    return { workspace, workspaceIdentity: `${info.dev}:${info.ino}` };
  } catch {
    return undefined;
  }
}
