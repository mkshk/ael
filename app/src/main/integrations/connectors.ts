// Settings → Connectors (docs/decisions/0026-m17-connectors.md): the person's accounts at online services.
//
// - An account is a [connectors.<account>] table in the profile's policy (its fields that are not secret) and its
//   name in the policy's "connector.<service>" grant. Saving one is one policy change through PUT /v1/policy with
//   the presence token.
// - A secret field (a key, a token, a client secret) is kept by the key store (Electron safeStorage, so the OS
//   keychain) as connector:<account>:<field>, and reaches only the engine: as AEL_CONNECTOR_<ACCOUNT>__<FIELD>
//   when it starts, or through PUT /v1/connectors/<account>/secrets/<field> while it runs. Never the renderer, a
//   log, the policy or a run.
// - A service that signs in with OAuth uses the person's own developer app for now (decision 0026, item 2; AEL's
//   own registered apps come later): its client ID (and secret, where the service needs one) are kept as
//   connector-client:<account>. The sign-in is the authorization code flow with PKCE where the service has it,
//   in the system browser, with the fixed loopback redirect CONNECTOR_REDIRECT. The app keeps the refresh token
//   (connector-oauth:<account>) and answers the engine's token jobs (`kind: "connector"`).
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  ACCOUNT_NAME,
  AEL_APPS,
  CONNECTOR_REDIRECT,
  CONNECTOR_REDIRECT_PATH,
  CONNECTOR_REDIRECT_PORT,
  FROM_SIGN_IN,
  ConnectorSaveSchema,
  ConnectorServiceSchema,
  ConnectorTestSchema,
  type ConnectorAccount,
  type ConnectorPage,
  type ConnectorSave,
  type ConnectorService,
  type ConnectorsInfo,
  type ConnectorTest,
} from '../../shared/connectors';
import type { IpcResult } from '../../shared/ipc';
import { listenForRedirect, OAuthError, pkce } from '../accounts/oauth';
import type { KeyStore } from '../cloud/cloud';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate, PresenceGrant } from '../presence';
import { MultiLineGrant, splitTables, tableNamed, withScopeLine, withTables } from '../setup/policy-models';

export const CONNECTOR_ENV_PREFIX = 'AEL_CONNECTOR_';
const MARK = '# Settings → Connectors. Its secrets are not in this file: AEL keeps them encrypted with the OS keychain.';
const SCOPE_PREFIX = 'connector.';

export class ConnectorsError extends Error {
  constructor(
    readonly code: 'policy' | 'bad_request' | 'not_found' | 'not_plain' | 'sign_in' | 'busy' | 'engine',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export type HttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface ConnectorsDeps {
  client: { request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown> };
  keys: KeyStore;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: ConnectorsInfo): void;
  openExternal(url: string): Promise<void>;
  fetch: HttpFetch;
  now?: () => number;
  /** Tests only: another port than CONNECTOR_REDIRECT_PORT (0: any free one). */
  redirectPort?: number;
}

/** The engine's environment variable for a secret field (engine: connectors.accounts.env_name). */
export function connectorEnv(account: string, field: string): string {
  return `${CONNECTOR_ENV_PREFIX}${account.toUpperCase().replace(/-/g, '_')}__${field.toUpperCase()}`;
}

/** The environment without inherited AEL_CONNECTOR_* variables, plus `secrets`: only what Settings saved reaches the engine. */
export function withConnectorSecrets(env: Record<string, string | undefined>, secrets: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) if (!name.startsWith(CONNECTOR_ENV_PREFIX)) out[name] = value;
  return { ...out, ...secrets };
}

const str = (value: string): string => JSON.stringify(value);

