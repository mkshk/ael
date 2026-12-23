// A fake Supabase Auth server (and the delete-account Edge Function) for the sign-in tests
// (plan M4a: "Tests use a fake auth server"). It speaks the parts of the Auth API that
// @supabase/auth-js uses for email sign-in with PKCE, closely enough for the real client:
//
//   GET  /auth/v1/health
//   POST /auth/v1/otp?redirect_to=...           sends the "email" (kept in a mailbox here)
//   GET  /auth/v1/verify?token=...&redirect_to= the link in the email: redirects with ?code=
//   POST /auth/v1/token?grant_type=pkce         code + verifier -> session
//   POST /auth/v1/token?grant_type=refresh_token
//   POST /auth/v1/verify                        the code from the email -> session
//   GET  /auth/v1/user
//   POST /auth/v1/logout
//   POST /functions/v1/delete-account
//
// Tests drive it in-process: read the mailbox, follow a link, revoke sessions, take it offline.
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_PUBLISHABLE_KEY = 'sb_publishable_fake_0123456789abcdef';

export interface Mail {
  email: string;
  /** The link in the email (to this server's /verify). */
  link: string;
  code: string;
  redirectTo: string;
  sentAt: number;
}

interface User {
  id: string;
  email: string;
  createdAt: string;
}

interface Flow {
  email: string;
  challenge: string | null;
  method: string | null;
  linkToken: string;
  otp: string;
  redirectTo: string;
  sentAt: number;
  used: boolean;
  authCode: string | null;
}

interface Session {
  userId: string;
  refreshToken: string;
  accessToken: string;
  revoked: boolean;
}

export interface FakeSupabaseOptions {
  /** Minimum time between two emails to one address (Supabase: 60 s). Default 0 for tests. */
  resendMs?: number;
  /** Link and code lifetime. Default one hour. */
  otpMs?: number;
  accessTokenSeconds?: number;
  now?: () => number;
}

const b64url = (data: Buffer | string): string => Buffer.from(data).toString('base64url');

function fakeJwt(userId: string, email: string, expiresAt: number): string {
  const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'fake' }));
  const payload = b64url(JSON.stringify({ sub: userId, email, role: 'authenticated', aud: 'authenticated', exp: expiresAt }));
  return `${header}.${payload}.${b64url(randomBytes(32))}`;
}

export class FakeSupabase {
  private server: http.Server | null = null;
  private portNumber = 0;
  private readonly users = new Map<string, User>(); // by email
  private readonly flows: Flow[] = [];
  private readonly sessions: Session[] = [];
  private readonly mailbox = new Map<string, Mail[]>();
  private readonly opts: Required<Omit<FakeSupabaseOptions, 'now'>> & { now: () => number };
  /** Every request: method and path (no query), for assertions. */
  readonly requests: { method: string; path: string; apikey: string | null; authorization: string | null }[] = [];
  readonly deletedUsers: string[] = [];
  /** False: the delete-account function is not deployed (404). */
  functionDeployed = true;
  /** Answer every request with this HTTP status (a broken or paused service). */
  failWith: number | null = null;

  constructor(options: FakeSupabaseOptions = {}) {
    this.opts = {
      resendMs: options.resendMs ?? 0,
      otpMs: options.otpMs ?? 60 * 60_000,
      accessTokenSeconds: options.accessTokenSeconds ?? 3600,
      now: options.now ?? (() => Date.now()),
    };
  }

  get url(): string {
    return `http://127.0.0.1:${this.portNumber}`;
  }

