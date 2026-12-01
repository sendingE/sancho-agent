import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { MxcExecutor } from "../src/sandbox/mxc-executor.js";

it.skipIf(process.platform === "darwin")("refuses shell execution on unsupported platforms", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-unsupported-sandbox-"));
  const cwd = join(root, "workspace");
  const control = join(root, "control");
  const executor = new MxcExecutor(control);
  try {
    await Promise.all([mkdir(cwd), mkdir(control)]);
    await expect(executor.execute({ cwd, command: "printf unexpected > host-fallback.txt", writable: true, timeoutMs: 5000 }))
      .rejects.toThrow("Other platforms refuse execution without falling back to host commands");
    await expect(stat(join(cwd, "host-fallback.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await executor.stop();
    await rm(root, { recursive: true, force: true });
  }
});