/** The [connectors.<account>] table: the service, the label and the fields that are not secret, in the service's order. */
export function accountTable(service: ConnectorService, save: { name: string; label?: string; settings: Record<string, string> }): string {
  const lines = [MARK, `[connectors.${save.name}]`, `service = ${str(service.service)}`];
  if (save.label?.trim()) lines.push(`label = ${str(save.label.trim())}`);
  for (const field of service.fields) {
    const value = save.settings[field.name]?.trim();
    if (!field.secret && value) lines.push(`${field.name} = ${str(value)}`);
  }
  return lines.join('\n') + '\n';
}

/** The grant line for a service's accounts, or null when none is left. A grant the person widened to "*" stays. */
export function grantLine(scope: string, names: string[]): string | null {
  if (!names.length) return null;
  return `${str(scope)} = [${[...new Set(names)].sort().map(str).join(', ')}]`;
}

function withGrant(text: string, scope: string, line: string | null): string {
  try {
    return withScopeLine(text, scope, line);
  } catch (error) {
    if (error instanceof MultiLineGrant) throw new ConnectorsError('not_plain', error.message);
    throw error;
  }
}

function withoutTable(text: string, header: string): string {
  const { rest } = splitTables(text, tableNamed(header));
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

/** Whether `value` fits a field (the engine checks again; this says it before anything is sent). */
export function checkField(field: { name: string; label: string; pattern?: string; example?: string; choices?: [string, string][] }, value: string): string | null {
  if (!value.trim() || /[\r\n\0]/.test(value)) return `${field.label}: one line, not empty.`;
  if (field.choices?.length && !field.choices.some(([v]) => v === value.trim())) return `${field.label}: pick one of the choices.`;
  if (field.pattern) {
    let ok = true;
    try {
      ok = new RegExp(`^(?:${field.pattern})$`).test(value.trim());
    } catch {
      ok = true; // a pattern JavaScript cannot read: the engine checks it
    }
    if (!ok) return `${field.label} does not look right${field.example ? ` (it looks like ${field.example})` : ''}: check it and paste it again.`;
  }
  return null;
}

// ---------------------------------------------------------------- what the engine says

const EngineAccount = z.looseObject({
  name: z.string(),
  service: z.string(),
  label: z.string(),
  settings: z.record(z.string(), z.string()),
  secrets: z.record(z.string(), z.boolean()),
  missing: z.array(z.string()),
  oauth: z.boolean(),
  grant: z.string(),
  granted: z.boolean().default(false),
});
const ListAnswer = z.looseObject({
  services: z.array(ConnectorServiceSchema),
  accounts: z.array(EngineAccount),
  grants: z.record(z.string(), z.array(z.string())).default({}),
});
type ListAnswer = z.infer<typeof ListAnswer>;
const PolicyAnswer = z.looseObject({ text: z.string().nullish(), problem: z.unknown().optional() });

const ClientSchema = z.object({ clientId: z.string(), clientSecret: z.string().optional() }).strict();
type Client = z.infer<typeof ClientSchema>;
const SignInSchema = z
  .object({ refreshToken: z.string().nullable(), accessToken: z.string().nullable(), expiresAt: z.number().nullable() })
  .strict();
type SignIn = z.infer<typeof SignInSchema>;

export const ConnectorTokenJobSchema = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  op: z.literal('token'),
  kind: z.literal('connector'),
  account: z.string().regex(ACCOUNT_NAME),
  fresh: z.boolean().optional(),
});
export type ConnectorTokenJob = z.infer<typeof ConnectorTokenJobSchema>;

// ---------------------------------------------------------------- the manager

export class ConnectorsManager {
  private signing: { name: string; close(): void } | null = null;
  private readonly inflight = new Map<string, Promise<{ token: string; expiresIn: number }>>();

  constructor(private readonly deps: ConnectorsDeps) {}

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

  /** The person's developer app for the account, else AEL's own for the service, if AEL has one. */
  private clientOf(name: string, service: string): Client | null {
    const own = AEL_APPS[service];
    return this.read(`connector-client:${name}`, ClientSchema) ?? (own ? { clientId: own.clientId } : null);
  }

