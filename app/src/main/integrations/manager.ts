// API keys and MCP servers (Settings → API keys and Settings → MCP servers;
// docs/decisions/0014-integrations-and-triggers.md, items 2, 5 and 6).
//
// - A key is a [keys.<name>] table in the profile's policy (where it may be sent, in which header);
//   its value is kept by a SecretStore (Electron safeStorage, so the OS keychain) and reaches only the
//   engine, as AEL_APIKEY_<NAME> when the engine starts. Never the renderer, a log, the policy or a run.
// - An MCP server is a [mcp.servers.<name>] table and its "mcp.<name>" grant. Saving one is one policy
//   change through PUT /v1/policy with the presence token. Syncing its tools (which accepts what the
//   server offers) needs the presence token too.
// - A server over HTTP signs in with a key, or with OAuth (./mcp-oauth.ts): the app keeps the refresh
//   token and answers the engine's token jobs (`kind: "mcp"`, over GET /v1/accounts/jobs, which
//   AccountsManager follows and hands on here).
// - AEL's list (./catalog.ts) adds a remote server in one step, or installs a local one into
//   <data>/mcp/<name>/ (./installer.ts) and runs it on the app's Node.js (`ael-node`).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ApiKeySaveSchema,
  McpServerSaveSchema,
  type ApiKeySave,
  type ApiKeySummary,
  type CatalogAdd,
  type CatalogEntry,
  type Effect,
  type IntegrationsInfo,
  type McpCheck,
  type McpServerSave,
  type McpServerSummary,
} from '../../shared/integrations';
import type { IpcResult } from '../../shared/ipc';
import { listenForRedirect, OAuthError } from '../accounts/oauth';
import type { KeyStore } from '../cloud/cloud';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate, PresenceGrant } from '../presence';
import { MultiLineGrant, splitTables, tableNamed, withScopeLine, withTables } from '../setup/policy-models';
import { MCP_CATALOG, catalogEntry, type LocalCatalogEntry } from './catalog';
import { installTree, InstallError, type BytesFetch } from './installer';
import {
  authorizeUrl,
  checkIssuer,
  CIMD_CLIENT_ID,
  discover,
  exchangeCode,
  freshProof,
  McpSignInError,
  REDIRECT_PATH,
  refreshTokens,
  register,
  scopeUnion,
  type HttpFetch,
  type TokenTarget,
} from './mcp-oauth';

export const APIKEY_ENV_PREFIX = 'AEL_APIKEY_';
export const NODE_PROGRAM = 'ael-node';
const KEYS_MARK = '# Settings → API keys';
const MCP_MARK = '# Settings → MCP servers';

export class IntegrationsError extends Error {
  constructor(
    readonly code: 'policy' | 'bad_request' | 'no_key' | 'in_use' | 'not_found' | 'not_plain' | 'exists' | 'sign_in' | 'install' | 'busy',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export interface IntegrationsDeps {
  client: { request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, options?: RequestOptions): Promise<unknown> };
  keys: KeyStore;
  /** Restarts the engine, so that it starts with the keys saved now: only for an engine without PUT /v1/keys. */
  restartEngine(): Promise<unknown>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: IntegrationsInfo): void;
  /** Opens a sign-in page in the system browser. */
  openExternal(url: string): Promise<void>;
  /** Asks for the folder the filesystem server may use. */
  chooseFolder(): Promise<string | null>;
  fetch: HttpFetch & BytesFetch;
  /** <data>/mcp: where local servers from AEL's list are installed. */
  mcpDir: string;
  now?: () => number;
}

/** The engine's environment variable for a key (engine: keys.env_name). */
export function keyEnv(name: string): string {
  return APIKEY_ENV_PREFIX + name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

/** The environment without inherited AEL_APIKEY_* variables, plus `secrets`: only what Settings saved reaches the engine. */
export function withApiKeys(env: Record<string, string | undefined>, secrets: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) if (!name.startsWith(APIKEY_ENV_PREFIX)) out[name] = value;
  return { ...out, ...secrets };
}

const str = (value: string): string => JSON.stringify(value);

