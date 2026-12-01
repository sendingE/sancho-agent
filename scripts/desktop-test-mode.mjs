// Explicit visibility is a test-session choice, never inferred from CI/HOME/app data.
export const desktopTestVisibilityMessage = 'Visible desktop UI tests are disabled by default. Schedule an interactive session, then pass --visible to the launcher or set SANCHO_QA_VISIBLE=1. No Electron test was started.';
export function desktopTestPlan(argv, env = process.env) {
  const visible = argv.includes('--visible') || env.SANCHO_QA_VISIBLE === '1';
  return { visible, argv: argv.filter(arg => arg !== '--visible'), env: { ...env, ...(visible ? { SANCHO_QA_VISIBLE: '1' } : {}) } };
}