  private read<T>(name: string, schema: z.ZodType<T>): T | null {
    try {
      const raw = this.deps.keys.get(name);
      return raw ? schema.parse(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  /** The secret fields the engine starts with: AEL_CONNECTOR_<ACCOUNT>__<FIELD>, from the key store only. */
  engineSecrets(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of this.safeNames()) {
      const m = /^connector:([a-z0-9][a-z0-9-]{0,31}):([a-z][a-z0-9_]{0,39})$/.exec(entry);
      if (!m) continue;
      try {
        const value = this.deps.keys.get(entry);
        if (value) out[connectorEnv(m[1]!, m[2]!)] = value;
      } catch (error) {
        this.deps.log.warn('connectors', `a saved secret of ${m[1]} cannot be read (${error instanceof Error ? error.message : String(error)}); save it again in Settings → Connectors`);
      }
    }
    return out;
  }

  private async list(): Promise<ListAnswer> {
    try {
      return ListAnswer.parse(await this.deps.client.request('GET', '/v1/connectors'));
    } catch (error) {
      if (error instanceof EngineRequestError && (error.code === 'bad_policy' || error.code === 'not_found')) {
        throw new ConnectorsError('policy', error.code === 'not_found' ? 'This engine has no connectors: update AEL.' : `Fix the policy first (Settings → Policy): ${error.message}`);
      }
      throw error;
    }
  }

  private async policyText(): Promise<string> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (answer.problem) throw new ConnectorsError('policy', `Fix the policy first (Settings → Policy): ${typeof answer.problem === 'string' ? answer.problem : 'it cannot be read'}`);
    return answer.text ?? '';
  }

  async info(): Promise<ConnectorsInfo> {
    let listed: ListAnswer;
    try {
      listed = await this.list();
    } catch (error) {
      if (error instanceof ConnectorsError) return { services: [], accounts: [], redirect: CONNECTOR_REDIRECT, keysProtected: this.deps.keys.protected, signingIn: null, problem: error.message };
      throw error;
    }
    const names = new Set(this.safeNames());
    const accounts: ConnectorAccount[] = listed.accounts.map((a) => {
      const signIn = this.read(`connector-oauth:${a.name}`, SignInSchema);
      return {
        name: a.name,
        service: a.service,
        label: a.label,
        settings: a.settings,
        secrets: a.secrets,
        missing: a.missing,
        oauth: a.oauth,
        granted: a.granted,
        signedIn: Boolean(signIn?.refreshToken || signIn?.accessToken),
        client: names.has(`connector-client:${a.name}`) || Boolean(AEL_APPS[a.service]),
      };
    });
    return { services: listed.services, accounts, redirect: CONNECTOR_REDIRECT, keysProtected: this.deps.keys.protected, signingIn: this.signing?.name ?? null, problem: null };
  }

  private async changed(): Promise<ConnectorsInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }

  private protectedText(): string {
    return this.deps.keys.protected ? 'encrypted with the OS keychain' : 'NOT encrypted: this system has no keychain';
  }

