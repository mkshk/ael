// Chrome and Edge as installed here, for the sites that refuse to sign in inside an app (decision 0024). AEL starts
// the browser itself, with a profile of its own in AEL's data folder (never the person's everyday profile), and speaks
// the DevTools protocol over a pipe (--remote-debugging-pipe): no port is opened.
//
// - One window per run. AEL's bar is a small window of the app's beside it: the task's label, who has the window,
//   Take over, Hand back and Stop. While the agent drives, the person's input to the page is ignored
//   (Input.setIgnoreInputEvents); the agent's own input goes over the protocol.
// - Every request of a run's page, its frames and its workers is held (Fetch) and decided as in AEL's browser
//   (./rules.ts): while the agent drives, a navigation is asked of the engine; private addresses only where a site
//   names it; LinkedIn never. Pages outside a run's window and service workers get nothing.
// - The profile blocks third-party cookies and has no password manager or autofill: a sign-in kept there goes only to
//   its own site, and nothing fills a password or a card number for the agent.
// - Downloads are refused, except the one browser.download waits for.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { BaseWindow, WebContents, WebContentsView } from 'electron';
import type { RotatingLog } from '../log';
import { CdpError, type Cdp, type CdpListener } from './cdp';
import type { ChromeLike, RunEvents, RunLike } from './manager';
import type { Rules } from './protocol';
import { decide } from './rules';
import { Tab, TabError } from './tab';
import { BAR_HEIGHT, MAX_TABS, safeName, type BarState, type WindowDeps } from './window';

export type ExternalId = 'chrome' | 'edge';

export interface InstalledBrowser {
  id: ExternalId;
  name: string;
  path: string;
}

export const BROWSER_NAMES: Record<ExternalId, string> = { chrome: 'Google Chrome', edge: 'Microsoft Edge' };

const COMMAND_MS = 60_000;
const START_MS = 30_000;
const IDLE_MS = 30_000;

function envOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? env[key] : undefined;
}

/** Where Chrome and Edge install themselves, per platform, most usual first. */
export function browserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): Record<ExternalId, string[]> {
  if (platform === 'win32') {
    const bases = ['LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'].map((n) => envOf(env, n)).filter((b): b is string => !!b);
    const unique = [...new Set(bases)];
    return {
      chrome: unique.map((b) => path.win32.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      edge: unique.map((b) => path.win32.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    };
  }
  if (platform === 'darwin') {
    const app = (name: string, exe: string): string[] => [`/Applications/${name}.app/Contents/MacOS/${exe}`, path.posix.join(home, 'Applications', `${name}.app`, 'Contents', 'MacOS', exe)];
    return { chrome: app('Google Chrome', 'Google Chrome'), edge: app('Microsoft Edge', 'Microsoft Edge') };
  }
  return {
    chrome: ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'],
    edge: ['/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'],
  };
}

export function findBrowsers(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string, exists: (p: string) => boolean = (p) => fs.existsSync(p)): InstalledBrowser[] {
  const candidates = browserCandidates(platform, env, home);
  const out: InstalledBrowser[] = [];
  for (const id of ['chrome', 'edge'] as const) {
    const found = candidates[id].find((p) => exists(p));
    if (found) out.push({ id, name: BROWSER_NAMES[id], path: found });
  }
  return out;
}

/** The browser's command line: AEL's profile, the protocol on a pipe, nothing of first runs or sync. `debugPort` is
 *  for the end-to-end tests of an unpackaged build only. */
export function launchArgs(profileDir: string, debugPort: number | null = null): string[] {
  return [
    '--remote-debugging-pipe',
    ...(debugPort !== null ? [`--remote-debugging-port=${debugPort}`] : []),
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    'about:blank',
  ];
}

type Json = Record<string, unknown>;

function setIn(obj: Json, keys: string[], value: unknown): void {
  let at = obj;
  for (const k of keys.slice(0, -1)) {
    const next = at[k];
    if (typeof next !== 'object' || next === null || Array.isArray(next)) at[k] = {};
    at = at[k] as Json;
  }
  at[keys[keys.length - 1]!] = value;
}

/** The profile's settings that AEL keeps, written before each start: no password manager, no autofill, no browser
 *  sign-in or sync, and third-party cookies blocked. The person's other settings stay. */
export async function prepareProfile(profileDir: string): Promise<void> {
  const file = path.join(profileDir, 'Default', 'Preferences');
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let prefs: Json = {};
  try {
    const parsed: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) prefs = parsed as Json;
  } catch {
    // a new profile
  }
  setIn(prefs, ['credentials_enable_service'], false);
  setIn(prefs, ['credentials_enable_autosignin'], false);
  setIn(prefs, ['profile', 'password_manager_enabled'], false);
  setIn(prefs, ['autofill', 'profile_enabled'], false);
  setIn(prefs, ['autofill', 'credit_card_enabled'], false);
  setIn(prefs, ['profile', 'cookie_controls_mode'], 1);
  setIn(prefs, ['profile', 'block_third_party_cookies'], true);
  setIn(prefs, ['signin', 'allowed'], false);
  setIn(prefs, ['browser', 'has_seen_welcome_page'], true);
  await fs.promises.writeFile(file, JSON.stringify(prefs), { mode: 0o600 });
}

// ------------------------------------------------------------ the protocol over the pipe

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  timer: NodeJS.Timeout;
}

