// Preview tabs in the Workspace (docs/desktop-app.md, "Workspace"): pages of the person's local
// dev servers, each in a WebContentsView laid over the screen where the editor otherwise is.
//
// - Their own partition per profile (persist:preview-<profile>): never the app's session, never
//   the editor's, so a preview has neither the editor's access cookie nor anything of the app.
// - Sandboxed, no preload, no Node.js; the app's IPC refuses them (ipc.ts accepts only the app's
//   own origins), and clicks in them never count as presence for approvals.
// - The address bar and the page's own top-level navigation stay on this machine: http(s) to
//   localhost, *.localhost, 127.x.x.x or [::1]. Links elsewhere open in the system browser.
//   What the page loads itself (scripts, fonts, frames) is the person's own app at work, as in
//   their browser: it is not limited to localhost.
// - Developer tools are available, in their own window. No permissions (camera, location...),
//   no downloads.
import { WebContentsView, type BaseWindow, type Rectangle, type Session, type WebContents } from 'electron';
import { MAX_PREVIEWS, type PreviewAction, type PreviewTab } from '../../shared/workspace';
import type { RotatingLog } from '../log';
import { isBrowserLink, isLocalUrl, isPreviewRequest, previewPartition } from './urls';

export interface PreviewDeps {
  log: Pick<RotatingLog, 'info' | 'warn'>;
  fromPartition(partition: string): Session;
  openExternal(url: string): void;
  /** Something about the tabs changed (title, loading, history, error). */
  changed(): void;
}

interface Tab {
  id: string;
  view: WebContentsView;
  title: string;
  loading: boolean;
  error?: string;
}

export class PreviewManager {
  private readonly tabs = new Map<string, Tab>();
  private session: Session | null = null;
  private window: BaseWindow | null = null;
  private shown: string | null = null;
  private bounds: Rectangle | null = null;
  private nextId = 1;

  constructor(private readonly deps: PreviewDeps) {}

  /** For the app's session hardening: may this session request this URL? */
  allowsRequest(session: Session, url: string): boolean {
    return this.session !== null && session === this.session && isPreviewRequest(url);
  }

  /** For the app's navigation guard: the page itself stays local; its frames may load anything. */
  allowsNavigation(contents: WebContents, url: string, mainFrame: boolean): boolean {
    if (!this.owns(contents)) return false;
    return mainFrame ? isLocalUrl(url) : isPreviewRequest(url);
  }

  private owns(contents: WebContents): boolean {
    for (const tab of this.tabs.values()) if (tab.view.webContents === contents) return true;
    return false;
  }

  list(): PreviewTab[] {
    return [...this.tabs.values()].map((tab) => {
      const contents = tab.view.webContents;
      const history = contents.navigationHistory;
      return {
        id: tab.id,
        url: contents.getURL(),
        title: tab.title.slice(0, 500),
        loading: tab.loading,
        ...(tab.error ? { error: tab.error.slice(0, 500) } : {}),
        canGoBack: history.canGoBack(),
        canGoForward: history.canGoForward(),
      };
    });
  }

  has(id: string): boolean {
    return this.tabs.has(id);
  }

