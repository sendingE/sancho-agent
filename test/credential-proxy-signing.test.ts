import { expect, it } from "vitest";
// @ts-expect-error release helper is maintained as a Node ESM script.
import { credentialProxySigningOptions } from "../scripts/sign-desktop.mjs";

it("limits the Python helper entitlements to its own nested runtime", () => {
  const original = { entitlements: "/original/main.plist", hardenedRuntime: true };
  expect(credentialProxySigningOptions("/tmp/Sancho.app/Contents/MacOS/Sancho", original)).toBe(original);
  expect(credentialProxySigningOptions("/tmp/Sancho.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework", original)).toBe(original);
  expect(credentialProxySigningOptions("/tmp/Sancho.app/Contents/Frameworks/SanchoCredentialProxyOther/mitmdump", original)).toBe(original);
  const helper = credentialProxySigningOptions("/tmp/Sancho.app/Contents/Frameworks/SanchoCredentialProxy.app/Contents/MacOS/mitmdump", original);
  expect(helper.entitlements).toMatch(/\/credential-proxy-entitlements\.plist$/);
  expect(helper.hardenedRuntime).toBe(true);
});