/** One protocol connection to the browser: commands with ids, and events by session ('' for the browser's own). */
export class CdpConnection {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<CdpListener>>();
  private gone: string | null = null;

  constructor(
    private readonly write: (message: string) => void,
    private readonly timeoutMs = COMMAND_MS,
  ) {}

  receive(raw: string): void {
    let msg: { id?: unknown; result?: unknown; error?: { message?: string }; method?: unknown; params?: Json; sessionId?: string };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(p.method, msg.error.message ?? 'failed'));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg.method === 'string') {
      for (const l of [...(this.listeners.get(msg.sessionId ?? '') ?? [])]) l(msg.method, msg.params ?? {});
    }
  }

  close(reason: string): void {
    if (this.gone) return;
    this.gone = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CdpError(p.method, reason));
    }
    this.pending.clear();
  }

  get closed(): boolean {
    return this.gone !== null;
  }

  send<T = Json>(method: string, params: Json = {}, sessionId?: string): Promise<T> {
    if (this.gone) return Promise.reject(new CdpError(method, this.gone));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(method, 'the browser did not answer'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method, timer });
      try {
        this.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError(method, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  on(sessionId: string, listener: CdpListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) this.listeners.set(sessionId, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(sessionId);
    };
  }

  forget(sessionId: string): void {
    this.listeners.delete(sessionId);
  }
}

/** Splits what the browser writes into messages: each ends with a NUL byte. */
export function messageSplitter(onMessage: (message: string) => void): (chunk: Buffer) => void {
  let parts: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, start)) {
      parts.push(chunk.subarray(start, i));
      onMessage(Buffer.concat(parts).toString('utf8'));
      parts = [];
      start = i + 1;
    }
    if (start < chunk.length) parts.push(chunk.subarray(start));
  };
}

export interface Launched {
  conn: CdpConnection;
  exited: Promise<void>;
  kill: () => void;
  /** The last of what the browser wrote to stderr, for a start that failed. */
  stderr: () => string;
}

export type Launcher = (browser: InstalledBrowser, args: string[]) => Launched;

export const spawnBrowser: Launcher = (browser, args) => {
  const child = spawn(browser.path, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: false });
  const toBrowser = child.stdio[3] as Writable;
  const fromBrowser = child.stdio[4] as Readable;
  const conn = new CdpConnection((m) => toBrowser.write(`${m}\0`));
  fromBrowser.on('data', messageSplitter((m) => conn.receive(m)));
  toBrowser.on('error', () => undefined);
  fromBrowser.on('error', () => undefined);
  let tail = '';
  child.stderr?.on('data', (d: Buffer) => {
    tail = (tail + d.toString('utf8')).slice(-2000);
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      conn.close(`${browser.name} quit (${signal ?? code ?? 'gone'})`);
      resolve();
    });
    child.once('error', (error) => {
      conn.close(`${browser.name} did not start: ${error.message}`);
      resolve();
    });
  });
  return {
    conn,
    exited,
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
    stderr: () => tail,
  };
};

// ------------------------------------------------------------ the browser AEL started

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
}

interface Owner {
  run: ChromeRun | null;
  /** A frame's or worker's page session: its run is the page's. */
  parent: string | null;
  /** The page's main frame (a page target's id), for which requests are navigations. */
  mainFrame: string | null;
}

interface PendingDownload {
  run: ChromeRun;
  tmp: string;
  dir: string;
  guid: string | null;
  url: string;
  name: string;
  resolve: (file: { file: string; name: string; mime: string | null; url: string; size: number }) => void;
  reject: (error: Error) => void;
}

export type BarDeps = Pick<WindowDeps, 'createWindow' | 'createView' | 'barUrl' | 'preload' | 'icon' | 'platform' | 'barCreated'>;

export type Gate = (rules: Rules, url: string, method: string) => Promise<string | null>;

