// Chrome and Edge as installed here (src/main/browsing/chrome.ts, docs/decisions/0024): where they are found, how
// they are started, the protocol over the pipe, and a run's window against a fake browser: the first window reused,
// every request held and decided, popups and tabs the person opens, the person's input ignored while the agent
// drives, the window closed by the person, and a download. The real browser runs in tests/e2e/browsing-chrome.spec.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChromeBrowsers, CdpConnection, findBrowsers, launchArgs, messageSplitter, prepareProfile, type BarDeps, type InstalledBrowser, type Launched } from '../../src/main/browsing/chrome';
import type { RunEvents, RunLike } from '../../src/main/browsing/manager';
import type { Rules } from '../../src/main/browsing/protocol';
import { TabError } from '../../src/main/browsing/tab';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-chrome-'));
  dirs.push(dir);
  return dir;
}

const RULES: Rules = { gate: 'gate-0123456789abcdef', cookie_hosts: [{ host: 'localhost', subdomains: false }], private_hosts: ['localhost:8000'], denied_hosts: ['linkedin.com'] };
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await tick();
}

describe('finding Chrome and Edge', () => {
  it('looks where each platform installs them', () => {
    const linux = findBrowsers('linux', {}, '/home/u', (p) => p === '/opt/google/chrome/chrome' || p === '/usr/bin/microsoft-edge');
    expect(linux).toEqual([
      { id: 'chrome', name: 'Google Chrome', path: '/opt/google/chrome/chrome' },
      { id: 'edge', name: 'Microsoft Edge', path: '/usr/bin/microsoft-edge' },
    ]);
    const mac = findBrowsers('darwin', {}, '/Users/u', (p) => p === '/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(mac.map((b) => b.path)).toEqual(['/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']);
    const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' };
    const win = findBrowsers('win32', env, 'C:\\Users\\u', (p) => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
    expect(win).toEqual([{ id: 'edge', name: 'Microsoft Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' }]);
    expect(findBrowsers('linux', {}, '/home/u', () => false)).toEqual([]);
  });

  it('starts them with AEL’s profile and the protocol on a pipe, a port only when the tests ask', () => {
    const args = launchArgs('/data/profiles/chrome');
    expect(args).toContain('--remote-debugging-pipe');
    expect(args).toContain('--user-data-dir=/data/profiles/chrome');
    expect(args).toContain('--no-first-run');
    expect(args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
    expect(launchArgs('/p', 9333)).toContain('--remote-debugging-port=9333');
  });

  it('keeps the profile free of a password manager and autofill, and blocks third-party cookies', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'Default'));
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify({ profile: { name: 'Person', password_manager_enabled: true }, homepage: 'x' }));
    await prepareProfile(dir);
    const prefs = JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8'));
    expect(prefs.profile).toMatchObject({ name: 'Person', password_manager_enabled: false, block_third_party_cookies: true, cookie_controls_mode: 1 });
    expect(prefs.credentials_enable_service).toBe(false);
    expect(prefs.autofill).toEqual({ profile_enabled: false, credit_card_enabled: false });
    expect(prefs.signin.allowed).toBe(false);
    expect(prefs.homepage).toBe('x');
  });
});

