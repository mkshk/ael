// Signing in to Google and Microsoft accounts with the person's own OAuth client (decision 0013, item 8):
// the authorization code flow with PKCE (RFC 7636), in the system browser, with a loopback redirect
// (RFC 8252, section 7.3). The app keeps the refresh token; the engine gets short-lived access tokens.
//
// - Google: a "Desktop app" OAuth client. Its client secret is not confidential, but Google's token
//   endpoint asks for it. The redirect is http://127.0.0.1:<port>, which Google accepts at any port.
// - Microsoft: a "Mobile and desktop applications" platform with the redirect URI http://localhost,
//   a public client (no secret). Entra ID ignores the port of a localhost redirect. offline_access
//   gives a refresh token, which rotates: the newest one is kept.
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { page } from '../auth/loopback';

export type OAuthKind = 'google' | 'microsoft';
export type OAuthService = 'mail' | 'organize' | 'calendar' | 'contacts';

export const ENDPOINTS: Record<OAuthKind, { authorize: string; token: string; redirectHost: '127.0.0.1' | 'localhost' }> = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    redirectHost: '127.0.0.1',
  },
  microsoft: {
    authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    redirectHost: 'localhost',
  },
};

/** Only what the services ticked need: read and compose mail (and change it, for Organize mail), events, contacts read-only. */
const SCOPES: Record<OAuthKind, Record<OAuthService, string[]>> = {
  google: {
    mail: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.compose'],
    // Labels and moving mail (mail.label, mail.move): only when "Organize mail" is ticked.
    organize: ['https://www.googleapis.com/auth/gmail.modify'],
    calendar: ['https://www.googleapis.com/auth/calendar.events'],
    contacts: ['https://www.googleapis.com/auth/contacts.readonly'],
  },
  microsoft: {
    mail: ['Mail.ReadWrite', 'Mail.Send'],
    organize: [], // Mail.ReadWrite already allows categories and moving
    calendar: ['Calendars.ReadWrite'],
    contacts: ['Contacts.Read'],
  },
};

