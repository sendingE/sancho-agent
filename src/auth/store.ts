import { constants } from "node:fs";
import { access, chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { withFileLock } from "../storage/files.js";

export const SIGN_IN_REQUIRED = "Not logged in. Run `sancho login` first.";
export const SIGN_IN_CHANGED = "ChatGPT account changed during authentication recovery.";

export interface StoredChatGptAuth {
  version: 1;
  type: "chatgpt_subscription";
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId: string;
  email?: string;
}

export function resolveSanchoHome(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.SANCHO_HOME || join(homedir(), ".sancho");
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export class AuthStore {
  readonly filePath: string;
  readonly lockPath: string;

  constructor(readonly directory = resolveSanchoHome()) {
    this.filePath = join(directory, "auth.json");
    this.lockPath = join(directory, "auth.lock");
  }

  async read(): Promise<StoredChatGptAuth | undefined> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      let value: unknown;
      try { value = JSON.parse(raw); }
      catch { /* Report malformed data without quoting the auth file. */ }
      if (!isStoredAuth(value)) {
        throw new Error(`Invalid Sancho credential file: ${this.filePath}`);
      }
      return value;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async write(auth: StoredChatGptAuth, expected?: StoredChatGptAuth): Promise<void> {
    await withFileLock(join(this.directory, "model-catalogs", "index"), async () => {
      // Serialize the comparison with logout and other credential writes across processes.
      if (expected) {
        const current = await this.read();
        if (!current) throw new Error(SIGN_IN_REQUIRED);
        if (!isDeepStrictEqual(current, expected)) throw new Error(SIGN_IN_CHANGED);
      }
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700);
      const temporaryPath = join(dirname(this.filePath), `.auth-${process.pid}-${crypto.randomUUID()}.tmp`);
      const handle = await open(temporaryPath, "wx", 0o600);
      try {
        try {
          await handle.writeFile(`${JSON.stringify(auth, null, 2)}\n`, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporaryPath, this.filePath);
      } catch (error) {
        try {
          await unlink(temporaryPath);
        } catch (cleanupError) {
          if (!isNodeError(cleanupError, "ENOENT")) {
            throw new AggregateError([error, cleanupError], "Could not save ChatGPT credentials or remove the temporary credential file.");
          }
        }
        throw error;
      }
      await chmod(this.filePath, 0o600);
    });
  }

  async clear(): Promise<boolean> {
    return withFileLock(join(this.directory, "model-catalogs", "index"), async () => {
    try {
      await unlink(this.filePath);
      return true;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return false;
      throw error;
    }
    });
  }

  async withRefreshLock<T>(operation: () => Promise<T>, timeoutMs = 10_000): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const startedAt = Date.now();
    let handle;

    while (!handle) {
      try {
        handle = await open(this.lockPath, "wx", 0o600);
        await handle.writeFile(`${process.pid}\n`, "utf8");
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
        await this.removeStaleLock();
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error("Timed out waiting for the ChatGPT credential refresh lock.");
        }
        await delay(100);
      }
    }

    try {
      return await operation();
    } finally {
      await handle.close();
      await unlink(this.lockPath).catch((error: unknown) => {
        if (!isNodeError(error, "ENOENT")) throw error;
      });
    }
  }

  private async removeStaleLock(): Promise<void> {
    try {
      const metadata = await stat(this.lockPath);
      if (Date.now() - metadata.mtimeMs > 30_000) {
        await unlink(this.lockPath);
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
  }

  async exists(): Promise<boolean> {
    try {
      await access(this.filePath, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
}

function isStoredAuth(value: unknown): value is StoredChatGptAuth {
  if (!value || typeof value !== "object") return false;
  const auth = value as Partial<StoredChatGptAuth>;
  return (
    auth.version === 1 &&
    auth.type === "chatgpt_subscription" &&
    typeof auth.accessToken === "string" &&
    typeof auth.refreshToken === "string" &&
    typeof auth.expiresAt === "number" &&
    typeof auth.accountId === "string"
  );
}