describe('the protocol over the pipe', () => {
  it('splits what the browser writes at each NUL, across chunks', () => {
    const got: string[] = [];
    const split = messageSplitter((m) => got.push(m));
    split(Buffer.from('{"a":1}\0{"b"'));
    split(Buffer.from(':2}\0'));
    split(Buffer.from('{"c":3}'));
    expect(got).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('answers commands by id and gives events to their session', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const conn = new CdpConnection((m) => sent.push(JSON.parse(m)));
    const page: string[] = [];
    const browser: string[] = [];
    conn.on('S1', (m) => page.push(m));
    conn.on('', (m) => browser.push(m));
    const ok = conn.send('Page.navigate', { url: 'http://x' }, 'S1');
    const bad = conn.send('Nope.nope');
    expect(sent[0]).toEqual({ id: 1, method: 'Page.navigate', params: { url: 'http://x' }, sessionId: 'S1' });
    conn.receive(JSON.stringify({ id: 1, result: { frameId: 'F' } }));
    conn.receive(JSON.stringify({ id: 2, error: { message: 'no such method' } }));
    conn.receive(JSON.stringify({ method: 'Page.loadEventFired', params: {}, sessionId: 'S1' }));
    conn.receive(JSON.stringify({ method: 'Target.targetCreated', params: {} }));
    await expect(ok).resolves.toEqual({ frameId: 'F' });
    await expect(bad).rejects.toThrow('Nope.nope: no such method');
    expect(page).toEqual(['Page.loadEventFired']);
    expect(browser).toEqual(['Target.targetCreated']);
    const late = conn.send('Page.reload', {}, 'S1');
    conn.close('Google Chrome quit (0)');
    await expect(late).rejects.toThrow('quit');
    await expect(conn.send('Page.reload')).rejects.toThrow('quit');
  });
});

// ------------------------------------------------------------ a fake browser

interface Target {
  targetId: string;
  sessionId: string;
  windowId: number;
  url: string;
  openerId?: string;
}

class FakeBrowser {
  readonly calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  readonly targets = new Map<string, Target>();
  readonly ignoring = new Map<string, boolean>();
  /** Whether each Input.dispatch* came while that page ignored input. */
  readonly dispatched: Array<{ method: string; ignoring: boolean }> = [];
  private next = 1;
  private nextWindow = 2;
  conn: CdpConnection;
  exit: () => void = () => undefined;
  readonly exited: Promise<void>;
  /** Whether a new target is attached before the answer to createTarget (as Chrome does) or after. */
  attachFirst = true;

  constructor() {
    this.conn = new CdpConnection((m) => this.handle(JSON.parse(m)));
    this.exited = new Promise((resolve) => (this.exit = resolve));
    this.targets.set('P0', { targetId: 'P0', sessionId: 'S0', windowId: 1, url: 'about:blank' });
  }

  launched(): Launched {
    return { conn: this.conn, exited: this.exited, kill: () => this.quit(), stderr: () => '' };
  }

  quit(): void {
    this.conn.close('Google Chrome quit (0)');
    this.exit();
  }

  emit(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.conn.receive(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
  }

  attach(t: Target, waiting: boolean, parent?: string, type = 'page'): void {
    this.emit('Target.attachedToTarget', { sessionId: t.sessionId, targetInfo: { targetId: t.targetId, type, url: t.url, title: '', ...(t.openerId ? { openerId: t.openerId } : {}) }, waitingForDebugger: waiting }, parent);
  }

  /** A page the browser opens (a popup, or a tab the person opens with Ctrl+T in window `windowId`). */
  open(windowId: number, openerId?: string): Target {
    const n = this.next++;
    const t: Target = { targetId: `P${n}`, sessionId: `S${n}`, windowId, url: 'about:blank', ...(openerId ? { openerId } : {}) };
    this.targets.set(t.targetId, t);
    this.attach(t, true);
    return t;
  }

  close(targetId: string): void {
    const t = this.targets.get(targetId);
    if (!t) return;
    this.targets.delete(targetId);
    this.emit('Target.detachedFromTarget', { sessionId: t.sessionId, targetId });
    this.emit('Target.targetDestroyed', { targetId });
  }

  private reply(id: number, result: unknown): void {
    queueMicrotask(() => this.conn.receive(JSON.stringify({ id, result })));
  }

  private handle(msg: { id: number; method: string; params: Record<string, unknown>; sessionId?: string }): void {
    const { id, method, params, sessionId } = msg;
    this.calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
    const target = [...this.targets.values()].find((t) => t.sessionId === sessionId);
    if (method.startsWith('Input.dispatch')) this.dispatched.push({ method, ignoring: this.ignoring.get(sessionId ?? '') ?? false });
    switch (method) {
      case 'Target.setAutoAttach':
        this.reply(id, {});
        if (!sessionId) queueMicrotask(() => this.attach(this.targets.get('P0')!, false)); // the window it starts with
        return;
      case 'Target.createTarget': {
        const n = this.next++;
        const t: Target = { targetId: `P${n}`, sessionId: `S${n}`, windowId: params.newWindow ? this.nextWindow++ : 1, url: 'about:blank' };
        this.targets.set(t.targetId, t);
        if (this.attachFirst) {
          this.attach(t, true);
          this.reply(id, { targetId: t.targetId });
        } else {
          this.reply(id, { targetId: t.targetId });
          setTimeout(() => this.attach(t, true), 5);
        }
        return;
      }
      case 'Target.closeTarget':
        this.reply(id, { success: true });
        queueMicrotask(() => this.close(String(params.targetId)));
        return;
      case 'Browser.getWindowForTarget': {
        const t = this.targets.get(String(params.targetId));
        this.reply(id, { windowId: t?.windowId ?? 0, bounds: { left: 10, top: 20, width: 1000, height: 800, windowState: 'normal' } });
        return;
      }
      case 'Page.getFrameTree':
        this.reply(id, { frameTree: { frame: { id: target?.targetId ?? 'F' } } });
        return;
      case 'Input.setIgnoreInputEvents':
        this.ignoring.set(sessionId ?? '', params.ignore === true);
        this.reply(id, {});
        return;
      default:
        this.reply(id, {});
    }
  }

  sent(method: string, sessionId?: string): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.method === method && (sessionId === undefined || c.sessionId === sessionId)).map((c) => c.params);
  }
}

