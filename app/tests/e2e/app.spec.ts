// End-to-end tests of the built app (run `pnpm build` first) with the real engine.
//
// The engine comes from AEL_ENGINE_COMMAND if set (CI), else from the checkout's .venv.
// Each test gets its own data folder, so its own single-instance lock and engine profile.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import {
  allowCspViolations,
  alive,
  appDir,
  engineState,
  engineStatus as status,
  launch,
  nav,
  screenshots,
  sleep,
  test,
} from './helpers';

const electronBinary = require('electron') as unknown as string;

const APP_URL = /^app:\/\/ael\/index\.html(#.*)?$/;

test('starts the engine and shows it running', async () => {
  const { page, dataDir } = await launch();
  await expect(page).toHaveTitle('AEL');
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByTestId('engine-version')).toContainText('Engine 0.10.0, ael-ir/2');
  expect(page.url()).toMatch(APP_URL);
  expect(fs.existsSync(path.join(dataDir, 'profiles', 'default', 'ael.toml'))).toBe(true);
  const appLog = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  expect(appLog).toMatch(/\[engine\] ready: pid \d+, version 0\.10\.0/);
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
      auth: Object.keys(window.ael.auth).sort(),
      workspace: Object.keys(window.ael.workspace).sort(),
      agent: Object.keys(window.ael.workspace.agent).sort(),
      cloud: Object.keys(window.ael.cloud).sort(),
      memory: Object.keys(window.ael.memory).sort(),
      search: Object.keys(window.ael.search).sort(),
      computer: Object.keys(window.ael.computer).sort(),
      browsing: Object.keys(window.ael.browsing).sort(),
      bar: Object.keys(window.ael.bar).sort(),
      tasks: Object.keys(window.ael.tasks).sort(),
      accounts: Object.keys(window.ael.accounts).sort(),
      connectors: Object.keys(window.ael.connectors).sort(),
      packs: Object.keys(window.ael.packs).sort(),
      linkedin: Object.keys(window.ael.linkedin).sort(),
      modules: Object.keys(window.ael.modules).sort(),
      updates: Object.keys(window.ael.updates).sort(),
      backups: Object.keys(window.ael.backups).sort(),
      docs: Object.keys(window.ael.docs).sort(),
    };
  });
  expect(globals).toEqual({
    require: 'undefined',
    process: 'undefined',
    module: 'undefined',
    Buffer: 'undefined',
    ipcRenderer: 'undefined',
    ael: ['accounts', 'app', 'approvals', 'auth', 'automations', 'backups', 'bar', 'browsing', 'capabilities', 'cloud', 'computer', 'connectors', 'docs', 'editor', 'engine', 'integrations', 'linkedin', 'memory', 'models', 'modules', 'packs', 'policy', 'runs', 'search', 'setup', 'tables', 'tasks', 'tools', 'updates', 'workspace'],
    app: ['copy', 'info', 'onNavigate', 'openDataFolder', 'openLogs', 'openNotices', 'setTheme'],
    engine: ['onStatus', 'restart', 'status'],
    // Sign-in hands the renderer no tokens and no way to set a session: only views and actions.
    auth: ['cancel', 'check', 'deleteAccount', 'onChange', 'openSite', 'sendLink', 'signOut', 'verifyCode', 'view'],
    // The renderer opens only folders the person picks in the system dialog, or ones from the recent list.
    workspace: [
      'agent',
      'cancelRuntime',
      'close',
      'closePreview',
      'forgetRecent',
      'getGit',
      'info',
      'installRuntime',
      'navigatePreview',
      'onChange',
      'onRuntimes',
      'openFolder',
      'openPreview',
      'openRecent',
      'place',
      'previewAction',
      'removeRuntime',
      'restart',
      'runtimes',
      'select',
      'servers',
      'showServerOutput',
      'stopServer',
    ],
    // Tasks: a file reaches a task only if the person picked it in the system dialog or dropped it on the
    // window; offerDropped takes File objects, not paths, so the page cannot name one. openLocal opens only
    // pages of this computer (a dev server a task started) in the browser.
    tasks: [
      'answer',
      'ask',
      'clarify',
      'clear',
      'continue',
      'create',
      'credential',
      'edit',
      'info',
      'message',
      'offerDropped',
      'onChange',
      'openLocal',
      'pause',
      'pickFiles',
      'pickFolder',
      'processOutput',
      'processes',
      'redraft',
      'remove',
      'request',
      'setCloud',
      'start',
      'stop',
      'stopDraft',
      'stopProcess',
    ],
    // The coding agent: requests and its two policy changes, each of which needs a click.
    agent: ['allowCommand', 'allowFolder', 'clear', 'info', 'onChange', 'send', 'stop'],
    cloud: ['info', 'onChange', 'removeKey', 'setKey', 'useRole'],
    // Web search: keys go in, never out; choosing a provider is a policy change that needs a click.
    search: ['info', 'onChange', 'removeKey', 'setKey', 'use'],
    // Memory: views, edits and deletes. Watching a folder is a policy change: only through the
    // system folder dialog, and stopping needs a click. Export writes only where the person picks.
    memory: ['addWatch', 'drop', 'edit', 'export', 'items', 'remove', 'removeWatch', 'search', 'view'],
    // Computer use: views, Stop (it only takes permission away) and the screenshot crop for an approval.
    // Sessions begin only from an approval decided in the app; there is no call that starts one.
    computer: ['addModel', 'info', 'onChange', 'openPermission', 'setRetention', 'setStopKey', 'shot', 'stop'],
    // Task browser windows: which browser, and clearing sign-ins, which only takes them away; no URL or path from here.
    browsing: ['clearAll', 'clearProfile', 'clearSite', 'info', 'onChange', 'setChoice', 'show'],
    // The bar of a task's browser window: each call names its window by the sender, so from this
    // window every one of them is refused.
    bar: ['action', 'handBack', 'onChange', 'state', 'stop', 'takeOver'],
    // Accounts: passwords and sign-ins go in, never out. Saving, removing, the mail settings and
    // taking an address off the do-not-mail list each change the policy and need a click.
    accounts: ['cancelSignIn', 'chooseFolder', 'info', 'onChange', 'remove', 'save', 'setMail', 'signIn', 'signOut', 'unsuppress'],
    // Connectors: keys, client secrets and sign-ins go in, never out. Saving, removing, Test and Sign in need a
    // click; a page opens only from the engine's own list of the service's https pages, named by service and kind.
    connectors: ['cancelSignIn', 'info', 'onChange', 'open', 'remove', 'save', 'signIn', 'test'],
    // Packs are named by inspections the main process made: the renderer never passes a path to read.
    packs: ['choose', 'import', 'info', 'inspectBuiltIn', 'inspectInstalled', 'install', 'onChange', 'remove', 'run', 'test', 'trustKey', 'untrustKey'],
    // The LinkedIn token never reaches the renderer.
    linkedin: ['cancelSignIn', 'info', 'onChange', 'setClientId', 'signIn', 'signOut'],
    // Modules: no paths or URLs from the renderer; a licence is named by module and model or component.
    modules: ['cancel', 'info', 'install', 'onChange', 'openLicence', 'remove', 'stop'],
    // Updates: no URL from the renderer; the release page is built from the version GitHub reported.
    updates: ['check', 'download', 'info', 'install', 'onChange', 'openRelease', 'setAutomatic'],
    // Backups: archives are named by the main process or picked in the system dialog, never by a path
    // from the renderer; Restore needs a click and replaces the profile only after the engine stops.
    backups: ['choose', 'export', 'info', 'inspect', 'now', 'onChange', 'openFolder', 'restore'],
    // Documents: no paths from the renderer (import and export go through the system dialogs); deleting a
    // document and undoing a task's edits need a click.
    docs: ['create', 'export', 'history', 'import', 'list', 'onLive', 'remove', 'rename', 'undo', 'unwatch', 'update', 'watch'],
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
  const launched = await launch();
  allowCspViolations(launched);
  const { page } = launched;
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
  await sleep(500);
  expect(page.url()).toMatch(APP_URL);
  await page.evaluate(() => {
    location.href = 'file:///';
  });
  await sleep(500);
  expect(page.url()).toMatch(APP_URL);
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
  await nav(page).getByRole('link', { name: 'Settings' }).click();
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
  // It never ran, so the banner does not say it stopped.
  await expect(page.getByTestId('engine-banner')).toContainText('The engine did not start. AEL is trying again.');
  await expect(page.getByTestId('engine-error')).toContainText('Could not start the engine');
  await expect(page.getByTestId('engine-error')).toContainText('ENOENT');
  // Views that need the engine say so instead of spinning.
  await expect(page.getByText('The engine is not running').first()).toBeVisible();
  const setup = page.getByRole('region', { name: 'Setup' });
  await expect(setup.getByRole('listitem').filter({ hasText: 'Models' })).toContainText('Waiting for the engine');
  await expect(setup.getByRole('listitem').filter({ hasText: 'Policy' })).toContainText('Waiting for the engine');
  await screenshots(app, page, 'engine-restarting');
});
