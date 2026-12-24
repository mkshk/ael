// Who may talk to the editor server (docs/decisions/0002-editor-integration.md).
//
// The server listens on 127.0.0.1 only, but any program on this machine, and any web page in a
// browser, can open a connection to a loopback port. So every HTTP request and every WebSocket
// is checked here, before Theia serves anything:
//
// 1. Host. The editor's pages are loaded from http://localhost:<port>. A request naming any
//    other host is refused: this defeats DNS rebinding, where a web page points its own name
//    at 127.0.0.1 (the browser still sends that name).
// 2. The access token. The desktop app's main process puts a random per-launch token into an
//    httpOnly cookie in the editor's own session partition. Page script cannot read it, and no
//    other browser profile or program has it.
// 3. Same origin. Theia's webviews (extension UIs) run in their own origins,
//    <uuid>.webview.localhost:<port>. They are same-site with the editor, so the cookie would
//    travel with their requests: requests that a browser marks as coming from another origin
//    are refused, and WebSockets must carry the editor's exact Origin.
// 4. Webview hosts get Theia's static webview loader files only (GET under /webview/), which
//    hold no data and need no token.
//
// The checks are pure functions here, so they can be tested without a server.
import { timingSafeEqual } from 'node:crypto';
import { COOKIE_NAME } from '../common/host-protocol.js';

export interface GateConfig {
  token: string;
  port: number;
}

export interface RequestFacts {
  method: string;
  /** The path of the request target, without the query. */
  path: string;
  host: string | undefined;
  cookie: string | undefined;
  origin: string | undefined;
  secFetchSite: string | undefined;
}

export type GateDecision =
  | { allow: true; kind: 'editor' | 'webview-static' }
  | { allow: false; status: number; reason: string };

const WEBVIEW_HOST = /^[a-z0-9-]{1,64}\.webview\.localhost$/;

/** The value of one cookie in a Cookie header. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Compares in constant time, so the response time says nothing about how much of a guess was right. */
export function sameSecret(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Splits a Host header into name and port; null if it is malformed. */
export function parseHost(host: string | undefined): { name: string; port: number } | null {
  if (!host || host.length > 255) return null;
  const match = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(host);
  if (!match) return null;
  return { name: match[1].toLowerCase(), port: Number(match[2]) };
}

export function checkRequest(config: GateConfig | null, req: RequestFacts): GateDecision {
  if (!config) return { allow: false, status: 503, reason: 'not configured yet' };
  const host = parseHost(req.host);
  if (!host || host.port !== config.port) return { allow: false, status: 421, reason: 'bad host' };
  if (WEBVIEW_HOST.test(host.name)) {
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read && req.path.startsWith('/webview/') && !req.path.includes('..')) return { allow: true, kind: 'webview-static' };
    return { allow: false, status: 404, reason: 'webview hosts serve the webview loader only' };
  }
  if (host.name !== 'localhost') return { allow: false, status: 421, reason: 'bad host' };
  if (!sameSecret(cookieValue(req.cookie, COOKIE_NAME), config.token)) return { allow: false, status: 401, reason: 'no access token' };
  // Fetch metadata: "same-origin" for the editor's own requests, "none" for the page load.
  if (req.secFetchSite !== undefined && req.secFetchSite !== 'same-origin' && req.secFetchSite !== 'none') {
    return { allow: false, status: 403, reason: 'cross-origin request' };
  }
  if (req.origin !== undefined && req.origin !== `http://localhost:${config.port}`) {
    return { allow: false, status: 403, reason: 'cross-origin request' };
  }
  return { allow: true, kind: 'editor' };
}

/** A WebSocket (or Socket.IO handshake) must come from the editor page itself. */
export function checkUpgrade(config: GateConfig | null, req: Omit<RequestFacts, 'method' | 'path' | 'secFetchSite'>): boolean {
  if (!config) return false;
  const host = parseHost(req.host);
  if (!host || host.port !== config.port || host.name !== 'localhost') return false;
  if (req.origin !== `http://localhost:${config.port}`) return false;
  return sameSecret(cookieValue(req.cookie, COOKIE_NAME), config.token);
}
