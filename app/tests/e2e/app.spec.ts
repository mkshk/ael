// End-to-end tests of the built app (run `pnpm build` first) with the real engine.
//
// The engine comes from AEL_ENGINE_COMMAND if set (CI), else from the checkout's .venv.
// Each test gets its own data folder, so its own single-instance lock and engine profile.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

const appDir = path.resolve(__dirname, '..', '..');
const screenshotDir = path.join(appDir, 'test-results', 'screenshots');
const electronBinary = require('electron') as unknown as string;

interface Launched {
  app: ElectronApplication;
  page: Page;
  dataDir: string;
}

const launched: Launched[] = [];

async function launch(env: Record<string, string> = {}, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-e2e-'))): Promise<Launched> {
  const app = await electron.launch({
    args: [appDir],
    env: { ...(process.env as Record<string, string>), AEL_DATA_DIR: dataDir, ...env },
  });
  const page = await app.firstWindow();
  const entry = { app, page, dataDir };
  launched.push(entry);
  return entry;
}

test.afterEach(async () => {
  for (const { app, dataDir } of launched.splice(0)) {
    await app.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

function alive(pid: number): boolean {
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
async function screenshots(app: ElectronApplication, page: Page, name: string): Promise<void> {
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false))
    .toBe(true);
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    const file = path.join(screenshotDir, `${name}-${scheme}.png`);
    for (let attempt = 1; ; attempt++) {
      try {
        await page.screenshot({ path: file });
        break;
      } catch (error) {
        if (attempt >= 5) throw error;
        await page.waitForTimeout(500);
      }
    }
  }
}

const engineState = (page: Page) => page.getByTestId('engine-state');
const status = (page: Page) => page.evaluate(() => window.ael.engine.status());

test('starts the engine and shows it running', async () => {
  const { app, page, dataDir } = await launch();
  await expect(page).toHaveTitle('AEL');
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await expect(page.getByTestId('engine-version')).toContainText('Engine 0.7.0, ael-ir/1');
  expect(page.url()).toBe('app://ael/index.html');
  expect(fs.existsSync(path.join(dataDir, 'profiles', 'default', 'ael.toml'))).toBe(true);
  const appLog = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  expect(appLog).toMatch(/\[engine\] ready: pid \d+, version 0\.7\.0/);
  await screenshots(app, page, 'engine-running');
});

test('the renderer has no Node.js, only the ael bridge', async () => {
  const { page } = await launch();
  const globals = await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    return {
      require: typeof w.require,
      process: typeof w.process,
      module: typeof w.module,
      Buffer: typeof w.Buffer,
      ipcRenderer: typeof w.ipcRenderer,
      ael: Object.keys(window.ael).sort(),
      app: Object.keys(window.ael.app).sort(),
      engine: Object.keys(window.ael.engine).sort(),
    };
  });
  expect(globals).toEqual({
    require: 'undefined',
    process: 'undefined',
    module: 'undefined',
    Buffer: 'undefined',
    ipcRenderer: 'undefined',
    ael: ['app', 'engine'],
    app: ['info', 'openLogs'],
    engine: ['onStatus', 'restart', 'status'],
  });
});

test('the window runs with context isolation and the sandbox', async () => {
  const { app } = await launch();
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    // getLastWebPreferences is undocumented (it is not in electron.d.ts). If Electron drops it,
    // this test fails rather than passing silently; the renderer checks above still apply.
    const contents = BrowserWindow.getAllWindows()[0]!.webContents as unknown as {
      getLastWebPreferences(): Record<string, unknown> | null;
    };
    const prefs = contents.getLastWebPreferences();
    return {
      contextIsolation: prefs?.contextIsolation,
      sandbox: prefs?.sandbox,
      nodeIntegration: prefs?.nodeIntegration,
      nodeIntegrationInSubFrames: prefs?.nodeIntegrationInSubFrames,
      webviewTag: prefs?.webviewTag,
      webSecurity: prefs?.webSecurity,
    };
  });
  expect(prefs).toEqual({
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    webviewTag: false,
    webSecurity: true,
  });
});

