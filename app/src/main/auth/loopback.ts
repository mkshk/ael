// The loopback address for sign-in links (plan M4a: "a temporary 127.0.0.1 port, for Linux
// desktops where deep links fail"; RFC 8252, section 7.3).
//
// While a sign-in waits for its link, the app listens on 127.0.0.1 at a port the OS picks. The
// browser reaches it straight from Supabase's redirect, or from the website's "Continue on this
// computer" button. It answers one path, GET /auth/callback, only for its own Host (so a web page
// cannot reach it through DNS rebinding), with a small page that loads nothing else. It closes
// when the sign-in ends, or after an hour, when Supabase's link has expired anyway.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CALLBACK_PATH, parseCallbackParams, type AuthCallback } from './callback';

export interface CallbackOutcome {
  ok: boolean;
  title: string;
  message: string;
}

export interface LoopbackDeps {
  onCallback: (callback: AuthCallback) => Promise<CallbackOutcome>;
  log: (level: 'info' | 'warn', message: string) => void;
  timeoutMs?: number;
}

export interface LoopbackLike {
  start(): Promise<number>;
  readonly port: number | null;
  stop(): void;
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  Connection: 'close',
};

const escape = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** The page the browser shows: self-contained, light and dark. */
export function page(outcome: CallbackOutcome): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>AEL: ${escape(outcome.title)}</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#fff;color:#1a1a1f}
main{max-width:28rem;padding:2rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#55555f}
.mark{font-weight:700;letter-spacing:.08em;font-size:.8rem;color:${outcome.ok ? '#1f7a4d' : '#b3261e'};margin-bottom:1rem}
@media (prefers-color-scheme:dark){body{background:#16161a;color:#ececf1}p{color:#a3a3ad}.mark{color:${outcome.ok ? '#5fd39a' : '#ff8a80'}}}
</style></head>
<body><main><div class="mark">AEL</div><h1>${escape(outcome.title)}</h1><p>${escape(outcome.message)}</p></main></body></html>
`;
}

export class LoopbackServer implements LoopbackLike {
  private server: http.Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private current: number | null = null;

  constructor(private readonly deps: LoopbackDeps) {}

  get port(): number | null {
    return this.current;
  }

  async start(): Promise<number> {
    if (this.server && this.current) return this.current;
    const server = http.createServer((req, res) => void this.handle(req, res));
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.current = (server.address() as AddressInfo).port;
    this.timer = setTimeout(() => this.stop(), this.deps.timeoutMs ?? 60 * 60_000);
    this.timer.unref();
    this.deps.log('info', `listening for the sign-in link on 127.0.0.1:${this.current}`);
    return this.current;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.server) return;
    // A request in progress (the one that completed the sign-in) still gets its answer.
    this.server.close();
    this.server.closeIdleConnections();
    this.server = null;
    this.deps.log('info', 'stopped listening for the sign-in link');
    this.current = null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const port = this.current;
    const send = (status: number, outcome: CallbackOutcome): void => {
      if (res.writableEnded) return;
      res.writeHead(status, HEADERS);
      res.end(req.method === 'HEAD' ? undefined : page(outcome));
    };
    const host = req.headers.host ?? '';
    if (!port || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Misdirected request\n');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      send(400, { ok: false, title: 'Not a sign-in link', message: 'This address is not a sign-in link for AEL.' });
      return;
    }
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found\n');
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed\n');
      return;
    }
    const callback = parseCallbackParams(url.searchParams);
    if (!callback) {
      this.deps.log('warn', 'the loopback address got a request that is not a sign-in link');
      send(400, { ok: false, title: 'Not a sign-in link', message: 'This address is not a sign-in link for AEL.' });
      return;
    }
    if (req.method === 'HEAD') {
      send(200, { ok: true, title: 'AEL', message: '' });
      return;
    }
    try {
      const outcome = await this.deps.onCallback(callback);
      send(outcome.ok ? 200 : 400, outcome);
    } catch (error) {
      this.deps.log('warn', `the sign-in link failed: ${error instanceof Error ? error.message : String(error)}`);
      send(500, { ok: false, title: 'Sign-in failed', message: 'Something went wrong. Go back to AEL and try again.' });
    }
  }
}
