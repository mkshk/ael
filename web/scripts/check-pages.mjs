// Loads the built site in Electron's Chromium, checks the sign-in hand-off page, and takes
// light and dark screenshots of every page. Electron comes from the app's dependencies.
//
//   pnpm --filter @ael/web build
//   pnpm --filter @ael/web check:pages [--shots <folder>]
//
// It starts `next start` on a free port itself. On Linux CI, run it under xvfb-run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { app, BrowserWindow, nativeTheme } from 'electron';

const webDir = path.resolve(import.meta.dirname, '..');
const shotsArg = process.argv.indexOf('--shots');
const shots = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1]) : null;
const CODE = '5f0c2e8b-1c34-4d2a-9b7e-0123456789ab';

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`[pages] ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function startSite() {
  const port = await freePort();
  const next = path.join(webDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [next, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: webDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('next start did not get ready in 30 s')), 30_000);
    child.stdout.on('data', (chunk) => {
      if (/ready|started server|Local:/i.test(String(chunk))) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`next start exited with ${code}`)));
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function open(url, theme, onNavigate = () => {}) {
  nativeTheme.themeSource = theme;
  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  // Record navigations away from the site (the ael:// link, the loopback page) and stop them.
  win.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(new URL(url).origin)) {
      event.preventDefault();
      onNavigate(target);
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL(url);
  await new Promise((resolve) => setTimeout(resolve, 400));
  return win;
}

async function shoot(win, name) {
  if (!shots) return;
  const height = await win.webContents.executeJavaScript('document.documentElement.scrollHeight');
  win.setContentSize(1100, Math.min(Math.max(height, 600), 2400));
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Under xvfb the compositor sometimes fails a capture (UnknownVizError); try again.
  let image;
  for (let attempt = 1; ; attempt += 1) {
    try {
      image = await win.webContents.capturePage();
      break;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  fs.mkdirSync(shots, { recursive: true });
  fs.writeFileSync(path.join(shots, `${name}.png`), image.toPNG());
}

async function main() {
  const site = await startSite();
  try {
    for (const theme of ['light', 'dark']) {
      for (const [name, route] of [
        ['web-home', '/'],
        ['web-download', '/download'],
        ['web-docs', '/docs'],
        ['web-privacy', '/privacy'],
      ]) {
        const win = await open(`${site.base}${route}`, theme);
        const title = await win.webContents.executeJavaScript('document.title');
        check(`${route} renders (${theme})`, title.includes('AEL'), title);
        if (theme === 'dark') {
          const mode = await win.webContents.executeJavaScript('document.documentElement.dataset.theme');
          check(`${route} follows the dark system setting`, mode === 'dark', mode);
        }
        await shoot(win, `${name}-${theme}`);
        win.destroy();
      }

      const opened = [];
      const win = await open(`${site.base}/auth/callback?lb=50000&code=${CODE}`, theme, (target) => opened.push(target));
      const state = await win.webContents.executeJavaScript(`({
        phase: document.querySelector('[data-testid=handoff]')?.dataset.phase,
        search: location.search,
        open: document.querySelector('[data-testid=handoff-open]')?.getAttribute('href'),
        loopback: document.querySelector('[data-testid=handoff-loopback]')?.getAttribute('href'),
        referrer: document.querySelector('meta[name=referrer]')?.content,
        robots: document.querySelector('meta[name=robots]')?.content,
      })`);
      check(`the hand-off page opens the app by its link (${theme})`, opened[0] === `ael://auth/callback?code=${CODE}`, opened[0]);
      check('the hand-off page takes the code out of the address bar', state.search === '', state.search);
      check('the hand-off page offers the link and the loopback address',
        state.phase === 'ready' && state.open === `ael://auth/callback?code=${CODE}` && state.loopback === `http://127.0.0.1:50000/auth/callback?code=${CODE}`,
        JSON.stringify(state));
      check('the hand-off page sends no referrer and is not indexed', state.referrer === 'no-referrer' && /noindex/.test(state.robots ?? ''), `${state.referrer} ${state.robots}`);
      await shoot(win, `web-auth-callback-${theme}`);
      win.destroy();

      const bad = await open(`${site.base}/auth/callback?lb=50000&error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`, theme, () => {});
      const error = await bad.webContents.executeJavaScript(`document.querySelector('[data-testid=handoff-error]')?.textContent ?? ''`);
      check(`an expired link is explained (${theme})`, error.includes('expired'), error);
      if (theme === 'light') await shoot(bad, 'web-auth-callback-expired-light');
      bad.destroy();
    }

    const response = await fetch(`${site.base}/auth/callback`);
    check('the hand-off page is never cached', response.headers.get('cache-control') === 'no-store', response.headers.get('cache-control') ?? '');
    const csp = response.headers.get('content-security-policy') ?? '';
    check('pages carry the Content-Security-Policy', csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"), csp);
  } finally {
    site.stop();
  }
  if (failures) {
    console.error(`[pages] ${failures} check(s) failed`);
    app.exit(1);
  } else {
    console.log('[pages] all page checks passed');
    app.exit(0);
  }
}

// Software rendering: steadier screenshots on CI's virtual display.
app.disableHardwareAcceleration();

// Each check closes its window; closing the last one must not quit before the next opens.
app.on('window-all-closed', () => {});

app.whenReady().then(main).catch((error) => {
  console.error(error?.stack ?? String(error));
  app.exit(1);
});
