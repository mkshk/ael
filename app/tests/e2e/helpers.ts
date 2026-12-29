// Shared by the end-to-end specs: launching the built app with its own data folder, light
// and dark screenshots, and the demo profile (fixtures/demo.cjs).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { _electron as electron, expect, test as base, type ElectronApplication, type Page } from '@playwright/test';
import { prepareDemo, tappedEngineCommand, waitForTap, type Tap } from './fixtures/demo.cjs';

export const appDir = path.resolve(__dirname, '..', '..');
const screenshotDir = path.join(appDir, 'test-results', 'screenshots');

export interface Launched {
  app: ElectronApplication;
  page: Page;
  dataDir: string;
  /** What the window reported about the Content-Security-Policy (see `allowCspViolations`). */
  csp: CspWatch;
}

interface CspWatch {
  violations: string[];
  allowed: boolean;
}

const cleanups: (() => Promise<void>)[] = [];
const cspWatches: CspWatch[] = [];
/** The data folders whose logs this test already copied (keepLogsOfFailure). */
const logsKept = new Set<string>();

/**
 * The `test` every spec uses (imported from here, not from '@playwright/test'). After each test it closes the apps
 * the test launched, keeps their logs if it failed, removes their data folders, and fails the test if the app's own
 * page broke its CSP: a blocked style, font or script means part of the UI silently did not load (a font subset
 * inlined as a data: URL once did).
 *
 * This is an automatic fixture, not a `test.afterEach` here: a hook at the top of this module is registered only
 * for the first spec file that imports it, since Node loads the module once per worker. Until M12 every later file
 * left its apps open until the worker stopped, and skipped the CSP check; the open apps' connections reached the
 * X server's limit of 256 on the Linux runner, and a launch failed.
 */
export const test = base.extend<{ afterEachTest: void }>({
  afterEachTest: [
    async ({}, use) => {
      await use();
      logsKept.clear();
      const watches = cspWatches.splice(0);
      try {
        for (const watch of watches) {
          if (!watch.allowed) expect(watch.violations, 'Content-Security-Policy violations in the app').toEqual([]);
        }
      } finally {
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      }
    },
    { auto: true },
  ],
});

/**
 * When the test failed, copies the app's own logs (`<data folder>/logs`) into the test's output folder, which CI
 * uploads with the rest of `test-results/`: a failure on a CI runner can then be read in the app's log, as on a
 * developer's machine with AEL_E2E_KEEP=1. Runs after the app has closed and before its data folder is removed.
 */
function keepLogsOfFailure(dataDir: string): void {
  cleanups.push(async () => {
    const info = test.info();
    // A test may launch the app twice on one data folder: its logs are copied once.
    if (info.status === info.expectedStatus || logsKept.has(dataDir)) return;
    logsKept.add(dataDir);
    try {
      fs.cpSync(path.join(dataDir, 'logs'), info.outputPath('app-logs', String(logsKept.size)), { recursive: true });
    } catch {
      // no logs folder (the app never started), or a file that went away: the test's own error says more
    }
  });
}

/** The encrypted key stores (src/main/setup/secrets.ts): the one place a saved secret is meant to be. */
const SECRET_STORES = new Set(['secrets.json', 'auth.json', 'cloud-keys.json', 'search-keys.json', 'account-secrets.json', 'integration-secrets.json', 'connector-secrets.json', 'linkedin-secrets.json']);

/**
 * No secret is anywhere in the data folder (SECURITY.md, "Secrets and logs"): not in a log, the run
 * history, a profile, Electron's own storage or the cache. Every file is read as bytes and searched for
 * the secret as UTF-8 and as UTF-16 (Chromium keeps some strings that way). Only the encrypted key
 * stores in the settings folder are skipped. Call it at the end of a test that saved a secret.
 */
export function expectNoSecretOnDisk(dataDir: string, secrets: string[]): void {
  const forms = secrets.flatMap((secret) => [Buffer.from(secret, 'utf8'), Buffer.from(secret, 'utf16le')]);
  const found: string[] = [];
  let files = 0;
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // went away while the app was writing
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && !(SECRET_STORES.has(entry.name) && path.dirname(full) === path.join(dataDir, 'settings'))) {
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(full);
        } catch {
          continue;
        }
        files += 1;
        if (forms.some((form) => bytes.includes(form))) found.push(path.relative(dataDir, full));
      }
    }
  };
  walk(dataDir);
  expect(files, 'files looked at in the data folder').toBeGreaterThan(3);
  expect(found, 'files in the data folder that hold a secret').toEqual([]);
}

