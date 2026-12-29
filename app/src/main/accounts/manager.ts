// The person's accounts for mail, calendars, contacts and notes (Settings → Accounts and Email;
// docs/decisions/0013-personal-data.md).
//
// - An account is a [accounts.<name>] table in the profile's policy, and its grants are lines of
//   [permissions] that name it. Saving one is one policy change through PUT /v1/policy with the
//   presence token; nothing else in the policy changes.
// - Its password (IMAP, CalDAV, CardDAV) is kept by a SecretStore (Electron safeStorage, so the OS
//   keychain) and reaches only the engine, as AEL_ACCOUNT_<NAME> when the engine starts. Never the
//   renderer, a log, the policy or a terminal command.
// - Google and Microsoft accounts sign in with the person's own OAuth client (./oauth.ts). The
//   refresh token stays here; the engine asks for an access token for each call over
//   GET /v1/accounts/jobs, and this answers from the refresh token.
// - The suppression list and the day's counts are the engine's (GET /v1/mail); only the person takes
//   an address off the list (DELETE with the presence token).
import { z } from 'zod';
import {
  KIND_SERVICES,
  SERVICE_GRANTS,
  type AccountKind,
  type AccountSave,
  type AccountsInfo,
  type AccountSummary,
  type FolderChoice,
  type Grant,
  type MailSettings,
  type Service,
} from '../../shared/accounts';
import type { IpcResult } from '../../shared/ipc';
import type { KeyStore } from '../cloud/cloud';
import { EngineRequestError, type EngineClient } from '../engine/client';
import { EngineJobStream, type JobStreamOptions } from '../engine/jobs';
import type { InvokeContext } from '../ipc';
import type { PresenceGate, PresenceGrant } from '../presence';
import { MultiLineGrant, splitTables, tableNamed, withScopeLine, withTables } from '../setup/policy-models';
import { ConnectorTokenJobSchema, type ConnectorTokenJob } from '../integrations/connectors';
import { McpTokenJobSchema, type McpTokenJob } from '../integrations/manager';
import { LinkedInJobSchema, type LinkedInJob } from './linkedin';
import {
  authorizeUrl,
  exchangeCode,
  listenForCode,
  OAuthError,
  pkce,
  refresh,
  scopesFor,
  type ClientConfig,
  type FetchLike,
  type OAuthKind,
} from './oauth';

export const ACCOUNT_ENV_PREFIX = 'AEL_ACCOUNT_';
const MARK = '# Settings → Accounts';

