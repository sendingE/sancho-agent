import bundleRipgrep from "./bundle-ripgrep.mjs";
import bundleCredentialProxy from "./bundle-credential-proxy.mjs";

export default async function bundleDesktopTools(context) {
  await bundleRipgrep(context);
  await bundleCredentialProxy(context);
}
