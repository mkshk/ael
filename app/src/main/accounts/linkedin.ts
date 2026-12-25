// Settings → LinkedIn (docs/decisions/0015, item 3): posting to the person's own profile with the
// official Posts API, after they sign in.
//
// - The client ID is entered in Settings: AEL's own, once LinkedIn enables PKCE for AEL's app, or the
//   person's own developer app with "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect".
// - Sign-in is LinkedIn's native PKCE flow in the system browser with a loopback redirect
//   (http://127.0.0.1:<port>), and asks for `openid profile w_member_social`. No client secret.
// - The access token (60 days; LinkedIn gives refresh tokens only to some partners) and the member's id
//   from OpenID Connect's userinfo are kept in the key store (Electron safeStorage). The engine asks for
//   them for each post over GET /v1/accounts/jobs ({op: "token", kind: "linkedin"}); the renderer never
//   sees the token.
// - Signing out deletes them and tells the engine to drop its copy.
import { z } from 'zod';
import type { IpcResult } from '../../shared/ipc';
import type { LinkedInInfo } from '../../shared/linkedin';
import type { KeyStore } from '../cloud/cloud';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import { listenForRedirect, OAuthError, pkce } from './oauth';

export const LINKEDIN_AUTHORIZE = 'https://www.linkedin.com/oauth/native-pkce/authorization';
export const LINKEDIN_TOKEN = 'https://www.linkedin.com/oauth/v2/accessToken';
export const LINKEDIN_USERINFO = 'https://api.linkedin.com/v2/userinfo';
export const LINKEDIN_SCOPES = ['openid', 'profile', 'w_member_social'];
const CLIENT_KEY = 'linkedin:client';
const TOKEN_KEY = 'linkedin:token';

export class LinkedInError extends Error {
  constructor(
    readonly code: 'bad_request' | 'no_client' | 'sign_in',
    message: string,
  ) {
    super(message);
  }
}

export type LinkedInFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface LinkedInDeps {
  keys: KeyStore;
  fetch: LinkedInFetch;
  openExternal(url: string): Promise<void>;
  /** Tells the engine to drop the token it holds (POST /v1/accounts/forget {"linkedin": true}). */
  forgetInEngine(): Promise<void>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: LinkedInInfo): void;
  now?: () => number;
}

const SavedSchema = z.object({ token: z.string().min(10).max(8192), expiresAt: z.number(), member: z.string().min(1).max(200), name: z.string().max(200).nullable() }).strict();
type Saved = z.infer<typeof SavedSchema>;
/** LinkedIn's client IDs are short letters and digits. */
const CLIENT_ID = /^[A-Za-z0-9_-]{6,100}$/;

export const LinkedInJobSchema = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  op: z.literal('token'),
  kind: z.literal('linkedin'),
  fresh: z.boolean().optional(),
});
export type LinkedInJob = z.infer<typeof LinkedInJobSchema>;

