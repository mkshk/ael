// Locks down every session and web contents the app creates (Electron's security checklist).
//
// - A strict Content-Security-Policy, set as a response header.
// - New windows are refused, and navigation away from the app's own origin is blocked.
// - Permission requests and checks (camera, microphone, notifications, geolocation, HID,
//   serial, USB, ...) are denied by default. Features that need one will ask through the
//   main process, in their own milestone.
// - <webview> is refused, downloads are cancelled, and the spellchecker is off: on Windows
//   and Linux it downloads dictionaries from Google, which plan section 4 does not allow.
// - Renderer requests may only reach the app's own origins; everything else is cancelled. The
//   Workspace editor's own partition may also reach the editor server on localhost.
//   The renderer reaches the engine through the main process, never directly.
import type { Session, WebContents } from 'electron';
import type { RotatingLog } from './log';
import { originOf } from './protocol';

export type Mode = 'production' | 'development';

/**
 * The renderer's Content-Security-Policy. Development relaxes it only as far as Vite's dev
 * server needs (its inline React Refresh preamble, injected styles and HMR websocket).
 */
export function contentSecurityPolicy(mode: Mode, devServerOrigin?: string): string {
  const dev = mode === 'development';
  const ws = dev && devServerOrigin ? devServerOrigin.replace(/^http/, 'ws') : '';
  const directives: Record<string, string[]> = {
    'default-src': ["'none'"],
    'script-src': ["'self'", ...(dev ? ["'unsafe-inline'"] : [])],
    'style-src': ["'self'", ...(dev ? ["'unsafe-inline'"] : [])],
    'img-src': ["'self'", 'data:'],
    'font-src': ["'self'"],
    'connect-src': ["'self'", ...(ws ? [ws] : [])],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}

/** Schemes a renderer may load besides the app's own origins. */
const LOCAL_SCHEMES = new Set(['data:', 'blob:', 'devtools:']);

export function isAllowedRendererRequest(url: string, appOrigins: ReadonlySet<string>): boolean {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    return false;
  }
  if (LOCAL_SCHEMES.has(protocol)) return true;
  const origin = originOf(url);
  if (origin === null) return false;
  if (appOrigins.has(origin)) return true;
  // The dev server's HMR websocket shares its host and port.
  if (protocol === 'ws:') return appOrigins.has(origin.replace(/^ws:/, 'http:'));
  return false;
}

/** Only the origin of a URL goes into logs: paths and queries may hold personal data. */
function describe(url: string): string {
  return originOf(url) ?? 'an invalid URL';
}

type SessionLike = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler' | 'setSpellCheckerEnabled' | 'on'
> & { webRequest: Pick<Session['webRequest'], 'onBeforeRequest'> };

/**
 * `alsoAllowed` admits more URLs for this session: the Workspace editor's partition may reach
 * the editor server (main/workspace/view.ts). Everything else stays as strict as the app's own.
 */
export function hardenSession(
  session: SessionLike,
  appOrigins: ReadonlySet<string>,
  log: RotatingLog,
  alsoAllowed: (url: string) => boolean = () => false,
  /** A download the app asked for itself (browser.download in AEL's browser, ./browsing/manager.ts). */
  allowDownload: (contents: WebContents | null | undefined) => boolean = () => false,
): void {
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    log.warn('security', `denied a permission request: ${permission}`);
    callback(false);
  });
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.setSpellCheckerEnabled(false);
  session.on('will-download', (event, item, contents) => {
    if (allowDownload(contents)) return;
    event.preventDefault();
    log.warn('security', `cancelled a download from ${describe(item.getURL())}`);
  });
  session.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isAllowedRendererRequest(details.url, appOrigins) || alsoAllowed(details.url);
    if (!allowed) log.warn('security', `blocked a renderer request to ${describe(details.url)}`);
    callback({ cancel: !allowed });
  });
}

type ContentsLike = Pick<WebContents, 'setWindowOpenHandler' | 'on'>;

/**
 * `alsoAllowed` admits more navigation targets for these contents: the Workspace editor's page,
 * and preview tabs (whose own frames may load what the person's app loads). `mainFrame` says
 * whether the page itself navigates, or one of its frames.
 */
export function hardenWebContents(
  contents: ContentsLike,
  appOrigins: ReadonlySet<string>,
  log: RotatingLog,
  alsoAllowed: (url: string, mainFrame: boolean) => boolean = () => false,
): void {
  const isAppUrl = (url: string, mainFrame = true): boolean => appOrigins.has(originOf(url) ?? '') || alsoAllowed(url, mainFrame);
  contents.setWindowOpenHandler(({ url }) => {
    log.warn('security', `refused a new window for ${describe(url)}`);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    if (!isAppUrl(event.url)) {
      event.preventDefault();
      log.warn('security', `blocked navigation to ${describe(event.url)}`);
    }
  });
  contents.on('will-frame-navigate', (event) => {
    if (!isAppUrl(event.url, event.isMainFrame)) {
      event.preventDefault();
      log.warn('security', `blocked frame navigation to ${describe(event.url)}`);
    }
  });
  contents.on('will-redirect', (event) => {
    if (!isAppUrl(event.url, event.isMainFrame)) {
      event.preventDefault();
      log.warn('security', `blocked a redirect to ${describe(event.url)}`);
    }
  });
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
    log.warn('security', 'refused a <webview>');
  });
}
