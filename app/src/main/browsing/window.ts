// AEL's own browser windows (decision 0024): one window per run, labelled with its task, in AEL's browser profile
// (the "persist:ael-browser" partition), which is never the person's everyday browser.
//
// - The window holds the bar (an app page, browser-bar.html) and one view per tab. While the agent drives, the bar
//   covers the whole window, transparent below its strip, so the person's clicks and keys do not reach the page:
//   the agent's input goes to the page over CDP, not through the window. Take over gives the page to the person.
// - Every request of the profile goes through ./rules.ts with the run's rules: a tab shows only the run's sites
//   while the agent drives, and cookies go only to the run's sites. Requests that belong to no tab (service
//   workers) are refused.
// - Pages may open popups (a sign-in with another site): each becomes a tab of the same window, keeping its opener.
import path from 'node:path';
import type { BaseWindow, BaseWindowConstructorOptions, DownloadItem, Rectangle, Session, WebContents, WebContentsView, WebContentsViewConstructorOptions } from 'electron';
import { electronCdp } from './cdp';
import { Tab, TabError } from './tab';
import type { Rules } from './protocol';
import type { BarState } from '../../shared/browsing';

export const BROWSING_PARTITION = 'persist:ael-browser';
export const BAR_HEIGHT = 56;
export const MAX_TABS = 8;

export type Mode = 'agent' | 'person';

export type { BarState };

export interface WindowDeps {
  createWindow: (options: BaseWindowConstructorOptions) => BaseWindow;
  createView: (options: WebContentsViewConstructorOptions) => WebContentsView;
  session: () => Session;
  barUrl: string;
  preload: string;
  icon: string | null;
  platform: NodeJS.Platform;
  /** Shows a page's dialog to the person (the window has it); their choice. */
  askPerson: (win: BaseWindow, kind: string, message: string, defaultPrompt: string) => Promise<{ accept: boolean; text?: string }>;
  /** The bar's state changed: send it to the bar. */
  changed: (win: RunWindow) => void;
  /** The person closed the window. */
  closed: (win: RunWindow) => void;
  /** The bar's contents were made: its clicks count for presence (Hand back answers the run's question). */
  barCreated: (contents: WebContents) => void;
}

interface TabEntry {
  view: WebContentsView;
  tab: Tab;
}

interface PendingDownload {
  dir: string;
  resolve: (file: { file: string; name: string; mime: string | null; url: string; size: number }) => void;
  reject: (error: Error) => void;
}

