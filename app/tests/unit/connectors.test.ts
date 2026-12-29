// Settings → Connectors (main/integrations/connectors.ts, decision 0026): an account is a [connectors.<name>] table
// and its name in the "connector.<service>" grant, written in one policy change with the presence token; its
// secrets live in the key store and the engine's environment only; an OAuth account signs in with the person's own
// developer app over the loopback redirect, and the app answers the engine's token jobs.
import { describe, expect, it } from 'vitest';
import { AccountsManager, TokenJobSchema } from '../../src/main/accounts/manager';
import type { KeyStore } from '../../src/main/cloud/cloud';
import { EngineRequestError } from '../../src/main/engine/client';
import {
  accountTable,
  connectorEnv,
  connectorsHandlers,
  ConnectorsManager,
  grantLine,
  withConnectorSecrets,
  type ConnectorsDeps,
  type HttpFetch,
} from '../../src/main/integrations/connectors';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import type { ConnectorService, ConnectorsInfo } from '../../src/shared/connectors';

const TOKEN = 'ghp_test0000000000000000000000000000000000';
const POLICY = `# My policy
[permissions]
"web.fetch" = ["*"]
`;

const SERVICES: ConnectorService[] = [
  {
    service: 'github',
    title: 'GitHub',
    domain: 'code',
    summary: 'Repositories, issues and pull requests',
    docs: 'https://docs.github.com/en/rest',
    auth: 'header',
    fields: [{ name: 'token', label: 'Personal access token', secret: true, pattern: '(ghp_|github_pat_)[A-Za-z0-9_]{20,255}' }],
    oauth: null,
    operations: 40,
    effects: { read: 30, write: 6, external: 4 },
    check: 'get_me',
  },
  {
    service: 'quickbooks',
    title: 'QuickBooks',
    domain: 'accounting',
    summary: 'Invoices and customers',
    docs: 'https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/account',
    auth: 'oauth',
    fields: [
      { name: 'host', label: 'Environment', choices: [['sandbox-quickbooks.api.intuit.com', 'Sandbox company'], ['quickbooks.api.intuit.com', 'Live company']] },
      { name: 'realm_id', label: 'Company (realm) ID', pattern: '[0-9]{6,20}' },
    ],
    oauth: {
      authorize: 'https://appcenter.intuit.com/connect/oauth2',
      token: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
      scopes: ['com.intuit.quickbooks.accounting'],
      pkce: false,
      client_secret: true,
      register: 'https://developer.intuit.com/app/developer/dashboard',
      token_auth: 'basic',
    },
    operations: 39,
    effects: { read: 25 },
    check: 'company_info',
  },
  {
    service: 'xero',
    title: 'Xero',
    domain: 'accounting',
    summary: 'Invoices and bills',
    docs: 'https://developer.xero.com/documentation/api/accounting/overview',
    auth: 'oauth',
    fields: [{ name: 'tenant_id', label: 'Organisation (tenant) ID', pattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' }],
    oauth: {
      authorize: 'https://login.xero.com/identity/connect/authorize',
      token: 'https://identity.xero.com/connect/token',
      scopes: ['offline_access', 'accounting.transactions'],
      pkce: true,
      client_secret: false,
      register: 'https://developer.xero.com/app/manage',
    },
    operations: 34,
    effects: { read: 26 },
    check: 'list_connections',
  },
];

type Value = string | string[];

/** Enough TOML for the tables these tests write. */
function parsePolicy(text: string): Record<string, Record<string, Value>> {
  const tables: Record<string, Record<string, Value>> = { '': {} };
  let current = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      current = header[1]!;
      tables[current] ??= {};
      continue;
    }
    const kv = /^("[^"]+"|[A-Za-z0-9_]+)\s*=\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*")/.exec(line);
    if (kv) tables[current]![kv[1]!.replace(/"/g, '')] = JSON.parse(kv[2]!) as Value;
  }
  return tables;
}

class FakeEngine {
  text = POLICY;
  readonly calls: { method: string; url: string; body?: unknown; presence: boolean }[] = [];
  /** Secrets handed to the running engine, as account:field. */
  readonly live = new Map<string, string>();

  listing() {
    const tables = parsePolicy(this.text);
    const grants: Record<string, string[]> = {};
    for (const [scope, value] of Object.entries(tables.permissions ?? {})) if (scope.startsWith('connector.')) grants[scope] = value as string[];
    const accounts = Object.entries(tables)
      .filter(([header]) => header.startsWith('connectors.'))
      .map(([header, t]) => {
        const name = header.slice('connectors.'.length);
        const svc = SERVICES.find((s) => s.service === t.service)!;
        const settings = Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'service' && k !== 'label')) as Record<string, string>;
        const secrets = Object.fromEntries(svc.fields.filter((f) => f.secret).map((f) => [f.name, this.live.has(`${name}:${f.name}`)]));
        const missing = svc.fields.filter((f) => !f.optional && !(settings[f.name] || this.live.has(`${name}:${f.name}`))).map((f) => f.name);
        const scope = `connector.${svc.service}`;
        return { name, service: svc.service, label: (t.label as string | undefined) ?? name, settings, secrets, missing, oauth: svc.auth === 'oauth', grant: scope, granted: (grants[scope] ?? []).some((g) => g === name || g === '*') };
      });
    return { services: SERVICES, accounts, grants };
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, url, body: options.body, presence: options.presence instanceof PresenceGrant });
    const needsPresence = (): void => {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
    };
    if (method === 'GET' && url === '/v1/connectors') return this.listing();
    if (method === 'GET' && url === '/v1/policy') return { text: this.text };
    if (method === 'PUT' && url === '/v1/policy') {
      needsPresence();
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    const secret = /^\/v1\/connectors\/([a-z0-9-]+)\/secrets\/([a-z_]+)$/.exec(url);
    if (secret) {
      needsPresence();
      if (!parsePolicy(this.text)[`connectors.${secret[1]}`]) throw new EngineRequestError('no_account', `the policy connects no account ${secret[1]}`, 404);
      if (method === 'PUT') this.live.set(`${secret[1]}:${secret[2]}`, (options.body as { value: string }).value);
      else this.live.delete(`${secret[1]}:${secret[2]}`);
      return { account: secret[1], field: secret[2], set: method === 'PUT' };
    }
    const test = /^\/v1\/connectors\/([a-z0-9-]+)\/test$/.exec(url);
    if (test && method === 'POST') {
      needsPresence();
      return { account: test[1], ok: true, operation: 'get_me' };
    }
    throw new EngineRequestError('not_found', `no ${method} ${url}`, 404);
  }
}

