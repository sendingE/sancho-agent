import { signAsync } from "@electron/osx-sign";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const entitlements = join(dirname(fileURLToPath(import.meta.url)), "credential-proxy-entitlements.plist");
export function credentialProxySigningOptions(file, original = {}) {
  return /\/Contents\/Frameworks\/SanchoCredentialProxy\.app(?:\/|$)/.test(file) ? { ...original, entitlements } : original;
}
export default async function signDesktop(options) {
  const original = options.optionsForFile;
  await signAsync({ ...options, optionsForFile: file => credentialProxySigningOptions(file, original?.(file) ?? {}) });
}
