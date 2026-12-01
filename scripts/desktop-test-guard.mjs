import { desktopTestPlan } from './desktop-test-mode.mjs';
// Direct `electron scripts/...` must fail before any fixture/Main/window work.
if (!desktopTestPlan([], process.env).visible) {
  process.stderr.write('Visible desktop UI tests require SANCHO_QA_VISIBLE=1. No UI fixture was started.\n');
  process.exit(2);
}