  /** Adds or changes an account: the policy table and grant, its secrets, its developer app. */
  async save(request: ConnectorSave, grant: PresenceGrant): Promise<ConnectorsInfo> {
    const save = ConnectorSaveSchema.parse(request);
    const listed = await this.list();
    const service = listed.services.find((s) => s.service === save.service);
    if (!service) throw new ConnectorsError('not_found', `AEL has no connector ${save.service}.`);
    const existing = listed.accounts.find((a) => a.name === save.name);
    if (existing && existing.service !== save.service) throw new ConnectorsError('bad_request', `${save.name} is already a ${existing.service} account: pick another name.`);
    const settings: Record<string, string> = {};
    for (const field of service.fields) {
      if (field.secret) continue;
      const given = save.settings[field.name]?.trim() ?? existing?.settings[field.name] ?? '';
      if (!given) {
        const later = FROM_SIGN_IN[service.service]?.includes(field.name);
        if (!field.optional && field.default === undefined && !later) throw new ConnectorsError('bad_request', `Fill in ${field.label}.`);
        continue;
      }
      const problem = checkField(field, given);
      if (problem) throw new ConnectorsError('bad_request', problem);
      settings[field.name] = given;
    }
    for (const key of Object.keys(save.settings)) {
      if (!service.fields.some((f) => f.name === key && !f.secret)) {
        throw new ConnectorsError('bad_request', `${service.title} has no field ${key}.`);
      }
    }
    const secrets: Record<string, string> = {};
    for (const field of service.fields.filter((f) => f.secret)) {
      const value = save.secrets[field.name]?.trim();
      if (value) {
        const problem = checkField(field, value);
        if (problem) throw new ConnectorsError('bad_request', problem);
        secrets[field.name] = value;
      } else if (!existing?.secrets[field.name] && !this.safeNames().includes(`connector:${save.name}:${field.name}`) && !field.optional) {
        throw new ConnectorsError('bad_request', `Paste ${field.label}.`);
      }
    }
    for (const key of Object.keys(save.secrets)) {
      if (!service.fields.some((f) => f.name === key && f.secret)) throw new ConnectorsError('bad_request', `${service.title} has no secret field ${key}.`);
    }
    if (service.oauth) {
      if (!save.client && !this.safeNames().includes(`connector-client:${save.name}`) && !AEL_APPS[service.service]) {
        throw new ConnectorsError('bad_request', `Paste the client ID of your ${service.title} developer app.`);
      }
      if (save.client && service.oauth.client_secret && !save.client.clientSecret && !this.read(`connector-client:${save.name}`, ClientSchema)?.clientSecret) {
        throw new ConnectorsError('bad_request', `${service.title} also needs your developer app's client secret.`);
      }
    }
    // the policy: the account's table, and its name in the service's grant
    const scope = SCOPE_PREFIX + service.service;
    const granted = listed.grants[scope] ?? [];
    let text = await this.policyText();
    text = withTables(text, tableNamed(`connectors.${save.name}`), accountTable(service, { name: save.name, label: save.label, settings })).text;
    if (!granted.includes('*')) text = withGrant(text, scope, grantLine(scope, [...granted, save.name]));
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    this.deps.log.info('connectors', `connected the ${service.title} account ${save.name} (a click in Settings)`);
    for (const [field, value] of Object.entries(secrets)) {
      this.deps.keys.set(`connector:${save.name}:${field}`, value);
      await this.deps.client.request('PUT', `/v1/connectors/${save.name}/secrets/${field}`, { body: { value }, presence: grant });
    }
    if (Object.keys(secrets).length) this.deps.log.info('connectors', `saved ${Object.keys(secrets).join(', ')} of ${save.name} (${this.protectedText()})`);
    if (save.client) {
      const before = this.read(`connector-client:${save.name}`, ClientSchema);
      const client: Client = { clientId: save.client.clientId.trim(), ...(save.client.clientSecret ? { clientSecret: save.client.clientSecret.trim() } : before?.clientSecret ? { clientSecret: before.clientSecret } : {}) };
      if (before && before.clientId !== client.clientId) this.deps.keys.delete(`connector-oauth:${save.name}`); // another app: sign in again
      this.deps.keys.set(`connector-client:${save.name}`, JSON.stringify(client));
    }
    return this.changed();
  }