/** The user agent of Chromium itself: without Electron's token, which many sites refuse to sign in to. */
export function plainUserAgent(ua: string): string {
  return ua
    .replace(/\sElectron\/\S+/g, '')
    .replace(/\s(?:ael-desktop|AEL)\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ');
}

export class RunWindow {
  readonly win: BaseWindow;
  readonly bar: WebContentsView;
  private readonly tabsById = new Map<string, TabEntry>();
  private order: string[] = [];
  private active = '';
  private nextTab = 1;
  mode: Mode = 'agent';
  reason: string | null = null;
  handoff: { node: string; argsHash?: string } | null = null;
  status = 'Starting';
  rules: Rules;
  /** Why the last navigation was refused, for the engine's error. */
  blocked: string | null = null;
  /** Hosts already checked for private addresses (sub-resources), and the answer. */
  readonly privateChecked = new Map<string, boolean>();
  private download: PendingDownload | null = null;
  private gone = false;

  constructor(
    private readonly deps: WindowDeps,
    readonly runId: string,
    public label: string,
    rules: Rules,
  ) {
    this.rules = rules;
    this.win = deps.createWindow({
      width: 1280,
      height: 900,
      minWidth: 640,
      minHeight: 420,
      show: false,
      title: this.windowTitle(),
      backgroundColor: '#ffffff',
      ...(deps.icon ? { icon: deps.icon } : {}),
    });
    this.bar = deps.createView({
      webPreferences: {
        preload: deps.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
        devTools: false,
      },
    });
    this.bar.setBackgroundColor('#00000000');
    deps.barCreated(this.bar.webContents);
    void this.bar.webContents.loadURL(deps.barUrl);
    this.win.contentView.addChildView(this.bar);
    this.win.on('resize', () => this.layout());
    this.win.on('closed', () => {
      if (this.gone) return;
      this.gone = true;
      for (const e of this.tabsById.values()) this.dispose(e);
      this.tabsById.clear();
      this.download?.reject(new TabError('failed', 'the window was closed'));
      deps.closed(this);
    });
    this.layout();
  }

  get closed(): boolean {
    return this.gone;
  }

  private windowTitle(): string {
    return `AEL browser · ${this.label || 'a task'}`;
  }

  /** The view's contents belong to one of this window's tabs. */
  ownsContents(id: number): boolean {
    for (const e of this.tabsById.values()) if (!e.view.webContents.isDestroyed() && e.view.webContents.id === id) return true;
    return false;
  }

  barOwns(id: number): boolean {
    return !this.bar.webContents.isDestroyed() && this.bar.webContents.id === id;
  }

  state(browser: string): BarState {
    const entry = this.tabsById.get(this.active);
    const contents = entry?.view.webContents;
    return {
      runId: this.runId,
      label: this.label,
      mode: this.mode,
      reason: this.reason,
      handoff: this.handoff !== null,
      status: this.status,
      url: contents && !contents.isDestroyed() ? contents.getURL() : '',
      title: contents && !contents.isDestroyed() ? contents.getTitle() : '',
      tabs: this.order.map((id) => {
        const c = this.tabsById.get(id)!.view.webContents;
        return { id, title: c.isDestroyed() ? '' : c.getTitle().slice(0, 200), url: c.isDestroyed() ? '' : c.getURL().slice(0, 500), active: id === this.active };
      }),
      browser,
    };
  }

  private notify(): void {
    if (!this.gone) this.deps.changed(this);
  }

  setStatus(status: string): void {
    this.status = status;
    this.notify();
  }

  setLabel(label: string): void {
    this.label = label;
    if (!this.gone) this.win.setTitle(this.windowTitle());
    this.notify();
  }

  setMode(mode: Mode, reason: string | null = null): void {
    this.mode = mode;
    this.reason = reason;
    this.layout();
    if (mode === 'person') {
      this.show(true);
      const entry = this.tabsById.get(this.active);
      entry?.view.webContents.focus();
    }
    this.notify();
  }

  show(focus: boolean): void {
    if (this.gone) return;
    if (this.win.isMinimized()) this.win.restore();
    if (focus) this.win.show();
    else this.win.showInactive();
  }

  layout(): void {
    if (this.gone) return;
    const { width, height } = this.win.getContentBounds();
    const page: Rectangle = { x: 0, y: BAR_HEIGHT, width, height: Math.max(0, height - BAR_HEIGHT) };
    for (const [id, e] of this.tabsById) e.view.setBounds(id === this.active ? page : { x: 0, y: BAR_HEIGHT, width: 0, height: 0 });
    // While the agent drives the bar covers the page too, so the person's input does not reach it.
    this.bar.setBounds(this.mode === 'agent' ? { x: 0, y: 0, width, height } : { x: 0, y: 0, width, height: BAR_HEIGHT });
  }

  tabInfos(): Array<{ tab: string; url: string; title: string; active: boolean }> {
    return this.order.map((id) => {
      const c = this.tabsById.get(id)!.view.webContents;
      return { tab: id, url: c.isDestroyed() ? '' : c.getURL(), title: c.isDestroyed() ? '' : c.getTitle(), active: id === this.active };
    });
  }

  activeTab(): Tab | null {
    return this.tabsById.get(this.active)?.tab ?? null;
  }

  tab(id: string | null | undefined): Tab {
    const entry = this.tabsById.get(id || this.active);
    if (!entry) throw new TabError('failed', id ? `no tab ${id} (see browser.tabs)` : 'the window has no tab');
    return entry.tab;
  }

  contentsOf(id: string | null | undefined): WebContents {
    const entry = this.tabsById.get(id || this.active);
    if (!entry) throw new TabError('failed', 'no such tab');
    return entry.view.webContents;
  }

  hasTab(id: string): boolean {
    return this.tabsById.has(id);
  }

  /** A new tab, shown (or the view a page's popup was given). */
  newTab(adopt?: WebContents): { tab: Tab; contents: WebContents } {
    if (this.tabsById.size >= MAX_TABS) throw new TabError('refused', `a window has at most ${MAX_TABS} tabs: close one first`);
    const session = this.deps.session();
    const view = this.deps.createView({
      ...(adopt ? { webContents: adopt } : {}),
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        devTools: false,
        safeDialogs: true,
        autoplayPolicy: 'document-user-activation-required',
      },
    });
    const contents = view.webContents;
    contents.setUserAgent(plainUserAgent(contents.getUserAgent()));
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    const id = `t${this.nextTab++}`;
    // A new view has no page yet, and the protocol waits for one: a popup's view is already loading its own.
    const loaded = adopt ? undefined : contents.loadURL('about:blank').catch(() => undefined);
    const tab = new Tab({
      id,
      cdp: electronCdp(contents),
      loaded,
      url: () => (contents.isDestroyed() ? '' : contents.getURL()),
      title: () => (contents.isDestroyed() ? '' : contents.getTitle()),
      personHasIt: () => this.mode === 'person',
      askPerson: (kind, message, defaultPrompt) => this.deps.askPerson(this.win, kind, message, defaultPrompt),
      platform: this.deps.platform,
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (!/^(https?:|about:blank)/i.test(url) || this.tabsById.size >= MAX_TABS) return { action: 'deny' };
      // The new page's own request goes through the rules as any navigation does.
      return { action: 'allow', createWindow: (options) => this.newTab((options as { webContents?: WebContents }).webContents).contents };
    });
    const update = (): void => this.notify();
    contents.on('page-title-updated', update);
    contents.on('did-navigate', update);
    contents.on('did-navigate-in-page', update);
    contents.on('destroyed', () => {
      if (this.tabsById.get(id)?.view === view) this.removeTab(id, false);
    });
    this.tabsById.set(id, { view, tab });
    this.order.push(id);
    this.win.contentView.addChildView(view, 0); // under the bar
    this.switchTo(id);
    return { tab, contents };
  }

  switchTo(id: string): void {
    if (!this.tabsById.has(id)) throw new TabError('failed', `no tab ${id} (see browser.tabs)`);
    this.active = id;
    this.layout();
    this.notify();
  }

  closeTab(id: string): void {
    if (!this.tabsById.has(id)) throw new TabError('failed', `no tab ${id} (see browser.tabs)`);
    this.removeTab(id, true);
  }

  private removeTab(id: string, close: boolean): void {
    const entry = this.tabsById.get(id);
    if (!entry) return;
    this.tabsById.delete(id);
    this.order = this.order.filter((t) => t !== id);
    if (!this.gone) this.win.contentView.removeChildView(entry.view);
    if (close) this.dispose(entry);
    else entry.tab.close();
    if (this.active === id) this.active = this.order[this.order.length - 1] ?? '';
    this.layout();
    this.notify();
  }

  private dispose(entry: TabEntry): void {
    entry.tab.close();
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
  }

  close(): void {
    if (this.gone) return;
    this.gone = true;
    for (const e of this.tabsById.values()) this.dispose(e);
    this.tabsById.clear();
    this.download?.reject(new TabError('failed', 'the window was closed'));
    if (!this.bar.webContents.isDestroyed()) this.bar.webContents.close();
    this.win.destroy();
  }

  // ------------------------------------------------------------ downloads

  /** Whether a download from these contents is the one browser.download waits for (else it is cancelled). */
  wantsDownload(contents: WebContents | null | undefined): boolean {
    return this.download !== null && !!contents && this.ownsContents(contents.id);
  }

  takeDownload(item: DownloadItem): void {
    const pending = this.download;
    if (!pending) return;
    const name = safeName(item.getFilename());
    const file = path.join(pending.dir, name);
    item.setSavePath(file);
    item.once('done', (_event, state) => {
      if (state === 'completed') pending.resolve({ file: name, name: item.getFilename().slice(0, 200), mime: item.getMimeType() || null, url: item.getURL(), size: item.getReceivedBytes() });
      else pending.reject(new TabError('failed', `the download was ${state}`));
    });
  }

  async expectDownload<T>(dir: string, timeoutMs: number, start: () => Promise<T>): Promise<{ file: string; name: string; mime: string | null; url: string; size: number }> {
    if (this.download) throw new TabError('refused', 'a download is already running in this window');
    let timer: NodeJS.Timeout | undefined;
    const done = new Promise<{ file: string; name: string; mime: string | null; url: string; size: number }>((resolve, reject) => {
      this.download = { dir, resolve, reject };
      timer = setTimeout(() => reject(new TabError('timeout', `no download finished within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    });
    try {
      await start();
      return await done;
    } finally {
      clearTimeout(timer);
      this.download = null;
    }
  }
}

/** A file name to save under: no folders, no characters the file systems refuse. */
export function safeName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const clean = base.replace(/[^A-Za-z0-9._ ()+-]+/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 200);
  return clean || 'download';
}