export class AccountsError extends Error {
  constructor(
    readonly code: 'policy' | 'bad_request' | 'no_password' | 'not_found' | 'not_plain' | 'sign_in' | 'exists',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export interface AccountsDeps {
  client: Pick<EngineClient, 'stream'> & { request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown> };
  keys: KeyStore;
  /** Restarts the engine, so that it starts with the passwords saved now. */
  restartEngine(): Promise<unknown>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: AccountsInfo): void;
  /** Opens the provider's sign-in page in the system browser. */
  openExternal(url: string): Promise<void>;
  chooseFolder(what: FolderChoice): Promise<string | null>;
  fetch: FetchLike;
  /** Answers the engine's token jobs for MCP servers (Settings → MCP servers). */
  mcpToken?(job: McpTokenJob): Promise<unknown>;
  /** Answers the engine's LinkedIn token jobs (Settings → LinkedIn). */
  linkedinToken?(job: LinkedInJob): unknown;
  /** The sign-ins of Settings → Connectors (main/integrations/connectors.ts). */
  connectorToken?(job: ConnectorTokenJob): Promise<unknown>;
  streamOptions?: JobStreamOptions;
  now?: () => number;
}

/** The engine's environment variable for an account's password (engine: accounts.secret_env). */
export function secretEnv(name: string): string {
  return ACCOUNT_ENV_PREFIX + name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** The environment without inherited AEL_ACCOUNT_* variables, plus `secrets`: only what Settings saved reaches the engine. */
export function withAccountSecrets(env: Record<string, string | undefined>, secrets: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) if (!name.startsWith(ACCOUNT_ENV_PREFIX)) out[name] = value;
  return { ...out, ...secrets };
}

const str = (value: string): string => JSON.stringify(value);

/** The [accounts.<name>] table for an account as Settings saves it. */
export function accountTable(save: AccountSave): string {
  const lines = [`${MARK}. ${save.kind === 'google' || save.kind === 'microsoft' ? 'The sign-in' : save.kind === 'local' ? 'Nothing secret' : 'The password'} is not in this file${save.kind === 'local' ? '' : ': AEL keeps it encrypted with the OS keychain'}.`, `[accounts.${save.name}]`, `kind = ${str(save.kind)}`];
  switch (save.kind) {
    case 'imap':
      lines.push(`address = ${str(save.address)}`);
      if (save.displayName) lines.push(`display_name = ${str(save.displayName)}`);
      if (save.username && save.username !== save.address) lines.push(`username = ${str(save.username)}`);
      lines.push(`imap_host = ${str(save.imapHost)}`, `imap_port = ${save.imapPort ?? 993}`);
      if (save.smtpHost) lines.push(`smtp_host = ${str(save.smtpHost)}`, `smtp_port = ${save.smtpPort ?? 465}`);
      break;
    case 'caldav':
    case 'carddav':
      lines.push(`url = ${str(save.url)}`, `username = ${str(save.username)}`);
      break;
    case 'local':
      for (const key of ['calendar', 'contacts', 'notes'] as const) if (save[key]) lines.push(`${key} = ${str(save[key])}`);
      break;
    case 'google':
    case 'microsoft':
      lines.push(`address = ${str(save.address)}`, `services = [${save.services.map(str).join(', ')}]`);
      break;
  }
  return lines.join('\n') + '\n';
}

export function servicesOf(save: AccountSave): Service[] {
  if (save.kind === 'google' || save.kind === 'microsoft') return save.services.filter((s) => KIND_SERVICES[save.kind].includes(s));
  if (save.kind === 'local') return (['calendar', 'contacts', 'notes'] as const).filter((s) => !!save[s]);
  return KIND_SERVICES[save.kind];
}

export function grantLine(scope: string, values: string[]): string {
  return `${str(scope)} = [${values.map(str).join(', ')}]  ${MARK}`;
}

/**
 * The policy's grant lines with `name` in exactly the scopes of `wanted` (of the scopes `touched`).
 * Other names in those lines stay; "*" stays and covers the account anyway.
 */
export function withAccountGrants(policy: string, grants: Record<string, string[]>, name: string, touched: readonly string[], wanted: readonly string[]): string {
  let text = policy;
  for (const scope of touched) {
    const current = grants[scope] ?? [];
    const others = current.filter((v) => v !== name);
    const next = wanted.includes(scope) ? [...others, name] : others;
    if (next.length === current.length && next.every((v, i) => v === current[i])) continue;
    try {
      text = withScopeLine(text, scope, next.length ? grantLine(scope, next) : null);
    } catch (error) {
      if (error instanceof MultiLineGrant) throw new AccountsError('not_plain', error.message);
      throw error;
    }
  }
  return text;
}

export function mailTable(settings: MailSettings, unsubscribe?: string | null): string {
  const lines = [
    '# Sending mail (Settings → Email). Every send asks you first; daily_limit counts recipients a day per',
    '# account. Marketing and outreach messages carry postal_address and an unsubscribe line.',
    '[mail]',
    `daily_limit = ${settings.dailyLimit}`,
  ];
  if (settings.postalAddress?.trim()) lines.push(`postal_address = ${str(settings.postalAddress.trim().replace(/\s+/g, ' '))}`);
  if (unsubscribe) lines.push(`unsubscribe = ${str(unsubscribe)}`);
  return lines.join('\n') + '\n';
}

function withoutTables(text: string, isTable: (header: string) => boolean): string {
  const { rest } = splitTables(text, isTable);
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

// ---------------------------------------------------------------- what the engine says

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  accounts: z
    .looseObject({
      accounts: z.record(z.string(), z.looseObject({ kind: z.string(), services: z.array(z.string()) })),
      grants: z.record(z.string(), z.array(z.string())),
      mail: z.looseObject({ daily_limit: z.number(), postal_address: z.string().nullish(), unsubscribe: z.string().nullish() }),
    })
    .nullish(),
});
type PolicyAnswer = z.infer<typeof PolicyAnswer>;

