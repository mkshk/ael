// Opens the built app on a throwaway demo profile in which a run of
// engine/examples/triage_invoices.ael waits for your approval, so you can click Approve
// yourself and watch the run finish. The demo folder also holds workflows to open in the
// editor: review_invoice.ael runs for real, and triage_invoices.ael can be dry-run.
//
//   pnpm app build
//   pnpm app demo
//
// Development only: it runs the checkout's engine (.venv, or AEL_ENGINE_COMMAND) through the
// test fixture tests/e2e/fixtures/engine_tap.py, which hands this script the app token to
// start runs. It never sees the presence token: the approval has to be clicked in the app.
// The demo folder is deleted when the app quits (unless --keep).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { prepareDemo, settle, startDryRun, startTriageRun, tappedEngineCommand, waitForTap } from '../tests/e2e/fixtures/demo.cjs';
import { parseCliArgs } from './cli-args.mjs';

const values = parseCliArgs('demo', 'node scripts/demo.mjs [--keep]', { keep: { type: 'boolean', default: false } });
const appDir = path.resolve(import.meta.dirname, '..');
if (!fs.existsSync(path.join(appDir, 'out', 'main', 'index.js'))) {
  console.error('demo: run `pnpm app build` first');
  process.exit(1);
}
const electron = createRequire(import.meta.url)('electron');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-demo-'));
const { dataDir, workDir } = prepareDemo(dir);
const tapFile = path.join(dir, 'engine.json');
console.log(`demo: data folder ${dataDir}`);

const env = { ...process.env, AEL_DATA_DIR: dataDir, AEL_ENGINE_COMMAND: tappedEngineCommand(tapFile) };
delete env.ELECTRON_RUN_AS_NODE;
const app = spawn(electron, [appDir], { env, stdio: 'inherit' });
app.on('exit', (code) => {
  if (values.keep) console.log(`demo: kept ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(code ?? 0);
});

try {
  const tap = await waitForTap(tapFile);
  await settle(tap, await startDryRun(tap));
  const runId = await startTriageRun(tap, workDir);
  const status = await settle(tap, runId);
  console.log(`demo: run ${runId} of triage_invoices is ${status}. Open Approvals in the app and decide.`);
  console.log(`demo: an approved copy lands in ${path.join(workDir, 'out', 'reviewed')}`);
  console.log(`demo: to try the editor, open ${path.join(workDir, 'review_invoice.ael')} in it (Editor, then Open), and press Run.`);
} catch (error) {
  console.error(`demo: ${error instanceof Error ? error.message : String(error)}`);
  app.kill();
}
