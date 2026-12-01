import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ path: undefined as string | undefined, discover: vi.fn() }));
vi.mock("../src/credentials/runtime.js", async (original) => ({
  ...await original<typeof import("../src/credentials/runtime.js")>(),
  bundledCredentialProxy: () => { runtime.discover(); return Promise.resolve(runtime.path); },
}));
import { bundledCredentialProxyPath } from "../src/credentials/runtime.js";
import { CredentialStore } from "../src/credentials/store.js";

const roots: string[] = [];
afterEach(async () => { runtime.path = undefined; runtime.discover.mockClear(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it("discovers only a packaged App's complete runtime, independent of cwd and PATH", () => {
  expect(bundledCredentialProxyPath(pathToFileURL("/Applications/Sancho.app/Contents/Resources/app.asar/dist/credentials/runtime.js").href))
    .toBe("/Applications/Sancho.app/Contents/Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump");
  expect(bundledCredentialProxyPath(pathToFileURL("/tmp/a b/测试.app/Contents/Resources/app.asar/dist/credentials/runtime.js").href))
    .toBe("/tmp/a b/测试.app/Contents/Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump");
  for (const path of ["/workspace/src/credentials/runtime.ts", "/workspace/dist/credentials/runtime.js", "/workspace/app.asar/dist/credentials/runtime.js", "/Applications/Sancho.app/Contents/Resources/app.asar.unpacked/dist/credentials/runtime.js"]) {
    expect(bundledCredentialProxyPath(pathToFileURL(path).href)).toBeUndefined();
  }
});

it("uses the bundled default without a saved path or a vault key, protecting its whole Contents", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-runtime-default-")); roots.push(root);
  runtime.path = join(root, "Proxy.app/Contents/MacOS/mitmdump");
  const key = vi.fn(async () => Buffer.alloc(32, 3));
  const store = new CredentialStore(join(root, "home"), { get: key });
  expect(await store.configuredProxyPath()).toBeUndefined();
  expect(await store.proxyPath()).toBe(runtime.path);
  expect(await store.protectedProxyPaths()).toEqual([join(root, "Proxy.app/Contents")]);
  expect(key).not.toHaveBeenCalled();
  await expect(readFile(join(root, "home/credentials/vault.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps explicit configuration authoritative and can restore the bundled default", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-runtime-custom-")); roots.push(root);
  const store = new CredentialStore(join(root, "home"), { get: async () => Buffer.alloc(32, 3) });
  const custom = join(root, "custom/bin/mitmdump");
  await mkdir(dirname(custom), { recursive: true }); await writeFile(custom, "#!/bin/sh\nexit 1\n"); await chmod(custom, 0o755);
  const canonical = await realpath(custom);
  runtime.path = "/Applications/Sancho.app/Contents/Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump";
  await store.setProxyPath(custom);
  expect(await store.configuredProxyPath()).toBe(canonical);
  expect(await store.proxyPath()).toBe(canonical);
  expect(runtime.discover).not.toHaveBeenCalled();
  await rm(custom);
  expect(await store.proxyPath()).toBe(canonical); // Broken overrides do not silently switch runtimes.
  await store.setProxyPath("");
  expect(await store.configuredProxyPath()).toBeUndefined();
  expect(await store.proxyPath()).toBe(runtime.path);
});

it("leaves source/CLI use unavailable when neither a bundle nor a configured runtime exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "sancho-runtime-source-")); roots.push(root);
  const store = new CredentialStore(root);
  expect(await store.proxyPath()).toBeUndefined();
  expect(await store.protectedProxyPaths()).toEqual([]);
});