class MemoryKeys implements KeyStore {
  readonly values = new Map<string, string>();
  get protected(): boolean {
    return true;
  }
  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }
  set(name: string, value: string): void {
    this.values.set(name, value);
  }
  delete(name: string): void {
    this.values.delete(name);
  }
  names(): string[] {
    return [...this.values.keys()];
  }
}

function click(): PresenceGrant {
  const gate = new PresenceGate();
  gate.noteInput(1, { type: 'mouseUp', button: 'left' });
  return gate.consume(1) as PresenceGrant;
}

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: URLSearchParams | null;
}

function rig(answer: (sent: Sent) => { status: number; body: unknown } = () => ({ status: 404, body: {} })) {
  const engine = new FakeEngine();
  const keys = new MemoryKeys();
  const logs: string[] = [];
  const emitted: ConnectorsInfo[] = [];
  const opened: string[] = [];
  const sent: Sent[] = [];
  let now = 1_000_000;
  let browser: ((url: string) => Promise<void>) | null = null;
  const fetcher: HttpFetch = async (url, init) => {
    const one = { url, method: init.method, headers: init.headers, body: init.body ? new URLSearchParams(init.body) : null };
    sent.push(one);
    const { status, body } = answer(one);
    return { status, json: async () => body };
  };
  const deps: ConnectorsDeps = {
    client: engine,
    keys,
    log: { info: (area, message) => logs.push(`${area}: ${message}`), warn: (area, message) => logs.push(`${area}: ${message}`) },
    emit: (info) => emitted.push(info),
    openExternal: async (url) => {
      opened.push(url);
      // a real browser shows an error page when the redirect fails; the tests check what the manager did
      if (browser) browser(url).catch(() => undefined);
    },
    fetch: fetcher,
    now: () => now,
    redirectPort: 0,
  };
  return {
    engine,
    keys,
    logs,
    emitted,
    opened,
    sent,
    manager: new ConnectorsManager(deps),
    advance: (ms: number) => (now += ms),
    /** What the system browser does with the authorize URL: comes back to the redirect with these parameters. */
    browse: (extra: (url: URL) => Record<string, string>) => {
      browser = async (raw) => {
        const url = new URL(raw);
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('state', url.searchParams.get('state')!);
        for (const [k, v] of Object.entries(extra(url))) back.searchParams.set(k, v);
        await fetch(back);
      };
    },
  };
}