  /** Opens `url` (already checked with previewAddress) in a new tab; returns its id. */
  open(window: BaseWindow, profile: string, url: string): string {
    if (!isLocalUrl(url)) throw new Error('previews show local addresses only');
    if (this.tabs.size >= MAX_PREVIEWS) throw new Error(`at most ${MAX_PREVIEWS} previews can be open`);
    const session = this.deps.fromPartition(previewPartition(profile));
    if (this.session !== session) this.configure(session);
    this.session = session;
    this.window = window;
    const id = `p${this.nextId++}`;
    const view = new WebContentsView({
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
        safeDialogs: true,
        devTools: true,
      },
    });
    const tab: Tab = { id, view, title: new URL(url).host, loading: true };
    this.tabs.set(id, tab);
    this.watch(tab);
    view.setVisible(false);
    window.contentView.addChildView(view);
    this.load(tab, url);
    return id;
  }

  private configure(session: Session): void {
    session.setPermissionRequestHandler((_contents, permission, callback) => {
      this.deps.log.warn('workspace', `denied a preview a permission: ${permission}`);
      callback(false);
    });
    session.setPermissionCheckHandler(() => false);
  }

  private watch(tab: Tab): void {
    const contents = tab.view.webContents;
    const changed = () => this.deps.changed();
    contents.setWindowOpenHandler(({ url }) => {
      // A local page opens in this tab; anything else in the system browser.
      if (isLocalUrl(url)) this.load(tab, url);
      else if (isBrowserLink(url)) this.deps.openExternal(url);
      return { action: 'deny' };
    });
    // will-frame-navigate, not will-navigate: the app-wide hardening (security.ts) cancels the
    // navigation in will-frame-navigate, and Electron then never emits will-navigate.
    contents.on('will-frame-navigate', (event) => {
      if (event.isMainFrame && !isLocalUrl(event.url)) {
        event.preventDefault();
        if (isBrowserLink(event.url)) this.deps.openExternal(event.url);
      }
    });
    contents.on('will-redirect', (event) => {
      if (event.isMainFrame && !isLocalUrl(event.url)) {
        event.preventDefault();
        if (isBrowserLink(event.url)) this.deps.openExternal(event.url);
      }
    });
    contents.on('page-title-updated', (_event, title) => {
      tab.title = title;
      changed();
    });
    contents.on('did-start-loading', () => {
      tab.loading = true;
      tab.error = undefined;
      this.apply();
      changed();
    });
    contents.on('did-stop-loading', () => {
      tab.loading = false;
      changed();
    });
    contents.on('did-navigate', changed);
    contents.on('did-navigate-in-page', changed);
    contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      // -3 is a navigation that another one replaced.
      if (!isMainFrame || code === -3) return;
      tab.error = description || `error ${code}`;
      this.apply();
      changed();
    });
    contents.on('render-process-gone', (_event, details) => {
      tab.error = `the page stopped (${details.reason})`;
      this.apply();
      changed();
    });
  }

  private load(tab: Tab, url: string): void {
    tab.error = undefined;
    tab.view.webContents.loadURL(url).catch(() => {
      // did-fail-load reports it.
    });
  }

  navigate(id: string, url: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (!isLocalUrl(url)) throw new Error('previews show local addresses only');
    this.load(tab, url);
  }

  act(id: string, action: PreviewAction): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const contents = tab.view.webContents;
    switch (action) {
      case 'back':
        if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        break;
      case 'forward':
        if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        break;
      case 'reload':
        tab.error = undefined;
        if (contents.getURL()) contents.reload();
        this.apply();
        break;
      case 'devtools':
        contents.openDevTools({ mode: 'detach' });
        break;
      case 'browser': {
        const url = contents.getURL();
        if (isLocalUrl(url)) this.deps.openExternal(url);
        break;
      }
    }
  }

  /** Which tab shows (null: none, the editor shows) and where. */
  show(id: string | null, bounds: Rectangle | null): void {
    this.shown = id && this.tabs.has(id) ? id : null;
    this.bounds = bounds;
    this.apply();
  }

  private apply(): void {
    for (const tab of this.tabs.values()) {
      const visible = tab.id === this.shown && !tab.error && !!this.bounds && this.bounds.width > 0 && this.bounds.height > 0;
      if (visible) tab.view.setBounds(this.bounds!);
      tab.view.setVisible(visible);
    }
  }

  focus(id: string): void {
    this.tabs.get(id)?.view.webContents.focus();
  }

  close(id: string): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);
    if (this.shown === id) this.shown = null;
    try {
      this.window?.contentView.removeChildView(tab.view);
    } catch {
      // The window has gone.
    }
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  }

  closeAll(): void {
    for (const id of [...this.tabs.keys()]) this.close(id);
  }
}
