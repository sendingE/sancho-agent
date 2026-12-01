import { join } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import type { UserImage, UserInputPresentation } from "../runtime/types.js";
import { atomicWrite, missing, readRegular } from "../storage/files.js";
import type { ExternalAgentId } from "./external-agent.js";
import { isExternalAgent } from "./executable.js";
import type { TranscriptItem } from "./session.js";

export function isExternalSessionId(value: unknown): value is string {
  return typeof value === "string" && /^workbench-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export interface QueuedExternalInput {
  id: string;
  text: string;
  images: UserImage[];
  presentation: UserInputPresentation;
}

export interface ExternalSessionRecord {
  version: 1;
  id: string;
  agent: ExternalAgentId;
  executable: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  remoteSessionId?: string;
  transcript: TranscriptItem[];
  pending: QueuedExternalInput[];
  active?: QueuedExternalInput;
  steering?: { id: string; runId: string };
  paused: boolean;
  phase: "idle" | "completed" | "failed" | "aborted";
}

export class ExternalSessionStore {
  readonly directory: string;

  constructor(private readonly home: string) { this.directory = join(home, "workbench", "sessions"); }

  async ids(): Promise<string[]> {
    const entries = await readdir(this.directory).catch(error => {
      if (missing(error)) return [];
      throw error;
    });
    return entries.filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(isExternalSessionId);
  }

  async has(id: string): Promise<boolean> {
    try { await lstat(this.path(id)); return true; }
    catch (error) { if (missing(error)) return false; throw error; }
  }

  async read(id: string): Promise<ExternalSessionRecord> {
    const content = await readRegular(this.home, this.path(id));
    const value = JSON.parse(content.toString()) as Partial<ExternalSessionRecord> | null;
    if (!value || value.version !== 1 || value.id !== id || !isExternalAgent(value.agent)
        || typeof value.executable !== "string" || typeof value.cwd !== "string"
        || typeof value.title !== "string" || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string"
        || !Array.isArray(value.transcript) || !Array.isArray(value.pending) || typeof value.paused !== "boolean"
        || !["idle", "completed", "failed", "aborted"].includes(value.phase ?? "")) {
      throw new Error("The Workbench session record is unreadable. The original file has been kept.");
    }
    return value as ExternalSessionRecord;
  }

  async write(record: ExternalSessionRecord): Promise<void> {
    await atomicWrite(this.home, this.path(record.id), JSON.stringify(record) + "\n");
  }

  private path(id: string): string {
    if (!isExternalSessionId(id)) throw new Error("Invalid Workbench session ID.");
    return join(this.directory, id + ".json");
  }
}
