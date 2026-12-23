// Sign-in (plan M4a; D7 and D12; docs/desktop-app.md, "Accounts"; docs/decisions/0007).
//
// Supabase's auth client (auth-js, the auth part of supabase-js) runs here in the main process
// with PKCE; the renderer only ever sees AuthView. Sign-in is by email link (D12):
// 1. sendLink: Supabase emails a link. Its redirect goes to the website's /auth/callback page
//    (which opens ael://auth/callback) or, without a website, straight to the loopback address.
// 2. The link comes back as a deep link or to the loopback address (handleCallback), or the
//    person types the code from the email (verifyCode). Either way the session is saved.
// 3. Each account gets a profile of its own, named by its Supabase user id.
//
// Offline (D7): after one sign-in online the app works offline. It asks Supabase to confirm the
// session at start and every few hours. A network failure leaves the person signed in; once 30
// days pass without a confirmation the profile closes until the service confirms it again or the
// person signs in afresh. A refusal from Supabase (session revoked, account deleted) signs out.
// Signing out never deletes local data.
import {
  AuthClient,
  isAuthApiError,
  isAuthError,
  isAuthPKCECodeVerifierMissingError,
  isAuthRetryableFetchError,
  type GoTrueClient,
  type Session,
  type User,
} from '@supabase/auth-js';
import type { AuthView, SignOutReason, SitePage } from '../../shared/auth';
import { EmailSchema, OtpCodeSchema } from '../../shared/auth';
import type { AuthCallback } from './callback';
import { CALLBACK_PATH } from './callback';
import type { AuthConfig } from './config';
import type { CallbackOutcome, LoopbackLike } from './loopback';
import type { Registrar } from './registrar';
import type { Account, AuthStore } from './store';

export const GRACE_MS = 30 * 24 * 60 * 60 * 1000;
export const RESEND_MS = 60_000;
const VERIFY_EVERY_MS = 4 * 60 * 60 * 1000;
const CHECK_GRACE_EVERY_MS = 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
/** The profile of a build without sign-in, and of everything made before M4. */
export const DEFAULT_PROFILE = 'default';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class AuthError extends Error {
  override name = 'AuthError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface AuthDeps {
  config: AuthConfig | null;
  store: AuthStore;
  fetch: typeof fetch;
  /** A new loopback listener; it calls back with each sign-in link it receives. */
  loopback: (onCallback: (callback: AuthCallback) => Promise<CallbackOutcome>) => LoopbackLike;
  registrar: Registrar;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** The view changed (for the renderer). */
  onChange: (view: AuthView) => void;
  /** The active profile changed: null closes it (signed out, or past the offline limit). */
  onProfile: (profile: string | null) => Promise<void> | void;
  now?: () => Date;
}

type Phase = 'signed-out' | 'sending' | 'waiting' | 'verifying' | 'signed-in';

const OFFLINE = new AuthError('offline', 'AEL could not reach the sign-in service. Check your internet connection and try again.');