/** A key's URL patterns as the engine takes them: hosts named, no wildcard-only or bare-TLD patterns. */
export function checkKeyUrls(urls: string[]): string[] {
  return urls.map((raw) => {
    const value = raw.trim();
    const host = (value.includes('://') ? value.split('://')[1] ?? '' : value).split('/')[0]?.split(':')[0] ?? '';
    if (!host || host === '*' || /^\*\.[^.]+$/.test(host) || !/^(\*\.)?[A-Za-z0-9.-]+$/.test(host)) {
      throw new IntegrationsError('bad_request', `${value.slice(0, 100) || 'An empty address'}: give the site the key is for, such as https://api.example.com.`);
    }
    if (value.includes('://') && !/^https?:\/\//i.test(value)) throw new IntegrationsError('bad_request', `${value.slice(0, 100)}: the address must start with https://.`);
    return value;
  });
}

export function keyTable(save: ApiKeySave): string {
  const lines = [`${KEYS_MARK}. The key itself is not in this file: AEL keeps it encrypted with the OS keychain.`, `[keys.${save.name}]`, `urls = [${save.urls.map(str).join(', ')}]`];
  const header = save.header ?? 'Authorization';
  if (header !== 'Authorization') lines.push(`header = ${str(header)}`);
  const prefix = save.prefix ?? (header === 'Authorization' ? 'Bearer ' : '');
  if (prefix !== 'Bearer ') lines.push(`prefix = ${str(prefix)}`);
  if (save.env) lines.push(`env = ${str(save.env)}`);
  return lines.join('\n') + '\n';
}

/** A server URL as the engine takes it: https, or plain http to this computer; no user, password or fragment. */
export function checkServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new IntegrationsError('bad_request', 'Give the full address of the MCP server, such as https://mcp.example.com/mcp.');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new IntegrationsError('bad_request', 'The address must start with https:// (plain http only to this computer).');
  if (url.username || url.password) throw new IntegrationsError('bad_request', 'Leave the user name and password out of the address: use a key or a sign-in.');
  if (url.hash) throw new IntegrationsError('bad_request', 'Leave the #… out of the address.');
  return raw.trim();
}

export interface ServerTableOptions {
  effects?: Record<string, string>;
  env?: Record<string, string>;
  /** The catalogue entry's name, for the comment. */
  from?: string;
}

export function serverTable(save: McpServerSave, options: ServerTableOptions = {}): string {
  const lines = [`${MCP_MARK}${options.from ? `: ${options.from}, from AEL's list` : ''}.${save.transport === 'http' && save.auth !== 'none' ? ' No secret is in this file.' : ''}`, `[mcp.servers.${save.name}]`];
  if (save.transport === 'stdio') {
    lines.push(`command = [${(save.command ?? []).map(str).join(', ')}]`);
    const env = Object.entries(options.env ?? {});
    if (env.length) lines.push(`env = { ${env.map(([k, v]) => `${k} = ${str(v)}`).join(', ')} }`);
  } else {
    lines.push(`url = ${str(save.url ?? '')}`);
    if (save.auth === 'key' && save.key) lines.push(`key = ${str(save.key)}`);
    if (save.auth === 'oauth') lines.push('oauth = true');
  }
  if (save.timeoutS) lines.push(`timeout = "${save.timeoutS}s"`);
  if (save.trustAnnotations) lines.push('trust_annotations = true');
  const effects = Object.entries(options.effects ?? {}).sort(([a], [b]) => a.localeCompare(b));
  if (effects.length) lines.push(`effects = { ${effects.map(([tool, effect]) => `${str(tool)} = ${str(effect)}`).join(', ')} }`);
  return lines.join('\n') + '\n';
}

export function serverGrantLine(name: string): string {
  return `${str(`mcp.${name}`)} = ["*"]  ${MCP_MARK}: workflows may use this server's tools`;
}

function withoutTables(text: string, isTable: (header: string) => boolean): string {
  const { rest } = splitTables(text, isTable);
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

function withGrant(text: string, scope: string, line: string | null): string {
  try {
    return withScopeLine(text, scope, line);
  } catch (error) {
    if (error instanceof MultiLineGrant) throw new IntegrationsError('not_plain', error.message);
    throw error;
  }
}

// ---------------------------------------------------------------- what the engine says

const KeyAnswer = z.looseObject({ name: z.string(), urls: z.array(z.string()), header: z.string(), prefix: z.string(), env: z.string().nullish() });
const ServerAnswer = z.looseObject({
  name: z.string(),
  transport: z.enum(['stdio', 'http']),
  where: z.string(),
  remote: z.boolean(),
  command: z.array(z.string()).default([]),
  url: z.string().nullish(),
  env: z.record(z.string(), z.string()).default({}),
  key: z.string().nullish(),
  oauth: z.boolean().default(false),
  trust_annotations: z.boolean().default(false),
  effects: z.record(z.string(), z.string()).default({}),
  timeout_ms: z.number().default(60_000),
  grants: z.array(z.string()).default([]),
});
type ServerAnswer = z.infer<typeof ServerAnswer>;

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  integrations: z
    .looseObject({ keys: z.record(z.string(), KeyAnswer), mcp: z.record(z.string(), ServerAnswer) })
    .nullish(),
});
type Integrations = NonNullable<z.infer<typeof PolicyAnswer>['integrations']>;

const ToolAnswer = z.looseObject({ capability: z.string().nullish(), tool: z.string().nullish(), effect: z.string().nullish(), description: z.string().nullish() });
const McpAnswer = z.looseObject({
  servers: z.array(z.looseObject({ name: z.string(), synced: z.string().nullish(), tools: z.array(ToolAnswer).default([]) })),
});

const CheckAnswer = z.looseObject({
  name: z.string(),
  era: z.string(),
  version: z.string(),
  server: z.looseObject({ name: z.string(), version: z.string() }),
  synced: z.string().nullish(),
  tools: z.array(z.looseObject({ tool: z.string(), status: z.enum(['same', 'changed', 'new', 'gone']) })),
  excluded: z.record(z.string(), z.string()).default({}),
  drift: z.boolean(),
});