  /** Disconnects an account: its table, its name in the grant, its secrets and its sign-in. */
  async remove(name: string, grant: PresenceGrant): Promise<ConnectorsInfo> {
    if (!ACCOUNT_NAME.test(name)) throw new ConnectorsError('bad_request', 'That is not an account name.');
    const listed = await this.list();
    const account = listed.accounts.find((a) => a.name === name);
    if (!account) throw new ConnectorsError('not_found', `There is no account ${name}.`);
    const scope = SCOPE_PREFIX + account.service;
    const granted = listed.grants[scope] ?? [];
    let text = withoutTable(await this.policyText(), `connectors.${name}`);
    if (granted.includes(name)) text = withGrant(text, scope, grantLine(scope, granted.filter((g) => g !== name)));
    // The running engine forgets the secrets first, while the account is still in its policy: after, it knows no
    // such account. An account connected again under the same name then needs its secrets again.
    for (const field of Object.keys(account.secrets)) {
      await this.deps.client.request('DELETE', `/v1/connectors/${name}/secrets/${field}`, { presence: grant }).catch((error: unknown) => {
        this.deps.log.warn('connectors', `the engine kept ${field} of ${name} until it restarts: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
    for (const entry of this.safeNames()) {
      if (entry.startsWith(`connector:${name}:`) || entry === `connector-client:${name}` || entry === `connector-oauth:${name}`) this.deps.keys.delete(entry);
    }
    this.inflight.delete(name);
    this.deps.log.info('connectors', `disconnected the account ${name} (a click in Settings)`);
    return this.changed();
  }

  /** Runs the service's check (a cheap read) with the account's credentials. */
  async test(name: string, grant: PresenceGrant): Promise<ConnectorTest> {
    if (!ACCOUNT_NAME.test(name)) throw new ConnectorsError('bad_request', 'That is not an account name.');
    return ConnectorTestSchema.parse(await this.deps.client.request('POST', `/v1/connectors/${name}/test`, { presence: grant }));
  }

  // ---------------------------------------------------------------- OAuth

  /** Signs the account in with the person's developer app, in the system browser. */
  async signIn(name: string, grant: PresenceGrant): Promise<ConnectorsInfo> {
    if (this.signing) throw new ConnectorsError('busy', `A sign-in to ${this.signing.name} is waiting for the browser: finish or cancel it first.`);
    const listed = await this.list();
    const account = listed.accounts.find((a) => a.name === name);
    const service = account && listed.services.find((s) => s.service === account.service);
    if (!account || !service?.oauth) throw new ConnectorsError('not_found', `${name} is not an account that signs in.`);
    const oauth = service.oauth;
    const client = this.clientOf(name, service.service);
    if (!client) throw new ConnectorsError('sign_in', `Save the client ID of your ${service.title} developer app first.`);
    const state = randomBytes(24).toString('base64url');
    const proof = pkce();
    const redirect = await listenForRedirect({ host: '127.0.0.1', path: CONNECTOR_REDIRECT_PATH, state, port: this.deps.redirectPort ?? CONNECTOR_REDIRECT_PORT, again: 'Settings → Connectors' }).catch(
      (error: unknown) => {
        throw new ConnectorsError('sign_in', error instanceof Error ? error.message : String(error));
      },
    );
    this.signing = { name, close: () => redirect.close() };
    void this.changed().catch(() => {});
    try {
      const url = new URL(oauth.authorize);
      const params: Record<string, string> = { client_id: client.clientId, redirect_uri: redirect.uri, response_type: 'code', state, ...(oauth.authorize_params ?? {}) };
      if (oauth.scopes.length) params.scope = oauth.scopes.join(' ');
      if (oauth.pkce) Object.assign(params, { code_challenge: proof.challenge, code_challenge_method: 'S256' });
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      await this.deps.openExternal(url.toString());
      const code = await redirect.code;
      const returned = redirect.params();
      const tokens = await this.tokenRequest(service, client, { grant_type: 'authorization_code', code, redirect_uri: redirect.uri, ...(oauth.pkce ? { code_verifier: proof.verifier } : {}) });
      this.keep(name, tokens, null);
      this.deps.log.info('connectors', `signed in to the ${service.title} account ${name} (${this.protectedText()})`);
      // What a call needs that the sign-in says: the Xero organisation, the QuickBooks company
      const learned: Record<string, string> = {};
      const realm = returned?.get('realmId');
      if (service.service === 'quickbooks' && realm && /^[0-9]{6,20}$/.test(realm)) learned.realm_id = realm;
      if (service.service === 'xero') {
        const tenant = await this.xeroTenant(tokens.accessToken);
        if (tenant) learned.tenant_id = tenant;
      }
      if (Object.keys(learned).length) {
        const settings = { ...account.settings, ...learned };
        const text = withTables(await this.policyText(), tableNamed(`connectors.${name}`), accountTable(service, { name, label: account.label === name ? '' : account.label, settings })).text;
        await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
        this.deps.log.info('connectors', `saved ${Object.keys(learned).join(', ')} of ${name} from the sign-in`);
      }
    } catch (error) {
      if (error instanceof OAuthError) throw new ConnectorsError('sign_in', error.code === 'cancelled' ? 'The sign-in was cancelled.' : `${service.title} did not sign in: ${error.message}`);
      throw error;
    } finally {
      redirect.close();
      this.signing = null;
    }
    return this.changed();
  }

  /** Opens a service's API documentation or the page where a developer app is registered, from AEL's list only. */
  async open(service: string, page: ConnectorPage): Promise<null> {
    const known = (await this.list()).services.find((s) => s.service === service);
    const url = page === 'register' ? known?.oauth?.register : known?.docs;
    if (!url || !url.startsWith('https://')) throw new ConnectorsError('not_found', 'AEL has no such page for that service.');
    await this.deps.openExternal(url);
    return null;
  }

  cancelSignIn(): void {
    this.signing?.close();
  }

  private async xeroTenant(accessToken: string): Promise<string | null> {
    try {
      const response = await this.deps.fetch('https://api.xero.com/connections', {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      });
      const data = await response.json();
      const first = Array.isArray(data) ? data.find((c) => c && typeof c === 'object' && (c as { tenantType?: unknown }).tenantType === 'ORGANISATION') : null;
      const id = first && typeof (first as { tenantId?: unknown }).tenantId === 'string' ? (first as { tenantId: string }).tenantId : null;
      return id && /^[0-9a-f-]{36}$/.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  private keep(name: string, tokens: { accessToken: string; expiresIn: number; refreshToken: string | null }, before: SignIn | null): void {
    const signIn: SignIn = {
      refreshToken: tokens.refreshToken ?? before?.refreshToken ?? null,
      accessToken: tokens.accessToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
    };
    this.deps.keys.set(`connector-oauth:${name}`, JSON.stringify(signIn));
  }

  private async tokenRequest(service: ConnectorService, client: Client, form: Record<string, string>): Promise<{ accessToken: string; expiresIn: number; refreshToken: string | null }> {
    const oauth = service.oauth!;
    const body = new URLSearchParams(form);
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    const basic = (oauth as { token_auth?: string }).token_auth === 'basic';
    if (basic && client.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`;
    else {
      body.set('client_id', client.clientId);
      if (client.clientSecret && oauth.client_secret) body.set('client_secret', client.clientSecret);
    }
    let response: Awaited<ReturnType<HttpFetch>>;
    try {
      response = await this.deps.fetch(oauth.token, { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new OAuthError('failed', `${service.title}'s sign-in server cannot be reached (${error instanceof Error ? error.message : String(error)})`);
    }
    let data: Record<string, unknown> = {};
    try {
      const parsed = await response.json();
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      // not JSON: handled below
    }
    if (response.status >= 400 || typeof data.access_token !== 'string' || !data.access_token) {
      const code = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
      const said = typeof data.error_description === 'string' ? data.error_description.split('\n')[0]?.slice(0, 200) : '';
      const refused = ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(code);
      throw new OAuthError(refused ? 'refused' : 'failed', `${code}${said ? `: ${said}` : ''}`);
    }
    const expires = typeof data.expires_in === 'number' ? data.expires_in : Number(data.expires_in ?? 3600);
    return {
      accessToken: data.access_token,
      expiresIn: Number.isFinite(expires) && expires > 0 ? expires : 3600,
      refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
    };
  }

  /** An access token for the engine: the kept one while it lasts (unless `fresh`), else one from the refresh token. */
  async accessToken(name: string, fresh = false): Promise<{ token: string; expiresIn: number }> {
    const running = this.inflight.get(name);
    if (running) return running;
    const work = (async () => {
      const signIn = this.read(`connector-oauth:${name}`, SignInSchema);
      if (!signIn) throw new OAuthError('no_refresh', 'not signed in');
      const left = signIn.expiresAt ? Math.floor((signIn.expiresAt - this.now()) / 1000) : 0;
      if (!fresh && signIn.accessToken && left > 120) return { token: signIn.accessToken, expiresIn: left };
      if (!signIn.refreshToken) throw new OAuthError('no_refresh', 'the sign-in has expired and the service gave no refresh token');
      const listed = await this.list();
      const account = listed.accounts.find((a) => a.name === name);
      const service = account && listed.services.find((s) => s.service === account.service);
      const client = service ? this.clientOf(name, service.service) : null;
      if (!service?.oauth || !client) throw new OAuthError('no_refresh', 'the account or its developer app is gone');
      const tokens = await this.tokenRequest(service, client, { grant_type: 'refresh_token', refresh_token: signIn.refreshToken });
      this.keep(name, tokens, signIn);
      return { token: tokens.accessToken, expiresIn: tokens.expiresIn };
    })();
    this.inflight.set(name, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(name);
    }
  }

  /** The answer to the engine's token job for a connector account. */
  async tokenAnswer(job: ConnectorTokenJob): Promise<unknown> {
    try {
      const { token, expiresIn } = await this.accessToken(job.account, job.fresh === true);
      return { access_token: token, expires_in: expiresIn };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof OAuthError && (error.code === 'refused' || error.code === 'no_refresh')) {
        if (error.code === 'refused') {
          this.deps.keys.delete(`connector-oauth:${job.account}`);
          void this.changed().catch(() => {});
        }
        return { error: { code: 'not_signed_in', message: `the sign-in to ${job.account} no longer works (${message.slice(0, 160)}): sign in again in Settings → Connectors` } };
      }
      this.deps.log.warn('connectors', `no access token for ${job.account}: ${message}`);
      return { error: { code: 'failed', message: message.slice(0, 200) } };
    }
  }

  stop(): void {
    this.signing?.close();
  }
}

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof ConnectorsError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    if (error instanceof z.ZodError) return { ok: false, error: { code: 'bad_request', message: error.issues[0]?.message ?? 'not valid' } };
    throw error;
  }
}

/** Settings → Connectors. Every change, test and sign-in needs a click or a key press just before. */
export function connectorsHandlers(connectors: ConnectorsManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: (grant: PresenceGrant) => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      const grant = presence.consume(sender.id);
      if (!grant) {
        log.warn('connectors', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work(grant);
    });
  return {
    connectorsInfo: () => guard(() => connectors.info()),
    connectorSave: ({ sender }: InvokeContext, save: ConnectorSave) => withPresence(sender, 'connect an account', (grant) => connectors.save(save, grant)),
    connectorRemove: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'disconnect an account', (grant) => connectors.remove(name, grant)),
    connectorTest: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'test an account', (grant) => connectors.test(name, grant)),
    connectorSignIn: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'start a sign-in', (grant) => connectors.signIn(name, grant)),
    connectorCancelSignIn: () => guard(() => (connectors.cancelSignIn(), null)),
    connectorOpen: (_context: InvokeContext, service: string, page: ConnectorPage) => guard(() => connectors.open(service, page)),
  };
}