/** auth-js's fetch with a time limit, so a dead network cannot hang a sign-in. */
function withTimeout(fetcher: typeof fetch): typeof fetch {
  return (input, init) => fetcher(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

export class AuthManager {
  private readonly client: GoTrueClient | null;
  private readonly now: () => Date;
  private phase: Phase = 'signed-out';
  private reason: SignOutReason | null = null;
  private connection: 'online' | 'offline' | 'checking' = 'checking';
  private pending: { email: string; sentAt: Date; resendAt: Date } | null = null;
  private error: { code: string; message: string } | null = null;
  private profile: string | null = null;
  private loopback: LoopbackLike | null = null;
  private timers: NodeJS.Timeout[] = [];
  /** Serializes the operations that change the session. */
  private queue: Promise<unknown> = Promise.resolve();
  private usedCodes = new Set<string>();

  constructor(private readonly deps: AuthDeps) {
    this.now = deps.now ?? (() => new Date());
    this.client = deps.config
      ? new AuthClient({
          url: `${deps.config.url}/auth/v1`,
          headers: { apikey: deps.config.publishableKey },
          storageKey: 'ael-auth',
          storage: deps.store.session,
          autoRefreshToken: false,
          persistSession: true,
          detectSessionInUrl: false,
          flowType: 'pkce',
          fetch: withTimeout(deps.fetch),
        })
      : null;
  }

  get configured(): boolean {
    return this.client !== null;
  }

  /** The profile the engine runs with, or null while nobody is signed in. */
  activeProfile(): string | null {
    return this.profile;
  }

  view(): AuthView {
    const account = this.client ? this.deps.store.account() : null;
    const state = !this.client ? 'unconfigured' : this.phase;
    return {
      configured: this.client !== null,
      state,
      reason: state === 'signed-out' ? this.reason : null,
      account:
        account && (state === 'signed-in' || this.reason === 'expired')
          ? {
              email: account.email,
              userId: account.userId,
              lastVerifiedAt: account.lastVerifiedAt,
              graceEndsAt: new Date(Date.parse(account.lastVerifiedAt) + GRACE_MS).toISOString(),
              connection: this.connection,
            }
          : null,
      pending: this.pending
        ? { email: this.pending.email, sentAt: this.pending.sentAt.toISOString(), resendAt: this.pending.resendAt.toISOString() }
        : null,
      error: this.error,
      keychain: this.deps.store.protected,
      site: this.deps.config?.site ?? null,
    };
  }

  /** A page of the website, for the links in the app; null without a website. */
  siteUrl(page: SitePage): string | null {
    const site = this.deps.config?.site;
    return site ? `${site}/${page}` : null;
  }

  private changed(): void {
    this.deps.onChange(this.view());
  }

  private async setProfile(profile: string | null): Promise<void> {
    if (profile === this.profile) return;
    this.profile = profile;
    await this.deps.onProfile(profile);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private withinGrace(account: Account): boolean {
    return this.now().getTime() - Date.parse(account.lastVerifiedAt) < GRACE_MS;
  }

  // ------------------------------------------------------------------ start and checks

  /** Opens the profile: "default" without sign-in, the account's own if it is still within the offline limit. */
  async start(): Promise<void> {
    if (!this.client) {
      await this.setProfile(DEFAULT_PROFILE);
      this.changed();
      return;
    }
    const account = this.deps.store.account();
    if (account && this.withinGrace(account)) {
      this.phase = 'signed-in';
      this.connection = 'checking';
      await this.setProfile(account.userId);
    } else if (account) {
      this.phase = 'signed-out';
      this.reason = 'expired';
      this.connection = 'checking';
    }
    this.changed();
    if (account) void this.verify();
    this.timers.push(setInterval(() => void this.verify(), VERIFY_EVERY_MS), setInterval(() => void this.checkGrace(), CHECK_GRACE_EVERY_MS));
    for (const timer of this.timers) timer.unref();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    this.loopback?.stop();
    this.loopback = null;
  }

  /** Past the offline limit: the profile closes until the service confirms the session. */
  private async checkGrace(): Promise<void> {
    const account = this.deps.store.account();
    if (!account || this.phase !== 'signed-in' || this.withinGrace(account)) return;
    this.deps.log('warn', 'no confirmation from the sign-in service for 30 days; closing the profile until it confirms the session');
    this.phase = 'signed-out';
    this.reason = 'expired';
    await this.setProfile(null);
    this.changed();
  }

  /**
   * Whether the sign-in service answers at all. auth-js retries a failed token refresh with
   * back-off for up to 30 seconds, so a quick look first keeps "offline" quick to notice.
   */
  private async reachable(): Promise<boolean> {
    const config = this.deps.config;
    if (!config) return false;
    try {
      const response = await this.deps.fetch(`${config.url}/auth/v1/health`, {
        headers: { apikey: config.publishableKey },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      return response.status < 500;
    } catch {
      return false;
    }
  }

  /** Asks Supabase to confirm the session (a token refresh). */
  verify(): Promise<void> {
    return this.serial(async () => {
      const client = this.client;
      const account = this.deps.store.account();
      if (!client || !account || (this.phase !== 'signed-in' && this.reason !== 'expired')) return;
      this.connection = 'checking';
      this.changed();
      if (!(await this.reachable())) {
        this.deps.log('info', 'the sign-in service is unreachable; staying signed in offline');
        this.connection = 'offline';
        this.changed();
        await this.checkGrace();
        return;
      }
      const { data, error } = await client.refreshSession();
      if (!error && data.session && data.user) {
        await this.confirmed(data.user, account);
        return;
      }
      if (error && (isAuthRetryableFetchError(error) || !isAuthError(error))) {
        this.deps.log('info', `the sign-in service is unreachable (${error.message}); staying signed in offline`);
        this.connection = 'offline';
        this.changed();
        await this.checkGrace();
        return;
      }
      // Supabase refused the session: revoked, signed out elsewhere with "everywhere", or the account is gone.
      this.deps.log('warn', `the sign-in service refused the session (${error ? error.message : 'no session'}); signing out, local data stays`);
      await this.forget('revoked');
    });
  }

  private async confirmed(user: User, account: Account): Promise<void> {
    if (user.id !== account.userId) {
      // Cannot happen with Supabase; if it did, the session belongs to another account.
      await this.forget('revoked');
      return;
    }
    const now = this.now().toISOString();
    this.deps.store.setAccount({ ...account, email: user.email ?? account.email, lastVerifiedAt: now });
    this.connection = 'online';
    const reopened = this.phase !== 'signed-in';
    this.phase = 'signed-in';
    this.reason = null;
    if (reopened) this.deps.log('info', 'the sign-in service confirmed the session; the profile is open again');
    await this.setProfile(user.id);
    this.changed();
  }

  // ------------------------------------------------------------------ signing in

  /** Emails a sign-in link (and code). The app listens for the link meanwhile. */
  sendLink(rawEmail: string): Promise<AuthView> {
    return this.serial(async () => {
      const client = this.requireClient();
      const parsed = EmailSchema.safeParse(rawEmail);
      if (!parsed.success) throw new AuthError('bad_email', 'Enter a valid email address.');
      const email = parsed.data;
      if (this.phase === 'signed-in') throw new AuthError('signed_in', 'You are already signed in.');
      if (this.pending && this.pending.email === email && this.now() < this.pending.resendAt) {
        throw new AuthError('too_soon', 'Wait a minute before asking for another email.');
      }
      this.phase = 'sending';
      this.error = null;
      this.changed();
      try {
        const port = await this.listen();
        try {
          this.deps.registrar.register();
        } catch (error) {
          this.deps.log('warn', `could not register ael:// links: ${String(error)}`);
        }
        const site = this.deps.config?.site;
        const emailRedirectTo = site ? `${site}${CALLBACK_PATH}?lb=${port}` : `http://127.0.0.1:${port}${CALLBACK_PATH}`;
        const { error } = await client.signInWithOtp({ email, options: { emailRedirectTo, shouldCreateUser: true } });
        if (error) throw sendError(error);
        const sentAt = this.now();
        this.pending = { email, sentAt, resendAt: new Date(sentAt.getTime() + RESEND_MS) };
        this.phase = 'waiting';
        this.reason = null;
        this.deps.log('info', 'sent a sign-in email');
        this.changed();
        return this.view();
      } catch (error) {
        this.phase = this.pending ? 'waiting' : 'signed-out';
        if (!this.pending) this.stopListening();
        const failure = error instanceof AuthError ? error : new AuthError('failed', `Could not send the email: ${String(error)}`);
        this.error = { code: failure.code, message: failure.message };
        this.changed();
        throw failure;
      }
    });
  }

  private async listen(): Promise<number> {
    if (!this.loopback) {
      this.loopback = this.deps.loopback((callback) => this.handleCallback(callback, 'loopback'));
    }
    return this.loopback.start();
  }

  private stopListening(): void {
    this.loopback?.stop();
    this.loopback = null;
  }

  /** A sign-in link came back (deep link or loopback). */
  handleCallback(callback: AuthCallback, source: 'deep-link' | 'loopback'): Promise<CallbackOutcome> {
    return this.serial(async () => {
      const client = this.client;
      if (!client) return { ok: false, title: 'Sign-in is off', message: 'This build of AEL has no sign-in.' };
      if (this.phase === 'signed-in') {
        return { ok: true, title: 'You are signed in', message: 'AEL is signed in. You can close this tab.' };
      }
      if (this.phase !== 'waiting' && this.phase !== 'verifying') {
        this.deps.log('warn', `ignored a sign-in link (${source}): no sign-in was waiting`);
        return { ok: false, title: 'No sign-in is waiting', message: 'Open AEL and ask for a new sign-in email.' };
      }
      if (callback.kind === 'error') {
        const failure = linkError(callback.code);
        this.error = { code: failure.code, message: failure.message };
        this.changed();
        return { ok: false, title: 'This link did not work', message: failure.message };
      }
      if (this.usedCodes.has(callback.code)) {
        return { ok: false, title: 'Link already used', message: 'This link was already used. Go back to AEL.' };
      }
      this.usedCodes.add(callback.code);
      this.phase = 'verifying';
      this.error = null;
      this.changed();
      const { data, error } = await client.exchangeCodeForSession(callback.code);
      if (error || !data.session) {
        const failure = exchangeError(error);
        this.phase = 'waiting';
        this.error = { code: failure.code, message: failure.message };
        this.deps.log('warn', `a sign-in link (${source}) failed: ${error?.message ?? 'no session'}`);
        this.changed();
        return { ok: false, title: 'This link did not work', message: failure.message };
      }
      await this.signedIn(data.session, source);
      return { ok: true, title: 'You are signed in', message: 'AEL is signed in. You can close this tab and go back to the app.' };
    });
  }

  /** The code from the sign-in email, typed into the app. */
  verifyCode(rawCode: string): Promise<AuthView> {
    return this.serial(async () => {
      const client = this.requireClient();
      if (!this.pending || (this.phase !== 'waiting' && this.phase !== 'verifying')) {
        throw new AuthError('not_waiting', 'Ask for a sign-in email first.');
      }
      const parsed = OtpCodeSchema.safeParse(rawCode);
      if (!parsed.success) throw new AuthError('bad_code', 'Enter the code from the email: 6 to 10 digits.');
      this.phase = 'verifying';
      this.error = null;
      this.changed();
      const { data, error } = await client.verifyOtp({ email: this.pending.email, token: parsed.data, type: 'email' });
      if (error || !data.session) {
        const failure = error && isAuthRetryableFetchError(error) ? OFFLINE : new AuthError('bad_code', 'That code is wrong or has expired. Check the newest email, or send a new one.');
        this.phase = 'waiting';
        this.error = { code: failure.code, message: failure.message };
        this.changed();
        throw failure;
      }
      await this.signedIn(data.session, 'code');
      return this.view();
    });
  }

  /** Stops waiting for the link. */
  cancel(): AuthView {
    if (this.phase === 'waiting' || this.phase === 'sending') {
      this.pending = null;
      this.phase = 'signed-out';
      this.error = null;
      this.stopListening();
      this.changed();
    }
    return this.view();
  }

  private async signedIn(session: Session, how: string): Promise<void> {
    const user = session.user;
    if (!UUID.test(user.id)) throw new AuthError('bad_response', 'The sign-in service sent an account id AEL does not understand.');
    const now = this.now().toISOString();
    this.deps.store.setAccount({ userId: user.id, email: user.email ?? this.pending?.email ?? '', signedInAt: now, lastVerifiedAt: now });
    this.pending = null;
    this.error = null;
    this.reason = null;
    this.phase = 'signed-in';
    this.connection = 'online';
    this.stopListening();
    this.deps.log('info', `signed in (${how})`);
    await this.setProfile(user.id);
    this.changed();
  }

  // ------------------------------------------------------------------ signing out

  /** Signs out on this computer. Local data stays; it is there again at the next sign-in. */
  signOut(): Promise<AuthView> {
    return this.serial(async () => {
      this.requireClient();
      await this.revokeHere();
      await this.forget('signed-out');
      return this.view();
    });
  }

  /** Best effort: tells Supabase to end this computer's session. */
  private async revokeHere(): Promise<void> {
    if (!this.client) return;
    try {
      const { error } = await this.client.signOut({ scope: 'local' });
      if (error) this.deps.log('info', `the sign-in service did not confirm the sign-out (${error.message}); signed out here anyway`);
    } catch (error) {
      this.deps.log('info', `could not reach the sign-in service to sign out (${String(error)}); signed out here anyway`);
    }
  }

  private async forget(reason: SignOutReason): Promise<void> {
    this.deps.store.clear();
    this.pending = null;
    this.error = null;
    this.phase = 'signed-out';
    this.reason = reason;
    this.stopListening();
    this.usedCodes.clear();
    this.deps.log('info', `signed out (${reason}); local data stays`);
    await this.setProfile(null);
    this.changed();
  }

  /**
   * Deletes the account on the sign-in service (the delete-account Edge Function, supabase/).
   * Local data stays: deleting it is a separate action (Reset, for now).
   */
  deleteAccount(): Promise<AuthView> {
    return this.serial(async () => {
      const client = this.requireClient();
      const config = this.deps.config as AuthConfig;
      if (this.phase !== 'signed-in') throw new AuthError('not_signed_in', 'Sign in first.');
      if (!(await this.reachable())) throw OFFLINE;
      const { data, error } = await client.refreshSession();
      if (error || !data.session) {
        if (error && (isAuthRetryableFetchError(error) || !isAuthError(error))) throw OFFLINE;
        await this.forget('revoked');
        throw new AuthError('revoked', 'Your session has ended. Sign in again to delete your account.');
      }
      let response: Response;
      try {
        response = await this.deps.fetch(`${config.url}/functions/v1/delete-account`, {
          method: 'POST',
          headers: { apikey: config.publishableKey, Authorization: `Bearer ${data.session.access_token}`, 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw OFFLINE;
      }
      if (response.status === 404) {
        throw new AuthError('not_available', 'Account deletion is not set up on this sign-in service yet. Its owner deploys it (supabase/SETUP.md).');
      }
      if (!response.ok) throw new AuthError('failed', `The sign-in service could not delete the account (HTTP ${response.status}). Try again later.`);
      this.deps.log('info', 'the account was deleted on the sign-in service');
      await this.forget('deleted');
      return this.view();
    });
  }

  /** For Reset: ends this computer's session if it can, and removes the ael:// registration. */
  async forReset(): Promise<void> {
    this.stop();
    await Promise.race([this.revokeHere(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    try {
      this.deps.registrar.unregister();
    } catch (error) {
      this.deps.log('warn', `could not remove the ael:// registration: ${String(error)}`);
    }
  }

  private requireClient(): GoTrueClient {
    if (!this.client) throw new AuthError('unconfigured', 'This build of AEL has no sign-in.');
    return this.client;
  }
}

function errorCode(error: unknown): string {
  return isAuthApiError(error) && typeof error.code === 'string' ? error.code : '';
}

/** Why sending the email failed, in words a person can act on. */
function sendError(error: unknown): AuthError {
  if (isAuthRetryableFetchError(error)) return OFFLINE;
  const code = errorCode(error);
  const status = isAuthApiError(error) ? error.status : 0;
  if (status === 429 || code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit') {
    return new AuthError('rate_limited', 'Too many sign-in emails were sent. Wait a few minutes and try again.');
  }
  if (code === 'email_address_not_authorized') {
    return new AuthError('email_not_allowed', "This sign-in service cannot send email to this address yet: its owner has to set up email delivery.");
  }
  if (code === 'signup_disabled' || code === 'otp_disabled') return new AuthError('signups_closed', 'This sign-in service does not accept new accounts.');
  if (code === 'email_address_invalid' || code === 'validation_failed') return new AuthError('bad_email', 'Enter a valid email address.');
  return new AuthError('failed', `Could not send the email: ${error instanceof Error ? error.message : String(error)}`);
}

/** An error Supabase put on the link itself (expired, already used). */
function linkError(code: string): AuthError {
  if (code === 'otp_expired' || code === 'access_denied' || code === 'flow_state_expired') {
    return new AuthError('link_expired', 'This sign-in link has expired or was already used. Send a new one.');
  }
  return new AuthError('link_failed', 'This sign-in link did not work. Send a new one.');
}

function exchangeError(error: unknown): AuthError {
  if (isAuthRetryableFetchError(error)) return OFFLINE;
  if (isAuthPKCECodeVerifierMissingError(error)) {
    return new AuthError('link_other', 'This link is from an earlier email or another computer. Use the newest email, or type its code here.');
  }
  const code = errorCode(error);
  if (code === 'bad_code_verifier' || code === 'flow_state_not_found') {
    return new AuthError('link_other', 'This link is from an earlier email or another computer. Use the newest email, or type its code here.');
  }
  return linkError(code || 'otp_expired');
}
