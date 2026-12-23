// The Workspace editor's page, in a WebContentsView laid over the app window where the
// renderer's Workspace screen has its editor area (docs/desktop-app.md, "Workspace").
//
// - Its own session partition per profile (persist:workspace-<profile>): the editor's storage
//   and cookies never mix with the app's, or with another account's.
// - The access token goes into an httpOnly, host-only session cookie that only this
//   partition holds; the editor server checks it on every request and WebSocket (the access
//   gate in editor/ael-theia/src/node/access-gate.ts).
// - Requests may reach only the editor's origin and its webview hosts; links to other sites
//   open in the system browser. No preload, no Node.js, sandboxed, and the app's IPC refuses it
//   (ipc.ts accepts only the app's own origins).
// - Clicks and key presses in it never count as presence for approvals (presence.ts listens
//   to the app's own page only).
import { WebContentsView, type BaseWindow, type Rectangle, type Session, type WebContents } from 'electron';
import type { RotatingLog } from '../log';
import { COOKIE_NAME } from './protocol';
import { browserUserAgent, isEditorUrl, isExternalLink, partitionFor, workspaceFragment } from './urls';

export interface WorkspaceViewDeps {
  log: Pick<RotatingLog, 'info' | 'warn'>;
  fromPartition(partition: string): Session;
  openExternal(url: string): void;
  devTools: boolean;
  platform: NodeJS.Platform;
  /** Asks whether to close the editor although it has unsaved changes; true to close. */
  confirmLeave(window: BaseWindow | null): boolean;
}

export class WorkspaceView {
  private view: WebContentsView | null = null;
  private window: BaseWindow | null = null;
  private session: Session | null = null;
  private port: number | null = null;
  private bounds: Rectangle | null = null;

  constructor(private readonly deps: WorkspaceViewDeps) {}

  /** For the app's session hardening: may this session request this URL? */
  allowsRequest(session: Session, url: string): boolean {
    return this.session !== null && session === this.session && this.port !== null && isEditorUrl(url, this.port);
  }

  /** For the app's navigation guard: may this page (or one of its frames) go to this URL? */
  allowsNavigation(contents: WebContents, url: string): boolean {
    return this.view !== null && contents === this.view.webContents && this.port !== null && isEditorUrl(url, this.port);
  }

  /** The editor's page, if it is showing: for tests and for focus. */
  get contents(): WebContents | null {
    return this.view?.webContents ?? null;
  }

  /** Loads the editor for `folder` into a new view over `window`. */
  async open(window: BaseWindow, profile: string, access: { port: number; token: string }, folder: string): Promise<void> {
    await this.close({ force: true });
    const session = this.deps.fromPartition(partitionFor(profile));
    this.session = session;
    this.port = access.port;
    const origin = `http://localhost:${access.port}`;
    session.setUserAgent(browserUserAgent(session.getUserAgent()));
    // The editor reads and writes the clipboard (copy and paste in the terminal and the menus).
    session.setPermissionRequestHandler((contents, permission, callback, details) => {
      const allowed = ['clipboard-read', 'clipboard-sanitized-write'].includes(permission) && isEditorUrl(details.requestingUrl, access.port);
      if (!allowed) this.deps.log.warn('workspace', `denied the editor a permission: ${permission}`);
      callback(allowed);
    });
    session.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
      ['clipboard-read', 'clipboard-sanitized-write'].includes(permission) && isEditorUrl(requestingOrigin, access.port),
    );
    await session.cookies.set({ url: origin, name: COOKIE_NAME, value: access.token, httpOnly: true, sameSite: 'strict', secure: false });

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
        devTools: this.deps.devTools,
      },
    });
    this.view = view;
    this.window = window;
    const contents = view.webContents;
    contents.setWindowOpenHandler(({ url }) => {
      if (isExternalLink(url, access.port)) {
        this.deps.log.info('workspace', `opening a link from the editor in the system browser: ${new URL(url).origin}`);
        this.deps.openExternal(url);
      } else {
        this.deps.log.warn('workspace', 'refused a new window from the editor');
      }
      return { action: 'deny' };
    });
    view.setVisible(false);
    window.contentView.addChildView(view);
    this.apply();
    // The folder goes in the fragment: Theia's browser app opens the workspace named there.
    await contents.loadURL(`${origin}/${workspaceFragment(folder, this.deps.platform)}`);
  }

  /** Where the editor goes in the window (the renderer's editor area), or null to hide it. */
  place(bounds: Rectangle | null): void {
    this.bounds = bounds;
    this.apply();
  }

  focus(): void {
    this.view?.webContents.focus();
  }

  private apply(): void {
    const view = this.view;
    if (!view) return;
    if (!this.bounds || this.bounds.width < 1 || this.bounds.height < 1) {
      view.setVisible(false);
      return;
    }
    view.setBounds(this.bounds);
    view.setVisible(true);
  }

  get isOpen(): boolean {
    return this.view !== null;
  }

  /**
   * Closes the editor's page and takes it out of the window. With unsaved changes the page
   * objects, and the person is asked (`confirmLeave`); false if they chose to stay.
   * `force` closes without asking (the profile is closing, or the server is gone).
   */
  async close(options: { force?: boolean } = {}): Promise<boolean> {
    const view = this.view;
    if (!view) return true;
    const contents = view.webContents;
    if (!contents.isDestroyed()) {
      if (options.force) {
        contents.close();
      } else {
        const closed = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            // A page that does not answer within the time is closed anyway.
            if (!contents.isDestroyed()) contents.close();
            resolve(true);
          }, 10_000);
          contents.once('destroyed', () => {
            clearTimeout(timer);
            resolve(true);
          });
          contents.on('will-prevent-unload', (event) => {
            if (this.deps.confirmLeave(this.window)) {
              event.preventDefault();
            } else {
              clearTimeout(timer);
              resolve(false);
            }
          });
          contents.close({ waitForBeforeUnload: true });
        });
        if (!closed) return false;
      }
    }
    if (this.view === view) {
      this.view = null;
      this.port = null;
    }
    if (this.window && !this.window.isDestroyed()) this.window.contentView.removeChildView(view);
    this.window = null;
    return true;
  }
}