interface RunningDeps {
  bar: BarDeps;
  gate: Gate;
  resolveHost: (host: string) => Promise<string[]>;
  downloadsDir: string;
  log: Pick<RotatingLog, 'info' | 'warn'>;
  idle: () => void;
}

class RunningBrowser {
  readonly runs = new Set<ChromeRun>();
  private readonly owners = new Map<string, Owner>(); // session id -> whose it is
  private readonly pages = new Map<string, { run: ChromeRun; sessionId: string }>(); // page target id -> run
  private spare: { targetId: string; sessionId: string; info: TargetInfo } | null = null;
  private creating: { run: ChromeRun; done: Promise<string | null> } | null = null;
  /** Pages AEL asked for whose tab is not yet the run's. */
  private readonly expected = new Map<string, ChromeRun>();
  private firstPage: () => void = () => undefined;
  private readonly waiters = new Map<string, (tab: Tab) => void>();
  private createChain: Promise<unknown> = Promise.resolve();
  private download: PendingDownload | null = null;
  private idleTimer: NodeJS.Timeout | undefined;
  private ended = false;

  constructor(
    readonly browser: InstalledBrowser,
    private readonly launched: Launched,
    private readonly deps: RunningDeps,
  ) {}

  get conn(): CdpConnection {
    return this.launched.conn;
  }