function barDeps(): BarDeps & { windows: Array<{ bounds: unknown; destroyed: boolean }> } {
  const windows: Array<{ bounds: unknown; destroyed: boolean }> = [];
  let nextId = 100;
  return {
    windows,
    createWindow: () => {
      const w = { bounds: null as unknown, destroyed: false };
      windows.push(w);
      return {
        contentView: { addChildView: () => undefined },
        on: () => undefined,
        getContentBounds: () => ({ x: 0, y: 0, width: 820, height: 56 }),
        setBounds: (b: unknown) => (w.bounds = b),
        isDestroyed: () => w.destroyed,
        destroy: () => (w.destroyed = true),
        showInactive: () => undefined,
        setTitle: () => undefined,
      } as never;
    },
    createView: () => {
      const id = nextId++;
      return { webContents: { id, isDestroyed: () => false, loadURL: () => Promise.resolve() }, setBounds: () => undefined } as never;
    },
    barUrl: 'app://ael/browser-bar.html',
    preload: '/p.js',
    icon: null,
    platform: 'linux',
    barCreated: () => undefined,
  };
}

const CHROME: InstalledBrowser = { id: 'chrome', name: 'Google Chrome', path: '/opt/google/chrome/chrome' };

function setup(options: { gate?: (url: string) => string | null; resolve?: Record<string, string[]> } = {}) {
  const fake = new FakeBrowser();
  const dir = tmp();
  const bar = barDeps();
  const gateCalls: string[] = [];
  const chrome = new ChromeBrowsers({
    find: () => [CHROME],
    profileDir: (id) => path.join(dir, 'profiles', id),
    downloadsDir: path.join(dir, 'downloads'),
    bar,
    log: { info: () => undefined, warn: () => undefined },
    launch: () => fake.launched(),
    resolveHost: async (host) => options.resolve?.[host] ?? ['93.184.216.34'],
  });
  const events = { changed: vi.fn(), closed: vi.fn() } satisfies RunEvents;
  const gate = async (_rules: Rules, url: string): Promise<string | null> => {
    gateCalls.push(url);
    return options.gate ? options.gate(url) : null;
  };
  const open = (runId: string): Promise<RunLike> => chrome.open('chrome', runId, `task ${runId}`, RULES, events, gate);
  return { fake, chrome, bar, events, gateCalls, open, dir };
}