  async start(port = 0): Promise<this> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.portNumber = (server.address() as AddressInfo).port;
    return this;
  }

  /** Stops listening (connections are refused, as when offline). `start()` again with the same port. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async goOffline(): Promise<void> {
    await this.stop();
  }

  async goOnline(): Promise<void> {
    if (!this.server) await this.start(this.portNumber);
  }

  // ------------------------------------------------------------------ test controls

  mail(email: string): Mail | null {
    const list = this.mailbox.get(email.toLowerCase());
    return list?.[list.length - 1] ?? null;
  }

  mails(email: string): Mail[] {
    return [...(this.mailbox.get(email.toLowerCase()) ?? [])];
  }

  userId(email: string): string | null {
    return this.users.get(email.toLowerCase())?.id ?? null;
  }

  /** Opens the link in the newest email as a browser would, without following the last redirect. */
  async followLink(email: string): Promise<string> {
    const mail = this.mail(email);
    if (!mail) throw new Error(`no email for ${email}`);
    const response = await fetch(mail.link, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (!location) throw new Error(`the link did not redirect (HTTP ${response.status})`);
    return location;
  }

  /** Ends every session of the account (as "sign out everywhere", or an admin, would). */
  revokeAll(email: string): void {
    const id = this.userId(email);
    for (const s of this.sessions) if (s.userId === id) s.revoked = true;
  }

  activeSessions(email: string): number {
    const id = this.userId(email);
    return this.sessions.filter((s) => s.userId === id && !s.revoked).length;
  }

  // ------------------------------------------------------------------ the API

  private user(email: string, create: boolean): User | null {
    const key = email.toLowerCase();
    let user = this.users.get(key) ?? null;
    if (!user && create) {
      user = { id: randomUUID(), email: key, createdAt: new Date(this.opts.now()).toISOString() };
      this.users.set(key, user);
    }
    return user;
  }

  private session(user: User): Record<string, unknown> {
    const expiresAt = Math.floor(this.opts.now() / 1000) + this.opts.accessTokenSeconds;
    const s: Session = { userId: user.id, refreshToken: b64url(randomBytes(24)), accessToken: fakeJwt(user.id, user.email, expiresAt), revoked: false };
    this.sessions.push(s);
    return {
      access_token: s.accessToken,
      token_type: 'bearer',
      expires_in: this.opts.accessTokenSeconds,
      expires_at: expiresAt,
      refresh_token: s.refreshToken,
      user: this.userJson(user),
    };
  }

  private userJson(user: User): Record<string, unknown> {
    return {
      id: user.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: user.email,
      email_confirmed_at: user.createdAt,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: {},
      identities: [],
      created_at: user.createdAt,
      updated_at: user.createdAt,
    };
  }

  private bySession(req: http.IncomingMessage): { session: Session; user: User } | null {
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const session = this.sessions.find((s) => s.accessToken === token && !s.revoked);
    if (!session) return null;
    const user = [...this.users.values()].find((u) => u.id === session.userId);
    return user ? { session, user } : null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : null;
    this.requests.push({ method: req.method ?? '', path: url.pathname, apikey, authorization: req.headers.authorization ?? null });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Record<string, unknown> = {};
    try {
      body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const json = (status: number, value: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'X-Supabase-Api-Version': '2024-01-01' });
      res.end(JSON.stringify(value));
    };
    const fail = (status: number, code: string, msg: string): void => json(status, { code, error_code: code, msg, message: msg });

    if (this.failWith !== null) {
      fail(this.failWith, 'unexpected_failure', 'the fake service is failing on purpose');
      return;
    }
    // The links in emails are opened by a browser, which sends no apikey.
    const isLink = req.method === 'GET' && url.pathname === '/auth/v1/verify';
    if (!isLink && apikey !== FAKE_PUBLISHABLE_KEY) {
      fail(401, 'no_api_key', 'No API key found in request');
      return;
    }

    const now = this.opts.now();
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /auth/v1/health':
        return json(200, { version: 'fake', name: 'GoTrue', description: 'a fake for the tests' });
      case 'POST /auth/v1/otp': {
        const email = typeof body.email === 'string' ? body.email.toLowerCase() : '';
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(400, 'email_address_invalid', 'Email address is invalid');
        const last = this.mail(email);
        if (last && now - last.sentAt < this.opts.resendMs) return fail(429, 'over_email_send_rate_limit', 'email rate limit exceeded');
        this.user(email, body.create_user !== false);
        const redirectTo = url.searchParams.get('redirect_to') ?? '';
        const flow: Flow = {
          email,
          challenge: typeof body.code_challenge === 'string' ? body.code_challenge : null,
          method: typeof body.code_challenge_method === 'string' ? body.code_challenge_method : null,
          linkToken: b64url(randomBytes(16)),
          otp: String(randomInt(0, 1_000_000)).padStart(6, '0'),
          redirectTo,
          sentAt: now,
          used: false,
          authCode: null,
        };
        // A new email makes the earlier ones invalid, as in Supabase.
        for (const f of this.flows) if (f.email === email) f.used = true;
        this.flows.push(flow);
        const link = `${this.url}/auth/v1/verify?token=${flow.linkToken}&type=magiclink&redirect_to=${encodeURIComponent(redirectTo)}`;
        const list = this.mailbox.get(email) ?? [];
        list.push({ email, link, code: flow.otp, redirectTo, sentAt: now });
        this.mailbox.set(email, list);
        return json(200, {});
      }
      case 'GET /auth/v1/verify': {
        const flow = this.flows.find((f) => f.linkToken === url.searchParams.get('token'));
        const target = new URL(url.searchParams.get('redirect_to') || flow?.redirectTo || this.url);
        if (!flow || flow.used || now - flow.sentAt > this.opts.otpMs) {
          target.searchParams.set('error', 'access_denied');
          target.searchParams.set('error_code', 'otp_expired');
          target.searchParams.set('error_description', 'Email link is invalid or has expired');
        } else {
          flow.used = true;
          flow.authCode = randomUUID();
          target.searchParams.set('code', flow.authCode);
        }
        res.writeHead(303, { Location: target.href });
        res.end();
        return;
      }
      case 'POST /auth/v1/token': {
        const grant = url.searchParams.get('grant_type');
        if (grant === 'pkce') {
          const flow = this.flows.find((f) => f.authCode !== null && f.authCode === body.auth_code);
          if (!flow) return fail(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
          const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
          const expected = flow.method === 's256' ? b64url(createHash('sha256').update(verifier).digest()) : verifier;
          if (!flow.challenge || expected !== flow.challenge) return fail(400, 'bad_code_verifier', 'code challenge does not match previously saved code verifier');
          flow.authCode = null;
          const user = this.user(flow.email, false);
          return user ? json(200, this.session(user)) : fail(404, 'user_not_found', 'User not found');
        }
        if (grant === 'refresh_token') {
          const session = this.sessions.find((s) => s.refreshToken === body.refresh_token);
          if (!session || session.revoked) return fail(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
          const user = [...this.users.values()].find((u) => u.id === session.userId);
          if (!user) return fail(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
          session.revoked = true; // rotation
          return json(200, this.session(user));
        }
        return fail(400, 'validation_failed', 'unsupported grant_type');
      }
      case 'POST /auth/v1/verify': {
        const email = typeof body.email === 'string' ? body.email.toLowerCase() : '';
        const flow = [...this.flows].reverse().find((f) => f.email === email);
        // One use, shared with the link: once either is used, both are spent (as in Supabase).
        if (!flow || flow.used || now - flow.sentAt > this.opts.otpMs || flow.otp !== body.token || body.type !== 'email') {
          return fail(403, 'otp_expired', 'Token has expired or is invalid');
        }
        flow.used = true;
        const user = this.user(email, false);
        return user ? json(200, this.session(user)) : fail(403, 'otp_expired', 'Token has expired or is invalid');
      }
      case 'GET /auth/v1/user': {
        const found = this.bySession(req);
        return found ? json(200, this.userJson(found.user)) : fail(403, 'bad_jwt', 'invalid JWT');
      }
      case 'POST /auth/v1/logout': {
        const found = this.bySession(req);
        if (found) found.session.revoked = true;
        res.writeHead(204);
        res.end();
        return;
      }
      case 'POST /functions/v1/delete-account': {
        if (!this.functionDeployed) return fail(404, 'not_found', 'Requested function was not found');
        const found = this.bySession(req);
        if (!found) return fail(401, 'invalid_jwt', 'Invalid JWT');
        this.users.delete(found.user.email);
        this.deletedUsers.push(found.user.id);
        for (const s of this.sessions) if (s.userId === found.user.id) s.revoked = true;
        return json(200, { deleted: true });
      }
      default:
        return fail(404, 'not_found', `no route ${route}`);
    }
  }
}