/** What the app keeps for an MCP sign-in, encrypted in the key store under mcp:<name>. */
const SignInSchema = z
  .object({
    url: z.string(),
    resource: z.string(),
    issuer: z.string(),
    tokenEndpoint: z.string(),
    clientId: z.string(),
    clientSecret: z.string().optional(),
    authMethod: z.enum(['none', 'client_secret_post', 'client_secret_basic']),
    how: z.enum(['own', 'cimd', 'dcr']),
    scopes: z.array(z.string()),
    /** Scopes the server asked for since (403 insufficient_scope): the next sign-in asks for them too. */
    wanted: z.array(z.string()).default([]),
    refreshToken: z.string().nullable(),
    accessToken: z.string().nullable(),
    expiresAt: z.number().nullable(),
  })
  .strict();
type SignIn = z.infer<typeof SignInSchema>;

const OwnClientSchema = z.object({ clientId: z.string(), clientSecret: z.string().optional() }).strict();

export const McpTokenJobSchema = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  op: z.literal('token'),
  kind: z.literal('mcp'),
  server: z.string().regex(/^[a-z][a-z0-9_]*$/),
  fresh: z.boolean().optional(),
  scope: z.string().max(2000).optional(),
});
export type McpTokenJob = z.infer<typeof McpTokenJobSchema>;

// ---------------------------------------------------------------- the manager

export class IntegrationsManager {
  private busy: string | null = null;
  private signing: { name: string; close(): void } | null = null;
  private readonly inflight = new Map<string, Promise<{ token: string; expiresIn: number }>>();
  private cimdCheckedAt = 0;
  private cimdOk = false;

  constructor(private readonly deps: IntegrationsDeps) {}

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