describe('connector accounts', () => {
  it('writes the account and its grant in one policy change, and keeps the secret out of everything but the key store and the engine', async () => {
    const r = rig();
    await expect(r.manager.save({ name: 'work', service: 'github', settings: {}, secrets: {} }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.save({ name: 'work', service: 'github', settings: {}, secrets: { token: 'not a token' } }, click())).rejects.toMatchObject({ code: 'bad_request' });
    const info = await r.manager.save({ name: 'work', service: 'github', label: 'Work', settings: {}, secrets: { token: ` ${TOKEN} ` } }, click());
    expect(parsePolicy(r.engine.text)['connectors.work']).toEqual({ service: 'github', label: 'Work' });
    expect(parsePolicy(r.engine.text).permissions).toMatchObject({ 'web.fetch': ['*'], 'connector.github': ['work'] });
    expect(r.engine.text).toContain('# My policy');
    expect(r.keys.get('connector:work:token')).toBe(TOKEN);
    expect(r.engine.live.get('work:token')).toBe(TOKEN);
    const changes = r.engine.calls.filter((c) => c.method === 'PUT');
    expect(changes.map((c) => c.url)).toEqual(['/v1/policy', '/v1/connectors/work/secrets/token']);
    expect(changes.every((c) => c.presence)).toBe(true);
    expect(info.accounts).toEqual([
      { name: 'work', service: 'github', label: 'Work', settings: {}, secrets: { token: true }, missing: [], oauth: false, granted: true, signedIn: false, client: false },
    ]);
    expect(r.manager.engineSecrets()).toEqual({ AEL_CONNECTOR_WORK__TOKEN: TOKEN });
    for (const seen of [r.engine.text, JSON.stringify(info), JSON.stringify(r.emitted), r.logs.join('\n')]) expect(seen).not.toContain(TOKEN);
    // Changing the label keeps the token and sends it nowhere again.
    await r.manager.save({ name: 'work', service: 'github', label: 'Day job', settings: {}, secrets: {} }, click());
    expect(r.engine.calls.filter((c) => c.url === '/v1/connectors/work/secrets/token')).toHaveLength(1);
    expect(parsePolicy(r.engine.text)['connectors.work']).toEqual({ service: 'github', label: 'Day job' });
  });

  it('adds a second account to the grant, and takes each one out again when it is disconnected', async () => {
    const r = rig();
    await r.manager.save({ name: 'work', service: 'github', settings: {}, secrets: { token: TOKEN } }, click());
    await r.manager.save({ name: 'home', service: 'github', settings: {}, secrets: { token: TOKEN.replace('0', '1') } }, click());
    expect(parsePolicy(r.engine.text).permissions?.['connector.github']).toEqual(['home', 'work']);
    await expect(r.manager.save({ name: 'home', service: 'xero', settings: {}, secrets: {}, client: { clientId: 'ABCDEF123' } }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await r.manager.remove('work', click());
    expect(r.logs.join('\n')).not.toContain('until it restarts');
    expect(parsePolicy(r.engine.text).permissions?.['connector.github']).toEqual(['home']);
    expect(parsePolicy(r.engine.text)['connectors.work']).toBeUndefined();
    expect(r.keys.get('connector:work:token')).toBeNull();
    expect(r.engine.live.has('work:token')).toBe(false);
    const info = await r.manager.remove('home', click());
    expect(info.accounts).toEqual([]);
    expect(parsePolicy(r.engine.text).permissions).toEqual({ 'web.fetch': ['*'] });
    expect(r.engine.text).not.toContain('[connectors.');
  });

  it('leaves a grant the person widened to every account as it is', async () => {
    const r = rig();
    r.engine.text = POLICY.replace('"web.fetch" = ["*"]', '"web.fetch" = ["*"]\n"connector.github" = ["*"]');
    await r.manager.save({ name: 'work', service: 'github', settings: {}, secrets: { token: TOKEN } }, click());
    expect(parsePolicy(r.engine.text).permissions?.['connector.github']).toEqual(['*']);
    await r.manager.remove('work', click());
    expect(parsePolicy(r.engine.text).permissions?.['connector.github']).toEqual(['*']);
  });

  it('passes on only the secrets Settings saved', () => {
    expect(connectorEnv('my-shop', 'consumer_secret')).toBe('AEL_CONNECTOR_MY_SHOP__CONSUMER_SECRET');
    expect(withConnectorSecrets({ PATH: '/bin', AEL_CONNECTOR_X__TOKEN: 'inherited' }, { AEL_CONNECTOR_WORK__TOKEN: 'saved' })).toEqual({ PATH: '/bin', AEL_CONNECTOR_WORK__TOKEN: 'saved' });
    expect(grantLine('connector.github', ['work', 'home', 'work'])).toBe('"connector.github" = ["home", "work"]');
    expect(grantLine('connector.github', [])).toBeNull();
    expect(accountTable(SERVICES[1]!, { name: 'books', label: ' ', settings: { host: 'quickbooks.api.intuit.com', realm_id: '' } })).toBe(
      '# Settings → Connectors. Its secrets are not in this file: AEL keeps them encrypted with the OS keychain.\n[connectors.books]\nservice = "quickbooks"\nhost = "quickbooks.api.intuit.com"\n',
    );
  });

  it('needs a click for every change, test and sign-in', async () => {
    const r = rig();
    const handlers = connectorsHandlers(r.manager, new PresenceGate(), { warn: (area, message) => r.logs.push(`${area}: ${message}`) });
    const sender = { sender: { id: 1 } } as Parameters<typeof handlers.connectorSave>[0];
    for (const result of [
      await handlers.connectorSave(sender, { name: 'work', service: 'github', settings: {}, secrets: { token: TOKEN } }),
      await handlers.connectorRemove(sender, 'work'),
      await handlers.connectorTest(sender, 'work'),
      await handlers.connectorSignIn(sender, 'work'),
    ]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    }
    expect(r.engine.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect((await handlers.connectorsInfo()).ok).toBe(true);
  });
});

describe('signing in with the person’s developer app', () => {
  it('QuickBooks: the client secret in a Basic header, the company from the redirect, and token jobs answered and refreshed', async () => {
    let issued = 0;
    const r = rig((sent) => {
      if (sent.url !== 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer') return { status: 404, body: {} };
      if (sent.body?.get('grant_type') === 'refresh_token' && sent.body.get('refresh_token') === 'rt-gone') return { status: 400, body: { error: 'invalid_grant' } };
      issued += 1;
      return { status: 200, body: { access_token: `at-${issued}-0000000000`, expires_in: 3600, ...(issued === 1 ? { refresh_token: 'rt-1' } : {}) } };
    });
    await expect(r.manager.save({ name: 'books', service: 'quickbooks', settings: { host: 'sandbox-quickbooks.api.intuit.com' }, secrets: {} }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.save({ name: 'books', service: 'quickbooks', settings: { host: 'sandbox-quickbooks.api.intuit.com' }, secrets: {}, client: { clientId: 'AB12cd34ef' } }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await r.manager.save({ name: 'books', service: 'quickbooks', settings: { host: 'sandbox-quickbooks.api.intuit.com' }, secrets: {}, client: { clientId: 'AB12cd34ef', clientSecret: 'app-secret-1' } }, click());
    r.browse(() => ({ code: 'c0de', realmId: '9130355' }));
    const info = await r.manager.signIn('books', click());
    const authorize = new URL(r.opened[0]!);
    expect(authorize.origin + authorize.pathname).toBe('https://appcenter.intuit.com/connect/oauth2');
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ client_id: 'AB12cd34ef', response_type: 'code', scope: 'com.intuit.quickbooks.accounting' });
    expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/connectors\/callback$/);
    expect(authorize.searchParams.has('code_challenge')).toBe(false);
    const exchange = r.sent[0]!;
    expect(exchange.headers.Authorization).toBe(`Basic ${Buffer.from('AB12cd34ef:app-secret-1').toString('base64')}`);
    expect(exchange.body?.get('grant_type')).toBe('authorization_code');
    expect(exchange.body?.get('code')).toBe('c0de');
    expect(exchange.body?.has('client_secret')).toBe(false);
    expect(parsePolicy(r.engine.text)['connectors.books']).toEqual({ service: 'quickbooks', host: 'sandbox-quickbooks.api.intuit.com', realm_id: '9130355' });
    expect(info.accounts[0]).toMatchObject({ name: 'books', signedIn: true, client: true, missing: [], granted: true });
    // The engine's token jobs: the kept token while it lasts, then a refresh that keeps the refresh token.
    const job = { id: 'job-0000001', op: 'token' as const, kind: 'connector' as const, account: 'books' };
    expect(await r.manager.tokenAnswer(job)).toEqual({ access_token: 'at-1-0000000000', expires_in: 3600 });
    r.advance(3_600_000);
    expect(await r.manager.tokenAnswer(job)).toEqual({ access_token: 'at-2-0000000000', expires_in: 3600 });
    expect(r.sent[1]!.body?.get('refresh_token')).toBe('rt-1');
    expect(JSON.parse(r.keys.get('connector-oauth:books')!)).toMatchObject({ refreshToken: 'rt-1' });
    // A refresh the service turns down ends the sign-in, and the task is told to sign in again.
    r.keys.set('connector-oauth:books', JSON.stringify({ refreshToken: 'rt-gone', accessToken: null, expiresAt: null }));
    expect(await r.manager.tokenAnswer({ ...job, fresh: true })).toMatchObject({ error: { code: 'not_signed_in' } });
    expect(r.keys.get('connector-oauth:books')).toBeNull();
    for (const seen of [r.engine.text, JSON.stringify(r.emitted), r.logs.join('\n')]) {
      for (const secret of ['app-secret-1', 'rt-1', 'at-1-0000000000']) expect(seen).not.toContain(secret);
    }
  });

  it('Xero: PKCE without a secret, and the organisation looked up after the sign-in', async () => {
    const tenant = '0d6e1d9a-1111-4a2b-9c3d-123456789abc';
    const r = rig((sent) => {
      if (sent.url === 'https://identity.xero.com/connect/token') return { status: 200, body: { access_token: 'xero-access-000000', refresh_token: 'xero-refresh', expires_in: 1800 } };
      if (sent.url === 'https://api.xero.com/connections') return { status: 200, body: [{ tenantId: tenant, tenantType: 'ORGANISATION' }] };
      return { status: 404, body: {} };
    });
    await r.manager.save({ name: 'xero', service: 'xero', settings: {}, secrets: {}, client: { clientId: 'XEROCLIENT01' } }, click());
    r.browse(() => ({ code: 'x-code' }));
    await r.manager.signIn('xero', click());
    const authorize = new URL(r.opened[0]!);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('scope')).toBe('offline_access accounting.transactions');
    const exchange = r.sent.find((s) => s.url === 'https://identity.xero.com/connect/token')!;
    expect(exchange.body?.get('client_id')).toBe('XEROCLIENT01');
    expect(exchange.body?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(exchange.headers.Authorization).toBeUndefined();
    expect(r.sent.find((s) => s.url === 'https://api.xero.com/connections')?.headers.Authorization).toBe('Bearer xero-access-000000');
    expect(parsePolicy(r.engine.text)['connectors.xero']).toEqual({ service: 'xero', tenant_id: tenant });
  });

  it('the engine’s token job for a connector account reaches the connectors manager', async () => {
    const r = rig();
    const job = TokenJobSchema.parse({ id: 'job-0000042', op: 'token', kind: 'connector', account: 'books', fresh: false });
    expect(job).toMatchObject({ kind: 'connector', account: 'books' });
    expect(TokenJobSchema.safeParse({ id: 'job-0000042', op: 'token', kind: 'connector', account: 'Not_A_Name' }).success).toBe(false);
    const answered: unknown[] = [];
    const accounts = new AccountsManager({
      client: { request: async (method: string, url: string, options?: { body?: unknown }) => (answered.push({ method, url, body: options?.body }), {}) } as never,
      keys: new MemoryKeys(),
      restartEngine: async () => {},
      log: { info: () => {}, warn: () => {} },
      emit: () => {},
      openExternal: async () => {},
      chooseFolder: async () => null,
      fetch: async () => ({ status: 500, json: async () => ({}) }),
      connectorToken: (j) => r.manager.tokenAnswer(j),
    });
    await accounts.answer(job);
    expect(answered).toEqual([{ method: 'POST', url: '/v1/accounts/jobs/job-0000042', body: { error: { code: 'not_signed_in', message: expect.stringContaining('Settings → Connectors') } } }]);
    r.keys.set('connector-oauth:books', JSON.stringify({ refreshToken: null, accessToken: 'kept-token-000000', expiresAt: 1_000_000 + 3_600_000 }));
    await accounts.answer(job);
    expect(answered.at(-1)).toMatchObject({ body: { access_token: 'kept-token-000000', expires_in: 3600 } });
  });

  it('a browser answer with another state does not end the sign-in, and Cancel does', async () => {
    const r = rig();
    await r.manager.save({ name: 'xero', service: 'xero', settings: {}, secrets: {}, client: { clientId: 'XEROCLIENT01' } }, click());
    let back: URL | null = null;
    r.browse((url) => {
      back = new URL(url.searchParams.get('redirect_uri')!);
      return { code: 'x', state: 'not-the-one' };
    });
    const signing = r.manager.signIn('xero', click());
    await expect.poll(() => back).not.toBeNull();
    expect((await r.manager.info()).signingIn).toBe('xero');
    await expect(r.manager.signIn('xero', click())).rejects.toMatchObject({ code: 'busy' });
    r.manager.cancelSignIn();
    await expect(signing).rejects.toMatchObject({ code: 'sign_in' });
    expect((await r.manager.info()).signingIn).toBeNull();
    expect(r.sent).toEqual([]);
  });
});
