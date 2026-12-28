// Every request of AEL's browser profile (decision 0024; ./window.ts). For a request of a run's tab:
//
// - LinkedIn never, and only http(s), ws(s), data:, blob: and about: addresses;
// - while the agent drives, a navigation of a tab (main frame) is asked of the engine (POST /v1/browsing/gate):
//   only the run's sites, robots.txt as for web.fetch, a private address only where a site names it;
// - what a page loads may come from other public hosts, not from a private address (unless a site names it);
// - cookies go to, and come from, the run's sites only (`cookie_hosts`): a sign-in kept in the profile is used by
//   runs that have its site. While the person has the window, they browse as they wish (a sign-in may pass through
//   another site) and its cookies are kept; the agent's next steps still send them only to the run's sites;
// - a request that belongs to no tab of a run's window (a service worker, a prefetch) is refused.
import type { Session } from 'electron';
import { isLocalAddress } from '../browser/gate';
import type { RotatingLog } from '../log';
import { cookieHost, deniedHost, type Rules } from './protocol';

export interface RuleWindow {
  readonly mode: 'agent' | 'person';
  readonly rules: Rules;
  blocked: string | null;
  readonly privateChecked: Map<string, boolean>;
}

export interface RequestRulesDeps {
  windowOf: (webContentsId: number | undefined) => RuleWindow | null;
  /** The engine's answer for a navigation: null to allow it, else why not. */
  gate: (rules: Rules, url: string, method: string) => Promise<string | null>;
  resolveHost: (host: string) => Promise<string[]>;
  log: Pick<RotatingLog, 'info' | 'warn'>;
}

const SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const LOCAL = new Set(['data:', 'blob:', 'about:']);

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/** The host with its port when it has one other than the scheme's: how a site may name it (localhost:8000). */
function named(url: URL): string {
  const host = url.hostname.toLowerCase();
  return url.port ? `${host}:${url.port}` : host;
}

/** Why a request of a run's tab is refused, or null. */
export async function decide(win: RuleWindow, raw: string, method: string, resourceType: string, deps: Pick<RequestRulesDeps, 'gate' | 'resolveHost'>): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a valid address';
  }
  if (LOCAL.has(url.protocol)) return null;
  if (!SCHEMES.has(url.protocol)) return `${url.protocol} addresses are not opened here`;
  if (deniedHost(hostOf(url), win.rules.denied_hosts)) return 'LinkedIn is never automated (decision 0015)';
  if (win.mode === 'person') return null;
  if (resourceType === 'mainFrame') return deps.gate(win.rules, raw, method);
  const host = hostOf(url);
  if (win.rules.private_hosts.includes(named(url)) || win.rules.private_hosts.includes(url.hostname.toLowerCase())) return null;
  let local = win.privateChecked.get(host);
  if (local === undefined) {
    try {
      const addresses = /^[\d.]+$|:/.test(host) ? [host] : await deps.resolveHost(host);
      local = addresses.some((a) => isLocalAddress(a));
    } catch {
      local = false; // it does not resolve: the request fails by itself
    }
    win.privateChecked.set(host, local);
  }
  return local ? `${host} is a private address, which no site of this task names` : null;
}

/** Whether a request may carry the profile's cookies for its host. */
export function sendsCookies(win: RuleWindow, raw: string): boolean {
  if (win.mode === 'person') return true;
  try {
    return cookieHost(new URL(raw).hostname, win.rules);
  } catch {
    return false;
  }
}

function header(headers: Record<string, unknown>, name: string): string | undefined {
  return Object.keys(headers).find((k) => k.toLowerCase() === name);
}

export function installRules(session: Session, deps: RequestRulesDeps): void {
  session.webRequest.onBeforeRequest((details, callback) => {
    const win = deps.windowOf(details.webContentsId);
    if (!win) {
      callback({ cancel: true }); // no tab of a run's window: whatever this is, it does not go out
      return;
    }
    void decide(win, details.url, details.method, details.resourceType, deps).then(
      (why) => {
        if (why !== null && details.resourceType === 'mainFrame') win.blocked = why;
        callback({ cancel: why !== null });
      },
      () => callback({ cancel: true }),
    );
  });
  session.webRequest.onBeforeSendHeaders((details, callback) => {
    const win = deps.windowOf(details.webContentsId);
    const headers = { ...details.requestHeaders };
    if (!win || header(headers, 'service-worker')) {
      callback({ cancel: true });
      return;
    }
    if (!sendsCookies(win, details.url)) {
      const name = header(headers, 'cookie');
      if (name) delete headers[name];
    }
    callback({ requestHeaders: headers });
  });
  session.webRequest.onHeadersReceived((details, callback) => {
    const win = deps.windowOf(details.webContentsId);
    if (!win || sendsCookies(win, details.url)) {
      callback({});
      return;
    }
    const headers = { ...(details.responseHeaders ?? {}) };
    const name = header(headers, 'set-cookie');
    if (name) delete headers[name];
    callback({ responseHeaders: headers });
  });
}