const MailAnswer = z.looseObject({
  suppressed: z.array(z.looseObject({ address: z.string(), since: z.string().nullish(), reason: z.string().nullish(), by: z.string().nullish() })),
  sent_today: z.record(z.string(), z.number()),
});

const AccountTokenJobSchema = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  op: z.literal('token'),
  account: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  kind: z.enum(['google', 'microsoft']),
  fresh: z.boolean().optional(),
});
type AccountTokenJob = z.infer<typeof AccountTokenJobSchema>;
/**
 * The engine asks over the same stream for MCP servers' sign-ins (main/integrations/manager.ts answers those),
 * for the LinkedIn sign-in (./linkedin.ts) and for connector accounts' (main/integrations/connectors.ts).
 */
export const TokenJobSchema = z.union([AccountTokenJobSchema, McpTokenJobSchema, LinkedInJobSchema, ConnectorTokenJobSchema]);
type TokenJob = z.infer<typeof TokenJobSchema>;

const ClientSchema = z.object({ kind: z.enum(['google', 'microsoft']), clientId: z.string(), clientSecret: z.string().optional(), services: z.array(z.string()) }).strict();

const GRANTS_ALL = Object.values(SERVICE_GRANTS).flat();

function where(kind: AccountKind, settings: Record<string, unknown>): string {
  const s = (key: string): string => (typeof settings[key] === 'string' ? (settings[key] as string) : '');
  if (kind === 'imap') return s('imap_host');
  if (kind === 'caldav' || kind === 'carddav') return s('url');
  if (kind === 'local') return ['calendar', 'contacts', 'notes'].map(s).filter(Boolean).join(', ');
  return s('address');
}

// ---------------------------------------------------------------- the manager

export class AccountsManager {
  private stream: EngineJobStream<TokenJob> | null = null;
  /** Access tokens, in memory only, until a minute before they expire. */
  private readonly cache = new Map<string, { token: string; until: number }>();
  private readonly inflight = new Map<string, Promise<{ token: string; expiresIn: number }>>();
  private signing: { name: string; close(): void } | null = null;

  constructor(private readonly deps: AccountsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private safeNames(): string[] {
    try {
      return this.deps.keys.names();
    } catch {
      return [];
    }
  }

  /** The passwords the engine starts with: AEL_ACCOUNT_<NAME>, from the key store only. */
  engineSecrets(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of this.safeNames()) {
      if (!key.startsWith('password:')) continue;
      const name = key.slice('password:'.length);
      try {
        const value = this.deps.keys.get(key);
        if (value) out[secretEnv(name)] = value;
      } catch (error) {
        this.deps.log.warn('accounts', `the saved password of ${name} cannot be read (${error instanceof Error ? error.message : String(error)}); save it again in Settings`);
      }
    }
    return out;
  }

  private client(name: string): z.infer<typeof ClientSchema> | null {
    try {
      const raw = this.deps.keys.get(`client:${name}`);
      return raw ? ClientSchema.parse(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  private async policy(): Promise<PolicyAnswer & { accounts: NonNullable<PolicyAnswer['accounts']> }> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.accounts) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new AccountsError('policy', `Fix the policy first (Settings → Policy): ${problem}`);
    }
    return answer as PolicyAnswer & { accounts: NonNullable<PolicyAnswer['accounts']> };
  }