describe('a run’s window in Chrome or Edge', () => {
  it('reuses the window the browser starts with, holds its requests and ignores the person’s input', async () => {
    const { fake, open, bar } = setup();
    const run = await open('r1');
    expect(fake.sent('Target.createTarget')).toEqual([]); // the first window is the first run's
    expect(run.tabInfos()).toEqual([{ tab: 't1', url: 'about:blank', title: '', active: true }]);
    expect(fake.sent('Fetch.enable', 'S0')).toEqual([{ patterns: [{ urlPattern: '*', requestStage: 'Request' }] }]);
    expect(fake.sent('Network.setBypassServiceWorker', 'S0')).toEqual([{ bypass: true }]);
    await settle();
    expect(fake.ignoring.get('S0')).toBe(true);
    expect(fake.sent('Browser.setDownloadBehavior')[0]).toEqual({ behavior: 'deny', eventsEnabled: true });
    // the browser's window moves down to make room for AEL's bar on top of it
    expect(fake.sent('Browser.setWindowBounds')[0]).toEqual({ windowId: 1, bounds: { left: 10, top: 76, width: 1000, height: 744 } });
    expect(bar.windows[0]!.bounds).toEqual({ x: 10, y: 20, width: 1000, height: 56 });
    expect(run.state('ael').browser).toBe('chrome');
  });

  it.each([true, false])('opens a new window for the next run (attached before the answer: %s)', async (attachFirst) => {
    const { fake, open } = setup();
    await open('r1');
    fake.attachFirst = attachFirst;
    const second = await open('r2');
    expect(fake.sent('Target.createTarget')).toEqual([{ url: 'about:blank', newWindow: true }]);
    expect(second.tabInfos()).toHaveLength(1);
    expect(fake.sent('Runtime.runIfWaitingForDebugger', 'S1')).toHaveLength(1); // held until it is the run's
  });

  it('asks the engine before a navigation while the agent drives, and refuses what the rules refuse', async () => {
    const { fake, open, gateCalls } = setup({ gate: (url) => (url.includes('evil') ? 'evil.example is not one of the sites this task may use (web.act)' : null), resolve: { 'router.lan': ['192.168.1.1'] } });
    const run = await open('r1');
    const paused = (requestId: string, url: string, resourceType: string, frameId = 'P0', sessionId = 'S0'): void =>
      fake.emit('Fetch.requestPaused', { requestId, request: { url, method: 'GET' }, resourceType, frameId }, sessionId);
    paused('a', 'http://localhost:8000/account', 'Document');
    paused('b', 'https://evil.example/drop', 'Document');
    paused('c', 'http://router.lan/admin', 'Image');
    paused('d', 'https://cdn.example.net/app.js', 'Script');
    paused('e', 'https://www.linkedin.com/feed', 'Document');
    await settle();
    expect(gateCalls).toEqual(['http://localhost:8000/account', 'https://evil.example/drop']);
    expect(fake.sent('Fetch.continueRequest', 'S0').map((p) => p.requestId).sort()).toEqual(['a', 'd']);
    expect(fake.sent('Fetch.failRequest', 'S0').map((p) => p.requestId).sort()).toEqual(['b', 'c', 'e']);
    expect(run.blocked).toMatch(/LinkedIn|evil.example/); // why the last refused navigation was refused
    // a frame of the page (another site's, in a process of its own) is the page's run's
    fake.attach({ targetId: 'F1', sessionId: 'SF1', windowId: 1, url: 'about:blank' }, true, 'S0', 'iframe');
    await settle();
    expect(fake.sent('Fetch.enable', 'SF1')).toHaveLength(1);
    paused('f', 'https://widgets.example.org/frame', 'Document', 'F1', 'SF1');
    await settle();
    expect(gateCalls).toHaveLength(2); // a frame's page is not a navigation of the tab
    expect(fake.sent('Fetch.continueRequest', 'SF1').map((p) => p.requestId)).toEqual(['f']);
    // the person has the window: they browse where they need to (a sign-in through another site)
    run.setMode('person');
    paused('g', 'https://login.example.com/', 'Document');
    await settle();
    expect(gateCalls).toHaveLength(2);
    expect(fake.sent('Fetch.continueRequest', 'S0').map((p) => p.requestId)).toContain('g');
  });

  it('gives a popup to its opener’s run, and refuses pages of no run', async () => {
    const { fake, open } = setup();
    const run = await open('r1');
    fake.open(1, 'P0'); // the site's sign-in opens a popup
    await settle();
    expect(run.tabInfos().map((t) => t.tab)).toEqual(['t1', 't2']);
    const stray = fake.open(9); // a window the person opened that is no task's
    await settle();
    expect(run.tabInfos()).toHaveLength(2);
    fake.emit('Fetch.requestPaused', { requestId: 'x', request: { url: 'https://example.com/', method: 'GET' }, resourceType: 'Document', frameId: stray.targetId }, stray.sessionId);
    await settle();
    expect(fake.sent('Fetch.failRequest', stray.sessionId).map((p) => p.requestId)).toEqual(['x']);
    // a service worker is no run's either
    fake.attach({ targetId: 'W1', sessionId: 'SW1', windowId: 0, url: 'https://example.com/sw.js' }, true, undefined, 'service_worker');
    await settle();
    fake.emit('Fetch.requestPaused', { requestId: 'y', request: { url: 'https://example.com/data', method: 'GET' }, resourceType: 'Fetch', frameId: '' }, 'SW1');
    await settle();
    expect(fake.sent('Fetch.failRequest', 'SW1').map((p) => p.requestId)).toEqual(['y']);
  });

  it('lets the agent’s own input through while the person’s is ignored, and gives the person the page', async () => {
    const { fake, open } = setup();
    const run = await open('r1');
    await settle();
    const tab = run.tab(null);
    await tab.press(null, ['Tab']);
    expect(fake.dispatched.length).toBeGreaterThan(0);
    expect(fake.dispatched.every((d) => !d.ignoring)).toBe(true);
    expect(fake.ignoring.get('S0')).toBe(true); // ignored again right after
    run.setMode('person', 'Sign in, then press Hand back.');
    await settle();
    expect(fake.ignoring.get('S0')).toBe(false);
    expect(fake.sent('Target.activateTarget').at(-1)).toEqual({ targetId: 'P0' });
  });

  it('tells the manager when the person closes the window, and closes its own', async () => {
    const { fake, open, events, bar } = setup();
    const run = await open('r1');
    fake.close('P0');
    await settle();
    expect(run.closed).toBe(true);
    expect(events.closed).toHaveBeenCalledWith(run);
    expect(bar.windows[0]!.destroyed).toBe(true);
    const next = await open('r2');
    next.close();
    await settle();
    expect(fake.sent('Target.closeTarget').map((p) => p.targetId)).toEqual(['P1']); // the second run's new window
    expect(events.closed).toHaveBeenCalledTimes(1); // AEL's own close is not the person's
  });

  it('takes only the download browser.download waits for, into the run’s folder', async () => {
    const { fake, open, dir } = setup();
    const run = await open('r1');
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const got = run.expectDownload(out, 5000, async () => {
      const [allow] = fake.sent('Browser.setDownloadBehavior').slice(-1);
      expect(allow).toMatchObject({ behavior: 'allowAndName', eventsEnabled: true });
      fs.writeFileSync(path.join(String(allow!.downloadPath), 'g1'), 'a,b\n1,2\n');
      fake.emit('Browser.downloadWillBegin', { frameId: 'P0', guid: 'g1', url: 'http://localhost:8000/report.csv', suggestedFilename: 'report.csv' });
      fake.emit('Browser.downloadProgress', { guid: 'g1', state: 'completed', receivedBytes: 8, totalBytes: 8 });
    });
    await expect(got).resolves.toMatchObject({ file: 'report.csv', name: 'report.csv', url: 'http://localhost:8000/report.csv', size: 8 });
    expect(fs.readFileSync(path.join(out, 'report.csv'), 'utf8')).toBe('a,b\n1,2\n');
    expect(fake.sent('Browser.setDownloadBehavior').at(-1)).toEqual({ behavior: 'deny', eventsEnabled: true });
    // any other download is cancelled
    fake.emit('Browser.downloadWillBegin', { frameId: 'P0', guid: 'g2', url: 'http://localhost:8000/x.exe', suggestedFilename: 'x.exe' });
    await settle();
    expect(fake.sent('Browser.cancelDownload')).toContainEqual({ guid: 'g2' });
  });

  it('says so when the browser is not installed, quits, or its profile is in use', async () => {
    const dir = tmp();
    const none = new ChromeBrowsers({ find: () => [], profileDir: (id) => path.join(dir, id), downloadsDir: dir, bar: barDeps(), log: { info: () => undefined, warn: () => undefined } });
    const events = { changed: vi.fn(), closed: vi.fn() };
    await expect(none.open('edge', 'r1', 'x', RULES, events, async () => null)).rejects.toMatchObject({ code: 'unsupported' });
    const { fake, open, chrome, events: ev } = setup();
    const run = await open('r1');
    expect(chrome.inUse('chrome')).toBe(true);
    await expect(chrome.clearProfile('chrome')).rejects.toBeInstanceOf(TabError);
    fake.quit();
    await settle();
    expect(run.closed).toBe(true);
    expect(ev.closed).toHaveBeenCalledWith(run);
    expect(chrome.inUse('chrome')).toBe(false);
    expect(chrome.hasProfile('chrome')).toBe(true);
    await chrome.clearProfile('chrome');
    expect(chrome.hasProfile('chrome')).toBe(false);
  });
});
