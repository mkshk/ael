// A demo profile in which engine/examples/triage_invoices.ael pauses for an approval.
// Shared by the end-to-end tests and scripts/demo.mjs. Runs are started through the engine's
// API with the app token that engine_tap.py hands over; approvals can only be decided in
// the app's window (the tap never reveals the presence token).
// CommonJS, so both the Playwright specs (compiled to CommonJS) and scripts/demo.mjs load it.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const examples = path.join(repoRoot, 'engine', 'examples');
const tapScript = path.join(__dirname, 'engine_tap.py');

/** The engine command the app would use in development (see src/main/engine/command.ts). */
function baseEngineCommand(env = process.env) {
  const override = env.AEL_ENGINE_COMMAND?.trim();
  if (override) return JSON.parse(override);
  const python =
    process.platform === 'win32' ? path.join(repoRoot, '.venv', 'Scripts', 'python.exe') : path.join(repoRoot, '.venv', 'bin', 'python');
  return [python, '-m', 'ael'];
}

/** AEL_ENGINE_COMMAND for the app: the same engine, wrapped by engine_tap.py. */
function tappedEngineCommand(tapFile, env = process.env) {
  const base = baseEngineCommand(env);
  return JSON.stringify([base[0], tapScript, tapFile, '--', ...base]);
}

const tomlList = (paths) => `[${paths.map((p) => JSON.stringify(p)).join(', ')}]`;

/**
 * Creates DIR/data (the app's data folder, with a policy) and DIR/work (the run's folder,
 * holding an invoice and two workflows to open in the editor).
 */
function prepareDemo(dir) {
  const dataDir = path.join(dir, 'data');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(path.join(workDir, 'data', 'invoices'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'data', 'docs'), { recursive: true });
  fs.copyFileSync(path.join(examples, 'data', 'invoices', 'acme-2026-11.txt'), path.join(workDir, 'data', 'invoices', 'acme-2026-11.txt'));
  // Workflows to open in the editor: review_invoice runs for real (it needs no model);
  // triage_invoices needs a model for data.extract, so the editor can dry-run it.
  fs.copyFileSync(path.join(__dirname, 'review_invoice.ael'), path.join(workDir, 'review_invoice.ael'));
  fs.copyFileSync(path.join(examples, 'triage_invoices.ael'), path.join(workDir, 'triage_invoices.ael'));
  const profile = path.join(dataDir, 'profiles', 'default');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const policy = [
    '# Demo policy: read the demo folder, write only to its out/ folder,',
    '# and ask before any copy or write.',
    '[permissions]',
    `"filesystem.read" = ${tomlList([path.join(workDir, 'data'), path.join(workDir, 'out')])}`,
    `"filesystem.write" = ${tomlList([path.join(workDir, 'out')])}`,
    '',
    '[approvals]',
    'capabilities = ["filesystem.write", "filesystem.copy"]',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(profile, 'ael.toml'), policy, { mode: 0o600 });
  return { dataDir, workDir };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for engine_tap.py's file: {url, app}. */
async function waitForTap(tapFile, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(tapFile)) return JSON.parse(fs.readFileSync(tapFile, 'utf8'));
    await sleep(200);
  }
  throw new Error(`the engine did not start within ${timeoutMs / 1000} s (no ${tapFile})`);
}

async function api(tap, method, route, body) {
  const response = await fetch(`${tap.url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${tap.app}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(json)}`);
  return json;
}

/** Starts triage_invoices for real (with the data.extract mock); it pauses at `flagged`. */
async function startTriageRun(tap, workDir) {
  const started = await api(tap, 'POST', '/v1/runs', {
    source: fs.readFileSync(path.join(examples, 'triage_invoices.ael'), 'utf8'),
    inputs: { invoice: 'data/invoices/acme-2026-11.txt' },
    workdir: workDir,
    mocks: JSON.parse(fs.readFileSync(path.join(examples, 'mocks', 'data_extract.json'), 'utf8')),
  });
  return started.run_id;
}

/** A dry run of summarize_documents: touches nothing, succeeds on synthesized results. */
async function startDryRun(tap) {
  const started = await api(tap, 'POST', '/v1/runs', {
    source: fs.readFileSync(path.join(examples, 'summarize_documents.ael'), 'utf8'),
    inputs: { directory: 'data/docs', pattern: '*' },
    mode: 'dry_run',
  });
  return started.run_id;
}

/** Waits until the run is no longer executing; returns its status. */
async function settle(tap, runId, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const detail = await api(tap, 'GET', `/v1/runs/${runId}`);
    if (!detail.active) return detail.run.status;
    await sleep(200);
  }
  throw new Error(`run ${runId} still running after ${timeoutMs / 1000} s`);
}

module.exports = { repoRoot, baseEngineCommand, tappedEngineCommand, prepareDemo, waitForTap, startTriageRun, startDryRun, settle };