/** For a test that breaks the CSP on purpose, to check that it holds. */
export function allowCspViolations(launched: Launched): void {
  launched.csp.allowed = true;
}

/** Removed after the test, unless AEL_E2E_KEEP=1 (to read the app's logs after a failure). */
export function removeLater(dir: string): void {
  if (process.env.AEL_E2E_KEEP === '1') return;
  cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));
}

/**
 * The setup state of someone who chose "Set up later", so the app opens on Home as before M3.
 * Tests of the setup wizard launch with `firstRun` instead.
 */
export function skipSetup(dataDir: string): void {
  const file = path.join(dataDir, 'settings', 'setup.json');
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const state = {
    schema: 1,
    status: 'skipped',
    tier: null,
    choice: null,
    roles: {},
    ollama: { mode: 'none', version: null, port: null, url: null },
    postgres: { version: null, root: null, initialized: false, databases: [] },
    models: [],
    modelsDir: null,
    store: 'sqlite',
    catalogVersion: null,
    updatedAt: new Date(0).toISOString(),
  };
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

export async function launch(env: Record<string, string> = {}, dataDir?: string, options: { firstRun?: boolean } = {}): Promise<Launched> {
  if (dataDir === undefined) {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-'));
    removeLater(dataDir);
  }
  if (!options.firstRun) skipSetup(dataDir);
  keepLogsOfFailure(dataDir); // before the app's close below, so it runs after it (cleanups run last first)
  const app = await electron.launch({
    args: [appDir],
    // Sign-in is off unless a test turns it on (auth.spec.ts): AEL_SUPABASE_URL set but empty.
    env: { ...(process.env as Record<string, string>), AEL_DATA_DIR: dataDir, AEL_SUPABASE_URL: '', ...env },
  });
  const done = processDone(app);
  cleanups.push(() => closeApp(app, done));
  const page = await app.firstWindow();
  const csp: CspWatch = { violations: [], allowed: false };
  cspWatches.push(csp);
  page.on('console', (message) => {
    if (!/Content Security Policy/i.test(message.text())) return;
    const at = message.location();
    csp.violations.push(`${message.text().slice(0, 200)} [at ${at.url}:${at.lineNumber}:${at.columnNumber}]`);
  });
  return { app, page, dataDir, csp };
}

/** How long the app may take to quit after `app.close()` before the test kills it. */
const EXIT_GRACE_MS = 30_000;

/** Resolves when the app's process has exited and its output pipes are closed (Node's 'close'). */
function processDone(app: ElectronApplication): Promise<void> {
  const child = app.process();
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once('close', () => resolve());
  });
}

/**
 * Closes the app and waits until it is gone: the process has exited and nothing holds its output pipes.
 * Playwright's `app.close()` waits for that, or returns early once the window's connection drops, while the
 * process, or a child process that shares its output pipes, still runs. Playwright then waits for it when the
 * worker stops, and the run fails with "Worker teardown timeout" after every test passed (seen in M10, after
 * the Workspace tests, on Linux and macOS). So if the app is not gone EXIT_GRACE_MS after the close, the test
 * gets a warning naming what still ran, and the app's process group is killed.
 */
async function closeApp(app: ElectronApplication, done: Promise<void>): Promise<void> {
  const closing = app.close().catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    Promise.all([closing, done]).then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), EXIT_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!timedOut) return;
  const child = app.process();
  const pid = child.pid;
  if (pid === undefined) return;
  let left = '';
  try {
    left =
      process.platform === 'win32'
        ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
        : execFileSync('ps', ['-A', '-o', 'pid=,pgid=,etime=,command='], { encoding: 'utf8' })
            .split('\n')
            .filter((line) => line.trim().split(/\s+/)[1] === String(pid))
            .join('\n');
  } catch {
    // ps or tasklist failed: the warning says less
  }
  const message = `the app (pid ${pid}, exited: ${child.exitCode ?? child.signalCode ?? 'no'}) was still there ${EXIT_GRACE_MS / 1000} s after close; killed. Still running:\n${left.slice(0, 2000) || '(none found)'}`;
  console.warn(`warning: ${message}`);
  test.info().annotations.push({ type: 'warning', description: message });
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL'); // Playwright starts the app as the leader of its own process group
  } catch {
    // already gone
  }
  await Promise.race([Promise.all([closing, done]), sleep(10_000)]);
}