  /** The keys the engine starts with: AEL_APIKEY_<NAME>, from the key store only. */
  engineKeys(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const entry of this.safeNames()) {
      if (!entry.startsWith('apikey:')) continue;
      const name = entry.slice('apikey:'.length);
      try {
        const value = this.deps.keys.get(entry);
        if (value) out[keyEnv(name)] = value;
      } catch (error) {
        this.deps.log.warn('integrations', `the saved key ${name} cannot be read (${error instanceof Error ? error.message : String(error)}); save it again in Settings`);
      }
    }
    return out;
  }

  private async policy(): Promise<{ text: string; section: Integrations }> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.integrations) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new IntegrationsError('policy', `Fix the policy first (Settings → Policy): ${problem}`);
    }
    return { text: answer.text ?? '', section: answer.integrations };
  }

  private signInOf(name: string): SignIn | null {
    try {
      const raw = this.deps.keys.get(`mcp:${name}`);
      return raw ? SignInSchema.parse(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  private ownClient(name: string): z.infer<typeof OwnClientSchema> | null {
    try {
      const raw = this.deps.keys.get(`mcp-own:${name}`);
      return raw ? OwnClientSchema.parse(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }

  /** The folder of a local server from AEL's list. */
  serverDir(name: string): string {
    return path.join(this.deps.mcpDir, name);
  }

  /** Which catalogue entry a server is, by its address or by the program it runs. */
  private catalogOf(server: ServerAnswer): { id: string; installed: boolean | null } | null {
    for (const entry of MCP_CATALOG.servers) {
      if (entry.kind === 'remote' && server.url === entry.url) return { id: entry.id, installed: null };
      if (entry.kind === 'local' && server.command[0] === NODE_PROGRAM) {
        const program = path.join(this.serverDir(server.name), 'node_modules', ...entry.package.split('/'), ...entry.bin.split('/'));
        if (server.command[1] === program) return { id: entry.id, installed: fs.existsSync(program) };
      }
    }
    return null;
  }

  async info(): Promise<IntegrationsInfo> {
    const names = new Set(this.safeNames());
    const catalogBase = (added: Map<string, string>): CatalogEntry[] =>
      MCP_CATALOG.servers.map((e) => ({
        id: e.id,
        name: e.name,
        publisher: e.publisher,
        description: e.description,
        kind: e.kind,
        url: e.kind === 'remote' ? e.url : null,
        auth: e.kind === 'remote' ? e.auth : 'none',
        keyHelp: e.kind === 'remote' ? (e.key_help ?? null) : null,
        docs: e.kind === 'remote' ? e.docs : null,
        package: e.kind === 'local' ? e.package : null,
        version: e.kind === 'local' ? e.version : null,
        licence: e.kind === 'local' ? e.licence : null,
        source: e.kind === 'local' ? e.source : null,
        sizeBytes: e.kind === 'local' ? e.size_bytes : null,
        asksFolder: e.kind === 'local' && e.args.includes('{folder}'),
        added: added.get(e.id) ?? null,
      }));
    const base: IntegrationsInfo = { keysProtected: this.deps.keys.protected, keys: [], servers: [], catalog: catalogBase(new Map()), busy: this.busy };
    try {
      const { section } = await this.policy();
      let synced = new Map<string, { synced: string | null; tools: McpServerSummary['tools'] }>();
      if (Object.keys(section.mcp).length) {
        try {
          const answer = McpAnswer.parse(await this.deps.client.request('GET', '/v1/mcp'));
          synced = new Map(
            answer.servers.map((s) => [
              s.name,
              {
                synced: s.synced ?? null,
                tools: s.tools.map((t) => ({ capability: t.capability ?? '', tool: t.tool ?? '', effect: t.effect ?? 'external', description: t.description ?? '' })),
              },
            ]),
          );
        } catch (error) {
          this.deps.log.warn('integrations', `the MCP servers' tools cannot be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const added = new Map<string, string>();
      const servers: McpServerSummary[] = Object.values(section.mcp).map((s) => {
        const catalog = this.catalogOf(s);
        if (catalog) added.set(catalog.id, s.name);
        const signIn = s.oauth ? this.signInOf(s.name) : null;
        const usable = !!signIn && signIn.url === s.url && (!!signIn.refreshToken || (signIn.expiresAt ?? 0) > this.now());
        return {
          name: s.name,
          transport: s.transport,
          where: s.where,
          remote: s.remote,
          command: s.command,
          url: s.url ?? null,
          auth: s.oauth ? 'oauth' : s.key ? 'key' : 'none',
          key: s.key ?? null,
          timeoutMs: s.timeout_ms,
          trustAnnotations: s.trust_annotations,
          effects: s.effects,
          granted: s.grants.length > 0,
          synced: synced.get(s.name)?.synced ?? null,
          tools: synced.get(s.name)?.tools ?? [],
          signedIn: usable,
          needsSignIn: !!signIn && signIn.wanted.some((w) => !signIn.scopes.includes(w)),
          catalog: catalog?.id ?? null,
          installed: catalog?.installed ?? null,
        };
      });
      const keys: ApiKeySummary[] = Object.values(section.keys).map((k) => ({
        name: k.name,
        urls: k.urls,
        header: k.header,
        prefix: k.prefix,
        env: k.env ?? null,
        set: names.has(`apikey:${k.name}`),
        usedBy: Object.values(section.mcp).filter((s) => s.key === k.name).map((s) => s.name),
      }));
      return {
        ...base,
        keys: keys.sort((a, b) => a.name.localeCompare(b.name)),
        servers: servers.sort((a, b) => a.name.localeCompare(b.name)),
        catalog: catalogBase(added),
      };
    } catch (error) {
      return { ...base, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  // ---------------------------------------------------------------- API keys

  async saveKey(request: ApiKeySave, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const save = ApiKeySaveSchema.parse({ ...request, urls: checkKeyUrls(request.urls) });
    const { text } = await this.policy();
    const exists = this.safeNames().includes(`apikey:${save.name}`);
    if (!save.secret && !exists) throw new IntegrationsError('no_key', 'Paste the key.');
    const next = withTables(text, tableNamed(`keys.${save.name}`), keyTable(save)).text;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('integrations', `saved the key ${save.name} for ${save.urls.join(', ')} (a click in Settings)`);
    if (save.secret) {
      this.deps.keys.set(`apikey:${save.name}`, save.secret.trim());
      this.deps.log.info('integrations', `saved the value of the key ${save.name} (${this.protectedText()})`);
      await this.handOver(save.name, save.secret.trim(), grant);
    }
    return this.changed();
  }

  /**
   * A credential card on the Tasks screen (decision 0022, item 2): the key goes where the card says, its URLs
   * added to the key's own, and the running engine gets it at once, so the waiting task can go on.
   */
  async saveCardKey(card: { name: string; urls: string[]; secret: string }, grant: PresenceGrant): Promise<void> {
    const { section } = await this.policy();
    const current = section.keys[card.name];
    const urls = [...new Set([...(current?.urls ?? []), ...card.urls])].slice(0, 20);
    await this.saveKey({ name: card.name, urls, ...(current ? { header: current.header, prefix: current.prefix, ...(current.env ? { env: current.env } : {}) } : {}), secret: card.secret }, grant);
  }

  /** Gives a key just saved to the running engine (PUT /v1/keys); an engine that predates it is restarted. */
  private async handOver(name: string, value: string, grant: PresenceGrant): Promise<void> {
    try {
      await this.deps.client.request('PUT', `/v1/keys/${encodeURIComponent(name)}`, { body: { value }, presence: grant });
      this.deps.log.info('integrations', `handed the key ${name} to the running engine`);
    } catch (error) {
      if (!(error instanceof EngineRequestError) || error.status !== 404) throw error;
      this.deps.log.info('integrations', `the engine cannot take keys while it runs; restarting it to pass the key ${name} on`);
      await this.deps.restartEngine();
    }
  }

  async removeKey(name: string, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const { text, section } = await this.policy();
    const users = Object.values(section.mcp).filter((s) => s.key === name).map((s) => s.name);
    if (users.length) throw new IntegrationsError('in_use', `The MCP server ${users.join(', ')} signs in with this key: change or remove it first.`);
    if (section.keys[name]) {
      await this.deps.client.request('PUT', '/v1/policy', { body: { text: withoutTables(text, tableNamed(`keys.${name}`)) }, presence: grant });
    }
    const had = this.safeNames().includes(`apikey:${name}`);
    this.deps.keys.delete(`apikey:${name}`);
    this.deps.log.info('integrations', `removed the key ${name} (a click in Settings)`);
    if (had) {
      try {
        await this.deps.client.request('DELETE', `/v1/keys/${encodeURIComponent(name)}`, { presence: grant });
      } catch (error) {
        if (!(error instanceof EngineRequestError) || error.status !== 404) throw error;
        await this.deps.restartEngine();
      }
    }
    return this.changed();
  }

  private protectedText(): string {
    return this.deps.keys.protected ? 'encrypted with the OS keychain' : 'this system has no keychain: kept in an owner-only file';
  }

  // ---------------------------------------------------------------- MCP servers

  async saveServer(request: McpServerSave, grant: PresenceGrant, options: { from?: string; env?: Record<string, string> } = {}): Promise<IntegrationsInfo> {
    const save = McpServerSaveSchema.parse(request);
    if (save.transport === 'stdio') {
      if (!save.command?.length || !save.command[0]?.trim()) throw new IntegrationsError('bad_request', 'Give the program to start, and its arguments.');
      if (save.auth !== 'none') throw new IntegrationsError('bad_request', 'A program gets its secrets as variables, not as a key or a sign-in.');
    } else {
      save.url = checkServerUrl(save.url ?? '');
    }
    const { text, section } = await this.policy();
    const current = section.mcp[save.name];
    let next = text;
    let restart = false;
    if (save.auth === 'key') {
      if (!save.key) throw new IntegrationsError('bad_request', 'Choose the key this server signs in with.');
      const known = section.keys[save.key];
      if (!known) {
        if (!save.secret) throw new IntegrationsError('no_key', 'Paste the key, or choose one saved in Settings → API keys.');
        next = withTables(next, tableNamed(`keys.${save.key}`), keyTable({ name: save.key, urls: [new URL(save.url ?? '').origin] })).text;
      }
      if (save.secret) restart = true;
    }
    const effects = current?.effects ?? {};
    next = withTables(next, tableNamed(`mcp.servers.${save.name}`), serverTable(save, { effects, env: options.env ?? (current?.env && save.transport === 'stdio' ? current.env : undefined), from: options.from })).text;
    next = withGrant(next, `mcp.${save.name}`, serverGrantLine(save.name));
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('integrations', `${current ? 'changed' : 'added'} the MCP server ${save.name} (${save.transport === 'http' ? save.url : 'a program on this computer'}; ${save.auth === 'none' ? 'no sign-in' : save.auth === 'key' ? `the key ${save.key}` : 'a sign-in'}) (a click in Settings)`);
    // A new address or another way to sign in: the old sign-in no longer fits.
    if (current && (current.url !== (save.url ?? null) || !(save.auth === 'oauth' && current.oauth))) await this.signOutQuietly(save.name);
    if (save.auth === 'oauth' && save.clientId !== undefined) {
      if (save.clientId.trim()) this.deps.keys.set(`mcp-own:${save.name}`, JSON.stringify({ clientId: save.clientId.trim() }));
      else this.deps.keys.delete(`mcp-own:${save.name}`);
    }
    if (save.auth === 'key' && save.key && save.secret) {
      this.deps.keys.set(`apikey:${save.key}`, save.secret.trim());
      this.deps.log.info('integrations', `saved the value of the key ${save.key} (${this.protectedText()})`);
      if (restart) await this.handOver(save.key, save.secret.trim(), grant);
    }
    return this.changed();
  }

  async removeServer(name: string, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const { text, section } = await this.policy();
    const server = section.mcp[name];
    if (!server) throw new IntegrationsError('not_found', `There is no MCP server named ${name}.`);
    let next = withoutTables(text, tableNamed(`mcp.servers.${name}`));
    next = withGrant(next, `mcp.${name}`, null);
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    await this.signOutQuietly(name);
    this.deps.keys.delete(`mcp-own:${name}`);
    const catalog = this.catalogOf(server);
    if (catalog?.installed !== null && catalog !== null) {
      // The installed packages go; files the server keeps in its folder (the memory graph) stay.
      fs.rmSync(path.join(this.serverDir(name), 'node_modules'), { recursive: true, force: true });
    }
    this.deps.log.info('integrations', `removed the MCP server ${name} and its grant (a click in Settings)`);
    return this.changed();
  }

  /** The person's classification of each tool; written to the policy, then the tools are synced again with it. */
  async setEffects(name: string, effects: Record<string, Effect>, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const { text, section } = await this.policy();
    const server = section.mcp[name];
    if (!server) throw new IntegrationsError('not_found', `There is no MCP server named ${name}.`);
    const save = this.saveOf(server);
    const env = server.transport === 'stdio' ? server.env : undefined;
    const catalog = this.catalogOf(server);
    const from = catalog ? catalogEntry(catalog.id)?.name : undefined;
    const next = withTables(text, tableNamed(`mcp.servers.${name}`), serverTable(save, { effects, env, from })).text;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('integrations', `changed what the tools of ${name} do: ${Object.entries(effects).map(([t, e]) => `${t} ${e}`).join(', ') || 'no classification'} (a click in Settings)`);
    await this.deps.client.request('POST', `/v1/mcp/${name}/sync`, { body: {}, presence: grant });
    return this.changed();
  }

  private saveOf(server: ServerAnswer): McpServerSave {
    return {
      name: server.name,
      transport: server.transport,
      ...(server.transport === 'stdio' ? { command: server.command } : { url: server.url ?? '' }),
      auth: server.oauth ? 'oauth' : server.key ? 'key' : 'none',
      ...(server.key ? { key: server.key } : {}),
      ...(server.timeout_ms !== 60_000 ? { timeoutS: Math.max(1, Math.round(server.timeout_ms / 1000)) } : {}),
      trustAnnotations: server.trust_annotations,
    };
  }

  async check(name: string): Promise<McpCheck> {
    const answer = CheckAnswer.parse(await this.deps.client.request('POST', `/v1/mcp/${name}/check`, { body: {} }));
    return {
      name: answer.name,
      era: answer.era,
      version: answer.version,
      synced: answer.synced ?? null,
      server: { name: answer.server.name, version: answer.server.version },
      tools: answer.tools.map((t) => ({ tool: t.tool, status: t.status })),
      excluded: Object.entries(answer.excluded).map(([tool, reason]) => ({ tool, reason })),
      drift: answer.drift,
    };
  }

  async sync(name: string, grant: PresenceGrant): Promise<IntegrationsInfo> {
    await this.deps.client.request('POST', `/v1/mcp/${name}/sync`, { body: {}, presence: grant });
    this.deps.log.info('integrations', `synced the tools of the MCP server ${name} (a click in Settings)`);
    return this.changed();
  }

  // ---------------------------------------------------------------- AEL's list

  async addFromCatalog(add: CatalogAdd, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const entry = catalogEntry(add.id);
    if (!entry) throw new IntegrationsError('not_found', `AEL's list has no server ${add.id}.`);
    const { section } = await this.policy();
    if (section.mcp[add.name]) throw new IntegrationsError('exists', `There is already an MCP server named ${add.name}. Choose another name.`);
    if (entry.kind === 'remote') {
      const save: McpServerSave = {
        name: add.name,
        transport: 'http',
        url: entry.url,
        auth: entry.auth,
        trustAnnotations: false,
        ...(entry.auth === 'key' ? { key: add.name.replace(/_/g, '-'), ...(add.secret ? { secret: add.secret } : {}) } : {}),
      };
      return this.saveServer(save, grant, { from: entry.name });
    }
    return this.installLocal(entry, add, grant);
  }

  private async installLocal(entry: LocalCatalogEntry, add: CatalogAdd, grant: PresenceGrant): Promise<IntegrationsInfo> {
    const folder = add.folder?.trim();
    if (entry.args.includes('{folder}')) {
      if (!folder || !path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        throw new IntegrationsError('bad_request', 'Choose the folder this server may use, with the button.');
      }
    }
    if (this.busy) throw new IntegrationsError('busy', `AEL is still busy with ${this.busy}.`);
    const dir = this.serverDir(add.name);
    this.busy = add.name;
    this.emitQuietly();
    try {
      this.deps.log.info('integrations', `installing ${entry.package}@${entry.version} (${entry.lock.length} packages from registry.npmjs.org, checked against AEL's list) into ${dir} (a click in Settings)`);
      await installTree({ dir, lock: entry.lock, fetch: this.deps.fetch });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('integrations', `the install of ${entry.package} failed: ${message}`);
      throw new IntegrationsError('install', error instanceof InstallError ? message : `The install did not finish: ${message}`);
    } finally {
      this.busy = null;
    }
    const fill = (value: string): string => value.replaceAll('{dir}', dir).replaceAll('{folder}', folder ?? '');
    const program = path.join(dir, 'node_modules', ...entry.package.split('/'), ...entry.bin.split('/'));
    const env = Object.fromEntries(Object.entries(entry.env ?? {}).map(([k, v]) => [k, fill(v)]));
    return this.saveServer({ name: add.name, transport: 'stdio', command: [NODE_PROGRAM, program, ...entry.args.map(fill)], auth: 'none', trustAnnotations: false }, grant, { from: entry.name, env });
  }

  chooseFolder(): Promise<string | null> {
    return this.deps.chooseFolder();
  }

  // ---------------------------------------------------------------- signing in

  /** Whether AEL's client ID metadata document is served (until the site has it, servers are asked to register AEL). */
  private async cimdAvailable(): Promise<boolean> {
    if (this.cimdOk || this.now() - this.cimdCheckedAt < 10 * 60_000) return this.cimdOk;
    this.cimdCheckedAt = this.now();
    try {
      const response = await this.deps.fetch(CIMD_CLIENT_ID, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
      const data = response.status === 200 ? ((await response.json()) as Record<string, unknown>) : null;
      this.cimdOk = data?.client_id === CIMD_CLIENT_ID;
    } catch {
      this.cimdOk = false;
    }
    return this.cimdOk;
  }

  async signIn(name: string): Promise<IntegrationsInfo> {
    const { section } = await this.policy();
    const server = section.mcp[name];
    if (!server || !server.url || !server.oauth) throw new IntegrationsError('not_found', `${name} is not an MCP server that signs in.`);
    this.signing?.close();
    const previous = this.signInOf(name);
    const proof = freshProof();
    const redirect = await listenForRedirect({ host: '127.0.0.1', path: REDIRECT_PATH, state: proof.state, again: 'Settings → MCP servers' });
    this.signing = { name, close: () => redirect.close() };
    this.busy = name;
    this.emitQuietly();
    try {
      const discovery = await discover(server.url, this.deps.fetch);
      const own = this.ownClient(name);
      const client = await register(discovery, { ...(own ? { own } : {}), redirectUri: redirect.uri, cimdAvailable: () => this.cimdAvailable() }, this.deps.fetch);
      const scopes = scopeUnion(discovery.scopes, previous?.url === server.url ? [...previous.scopes, ...previous.wanted] : []);
      const url = authorizeUrl(discovery, client, { redirectUri: redirect.uri, scopes, state: proof.state, challenge: proof.challenge });
      this.deps.log.info('integrations', `opening the sign-in for the MCP server ${name} (${new URL(discovery.issuer).host}, client ${client.how === 'own' ? 'yours' : client.how === 'cimd' ? 'ael.run' : 'registered now'}) in the browser`);
      await this.deps.openExternal(url);
      const code = await redirect.code;
      checkIssuer(redirect.params(), discovery);
      const target: TokenTarget = { tokenEndpoint: discovery.tokenEndpoint, resource: discovery.resource, clientId: client.clientId, ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}), authMethod: client.authMethod };
      const tokens = await exchangeCode(target, code, proof.verifier, redirect.uri, this.deps.fetch);
      const signIn: SignIn = {
        url: server.url,
        resource: discovery.resource,
        issuer: discovery.issuer,
        tokenEndpoint: discovery.tokenEndpoint,
        clientId: client.clientId,
        ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
        authMethod: client.authMethod,
        how: client.how,
        scopes: tokens.scope ? scopeUnion(tokens.scope) : scopes,
        wanted: [],
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        expiresAt: this.now() + (tokens.expiresIn - 60) * 1000,
      };
      this.deps.keys.set(`mcp:${name}`, JSON.stringify(signIn));
      this.deps.log.info('integrations', `signed in to the MCP server ${name}${tokens.refreshToken ? '' : ' (no refresh token: sign in again when it lapses)'}`);
      await this.forgetInEngine(name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('integrations', `the sign-in to the MCP server ${name} did not finish: ${message}`);
      const cancelled = error instanceof OAuthError && error.code === 'cancelled';
      throw new IntegrationsError('sign_in', cancelled ? 'The sign-in was cancelled.' : `The sign-in did not finish: ${message}`);
    } finally {
      redirect.close();
      if (this.signing?.name === name) this.signing = null;
      this.busy = null;
    }
    return this.changed();
  }

  cancelSignIn(): void {
    this.signing?.close();
  }

  async signOut(name: string): Promise<IntegrationsInfo> {
    await this.signOutQuietly(name);
    this.deps.log.info('integrations', `signed out of the MCP server ${name}`);
    return this.changed();
  }

  private async signOutQuietly(name: string): Promise<void> {
    const had = this.safeNames().includes(`mcp:${name}`);
    this.deps.keys.delete(`mcp:${name}`);
    if (had) await this.forgetInEngine(name);
  }

  private async forgetInEngine(name: string): Promise<void> {
    await this.deps.client.request('POST', '/v1/accounts/forget', { body: { mcp: name } }).catch(() => {});
  }

  /** An access token for the server: the saved one while it lasts, else from the refresh token (one refresh at a time). */
  async accessToken(name: string, fresh = false): Promise<{ token: string; expiresIn: number }> {
    const saved = this.signInOf(name);
    if (!saved) throw new OAuthError('refused', 'not signed in');
    if (!fresh && saved.accessToken && (saved.expiresAt ?? 0) > this.now()) {
      return { token: saved.accessToken, expiresIn: Math.floor(((saved.expiresAt ?? 0) - this.now()) / 1000) + 60 };
    }
    const running = this.inflight.get(name);
    if (running) return running;
    const work = (async () => {
      if (!saved.refreshToken) throw new OAuthError('refused', 'the sign-in has lapsed and the server gave no refresh token');
      const target: TokenTarget = { tokenEndpoint: saved.tokenEndpoint, resource: saved.resource, clientId: saved.clientId, ...(saved.clientSecret ? { clientSecret: saved.clientSecret } : {}), authMethod: saved.authMethod };
      const tokens = await refreshTokens(target, saved.refreshToken, this.deps.fetch);
      const next: SignIn = {
        ...saved,
        refreshToken: tokens.refreshToken ?? saved.refreshToken, // a server that rotates it sends a new one
        accessToken: tokens.accessToken,
        expiresAt: this.now() + (tokens.expiresIn - 60) * 1000,
        scopes: tokens.scope ? scopeUnion(tokens.scope) : saved.scopes,
      };
      this.deps.keys.set(`mcp:${name}`, JSON.stringify(next));
      return { token: tokens.accessToken, expiresIn: tokens.expiresIn };
    })();
    this.inflight.set(name, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(name);
    }
  }

  /** The answer to one of the engine's token jobs for an MCP server. */
  async tokenAnswer(job: McpTokenJob): Promise<unknown> {
    const name = job.server;
    const saved = this.signInOf(name);
    if (!saved) return { error: { code: 'not_signed_in', message: `AEL is not signed in to the MCP server ${name}: sign in in Settings → MCP servers` } };
    if (job.scope) {
      // A 403 insufficient_scope: this token does not have what the server asks for now. The next sign-in asks for it.
      const asked = scopeUnion(job.scope);
      this.deps.keys.set(`mcp:${name}`, JSON.stringify({ ...saved, wanted: scopeUnion(saved.wanted, asked) }));
      this.deps.log.warn('integrations', `the MCP server ${name} asks for more access (${asked.join(' ').slice(0, 200)}): sign in again in Settings`);
      this.emitQuietly();
      return { error: { code: 'refused', message: `the MCP server ${name} asks for more access (${asked.join(' ').slice(0, 200)}): sign in again in Settings → MCP servers` } };
    }
    try {
      const { token, expiresIn } = await this.accessToken(name, job.fresh === true);
      return { access_token: token, expires_in: expiresIn };
    } catch (error) {
      const refused = error instanceof OAuthError && error.code === 'refused';
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('integrations', `no access token for the MCP server ${name}: ${message}`);
      if (refused) {
        this.deps.keys.set(`mcp:${name}`, JSON.stringify({ ...saved, refreshToken: null, accessToken: null, expiresAt: null }));
        this.emitQuietly();
        return { error: { code: 'refused', message: `the sign-in to the MCP server ${name} no longer works (${message.slice(0, 160)}): sign in again in Settings → MCP servers` } };
      }
      return { error: { code: 'failed', message: `the sign-in server did not answer (${message.slice(0, 160)})` } };
    }
  }

  stop(): void {
    this.signing?.close();
  }

  private emitQuietly(): void {
    void this.changed().catch(() => {});
  }

  private async changed(): Promise<IntegrationsInfo> {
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
    if (error instanceof IntegrationsError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    if (error instanceof McpSignInError) return { ok: false, error: { code: 'sign_in', message: error.message } };
    throw error;
  }
}

/** Settings → API keys and MCP servers. Every policy change, sync, install and sign-in needs a click or a key press just before. */
export function integrationsHandlers(integrations: IntegrationsManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const withPresence = <T>(sender: { id: number }, what: string, work: (grant: PresenceGrant) => Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      const grant = presence.consume(sender.id);
      if (!grant) {
        log.warn('integrations', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work(grant);
    });
  return {
    integrationsInfo: () => guard(() => integrations.info()),
    apiKeySave: ({ sender }: InvokeContext, save: ApiKeySave) => withPresence(sender, 'save an API key', (grant) => integrations.saveKey(save, grant)),
    apiKeyRemove: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'remove an API key', (grant) => integrations.removeKey(name, grant)),
    mcpSave: ({ sender }: InvokeContext, save: McpServerSave) => withPresence(sender, 'save an MCP server', (grant) => integrations.saveServer(save, grant)),
    mcpRemove: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'remove an MCP server', (grant) => integrations.removeServer(name, grant)),
    mcpEffects: ({ sender }: InvokeContext, request: { name: string; effects: Record<string, Effect> }) =>
      withPresence(sender, "change what an MCP server's tools do", (grant) => integrations.setEffects(request.name, request.effects, grant)),
    mcpCheck: (_: InvokeContext, name: string) => guard(() => integrations.check(name)),
    mcpSync: ({ sender }: InvokeContext, name: string) => withPresence(sender, "sync an MCP server's tools", (grant) => integrations.sync(name, grant)),
    mcpAddFromCatalog: ({ sender }: InvokeContext, add: CatalogAdd) => withPresence(sender, "add a server from AEL's list", (grant) => integrations.addFromCatalog(add, grant)),
    mcpChooseFolder: () => guard(() => integrations.chooseFolder()),
    // It opens the system browser: only from a click too.
    mcpSignIn: ({ sender }: InvokeContext, name: string) => withPresence(sender, 'start a sign-in', () => integrations.signIn(name)),
    mcpCancelSignIn: () => guard(() => (integrations.cancelSignIn(), null)),
    mcpSignOut: (_: InvokeContext, name: string) => guard(() => integrations.signOut(name)),
  };
}