  async start(): Promise<void> {
    this.conn.on('', (method, params) => this.browserEvent(method, params));
    await this.conn.send('Target.setDiscoverTargets', { discover: true });
    await this.conn.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    const first = new Promise<void>((resolve) => (this.firstPage = resolve));
    await this.conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    // the window the browser starts with becomes the first run's
    await Promise.race([first, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }

  /** The browser quit: every run's window is gone. */
  gone(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.idleTimer);
    this.download?.reject(new TabError('failed', `${this.browser.name} quit`));
    for (const run of [...this.runs]) run.lost();
    this.runs.clear();
  }

  stop(): void {
    clearTimeout(this.idleTimer);
    void this.conn.send('Browser.close').catch(() => undefined);
    const kill = setTimeout(() => this.launched.kill(), 3000);
    void this.launched.exited.then(() => clearTimeout(kill));
  }

  async newRun(runId: string, label: string, rules: Rules, events: RunEvents): Promise<ChromeRun> {
    clearTimeout(this.idleTimer);
    const run = new ChromeRun(this, runId, label, rules, events, this.deps.bar);
    this.runs.add(run);
    try {
      const spare = this.spare;
      if (spare && this.owners.has(spare.sessionId)) {
        this.spare = null;
        this.bind(run, spare.info, spare.sessionId);
      } else {
        await this.createTab(run, true);
      }
      await run.place();
      return run;
    } catch (error) {
      run.close();
      throw error;
    }
  }

  /** A new tab of the run (a new window for its first): resolves once it is the run's. */
  createTab(run: ChromeRun, newWindow: boolean): Promise<Tab> {
    const work = async (): Promise<Tab> => {
      if (!newWindow) await run.activate();
      let resolveId: (id: string | null) => void = () => undefined;
      const done = new Promise<string | null>((resolve) => (resolveId = resolve));
      this.creating = { run, done };
      let targetId: string;
      try {
        ({ targetId } = await this.conn.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow }));
        if (!this.pages.has(targetId)) this.expected.set(targetId, run);
        resolveId(targetId);
      } catch (error) {
        resolveId(null);
        throw error;
      } finally {
        this.creating = null;
      }
      const bound = this.pages.get(targetId);
      if (bound) return run.tabOf(targetId);
      return new Promise<Tab>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiters.delete(targetId);
          this.expected.delete(targetId);
          reject(new TabError('timeout', `${this.browser.name} did not open the tab`));
        }, 15_000);
        this.waiters.set(targetId, (tab) => {
          clearTimeout(timer);
          resolve(tab);
        });
      });
    };
    const next = this.createChain.then(work, work);
    this.createChain = next.catch(() => undefined);
    return next;
  }

  private browserEvent(method: string, params: Json): void {
    if (method === 'Target.attachedToTarget') void this.attached(params, null);
    else if (method === 'Target.detachedFromTarget') this.detached(String(params.sessionId ?? ''), params.targetId as string | undefined);
    else if (method === 'Target.targetDestroyed') this.destroyed(String(params.targetId ?? ''));
    else if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as TargetInfo | undefined;
      if (info) this.pages.get(info.targetId)?.run.infoChanged(info);
    } else if (method === 'Browser.downloadWillBegin') this.downloadBegins(params);
    else if (method === 'Browser.downloadProgress') void this.downloadProgress(params);
  }

  private async attached(params: Json, parent: string | null): Promise<void> {
    const sessionId = String(params.sessionId ?? '');
    const info = params.targetInfo as TargetInfo | undefined;
    if (!sessionId || !info) return;
    const waiting = params.waitingForDebugger === true;
    // A frame or worker of a page is the page's run's; a service worker or shared worker (the browser's own) no run's.
    const owner: Owner = { run: null, parent, mainFrame: info.type === 'page' ? info.targetId : null };
    this.owners.set(sessionId, owner);
    this.conn.on(sessionId, (m, p) => {
      if (m === 'Fetch.requestPaused') void this.paused(sessionId, p);
      else if (m === 'Target.attachedToTarget') void this.attached(p, sessionId);
      else if (m === 'Target.detachedFromTarget') this.detached(String(p.sessionId ?? ''), p.targetId as string | undefined);
    });
    const send = (m: string, p: Json = {}): Promise<unknown> => this.conn.send(m, p, sessionId).catch(() => undefined);
    // Held before it runs: every request it makes, from the first, is decided (./rules.ts).
    await this.conn.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId).catch((error: unknown) => {
      this.deps.log.warn('browsing', `${this.browser.name}: a ${info.type} could not be held (${error instanceof Error ? error.message : String(error)})`);
    });
    if (info.type === 'page' || info.type === 'iframe') {
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    }
    if (info.type === 'page') {
      await send('Network.enable', { maxPostDataSize: 0 });
      await send('Network.setBypassServiceWorker', { bypass: true });
      const run = await this.ownerOfPage(info);
      if (run && !run.closed) {
        owner.run = run;
        this.bind(run, info, sessionId);
      } else if (!this.spare && this.runs.size === 0 && !info.openerId) {
        this.spare = { targetId: info.targetId, sessionId, info }; // the window the browser starts with
      }
      this.firstPage();
    }
    if (waiting) await send('Runtime.runIfWaitingForDebugger');
  }

  /** Whose a new page is: a popup is its opener's run's, a page AEL asked for is that run's, a tab the person opened
   *  in a run's window is that run's. Any other page belongs to no run: its requests are refused. */
  private async ownerOfPage(info: TargetInfo): Promise<ChromeRun | null> {
    const expected = this.expected.get(info.targetId);
    if (expected) return expected;
    if (info.openerId) {
      const opener = this.pages.get(info.openerId);
      if (opener) return opener.run;
    }
    const creating = this.creating;
    if (creating && (await creating.done) === info.targetId) return creating.run;
    try {
      const { windowId } = await this.conn.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: info.targetId });
      for (const run of this.runs) if (run.windowId === windowId) return run;
    } catch {
      // it is gone already
    }
    return null;
  }

  private bind(run: ChromeRun, info: TargetInfo, sessionId: string): void {
    const owner = this.owners.get(sessionId);
    if (owner) owner.run = run;
    if (run.tabCount() >= MAX_TABS) {
      void this.conn.send('Target.closeTarget', { targetId: info.targetId }).catch(() => undefined);
      return;
    }
    this.expected.delete(info.targetId);
    this.pages.set(info.targetId, { run, sessionId });
    const tab = run.addTab(info, sessionId);
    this.waiters.get(info.targetId)?.(tab);
    this.waiters.delete(info.targetId);
  }

  private detached(sessionId: string, targetId: string | undefined): void {
    this.owners.delete(sessionId);
    this.conn.forget(sessionId);
    if (this.spare?.sessionId === sessionId) this.spare = null;
    if (targetId) this.destroyed(targetId);
  }

  private destroyed(targetId: string): void {
    const page = this.pages.get(targetId);
    if (!page) return;
    this.pages.delete(targetId);
    page.run.removeTab(targetId);
  }

  private async paused(sessionId: string, params: Json): Promise<void> {
    const requestId = String(params.requestId ?? '');
    const request = (params.request ?? {}) as { url?: string; method?: string };
    const owner = this.owners.get(sessionId);
    const run = this.runOf(sessionId);
    let why: string | null;
    if (!run || run.closed) {
      why = 'this page is not one of a task\'s';
    } else {
      const type = String(params.resourceType ?? 'Other');
      const kind = type === 'Document' ? (owner?.mainFrame !== null && params.frameId === owner?.mainFrame ? 'mainFrame' : 'subFrame') : type.toLowerCase();
      try {
        why = await decide(run, request.url ?? '', request.method ?? 'GET', kind, { gate: this.deps.gate, resolveHost: this.deps.resolveHost });
      } catch {
        why = 'the rules could not decide';
      }
      if (why !== null && kind === 'mainFrame') run.blocked = why;
    }
    const answer = why === null ? this.conn.send('Fetch.continueRequest', { requestId }, sessionId) : this.conn.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
    await answer.catch(() => undefined);
  }

  private runOf(sessionId: string): ChromeRun | null {
    for (let at = this.owners.get(sessionId), depth = 0; at && depth < 10; at = at.parent ? this.owners.get(at.parent) : undefined, depth++) {
      if (at.run) return at.run;
      if (!at.parent) return null;
    }
    return null;
  }

  forgetRun(run: ChromeRun): void {
    this.runs.delete(run);
    for (const [id, page] of this.pages) if (page.run === run) this.pages.delete(id);
    if (this.runs.size === 0 && !this.ended) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.deps.idle(), IDLE_MS);
    }
  }

  // ------------------------------------------------------------ downloads

  async expectDownload(run: ChromeRun, dir: string, timeoutMs: number, start: () => Promise<unknown>): Promise<{ file: string; name: string; mime: string | null; url: string; size: number }> {
    if (this.download) throw new TabError('refused', `a download is already running in ${this.browser.name}`);
    const tmp = path.join(this.deps.downloadsDir, randomUUID());
    await fs.promises.mkdir(tmp, { recursive: true, mode: 0o700 });
    let timer: NodeJS.Timeout | undefined;
    const pending: PendingDownload = { run, tmp, dir, guid: null, url: '', name: '', resolve: () => undefined, reject: () => undefined };
    const done = new Promise<{ file: string; name: string; mime: string | null; url: string; size: number }>((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
      timer = setTimeout(() => reject(new TabError('timeout', `no download finished within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    });
    this.download = pending;
    try {
      await this.conn.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: tmp, eventsEnabled: true });
      await start();
      return await done;
    } finally {
      clearTimeout(timer);
      const guid = pending.guid;
      this.download = null;
      if (guid) await this.conn.send('Browser.cancelDownload', { guid }).catch(() => undefined);
      await this.conn.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true }).catch(() => undefined);
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private downloadBegins(params: Json): void {
    const pending = this.download;
    const guid = String(params.guid ?? '');
    const frame = String(params.frameId ?? '');
    const mine = pending && pending.guid === null && (this.pages.get(frame)?.run === pending.run || pending.run.hasFrame(frame));
    if (!pending || !mine) {
      if (guid) void this.conn.send('Browser.cancelDownload', { guid }).catch(() => undefined);
      return;
    }
    pending.guid = guid;
    pending.url = String(params.url ?? '');
    pending.name = String(params.suggestedFilename ?? 'download');
  }

  private async downloadProgress(params: Json): Promise<void> {
    const pending = this.download;
    if (!pending || params.guid !== pending.guid) return;
    if (params.state === 'canceled') {
      pending.reject(new TabError('failed', 'the download was cancelled'));
      return;
    }
    if (params.state !== 'completed') return;
    const name = safeName(pending.name);
    try {
      await moveFile(path.join(pending.tmp, String(pending.guid)), path.join(pending.dir, name));
      pending.guid = null; // done: nothing to cancel
      pending.resolve({ file: name, name: pending.name.slice(0, 200), mime: null, url: pending.url, size: Number(params.receivedBytes ?? 0) });
    } catch (error) {
      pending.reject(new TabError('failed', `the download could not be saved (${error instanceof Error ? error.message : String(error)})`));
    }
  }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.promises.rename(from, to);
  } catch {
    await fs.promises.copyFile(from, to);
    await fs.promises.rm(from, { force: true });
  }
}

// ------------------------------------------------------------ a run's window in Chrome or Edge

interface ChromeTab {
  id: string;
  targetId: string;
  sessionId: string;
  tab: Tab;
  meta: { url: string; title: string };
}

class ChromeRun implements RunLike {
  mode: 'agent' | 'person' = 'agent';
  reason: string | null = null;
  handoff: { node: string; argsHash?: string } | null = null;
  blocked: string | null = null;
  status = 'Starting';
  windowId: number | null = null;
  readonly privateChecked = new Map<string, boolean>();
  readonly bar: WebContentsView;
  private readonly barWin: BaseWindow;
  private readonly tabs = new Map<string, ChromeTab>(); // by AEL's tab id
  private order: string[] = [];
  private active = '';
  private nextTab = 1;
  private gone = false;

  constructor(
    private readonly browser: RunningBrowser,
    readonly runId: string,
    public label: string,
    public rules: Rules,
    private readonly events: RunEvents,
    private readonly deps: BarDeps,
  ) {
    this.barWin = deps.createWindow({
      width: 820,
      height: BAR_HEIGHT,
      useContentSize: true,
      frame: false,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      show: false,
      title: this.windowTitle(),
      backgroundColor: '#ffffff',
      ...(deps.icon ? { icon: deps.icon } : {}),
    });
    this.bar = deps.createView({ webPreferences: { preload: deps.preload, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false, devTools: false } });
    deps.barCreated(this.bar.webContents);
    void this.bar.webContents.loadURL(deps.barUrl);
    this.barWin.contentView.addChildView(this.bar);
    const fit = (): void => {
      const { width, height } = this.barWin.getContentBounds();
      this.bar.setBounds({ x: 0, y: 0, width, height });
    };
    fit();
    this.barWin.on('resize', fit);
    this.barWin.on('closed', () => {
      // the person closed the bar: the run's window goes with it
      if (this.gone) return;
      this.closeTargets();
      this.lost();
    });
  }

  get closed(): boolean {
    return this.gone;
  }

  private windowTitle(): string {
    return `AEL · ${this.label || 'a task'} · ${this.browser.browser.name}`;
  }

  private notify(): void {
    if (!this.gone) this.events.changed(this);
  }

  tabCount(): number {
    return this.tabs.size;
  }

  hasFrame(frameId: string): boolean {
    for (const t of this.tabs.values()) if (t.targetId === frameId) return true;
    return false;
  }

  /** The page's protocol session as a tab speaks it: while the agent drives, the person's input is ignored, so the
   *  agent's own input is let through for the moment it is sent. */
  private cdpOf(sessionId: string): Cdp {
    const conn = this.browser.conn;
    return {
      send: async <T>(method: string, params: Json = {}): Promise<T> => {
        if (method.startsWith('Input.') && method !== 'Input.setIgnoreInputEvents' && this.mode === 'agent') {
          await conn.send('Input.setIgnoreInputEvents', { ignore: false }, sessionId).catch(() => undefined);
          try {
            return await conn.send<T>(method, params, sessionId);
          } finally {
            if (this.mode === 'agent') await conn.send('Input.setIgnoreInputEvents', { ignore: true }, sessionId).catch(() => undefined);
          }
        }
        return conn.send<T>(method, params, sessionId);
      },
      on: (listener) => conn.on(sessionId, listener),
      detach: () => undefined,
    };
  }

  addTab(info: TargetInfo, sessionId: string): Tab {
    const id = `t${this.nextTab++}`;
    const meta = { url: info.url, title: info.title };
    const tab = new Tab({
      id,
      cdp: this.cdpOf(sessionId),
      url: () => meta.url,
      title: () => meta.title,
      personHasIt: () => this.mode === 'person',
      askPerson: () => Promise.resolve(null), // the browser shows the dialog to the person itself
      platform: this.deps.platform,
    });
    const entry: ChromeTab = { id, targetId: info.targetId, sessionId, tab, meta };
    this.tabs.set(id, entry);
    this.order.push(id);
    this.active = id;
    void this.browser.conn.send('Input.setIgnoreInputEvents', { ignore: this.mode === 'agent' }, sessionId).catch(() => undefined);
    this.notify();
    return entry.tab;
  }

  tabOf(targetId: string): Tab {
    for (const t of this.tabs.values()) if (t.targetId === targetId) return t.tab;
    throw new TabError('failed', 'no such tab');
  }

  removeTab(targetId: string): void {
    const entry = [...this.tabs.values()].find((t) => t.targetId === targetId);
    if (!entry) return;
    entry.tab.close();
    this.tabs.delete(entry.id);
    this.order = this.order.filter((t) => t !== entry.id);
    if (this.active === entry.id) this.active = this.order[this.order.length - 1] ?? '';
    if (this.tabs.size === 0 && !this.gone) {
      this.lost(); // the person closed the window (or its last tab)
      return;
    }
    this.notify();
  }

  infoChanged(info: TargetInfo): void {
    const entry = [...this.tabs.values()].find((t) => t.targetId === info.targetId);
    if (!entry) return;
    entry.meta.url = info.url;
    entry.meta.title = info.title;
    this.notify();
  }

  /** The window went away without AEL closing it. */
  lost(): void {
    if (this.gone) return;
    this.gone = true;
    for (const t of this.tabs.values()) t.tab.close();
    this.tabs.clear();
    this.browser.forgetRun(this);
    if (!this.barWin.isDestroyed()) this.barWin.destroy();
    this.events.closed(this);
  }

  /** Puts the bar on top of the browser's window, which moves down to make room (where the desktop lets windows
   *  be placed). */
  async place(): Promise<void> {
    const first = this.tabs.get(this.active);
    if (!first) return;
    try {
      const { windowId, bounds } = await this.browser.conn.send<{ windowId: number; bounds: { left?: number; top?: number; width?: number; height?: number; windowState?: string } }>('Browser.getWindowForTarget', { targetId: first.targetId });
      this.windowId = windowId;
      if (bounds.windowState === 'normal' && bounds.left !== undefined && bounds.top !== undefined && bounds.width && bounds.height) {
        await this.browser.conn.send('Browser.setWindowBounds', { windowId, bounds: { left: bounds.left, top: bounds.top + BAR_HEIGHT, width: bounds.width, height: Math.max(300, bounds.height - BAR_HEIGHT) } }).catch(() => undefined);
        if (!this.barWin.isDestroyed()) this.barWin.setBounds({ x: bounds.left, y: bounds.top, width: bounds.width, height: BAR_HEIGHT });
      }
    } catch {
      // the bar stays where the desktop put it
    }
  }

  setStatus(status: string): void {
    this.status = status;
    this.notify();
  }

  setLabel(label: string): void {
    this.label = label;
    if (!this.barWin.isDestroyed()) this.barWin.setTitle(this.windowTitle());
    this.notify();
  }

  setMode(mode: 'agent' | 'person', reason: string | null = null): void {
    this.mode = mode;
    this.reason = reason;
    for (const t of this.tabs.values()) void this.browser.conn.send('Input.setIgnoreInputEvents', { ignore: mode === 'agent' }, t.sessionId).catch(() => undefined);
    if (mode === 'person') this.show(true);
    this.notify();
  }

  async activate(): Promise<void> {
    const entry = this.tabs.get(this.active);
    if (entry) await this.browser.conn.send('Target.activateTarget', { targetId: entry.targetId }).catch(() => undefined);
  }

  show(focus: boolean): void {
    if (this.gone) return;
    if (!this.barWin.isDestroyed()) this.barWin.showInactive();
    if (focus) void this.activate();
  }

  tabInfos(): Array<{ tab: string; url: string; title: string; active: boolean }> {
    return this.order.map((id) => {
      const t = this.tabs.get(id)!;
      return { tab: id, url: t.meta.url, title: t.meta.title, active: id === this.active };
    });
  }

  tab(id: string | null | undefined): Tab {
    const entry = this.tabs.get(id || this.active);
    if (!entry) throw new TabError('failed', id ? `no tab ${id} (see browser.tabs)` : 'the window has no tab');
    return entry.tab;
  }

  hasTab(id: string): boolean {
    return this.tabs.has(id);
  }

  async openTab(): Promise<Tab> {
    if (this.tabs.size >= MAX_TABS) throw new TabError('refused', `a window has at most ${MAX_TABS} tabs: close one first`);
    const tab = await this.browser.createTab(this, this.tabs.size === 0);
    this.active = tab.id;
    return tab;
  }

  switchTo(id: string): void {
    const entry = this.tabs.get(id);
    if (!entry) throw new TabError('failed', `no tab ${id} (see browser.tabs)`);
    this.active = id;
    void this.browser.conn.send('Target.activateTarget', { targetId: entry.targetId }).catch(() => undefined);
    this.notify();
  }

  closeTab(id: string): void {
    const entry = this.tabs.get(id);
    if (!entry) throw new TabError('failed', `no tab ${id} (see browser.tabs)`);
    void this.browser.conn.send('Target.closeTarget', { targetId: entry.targetId }).catch(() => undefined);
    this.removeTab(entry.targetId);
  }

  private closeTargets(): void {
    for (const t of this.tabs.values()) void this.browser.conn.send('Target.closeTarget', { targetId: t.targetId }).catch(() => undefined);
  }

  close(): void {
    if (this.gone) return;
    this.gone = true;
    this.closeTargets();
    for (const t of this.tabs.values()) t.tab.close();
    this.tabs.clear();
    this.browser.forgetRun(this);
    if (!this.barWin.isDestroyed()) this.barWin.destroy();
  }

  expectDownload(dir: string, timeoutMs: number, start: () => Promise<unknown>): Promise<{ file: string; name: string; mime: string | null; url: string; size: number }> {
    return this.browser.expectDownload(this, dir, timeoutMs, start);
  }

  async startDownload(tab: Tab, url: string): Promise<void> {
    const entry = this.tabs.get(tab.id);
    if (!entry) throw new TabError('failed', 'no such tab');
    await this.browser.conn.send('Page.navigate', { url }, entry.sessionId);
  }

  /** The bar's state; `browser` is this window's own (Chrome or Edge), whatever Settings now picks for new ones. */
  state(_browser: string): BarState {
    const entry = this.tabs.get(this.active);
    return {
      runId: this.runId,
      label: this.label,
      mode: this.mode,
      reason: this.reason,
      handoff: this.handoff !== null,
      status: this.status,
      url: entry?.meta.url ?? '',
      title: entry?.meta.title ?? '',
      tabs: this.order.map((id) => {
        const t = this.tabs.get(id)!;
        return { id, title: t.meta.title.slice(0, 200), url: t.meta.url.slice(0, 500), active: id === this.active };
      }),
      browser: this.browser.browser.id,
    };
  }

  barOwns(contentsId: number): boolean {
    const contents: WebContents = this.bar.webContents;
    return !contents.isDestroyed() && contents.id === contentsId;
  }
}

// ------------------------------------------------------------ the backend the manager uses

export interface ChromeDeps {
  /** Chrome and Edge as installed here, looked up again each time. */
  find: () => InstalledBrowser[];
  /** AEL's profile folder for one of them, inside AEL's data folder. */
  profileDir: (id: ExternalId) => string;
  /** Where a download lands before it is moved to the run's folder. */
  downloadsDir: string;
  bar: BarDeps;
  log: Pick<RotatingLog, 'info' | 'warn'>;
  launch?: Launcher;
  resolveHost?: (host: string) => Promise<string[]>;
  /** For the end-to-end tests of an unpackaged build: also opens the protocol on this local port. */
  debugPort?: number | null;
}

export class ChromeBrowsers implements ChromeLike {
  private readonly running = new Map<ExternalId, Promise<RunningBrowser>>();

  constructor(private readonly deps: ChromeDeps) {}

  available(): Array<{ id: ExternalId; name: string }> {
    return this.deps.find().map(({ id, name }) => ({ id, name }));
  }

  async open(choice: ExternalId, runId: string, label: string, rules: Rules, events: RunEvents, gate: Gate): Promise<RunLike> {
    let started = this.running.get(choice);
    if (!started) {
      started = this.start(choice, gate);
      this.running.set(choice, started);
      started.catch(() => this.running.delete(choice));
    }
    const browser = await started;
    return browser.newRun(runId, label, rules, events);
  }

  /** Whether AEL's profile for this browser is in use now (it cannot be cleared then). */
  inUse(id: ExternalId): boolean {
    return this.running.has(id);
  }

  /** Deletes AEL's profile for this browser: its sign-ins, cookies and storage. Refused while it runs. */
  async clearProfile(id: ExternalId): Promise<void> {
    if (this.running.has(id)) throw new TabError('refused', `${BROWSER_NAMES[id]} is open for a task: close its windows first`);
    await fs.promises.rm(this.deps.profileDir(id), { recursive: true, force: true });
  }

  hasProfile(id: ExternalId): boolean {
    return fs.existsSync(this.deps.profileDir(id));
  }

  stop(): void {
    for (const started of this.running.values()) void started.then((b) => b.stop()).catch(() => undefined);
    this.running.clear();
  }

  private async start(choice: ExternalId, gate: Gate): Promise<RunningBrowser> {
    const found = this.deps.find().find((b) => b.id === choice);
    if (!found) throw new TabError('unsupported', `${BROWSER_NAMES[choice]} is not installed here: choose AEL's browser in Settings → Browser`);
    const profile = this.deps.profileDir(choice);
    await prepareProfile(profile);
    await fs.promises.mkdir(this.deps.downloadsDir, { recursive: true, mode: 0o700 });
    const launched = (this.deps.launch ?? spawnBrowser)(found, launchArgs(profile, this.deps.debugPort ?? null));
    const running = new RunningBrowser(found, launched, {
      bar: this.deps.bar,
      gate,
      resolveHost: this.deps.resolveHost ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address)),
      downloadsDir: this.deps.downloadsDir,
      log: this.deps.log,
      idle: () => {
        if (running.runs.size === 0) {
          this.deps.log.info('browsing', `closing ${found.name}: no task uses it`);
          this.running.delete(choice);
          running.stop();
        }
      },
    });
    void launched.exited.then(() => {
      running.gone();
      if (this.running.get(choice)) void this.running.get(choice)!.then((b) => b === running && this.running.delete(choice)).catch(() => undefined);
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        running.start(),
        new Promise((_resolve, reject) => (timer = setTimeout(() => reject(new Error('it did not answer')), START_MS))),
        launched.exited.then(() => {
          throw new Error(launched.conn.closed ? 'it quit at once (is AEL\'s window of it still open from before?)' : 'it quit');
        }),
      ]);
    } catch (error) {
      launched.kill();
      const why = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('browsing', `${found.name} did not start: ${why}`);
      throw new TabError('failed', `${found.name} did not start: ${why}`);
    } finally {
      clearTimeout(timer);
    }
    this.deps.log.info('browsing', `started ${found.name} with AEL's profile`);
    return running;
  }
}