export interface LaunchedDemo extends Launched {
  tap: Tap;
  workDir: string;
}

/**
 * The app on the demo profile, with the engine's address and app token for seeding runs.
 * `policyExtra` is added to the demo policy (a [models] section, for example), and `policyEdit` may rewrite it
 * (to add grants to its [permissions] table); `env` is added to the app's.
 */
export async function launchDemo(
  options: { policyExtra?: string; policyEdit?: (policy: string) => string; env?: Record<string, string> } = {},
): Promise<LaunchedDemo> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-demo-'));
  removeLater(dir);
  const { dataDir, workDir } = prepareDemo(dir);
  const policyFile = path.join(dataDir, 'profiles', 'default', 'ael.toml');
  if (options.policyExtra) fs.appendFileSync(policyFile, `\n${options.policyExtra}\n`);
  if (options.policyEdit) fs.writeFileSync(policyFile, options.policyEdit(fs.readFileSync(policyFile, 'utf8')), { mode: 0o600 });
  const tapFile = path.join(dir, 'engine.json');
  const launched = await launch({ ...options.env, AEL_ENGINE_COMMAND: tappedEngineCommand(tapFile) }, dataDir);
  const tap = await waitForTap(tapFile);
  return { ...launched, tap, workDir };
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Light and dark screenshots for the PR. Waits until the window is shown and retries briefly:
 * under xvfb the first capture of a fresh launch can fail before the first frame is composited.
 */
export async function screenshots(app: ElectronApplication, page: Page, name: string): Promise<void> {
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
    .toBe(true);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
    await sleep(150);
    const file = path.join(screenshotDir, `${name}-${scheme}.png`);
    for (let attempt = 1; ; attempt++) {
      try {
        await page.screenshot({ path: file });
        break;
      } catch (error) {
        if (attempt >= 5) throw error;
        await sleep(500);
      }
    }
    await expectAccessible(page, `${name}-${scheme}`);
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
}

/** The WCAG 2.2 A and AA rules axe checks (docs/accessibility.md). */
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
const a11yDir = path.join(appDir, 'test-results', 'accessibility');

/**
 * Every screen a test takes screenshots of is also checked with axe-core, in light and in dark: no
 * WCAG 2.2 A or AA violation (docs/accessibility.md). The full results go to test-results/accessibility/.
 */
export async function expectAccessible(page: Page, name: string): Promise<void> {
  // Legacy mode runs axe inside the page: the default opens a new page to merge frames, which Electron cannot.
  const results = await new AxeBuilder({ page }).withTags(WCAG).setLegacyMode(true).analyze();
  fs.mkdirSync(a11yDir, { recursive: true });
  fs.writeFileSync(path.join(a11yDir, `${name}.json`), JSON.stringify({ url: results.url, violations: results.violations, incomplete: results.incomplete.map((r) => ({ id: r.id, impact: r.impact, nodes: r.nodes.length })) }, null, 1));
  const found = results.violations.map((v) => `${v.id} (${v.impact}): ${v.help}: ${v.nodes.slice(0, 5).map((n) => n.target.join(' ')).join(' | ')}`);
  if (process.env.AEL_A11Y_REPORT_ONLY === '1') return;
  expect(found, `accessibility violations on ${name}`).toEqual([]);
}

/**
 * A plain pause on the test's clock. Not `page.waitForTimeout`: it has been seen to return
 * after a fraction of the time asked (2 s became 0.3 s right after an in-app navigation).
 */
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The main process's clock, which the presence gate reads. */
export const mainNow = (app: ElectronApplication) => app.evaluate(() => Date.now());

/** Waits until at least `ms` have passed on the main process's clock since `since`. */
export async function waitOnMainClock(app: ElectronApplication, since: number, ms: number): Promise<void> {
  for (;;) {
    const elapsed = (await mainNow(app)) - since;
    if (elapsed >= ms) return;
    await sleep(Math.min(250, ms - elapsed));
  }
}

export const engineState = (page: Page) => page.getByTestId('engine-state');
export const engineStatus = (page: Page) => page.evaluate(() => window.ael.engine.status());
export const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