  async info(): Promise<AccountsInfo> {
    const names = new Set(this.safeNames());
    const base: AccountsInfo = {
      keysProtected: this.deps.keys.protected,
      accounts: [],
      mail: { dailyLimit: 20, postalAddress: null },
      suppressed: [],
      sentToday: {},
    };
    try {
      const answer = await this.policy();
      const section = answer.accounts;
      const accounts: AccountSummary[] = [];
      for (const [name, raw] of Object.entries(section.accounts)) {
        const kind = raw.kind as AccountKind;
        if (!(kind in KIND_SERVICES)) continue;
        const settings: AccountSummary['settings'] = {};
        for (const [key, value] of Object.entries(raw)) {
          if (key === 'kind' || key === 'services') continue;
          if (typeof value === 'string' || typeof value === 'number') settings[key] = value;
          else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) settings[key] = value as string[];
        }
        accounts.push({
          name,
          kind,
          services: raw.services.filter((s): s is Service => ['mail', 'organize', 'calendar', 'contacts', 'notes'].includes(s)),
          address: typeof raw.address === 'string' ? raw.address : null,
          where: where(kind, raw),
          hasPassword: names.has(`password:${name}`),
          signedIn: names.has(`refresh:${name}`),
          clientId: this.client(name)?.clientId ?? null,
          grants: GRANTS_ALL.filter((g) => (section.grants[g] ?? []).some((v) => v === name || v === '*')),
          settings,
        });
      }
      const mail = section.mail;
      let suppressed: AccountsInfo['suppressed'] = [];
      let sentToday: Record<string, number> = {};
      try {
        const state = MailAnswer.parse(await this.deps.client.request('GET', '/v1/mail'));
        suppressed = state.suppressed.map((s) => ({ address: s.address, since: s.since ?? null, reason: s.reason ?? null, by: s.by ?? null }));
        sentToday = state.sent_today;
      } catch (error) {
        this.deps.log.warn('accounts', `the suppression list cannot be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      return {
        ...base,
        accounts: accounts.sort((a, b) => a.name.localeCompare(b.name)),
        mail: { dailyLimit: Math.min(2000, Math.max(1, Math.round(mail.daily_limit))), postalAddress: mail.postal_address ?? null },
        suppressed,
        sentToday,
      };
    } catch (error) {
      return { ...base, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Adds or changes an account: its table and grants in one policy change, its password in the key store. */
  async save(save: AccountSave, grant: PresenceGrant): Promise<AccountsInfo> {
    const answer = await this.policy();
    const exists = save.name in answer.accounts.accounts;
    const services = servicesOf(save);
    if (services.length === 0) throw new AccountsError('bad_request', 'Choose at least one folder or service for this account.');
    if (exists && answer.accounts.accounts[save.name]?.kind !== save.kind) {
      throw new AccountsError('exists', `There is already an account named ${save.name}. Choose another name.`);
    }
    const needsPassword = save.kind === 'imap' || save.kind === 'caldav' || save.kind === 'carddav';
    const password = needsPassword ? save.password : undefined;
    if (needsPassword && !password && !this.safeNames().includes(`password:${save.name}`)) {
      throw new AccountsError('no_password', 'Enter the password: for most providers, an app password made for AEL.');
    }
    if (save.kind === 'local') {
      for (const key of ['calendar', 'contacts', 'notes'] as const) {
        const value = save[key];
        if (value && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value)) throw new AccountsError('bad_request', 'Choose the folder with the button: the path must be absolute.');
      }
    }
    const touched = services.flatMap((s) => SERVICE_GRANTS[s]);
    const allTouched = GRANTS_ALL;
    const wanted = save.grants.filter((g) => touched.includes(g));
    let text = withTables(answer.text ?? '', tableNamed(`accounts.${save.name}`), accountTable(save)).text;
    text = withAccountGrants(text, answer.accounts.grants, save.name, allTouched, wanted);
    if (services.includes('mail') && !(answer.accounts.grants['mail.suppress'] ?? []).length) {
      text = withScopeLine(text, 'mail.suppress', `"mail.suppress" = ["*"]  ${MARK}: workflows may add to the suppression list, never take from it`);
    }
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    if (save.kind === 'google' || save.kind === 'microsoft') {
      const previous = this.client(save.name);
      const config = { kind: save.kind, clientId: save.clientId, services, ...(save.kind === 'google' && (save.clientSecret ?? previous?.clientSecret) ? { clientSecret: save.clientSecret ?? previous?.clientSecret } : {}) };
      this.deps.keys.set(`client:${save.name}`, JSON.stringify(config));
      // A new client or more services: the old sign-in no longer fits.
      if (previous && (previous.clientId !== save.clientId || services.some((s) => !previous.services.includes(s)))) this.signOutQuietly(save.name);
    }
    this.deps.log.info('accounts', `${exists ? 'changed' : 'added'} the account ${save.name} (${save.kind}: ${services.join(', ')}; grants: ${wanted.join(', ') || 'none'}) (a click in Settings)`);
    if (password) {
      this.deps.keys.set(`password:${save.name}`, password);
      this.deps.log.info('accounts', `saved the password of ${save.name} (${this.deps.keys.protected ? 'encrypted with the OS keychain' : 'this system has no keychain: kept in an owner-only file'}); restarting the engine to pass it on`);
      await this.deps.restartEngine();
    }
    return this.changed();
  }

  async remove(name: string, grant: PresenceGrant): Promise<AccountsInfo> {
    const answer = await this.policy();
    const account = answer.accounts.accounts[name];
    if (!account) throw new AccountsError('not_found', `There is no account named ${name}.`);
    let text = withoutTables(answer.text ?? '', tableNamed(`accounts.${name}`));
    text = withAccountGrants(text, answer.accounts.grants, name, GRANTS_ALL, []);
    const otherMail = Object.entries(answer.accounts.accounts).some(([n, a]) => n !== name && a.services.includes('mail'));
    const suppress = answer.accounts.grants['mail.suppress'] ?? [];
    if (!otherMail && suppress.length === 1 && suppress[0] === '*') text = withScopeLine(text, 'mail.suppress', null);
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    const hadPassword = this.safeNames().includes(`password:${name}`);
    this.deps.keys.delete(`password:${name}`);
    this.deps.keys.delete(`client:${name}`);
    this.signOutQuietly(name);
    this.deps.log.info('accounts', `removed the account ${name} and its grants (a click in Settings)`);
    if (hadPassword) await this.deps.restartEngine();
    return this.changed();
  }

  async setMail(settings: MailSettings, grant: PresenceGrant): Promise<AccountsInfo> {
    const answer = await this.policy();
    const current = answer.accounts.mail;
    const unsubscribe = current.unsubscribe && current.unsubscribe !== 'To stop these emails, reply with "unsubscribe".' ? current.unsubscribe : null;
    const text = withTables(answer.text ?? '', tableNamed('mail'), mailTable(settings, unsubscribe)).text;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    this.deps.log.info('accounts', `mail settings: at most ${settings.dailyLimit} recipients a day per account; postal address ${settings.postalAddress ? 'set' : 'not set'} (a click in Settings)`);
    return this.changed();
  }

  async unsuppress(address: string, grant: PresenceGrant): Promise<AccountsInfo> {
    await this.deps.client.request('DELETE', `/v1/mail/suppressed/${encodeURIComponent(address)}`, { presence: grant });
    this.deps.log.info('accounts', 'took an address off the suppression list (a click in Settings)');
    return this.changed();
  }

  chooseFolder(what: FolderChoice): Promise<string | null> {
    return this.deps.chooseFolder(what);
  }

  // ---------------------------------------------------------------- signing in

  /** Opens the provider's sign-in in the browser and waits for it; keeps the refresh token. */
  async signIn(name: string): Promise<AccountsInfo> {
    const answer = await this.policy();
    const account = answer.accounts.accounts[name];
    const client = this.client(name);
    if (!account || (account.kind !== 'google' && account.kind !== 'microsoft')) throw new AccountsError('not_found', `${name} is not a Google or Microsoft account.`);
    if (!client) throw new AccountsError('sign_in', 'Save the account with its client ID first.');
    this.signing?.close();
    const kind = account.kind as OAuthKind;
    const scopes = scopesFor(kind, account.services);
    const state = pkce().verifier.slice(0, 32);
    const proof = pkce();
    const redirect = await listenForCode(kind, state);
    this.signing = { name, close: () => redirect.close() };
    try {
      const url = authorizeUrl(client, { redirectUri: redirect.uri, scopes, state, challenge: proof.challenge, loginHint: typeof account.address === 'string' ? account.address : undefined });
      this.deps.log.info('accounts', `opening the ${kind === 'google' ? 'Google' : 'Microsoft'} sign-in for ${name} in the browser`);
      await this.deps.openExternal(url);
      const code = await redirect.code;
      const tokens = await exchangeCode(client, code, proof.verifier, redirect.uri, scopes, this.deps.fetch);
      if (!tokens.refreshToken) throw new OAuthError('no_refresh', 'the provider gave no refresh token; sign in again');
      this.deps.keys.set(`refresh:${name}`, tokens.refreshToken);
      this.cache.set(name, { token: tokens.accessToken, until: this.now() + (tokens.expiresIn - 60) * 1000 });
      this.deps.log.info('accounts', `signed in to ${name}`);
      await this.forgetInEngine(name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('accounts', `the sign-in to ${name} did not finish: ${message}`);
      throw new AccountsError('sign_in', error instanceof OAuthError && error.code === 'cancelled' ? 'The sign-in was cancelled.' : `The sign-in did not finish: ${message}`);
    } finally {
      redirect.close();
      if (this.signing?.name === name) this.signing = null;
    }
    return this.changed();
  }

  cancelSignIn(): void {
    this.signing?.close();
  }

  async signOut(name: string): Promise<AccountsInfo> {
    this.signOutQuietly(name);
    await this.forgetInEngine(name);
    this.deps.log.info('accounts', `signed out of ${name}`);
    return this.changed();
  }

  private signOutQuietly(name: string): void {
    this.deps.keys.delete(`refresh:${name}`);
    this.cache.delete(name);
  }

  private async forgetInEngine(name: string): Promise<void> {
    await this.deps.client.request('POST', '/v1/accounts/forget', { body: { account: name } }).catch(() => {});
  }

  // ---------------------------------------------------------------- the engine's token jobs

  /** Follows the engine's token jobs until stop(); reconnects when the engine restarts. */
  start(): void {
    this.stream ??= new EngineJobStream(
      {
        path: '/v1/accounts/jobs',
        schema: TokenJobSchema,
        area: 'accounts',
        connected: 'giving the engine access to Google and Microsoft accounts, MCP sign-ins, LinkedIn and connector sign-ins',
        refused: 'the engine refused the account sign-ins; Google and Microsoft accounts will not work',
        malformed: 'the engine sent an account job the app does not understand; skipped',
      },
      this.deps.client,
      (job) => void this.answer(job),
      this.deps.log,
      this.deps.streamOptions,
    );
  }

  stop(): void {
    this.stream?.stop();
    this.stream = null;
    this.signing?.close();
  }

  /** An access token for the account: from memory, else from its refresh token (one refresh at a time). */
  async accessToken(name: string, fresh = false): Promise<{ token: string; expiresIn: number }> {
    const hit = this.cache.get(name);
    if (hit && !fresh && hit.until > this.now()) return { token: hit.token, expiresIn: Math.floor((hit.until - this.now()) / 1000) + 60 };
    const running = this.inflight.get(name);
    if (running) return running;
    const work = (async () => {
      const client = this.client(name);
      const refreshToken = this.deps.keys.get(`refresh:${name}`);
      if (!client || !refreshToken) throw new OAuthError('refused', 'not signed in');
      const tokens = await refresh(client, refreshToken, scopesFor(client.kind, client.services), this.deps.fetch);
      if (tokens.refreshToken && tokens.refreshToken !== refreshToken) this.deps.keys.set(`refresh:${name}`, tokens.refreshToken); // Microsoft rotates it
      this.cache.set(name, { token: tokens.accessToken, until: this.now() + (tokens.expiresIn - 60) * 1000 });
      return { token: tokens.accessToken, expiresIn: tokens.expiresIn };
    })();
    this.inflight.set(name, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(name);
    }
  }

  async answer(job: TokenJob): Promise<void> {
    let body: unknown;
    if (job.kind === 'mcp') {
      body = this.deps.mcpToken
        ? await this.deps.mcpToken(job).catch((error: unknown) => ({ error: { code: 'failed', message: error instanceof Error ? error.message.slice(0, 200) : 'failed' } }))
        : { error: { code: 'not_signed_in', message: `AEL holds no sign-in for the MCP server ${job.server}` } };
    } else if (job.kind === 'linkedin') {
      body = this.deps.linkedinToken ? this.deps.linkedinToken(job) : { error: { code: 'not_signed_in', message: 'sign in to LinkedIn in Settings → LinkedIn' } };
    } else if (job.kind === 'connector') {
      body = this.deps.connectorToken
        ? await this.deps.connectorToken(job).catch((error: unknown) => ({ error: { code: 'failed', message: error instanceof Error ? error.message.slice(0, 200) : 'failed' } }))
        : { error: { code: 'not_signed_in', message: `sign in to ${job.account} in Settings → Connectors` } };
    } else body = await this.accountBody(job);
    await this.deps.client.request('POST', `/v1/accounts/jobs/${job.id}`, { body }).catch((error: unknown) => {
      this.deps.log.warn('accounts', `could not answer the engine's account job: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private async accountBody(job: AccountTokenJob): Promise<unknown> {
    let body: unknown;
    const client = this.client(job.account);
    if (!client || !this.safeNames().includes(`refresh:${job.account}`)) {
      body = { error: { code: 'not_signed_in', message: `AEL is not signed in to ${job.account}: sign in in Settings → Accounts` } };
    } else if (client.kind !== job.kind) {
      body = { error: { code: 'refused', message: `${job.account} was saved as another kind of account: sign in again in Settings → Accounts` } };
    } else {
      try {
        const { token, expiresIn } = await this.accessToken(job.account, job.fresh === true);
        body = { access_token: token, expires_in: expiresIn };
      } catch (error) {
        const refused = error instanceof OAuthError && error.code === 'refused';
        if (refused) {
          this.signOutQuietly(job.account);
          void this.changed().catch(() => {});
        }
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log.warn('accounts', `no access token for ${job.account}: ${message}`);
        body = refused
          ? { error: { code: 'refused', message: `the sign-in to ${job.account} no longer works (${message.slice(0, 160)}): sign in again in Settings → Accounts` } }
          : { error: { code: 'failed', message: `the sign-in server did not answer (${message.slice(0, 160)})` } };
      }
    }
    return body;
  }

  private async changed(): Promise<AccountsInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof AccountsError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** Settings → Accounts and Email. Every policy change needs a click or a key press on the button just before. */
export function accountsHandlers(accounts: AccountsManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: (grant: PresenceGrant) => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      const grant = presence.consume(sender.id);
      if (!grant) {
        log.warn('accounts', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work(grant);
    });
  return {
    accountsInfo: () => guard(() => accounts.info()),
    accountsSave: ({ sender }: InvokeContext, save: AccountSave) => withPresence(sender, 'save an account', (grant) => accounts.save(save, grant)),
    accountsRemove: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'remove an account', (grant) => accounts.remove(name, grant)),
    // It opens the system browser: only from a click too.
    accountsSignIn: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'start a sign-in', () => accounts.signIn(name)),
    accountsCancelSignIn: () => guard(() => (accounts.cancelSignIn(), null)),
    accountsSignOut: (_: InvokeContext, name: string) => guard(() => accounts.signOut(name)),
    accountsChooseFolder: (_: InvokeContext, what: FolderChoice) => guard(() => accounts.chooseFolder(what)),
    mailSettings: ({ sender }: InvokeContext, settings: MailSettings) => withPresence(sender, 'change the mail settings', (grant) => accounts.setMail(settings, grant)),
    mailUnsuppress: ({ sender }: InvokeContext, address: string) => withPresence(sender, 'take an address off the suppression list', (grant) => accounts.unsuppress(address, grant)),
  };
}

export type { Grant };