export function scopesFor(kind: OAuthKind, services: readonly string[]): string[] {
  const out = kind === 'microsoft' ? ['offline_access', 'User.Read'] : [];
  for (const service of ['mail', 'organize', 'calendar', 'contacts'] as const) if (services.includes(service)) out.push(...SCOPES[kind][service]);
  return out;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function pkce(): Pkce {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export interface ClientConfig {
  kind: OAuthKind;
  clientId: string;
  clientSecret?: string;
}

export function authorizeUrl(client: ClientConfig, options: { redirectUri: string; scopes: string[]; state: string; challenge: string; loginHint?: string }): string {
  const url = new URL(ENDPOINTS[client.kind].authorize);
  const params: Record<string, string> = {
    client_id: client.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: options.scopes.join(' '),
    state: options.state,
    code_challenge: options.challenge,
    code_challenge_method: 'S256',
  };
  if (client.kind === 'google') {
    params.access_type = 'offline';
    params.prompt = 'consent'; // a refresh token every time, also when the person signed in before
  } else {
    params.prompt = 'select_account';
  }
  if (options.loginHint) params.login_hint = options.loginHint;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

export class OAuthError extends Error {
  constructor(
    /** refused: sign in again (the grant was revoked or expired); failed: try again later. */
    readonly code: 'refused' | 'failed' | 'cancelled' | 'no_refresh',
    message: string,
  ) {
    super(message);
  }
}

export interface Tokens {
  accessToken: string;
  expiresIn: number;
  refreshToken: string | null;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

async function tokenRequest(client: ClientConfig, form: Record<string, string>, fetcher: FetchLike): Promise<Tokens> {
  const body = new URLSearchParams({ client_id: client.clientId, ...form });
  if (client.clientSecret) body.set('client_secret', client.clientSecret);
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetcher(ENDPOINTS[client.kind].token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new OAuthError('failed', `the sign-in server cannot be reached (${error instanceof Error ? error.message : String(error)})`);
  }
  let data: Record<string, unknown> = {};
  try {
    const parsed = await response.json();
    if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
  } catch {
    // not JSON: handled below
  }
  if (response.status >= 400 || typeof data.access_token !== 'string') {
    const code = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
    const said = typeof data.error_description === 'string' ? data.error_description.split('\n')[0]?.slice(0, 200) : '';
    // invalid_grant: the refresh token was revoked, expired (Google's 7 days in Testing) or used up.
    const refused = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'interaction_required', 'consent_required'].includes(code);
    throw new OAuthError(refused ? 'refused' : 'failed', `${code}${said ? `: ${said}` : ''}`);
  }
  const expires = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in ?? 3600);
  return {
    accessToken: data.access_token,
    expiresIn: Number.isFinite(expires) && expires > 0 ? expires : 3600,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
  };
}

export function exchangeCode(client: ClientConfig, code: string, verifier: string, redirectUri: string, scopes: string[], fetcher: FetchLike): Promise<Tokens> {
  const form: Record<string, string> = { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri };
  if (client.kind === 'microsoft') form.scope = scopes.join(' ');
  return tokenRequest(client, form, fetcher);
}

export function refresh(client: ClientConfig, refreshToken: string, scopes: string[], fetcher: FetchLike): Promise<Tokens> {
  const form: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken };
  if (client.kind === 'microsoft') form.scope = scopes.join(' ');
  return tokenRequest(client, form, fetcher);
}

// ---------------------------------------------------------------- the loopback redirect

export interface Redirect {
  /** The redirect URI to give the provider. */
  uri: string;
  /** Resolves with the code, once the browser comes back with the right state. */
  code: Promise<string>;
  /** All the parameters the browser came back with (for the `iss` check of RFC 9207), once it has. */
  params(): URLSearchParams | null;
  close(): void;
}

export function listenForCode(kind: OAuthKind, state: string, timeoutMs = 5 * 60_000): Promise<Redirect> {
  return listenForRedirect({ host: ENDPOINTS[kind].redirectHost, path: '/', state, timeoutMs, again: 'Settings → Accounts' });
}

export interface RedirectOptions {
  host: '127.0.0.1' | 'localhost';
  /** The redirect URI's path, such as / or /callback. */
  path: string;
  state: string;
  timeoutMs?: number;
  /** Where to start the sign-in again, for the page a wrong answer gets. */
  again: string;
  /** A fixed port, for a provider that compares the redirect with the registered one exactly; else any free one. */
  port?: number;
}

/**
 * Listens on loopback for the browser's return. Answers only its own Host (so a web page cannot reach
 * it through DNS rebinding), only GET, and only once; closes after `timeoutMs`. An answer with another
 * state is turned away and the wait goes on, so a page that guesses the port cannot end the sign-in.
 */
export async function listenForRedirect(options: RedirectOptions): Promise<Redirect> {
  const { host, state, again } = options;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let returned: URLSearchParams | null = null;
  const servers: http.Server[] = [];
  let settle!: { resolve(code: string): void; reject(error: Error): void };
  const code = new Promise<string>((resolve, reject) => (settle = { resolve, reject }));
  code.catch(() => {});
  let done = false;
  let port = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (error: Error | null, value?: string): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    setTimeout(() => servers.forEach((s) => s.close()), 200).unref();
    if (error) settle.reject(error);
    else settle.resolve(value ?? '');
  };
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const allowed = new Set([`${host}:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
    const reply = (status: number, ok: boolean, title: string, message: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
      res.end(page({ ok, title, message }));
    };
    if (req.method !== 'GET' || !allowed.has(req.headers.host ?? '')) return reply(404, false, 'Not found', 'This address only finishes a sign-in to AEL.');
    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    if (url.pathname !== options.path || (!url.searchParams.has('code') && !url.searchParams.has('error'))) {
      return reply(404, false, 'Not found', 'This address only finishes a sign-in to AEL.');
    }
    if (done) return reply(410, false, 'Already done', 'You can close this tab.');
    if (url.searchParams.get('state') !== state) {
      return reply(400, false, 'Sign-in not accepted', `This answer is not for the sign-in AEL started. Start it again in ${again}.`);
    }
    returned = url.searchParams;
    const error = url.searchParams.get('error');
    if (error) {
      reply(200, false, 'Sign-in cancelled', 'AEL did not get access. You can close this tab.');
      const said = (url.searchParams.get('error_description') ?? '').split('\n')[0]?.slice(0, 200);
      return finish(new OAuthError(error === 'access_denied' ? 'cancelled' : 'refused', `${error}${said ? `: ${said}` : ''}`));
    }
    reply(200, true, 'Signed in', 'AEL can now use this account. You can close this tab and go back to AEL.');
    finish(null, url.searchParams.get('code') ?? '');
  };
  const first = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    first.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'EADDRINUSE' && options.port
          ? new OAuthError('failed', `port ${options.port} on this computer is in use by another program, and the sign-in needs it: close that program and try again`)
          : error,
      ),
    );
    first.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  servers.push(first);
  port = (first.address() as AddressInfo).port;
  if (host === 'localhost') {
    // A browser may try ::1 for localhost first: listen there too when the system has IPv6.
    const second = http.createServer(handler);
    await new Promise<void>((resolve) => {
      second.once('error', () => resolve());
      second.listen(port, '::1', () => {
        servers.push(second);
        resolve();
      });
    });
  }
  timer = setTimeout(() => finish(new OAuthError('cancelled', 'the sign-in was not finished in the browser in time')), timeoutMs);
  timer.unref();
  return {
    uri: `http://${host}:${port}${options.path === '/' ? '' : options.path}`,
    code,
    params: () => returned,
    close: () => finish(new OAuthError('cancelled', 'the sign-in was cancelled')),
  };
}
