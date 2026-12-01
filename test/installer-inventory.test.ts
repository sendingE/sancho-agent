import { expect, it } from "vitest";
// @ts-expect-error release metadata helper is Node ESM.
import { validateInstallerMetadata, nativeComponentFamily, compareAppTrees } from "../scripts/installer-inventory.mjs";
const expected = { version: "1.0.0", electron: "45.5.0", node: "24.22.3", chromium: "156.0.8078.109", minimumMacOS: "15.0" };
const actual = { ...expected, architectures: ["arm64"] };
it("requires the actual declared macOS/CPU/runtime scope and release version", () => {
  expect(() => validateInstallerMetadata(actual, expected)).not.toThrow();
  for (const changes of [{ minimumMacOS: "13.0" }, { minimumMacOS: "15.1" }, { architectures: ["x86_64"] }, { version: "0.9.3" }, { node: "24.22.1" }, { electron: "43.8.12" }]) {
    expect(() => validateInstallerMetadata({ ...actual, ...changes }, expected)).toThrow();
  }
});
it("identifies independent native families and stops for an unreviewed native addition", () => {
  expect(nativeComponentFamily("Contents/Frameworks/SanchoCredentialProxy.app/Contents/Frameworks/libpython3.13.dylib")).toBe("credential-proxy");
  expect(nativeComponentFamily("Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework")).toBe("electron-chromium");
  expect(nativeComponentFamily("Contents/Resources/app.asar.unpacked/node_modules/@koromix/koffi-darwin-arm64/koffi.node")).toBe("koffi");
  expect(() => nativeComponentFamily("Contents/Resources/unreviewed.dylib")).toThrow("Unclassified");
});
it("rejects missing, modified or mode-changed App contents in installer containers", () => {
  const tree = { files: { "Contents/MacOS/Sancho": { sha256: "a", mode: 0o755 } }, links: { "Contents/Frameworks/Foo": "Versions/Current/Foo" } };
  expect(() => compareAppTrees(tree, structuredClone(tree))).not.toThrow();
  expect(() => compareAppTrees(tree, { ...tree, files: {} })).toThrow("file set");
  expect(() => compareAppTrees(tree, { ...tree, files: { "Contents/MacOS/Sancho": { sha256: "b", mode: 0o755 } } })).toThrow("content differs");
  expect(() => compareAppTrees(tree, { ...tree, files: { "Contents/MacOS/Sancho": { sha256: "a", mode: 0o644 } } })).toThrow("content differs");
});