export function linkedInAuthorizeUrl(clientId: string, redirectUri: string, state: string, challenge: string): string {
  const url = new URL(LINKEDIN_AUTHORIZE);
  for (const [key, value] of Object.entries({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope: LINKEDIN_SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

export class LinkedInManager {
  private signing: { close(): void } | null = null;

  constructor(private readonly deps: LinkedInDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private saved(): Saved | null {
    try {
      const raw = this.deps.keys.get(TOKEN_KEY);
      return raw ? SavedSchema.parse(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  private clientId(): string | null {
    try {
      const id = this.deps.keys.get(CLIENT_KEY);
      return id && CLIENT_ID.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  info(): LinkedInInfo {
    const saved = this.saved();
    return {
      clientId: this.clientId(),
      signedIn: !!saved && saved.expiresAt > this.now(),
      name: saved?.name ?? null,
      expiresAt: saved ? new Date(saved.expiresAt).toISOString() : null,
      expired: !!saved && saved.expiresAt <= this.now(),
    };
  }

  private changed(): LinkedInInfo {
    const info = this.info();
    this.deps.emit(info);
    return info;
  }

  /** Saves the client ID (not a secret); a different one signs out, since the token belongs to the old app. */
  async setClientId(id: string | null): Promise<LinkedInInfo> {
    const value = id?.trim() ?? '';
    if (value && !CLIENT_ID.test(value)) throw new LinkedInError('bad_request', 'A LinkedIn client ID is letters and digits, as the app\u2019s Auth tab shows it.');
    const before = this.clientId();
    if (value) this.deps.keys.set(CLIENT_KEY, value);
    else this.deps.keys.delete(CLIENT_KEY);
    if (before !== (value || null) && this.saved()) await this.signOut(false);
    this.deps.log.info('linkedin', value ? 'saved the LinkedIn client ID (a click in Settings)' : 'removed the LinkedIn client ID (a click in Settings)');
    return this.changed();
  }

  /** Opens LinkedIn's sign-in in the browser and waits for it. */
  async signIn(): Promise<LinkedInInfo> {
    const clientId = this.clientId();
    if (!clientId) throw new LinkedInError('no_client', 'Enter the client ID of your LinkedIn app first.');
    this.signing?.close();
    const proof = pkce();
    const state = pkce().verifier.slice(0, 32);
    const redirect = await listenForRedirect({ host: '127.0.0.1', path: '/', state, timeoutMs: 5 * 60_000, again: 'Settings → LinkedIn' });
    this.signing = redirect;
    try {
      this.deps.log.info('linkedin', 'opening the LinkedIn sign-in in the browser');
      await this.deps.openExternal(linkedInAuthorizeUrl(clientId, redirect.uri, state, proof.challenge));
      const code = await redirect.code;
      const token = await this.exchange(clientId, code, proof.verifier, redirect.uri);
      const who = await this.userinfo(token.accessToken);
      const saved: Saved = { token: token.accessToken, expiresAt: this.now() + token.expiresIn * 1000, member: who.sub, name: who.name };
      this.deps.keys.set(TOKEN_KEY, JSON.stringify(saved));
      await this.deps.forgetInEngine().catch(() => {});
      this.deps.log.info('linkedin', `signed in to LinkedIn; the sign-in lasts until ${new Date(saved.expiresAt).toISOString().slice(0, 10)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('linkedin', `the LinkedIn sign-in did not finish: ${message}`);
      throw new LinkedInError('sign_in', error instanceof OAuthError && error.code === 'cancelled' ? 'The sign-in was cancelled.' : `The sign-in did not finish: ${message}`);
    } finally {
      redirect.close();
      this.signing = null;
    }
    return this.changed();
  }

  cancelSignIn(): void {
    this.signing?.close();
  }

  async signOut(emit = true): Promise<LinkedInInfo> {
    this.deps.keys.delete(TOKEN_KEY);
    await this.deps.forgetInEngine().catch(() => {});
    this.deps.log.info('linkedin', 'signed out of LinkedIn');
    return emit ? this.changed() : this.info();
  }

  private async exchange(clientId: string, code: string, verifier: string, redirectUri: string): Promise<{ accessToken: string; expiresIn: number }> {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
    let response: Awaited<ReturnType<LinkedInFetch>>;
    try {
      response = await this.deps.fetch(LINKEDIN_TOKEN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new OAuthError('failed', `LinkedIn cannot be reached (${error instanceof Error ? error.message : String(error)})`);
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status >= 400 || typeof data.access_token !== 'string') {
      const code = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
      const said = typeof data.error_description === 'string' ? data.error_description.slice(0, 200) : '';
      throw new OAuthError('refused', `${code}${said ? `: ${said}` : ''}`);
    }
    const expires = Number(data.expires_in ?? 0);
    return { accessToken: data.access_token, expiresIn: Number.isFinite(expires) && expires > 0 ? Math.min(expires, 366 * 86_400) : 60 * 86_400 };
  }

  private async userinfo(token: string): Promise<{ sub: string; name: string | null }> {
    let response: Awaited<ReturnType<LinkedInFetch>>;
    try {
      response = await this.deps.fetch(LINKEDIN_USERINFO, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new OAuthError('failed', `LinkedIn cannot be reached (${error instanceof Error ? error.message : String(error)})`);
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status >= 400 || typeof data.sub !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(data.sub)) {
      throw new OAuthError('refused', `LinkedIn did not say who signed in (HTTP ${response.status}); the app needs "Sign In with LinkedIn using OpenID Connect"`);
    }
    return { sub: data.sub, name: typeof data.name === 'string' ? data.name.slice(0, 200) : null };
  }

  /** The answer to the engine's token job: the token and the member's id, or why there is none. */
  tokenAnswer(_job: LinkedInJob): unknown {
    const saved = this.saved();
    if (!saved) return { error: { code: 'not_signed_in', message: 'sign in to LinkedIn in Settings → LinkedIn' } };
    const left = Math.floor((saved.expiresAt - this.now()) / 1000);
    if (left <= 60) {
      void Promise.resolve().then(() => this.changed());
      return { error: { code: 'expired', message: 'the LinkedIn sign-in has run out (it lasts 60 days): sign in again in Settings → LinkedIn' } };
    }
    return { access_token: saved.token, expires_in: left, member: saved.member };
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof LinkedInError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** Settings → LinkedIn. Saving the client ID and signing in (it opens the browser) need a click or key press just before. */
export function linkedinHandlers(linkedin: LinkedInManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: () => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      if (!presence.consume(sender.id)) {
        log.warn('linkedin', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work();
    });
  return {
    linkedinInfo: () => guard(() => linkedin.info()),
    linkedinSetClient: ({ sender }: InvokeContext, id: string | null) => withPresence(sender, 'change the LinkedIn client ID', () => linkedin.setClientId(id)),
    linkedinSignIn: ({ sender }: InvokeContext) => withPresence(sender, 'start the LinkedIn sign-in', () => linkedin.signIn()),
    linkedinCancelSignIn: () => guard(() => (linkedin.cancelSignIn(), null)),
    linkedinSignOut: () => guard(() => linkedin.signOut()),
  };
}
