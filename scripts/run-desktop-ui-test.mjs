import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopTestPlan, desktopTestVisibilityMessage } from './desktop-test-mode.mjs';

export async function runDesktopUiTest(argv = process.argv.slice(2), env = process.env) {
  const plan = desktopTestPlan(argv, env);
  if (!plan.visible) { process.stderr.write(desktopTestVisibilityMessage + '\n'); return 2; }
  if (!plan.argv[0]) { process.stderr.write('Usage: node scripts/run-desktop-ui-test.mjs [--visible] <test.mjs> [test arguments]\n'); return 2; }
  // Resolve Electron only after opt-in; default invocations never launch it.
  const electron = createRequire(import.meta.url)('electron');
  const child = spawn(electron, plan.argv, { stdio: 'inherit', env: plan.env });
  const stop = signal => { if (child.exitCode === null) child.kill(signal); };
  const interrupt = () => stop('SIGINT'), terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  try {
    return await new Promise((done, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : 143)));
    });
  } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDesktopUiTest().then(code => { process.exitCode = code; }, error => { process.stderr.write(`Desktop UI test launcher failed: ${error.message}\n`); process.exitCode = 1; });
}
