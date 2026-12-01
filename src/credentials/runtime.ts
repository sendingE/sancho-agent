import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Only the packaged application owns this location. Never search cwd or PATH. */
export function bundledCredentialProxyPath(moduleUrl: string): string | undefined {
  const modulePath = fileURLToPath(moduleUrl);
  const contents = /^(.*\/Contents)\/Resources\/app\.asar\/dist\/credentials\/[^/]+\.js$/.exec(modulePath)?.[1];
  return contents ? join(contents, "Frameworks", "SanchoCredentialProxy.app", "Contents", "MacOS", "mitmdump") : undefined;
}

export async function bundledCredentialProxy(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const binary = bundledCredentialProxyPath(import.meta.url);
  if (!binary) return undefined;
  try {
    if (!(await stat(binary)).isFile()) return undefined;
    await access(binary, constants.X_OK);
    return binary;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
