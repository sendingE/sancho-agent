import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractAccountId, parseJwtClaims } from "../src/auth/jwt-claims.js";
import { AuthStore } from "../src/auth/store.js";

const temporaryDirectories: string[] = [];
const expiredAuth = {
  version: 1,
  type: "chatgpt_subscription",
  accessToken: "expired-access",
  refreshToken: "test-refresh",
  expiresAt: 0,
  accountId: "account-42",
} as const;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Legacy local ChatGPT authentication data", () => {
  it("extracts the account ID from the namespaced JWT claim", () => {
    const token = jwt({
      email: "sancho@example.com",
      "https://api.openai.com/auth": { chatgpt_account_id: "account-42" },
    });
    const claims = parseJwtClaims(token);
    expect(extractAccountId(claims)).toBe("account-42");
    expect(claims?.email).toBe("sancho@example.com");
  });

  it("removes the temporary credential file when replacing auth.json fails", async () => {
    const directory = await temporaryDirectory();
    const store = new AuthStore(directory);
    await mkdir(store.filePath);

    await expect(store.write(expiredAuth)).rejects.toThrow();

    expect((await stat(store.filePath)).isDirectory()).toBe(true);
    expect((await readdir(directory)).filter(name => name.startsWith(".auth-"))).toEqual([]);
  });

  it("reports malformed local credentials without quoting or replacing their contents", async () => {
    const store = new AuthStore(await temporaryDirectory());
    const malformed = "CANARY malformed credential data";
    await writeFile(store.filePath, malformed, { mode: 0o600 });

    await expect(store.read()).rejects.toMatchObject({ message: `Invalid Sancho credential file: ${store.filePath}` });
    expect(await readFile(store.filePath, "utf8")).toBe(malformed);
  });

});

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode(payload)}.signature`;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sancho-auth-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
