// Build/test subprocesses do not need access to release signing credentials.
export function cleanSigningEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CSC_|APPLE_|DEBUG$)/.test(name)));
}
