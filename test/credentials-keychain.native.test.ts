import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { CredentialStore } from "../src/credentials/store.js";
import { MxcExecutor, shellQuote } from "../src/sandbox/mxc-executor.js";
it.skipIf(process.platform !== "darwin" || process.env.SANCHO_TEST_KEYCHAIN !== "1")("saves and reads a disposable test vault using the real macOS Keychain", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-keychain-test-")), home = join(root, "home"), cwd = join(root, "workspace");
  await mkdir(cwd);
  const service = `dev.sancho.credentials.${createHash("sha256").update(resolve(home)).digest("hex").slice(0, 24)}`;
  const sandbox = new MxcExecutor(home);
  try {
    const store = new CredentialStore(home);
    await store.save({ id: "fixture", label: "Disposable test", workspace: cwd, env: "GH_TOKEN", header: "Authorization", prefix: "Bearer ", target: "https://api.github.com/repos/acme/demo/", methods: ["GET"], secret: "not-a-real-account-token-384495" });
    expect((await store.list())[0]?.id).toBe("fixture");
    expect((await store.get("fixture", cwd)).secret).toBe("not-a-real-account-token-384495");
    const denied = await sandbox.execute({ cwd, command: `/usr/bin/security find-generic-password -s ${shellQuote(service)} -a vault-v1 -w`, writable: false, timeoutMs: 5_000 });
    expect(denied.ok).toBe(false);
    expect(denied.stdout?.trim()).toBe("");
  } finally {
    await sandbox.stop();
    await promisify(execFile)("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", "vault-v1"]).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