test('the Content-Security-Policy blocks eval, inline scripts and outside requests', async () => {
  const { page } = await launch();
  const result = await page.evaluate(async () => {
    // Chromium lets code evaluated through DevTools (which is how page.evaluate runs) use
    // eval regardless of the CSP, so try it from an ordinary page task instead.
    const evalBlocked = await new Promise<boolean>((resolve) =>
      setTimeout(() => {
        try {
          (0, eval)('1');
          resolve(false);
        } catch {
          resolve(true);
        }
      }, 0),
    );
    const script = document.createElement('script');
    script.textContent = 'window.__inlineRan = true';
    document.head.append(script);
    let fetchBlocked = false;
    try {
      await fetch('https://example.com/');
    } catch {
      fetchBlocked = true;
    }
    let engineBlocked = false;
    try {
      await fetch('http://127.0.0.1:1/v1/health');
    } catch {
      engineBlocked = true;
    }
    const own = await fetch(location.href);
    return {
      evalBlocked,
      inlineRan: (window as unknown as { __inlineRan?: boolean }).__inlineRan === true,
      fetchBlocked,
      engineBlocked,
      csp: own.headers.get('content-security-policy'),
    };
  });
  expect(result.evalBlocked).toBe(true);
  expect(result.inlineRan).toBe(false);
  expect(result.fetchBlocked).toBe(true);
  expect(result.engineBlocked).toBe(true);
  expect(result.csp).toContain("default-src 'none'");
  expect(result.csp).not.toContain('unsafe');
});

test('new windows and navigation away from the app are refused', async () => {
  const { app, page } = await launch();
  expect(await page.evaluate(() => window.open('https://example.com/') === null)).toBe(true);
  await page.evaluate(() => {
    location.href = 'https://example.com/';
  });
  await page.waitForTimeout(500);
  expect(page.url()).toBe('app://ael/index.html');
  await page.evaluate(() => {
    location.href = 'file:///';
  });
  await page.waitForTimeout(500);
  expect(page.url()).toBe('app://ael/index.html');
  expect(app.windows()).toHaveLength(1);
});

test('permission requests are denied', async () => {
  const { page } = await launch();
  const result = await page.evaluate(async () => {
    const notification = await Notification.requestPermission();
    const geolocation = (await navigator.permissions.query({ name: 'geolocation' })).state;
    let media = 'granted';
    try {
      await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      media = (error as Error).name;
    }
    return { notification, geolocation, media };
  });
  expect(result.notification).toBe('denied');
  expect(result.geolocation).toBe('denied');
  expect(result.media).not.toBe('granted');
});

test('restarts the engine after it crashes', async () => {
  const { page } = await launch();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const before = await status(page);
  process.kill(before.pid!, 'SIGKILL');
  await expect
    .poll(async () => {
      const now = await status(page);
      return now.state === 'ready' && now.pid !== before.pid ? now.restarts : 0;
    }, { timeout: 60_000 })
    .toBe(1);
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready');
});

test('the restart button starts a new engine', async () => {
  const { page } = await launch();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const before = await status(page);
  await page.getByRole('button', { name: 'Restart engine' }).click();
  await expect.poll(async () => (await status(page)).pid, { timeout: 60_000 }).not.toBe(before.pid);
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await expect.poll(() => alive(before.pid!), { timeout: 15_000 }).toBe(false);
});

test('the engine stops when the app quits', async () => {
  const { app, page, dataDir } = await launch();
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const { pid } = await status(page);
  await app.close();
  await expect.poll(() => alive(pid!), { timeout: 15_000 }).toBe(false);
  const appLog = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  expect(appLog).toContain('[engine] stopped');
});

test('a second instance hands over to the first and exits', async () => {
  const first = await launch();
  await expect(engineState(first.page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const code = await new Promise<number | null>((resolve, reject) => {
    const second = spawn(electronBinary, [appDir], {
      env: { ...process.env, AEL_DATA_DIR: first.dataDir },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      second.kill();
      reject(new Error('the second instance did not exit'));
    }, 30_000);
    second.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  expect(code).toBe(0);
  expect(first.app.windows()).toHaveLength(1);
  await expect
    .poll(() => fs.readFileSync(path.join(first.dataDir, 'logs', 'app.log'), 'utf8'))
    .toContain('another instance was started');
  const starts = fs.readFileSync(path.join(first.dataDir, 'logs', 'app.log'), 'utf8').match(/\[engine\] starting/g);
  expect(starts).toHaveLength(1);
});

test('a missing engine is reported with the reason', async () => {
  const missing = path.join(os.tmpdir(), 'ael-no-such-engine', 'python');
  const { app, page } = await launch({ AEL_ENGINE_COMMAND: JSON.stringify([missing]) });
  await expect(engineState(page)).toHaveAttribute('data-state', 'restarting', { timeout: 30_000 });
  await expect(page.getByTestId('engine-error')).toContainText('Could not start the engine');
  await expect(page.getByTestId('engine-error')).toContainText('ENOENT');
  await screenshots(app, page, 'engine-restarting');
});
