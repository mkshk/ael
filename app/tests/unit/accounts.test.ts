// The person's accounts (main/accounts): each account is one [accounts.<name>] table and grant lines
// that name it, written in one policy change with the presence token; passwords and refresh tokens stay
// in the key store and reach only the engine; Google and Microsoft sign in with PKCE on loopback.
import { createHash } from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { KeyStore } from '../../src/main/cloud/cloud';
import { EngineRequestError } from '../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../src/main/presence';
import {
  accountsHandlers,
  AccountsManager,
  accountTable,
  mailTable,
  secretEnv,
  withAccountGrants,
  withAccountSecrets,
} from '../../src/main/accounts/manager';
import { authorizeUrl, listenForCode, OAuthError, pkce, refresh, scopesFor, type FetchLike } from '../../src/main/accounts/oauth';
import { withScopeLine, MultiLineGrant } from '../../src/main/setup/policy-models';
import { AccountSaveSchema, KIND_SERVICES, type AccountKind, type AccountSave } from '../../src/shared/accounts';

const PASSWORD = 'app-password-0123456789';

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["~/notes"]  # my notes
"web.fetch" = ["*"]

[approvals]
effects = ["irreversible"]
`;

/** Enough TOML for the policies these tests write: tables, and keys with a string, a number or a list of strings. */
function parsePolicy(text: string): Record<string, Record<string, unknown>> {
  const tables: Record<string, Record<string, unknown>> = { '': {} };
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
    const kv = /^("[^"]+"|[A-Za-z0-9_]+)\s*=\s*(\[[^\]]*\]|"(?:[^"\\]|\\.)*"|-?\d+)/.exec(line);
    if (kv) tables[current]![kv[1]!.replace(/"/g, '')] = JSON.parse(kv[2]!);
  }
  return tables;
}

/** The engine's GET /v1/policy and /v1/mail, read back from the policy text. */
class FakeEngine {
  text = POLICY;
  readonly puts: string[] = [];
  readonly calls: { method: string; url: string; body?: unknown }[] = [];
  suppressed = [{ address: 'gone@example.org', since: '2026-12-20T10:00:00Z', reason: 'replied unsubscribe', by: 'run 7' }];

  accounts() {
    const tables = parsePolicy(this.text);
    const accounts: Record<string, Record<string, unknown> & { kind: string; services: string[] }> = {};
    for (const [header, table] of Object.entries(tables)) {
      if (!header.startsWith('accounts.')) continue;
      const kind = table.kind as AccountKind;
      const services =
        (table.services as string[] | undefined) ??
        (kind === 'local' ? ['calendar', 'contacts', 'notes'].filter((k) => k in table) : KIND_SERVICES[kind]);
      accounts[header.slice('accounts.'.length)] = { ...table, kind, services };
    }
    const grants = (tables.permissions ?? {}) as Record<string, string[]>;
    const mail = (tables.mail ?? {}) as { daily_limit?: number; postal_address?: string };
    return { accounts, grants, mail: { daily_limit: mail.daily_limit ?? 20, postal_address: mail.postal_address ?? null, unsubscribe: null } };
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, url, body: options.body });
    if (method === 'GET' && url === '/v1/policy') return { text: this.text, accounts: this.accounts() };
    if (method === 'GET' && url === '/v1/mail') return { suppressed: this.suppressed, sent_today: { work: 3 }, config: {} };
    if (method === 'PUT' && url === '/v1/policy') {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      this.text = (options.body as { text: string }).text;
      this.puts.push(this.text);
      return { applied: true };
    }
    if (method === 'DELETE' && url.startsWith('/v1/mail/suppressed/')) {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      const address = decodeURIComponent(url.slice('/v1/mail/suppressed/'.length));
      this.suppressed = this.suppressed.filter((s) => s.address !== address);
      return { removed: true };
    }
    if (method === 'POST' && (url === '/v1/accounts/forget' || url.startsWith('/v1/accounts/jobs/'))) return { ok: true };
    throw new Error(`unexpected ${method} ${url}`);
  }

  async *stream(): AsyncGenerator<never> {}
}

class MemoryKeys implements KeyStore {
  readonly values = new Map<string, string>();
  constructor(readonly isProtected = true) {}
  get protected(): boolean {
    return this.isProtected;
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

interface TokenCall {
  url: string;
  form: URLSearchParams;
}

/** A token endpoint: answers each request with the next of `answers` (the last one repeats). */
function tokenServer(answers: { status?: number; body: Record<string, unknown> }[]): { fetch: FetchLike; calls: TokenCall[] } {
  const calls: TokenCall[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, form: new URLSearchParams(init.body) });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      return { status: answer.status ?? 200, json: async () => answer.body };
    },
  };
}

function rig(fetcher: FetchLike = tokenServer([{ body: { access_token: 'at-1', expires_in: 3600 } }]).fetch) {
  const engine = new FakeEngine();
  const keys = new MemoryKeys();
  const logs: string[] = [];
  const emitted: unknown[] = [];
  const opened: string[] = [];
  let restarts = 0;
  let now = 1_000_000;
  const manager = new AccountsManager({
    client: engine as never,
    keys,
    restartEngine: async () => {
      restarts += 1;
    },
    log: { info: (area, message) => logs.push(`${area}: ${message}`), warn: (area, message) => logs.push(`${area}: ${message}`) },
    emit: (info) => emitted.push(info),
    openExternal: async (url) => {
      opened.push(url);
    },
    chooseFolder: async () => '/home/me/vault',
    fetch: fetcher,
    now: () => now,
  });
  return {
    engine,
    keys,
    logs,
    emitted,
    opened,
    manager,
    restarts: () => restarts,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const IMAP: AccountSave = {
  kind: 'imap',
  name: 'work',
  address: 'me@example.org',
  imapHost: 'imap.example.org',
  smtpHost: 'smtp.example.org',
  password: PASSWORD,
  grants: ['mail.read', 'mail.send'],
};

const GOOGLE: AccountSave = {
  kind: 'google',
  name: 'home',
  address: 'me@gmail.example',
  services: ['mail', 'calendar'],
  clientId: '1234-abcd.apps.googleusercontent.com',
  clientSecret: 'GOCSPX-not-really-secret',
  grants: ['mail.read', 'calendar.read'],
};

describe('policy text', () => {
  it('writes an account table without its password, with the default ports', () => {
    const text = accountTable({ ...IMAP, username: 'me@example.org' });
    expect(text).toContain('[accounts.work]\nkind = "imap"\naddress = "me@example.org"\n');
    expect(text).toContain('imap_host = "imap.example.org"\nimap_port = 993\nsmtp_host = "smtp.example.org"\nsmtp_port = 465\n');
    // The user name is left out when it is the address.
    expect(text).not.toContain('username');
    expect(text).not.toContain(PASSWORD);
    expect(text.split('\n')[0]).toMatch(/^# Settings → Accounts\. The password is not in this file/);
  });

  it('quotes what the person typed, so it cannot add keys or tables', () => {
    const text = accountTable({ kind: 'local', name: 'files', notes: '/home/me/notes"\n[permissions]\n"shell.exec" = ["*"]', grants: [] });
    const tables = parsePolicy(text);
    expect(Object.keys(tables)).toEqual(['', 'accounts.files']);
    expect(tables['accounts.files']!.notes).toBe('/home/me/notes"\n[permissions]\n"shell.exec" = ["*"]');
  });

  it('adds and removes an account in a grant line, keeping the other names and the line comment-free', () => {
    let text = POLICY;
    text = withAccountGrants(text, {}, 'work', ['mail.read', 'mail.send'], ['mail.read']);
    expect(text).toMatch(/^"mail\.read" = \["work"\] {2}# Settings → Accounts$/m);
    expect(text).not.toContain('"mail.send"');
    const grants = { 'mail.read': ['home', 'work'] };
    text = withAccountGrants(text.replace('["work"]', '["home", "work"]'), grants, 'work', ['mail.read'], []);
    expect(text).toMatch(/^"mail\.read" = \["home"\]/m);
    text = withAccountGrants(text, { 'mail.read': ['home'] }, 'home', ['mail.read'], []);
    expect(text).not.toContain('"mail.read"');
    // Nothing else in the policy changed.
    expect(text).toContain('"filesystem.read" = ["~/notes"]  # my notes');
    expect(text).toContain('[approvals]\neffects = ["irreversible"]');
  });

  it('leaves a grant written over several lines to the person', () => {
    const policy = POLICY.replace('"web.fetch" = ["*"]', '"mail.read" = [\n  "work",\n]');
    expect(() => withScopeLine(policy, 'mail.read', null)).toThrow(MultiLineGrant);
    expect(() => withAccountGrants(policy, { 'mail.read': ['work'] }, 'work', ['mail.read'], [])).toThrow(/several lines|by hand|one line/);
  });

  it('writes the mail table on one line per key', () => {
    expect(mailTable({ dailyLimit: 50, postalAddress: '1 Main St\nSpringfield' })).toContain('[mail]\ndaily_limit = 50\npostal_address = "1 Main St Springfield"\n');
    expect(mailTable({ dailyLimit: 20, postalAddress: null })).not.toContain('postal_address =');
  });

  it('passes only the passwords Settings saved to the engine', () => {
    expect(secretEnv('work-mail')).toBe('AEL_ACCOUNT_WORK_MAIL');
    const env = withAccountSecrets({ PATH: '/bin', AEL_ACCOUNT_OTHER: 'inherited' }, { AEL_ACCOUNT_WORK: PASSWORD });
    expect(env).toEqual({ PATH: '/bin', AEL_ACCOUNT_WORK: PASSWORD });
  });

  it('checks what the renderer sends', () => {
    expect(AccountSaveSchema.safeParse({ ...IMAP, name: 'Work Mail' }).success).toBe(false);
    expect(AccountSaveSchema.safeParse({ ...IMAP, imapHost: 'imap.example.org/../x' }).success).toBe(false);
    expect(AccountSaveSchema.safeParse({ kind: 'caldav', name: 'cal', url: 'file:///etc/passwd', username: 'me', grants: [] }).success).toBe(false);
    expect(AccountSaveSchema.safeParse({ ...IMAP, grants: ['mail.suppress'] }).success).toBe(false);
    expect(AccountSaveSchema.safeParse({ ...IMAP, extra: 1 }).success).toBe(false);
    expect(AccountSaveSchema.safeParse(IMAP).success).toBe(true);
  });
});

describe('the accounts manager', () => {
  it('saves an IMAP account in one policy change, its password in the key store, and restarts the engine', async () => {
    const r = rig();
    const info = await r.manager.save(IMAP, click());
    expect(r.engine.puts).toHaveLength(1);
    const tables = parsePolicy(r.engine.text);
    expect(tables['accounts.work']).toMatchObject({ kind: 'imap', address: 'me@example.org', imap_host: 'imap.example.org' });
    expect(tables.permissions).toMatchObject({ 'mail.read': ['work'], 'mail.send': ['work'], 'mail.suppress': ['*'] });
    expect(tables.permissions!['mail.draft']).toBeUndefined();
    expect(r.keys.get('password:work')).toBe(PASSWORD);
    expect(r.restarts()).toBe(1);
    expect(r.manager.engineSecrets()).toEqual({ AEL_ACCOUNT_WORK: PASSWORD });
    expect(info.accounts).toEqual([
      expect.objectContaining({ name: 'work', kind: 'imap', services: ['mail'], hasPassword: true, signedIn: false, grants: ['mail.read', 'mail.send'], where: 'imap.example.org' }),
    ]);
    expect(info.suppressed).toEqual([{ address: 'gone@example.org', since: '2026-12-20T10:00:00Z', reason: 'replied unsubscribe', by: 'run 7' }]);
    expect(info.sentToday).toEqual({ work: 3 });
    expect(r.emitted).toHaveLength(1);
    // The password is in no policy, log or event.
    expect(r.engine.text).not.toContain(PASSWORD);
    expect(r.logs.join('\n')).not.toContain(PASSWORD);
    expect(JSON.stringify(r.emitted)).not.toContain(PASSWORD);
    expect(r.engine.text).toContain('"filesystem.read" = ["~/notes"]  # my notes');
  });

  it('asks for a password for a new account, and keeps the saved one on a change', async () => {
    const r = rig();
    await expect(r.manager.save({ ...IMAP, password: undefined }, click())).rejects.toMatchObject({ code: 'no_password' });
    expect(r.engine.puts).toHaveLength(0);
    await r.manager.save(IMAP, click());
    await r.manager.save({ ...IMAP, password: undefined, grants: ['mail.read', 'mail.draft'] }, click());
    expect(r.keys.get('password:work')).toBe(PASSWORD);
    expect(r.restarts()).toBe(1);
    const permissions = parsePolicy(r.engine.text).permissions!;
    expect(permissions['mail.draft']).toEqual(['work']);
    expect(permissions['mail.send']).toBeUndefined();
    // One table, not two.
    expect(r.engine.text.match(/\[accounts\.work\]/g)).toHaveLength(1);
  });

  it('keeps a hand-written "*" grant and other names when an account changes', async () => {
    const r = rig();
    r.engine.text = POLICY.replace('"web.fetch" = ["*"]', '"web.fetch" = ["*"]\n"mail.read" = ["*"]\n"mail.suppress" = ["work"]');
    await r.manager.save({ ...IMAP, grants: [] }, click());
    const permissions = parsePolicy(r.engine.text).permissions!;
    expect(permissions['mail.read']).toEqual(['*']);
    // A mail.suppress grant was there: Settings leaves it as it is.
    expect(permissions['mail.suppress']).toEqual(['work']);
  });

  it('refuses another kind of account under a name in use, and a local path that is not absolute', async () => {
    const r = rig();
    await r.manager.save(IMAP, click());
    await expect(r.manager.save({ kind: 'local', name: 'work', notes: '/home/me/notes', grants: [] }, click())).rejects.toMatchObject({ code: 'exists' });
    await expect(r.manager.save({ kind: 'local', name: 'files', notes: 'notes', grants: ['notes.read'] }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await expect(r.manager.save({ kind: 'local', name: 'files', grants: [] }, click())).rejects.toMatchObject({ code: 'bad_request' });
    await r.manager.save({ kind: 'local', name: 'files', notes: '/home/me/notes', grants: ['notes.read', 'notes.write'] }, click());
    expect(parsePolicy(r.engine.text).permissions).toMatchObject({ 'notes.read': ['files'], 'notes.write': ['files'] });
  });

  it('removes an account with its grants, its password and the suppression grant it brought', async () => {
    const r = rig();
    await r.manager.save(IMAP, click());
    const info = await r.manager.remove('work', click());
    expect(info.accounts).toEqual([]);
    expect(r.engine.text).not.toContain('accounts.work');
    expect(r.engine.text).not.toContain('mail.');
    expect(r.keys.names()).toEqual([]);
    expect(r.restarts()).toBe(2);
    expect(r.engine.text).toContain('"filesystem.read" = ["~/notes"]  # my notes');
    await expect(r.manager.remove('work', click())).rejects.toMatchObject({ code: 'not_found' });
  });

  it('writes the mail settings and takes an address off the suppression list', async () => {
    const r = rig();
    let info = await r.manager.setMail({ dailyLimit: 40, postalAddress: '1 Main St, Springfield' }, click());
    expect(info.mail).toEqual({ dailyLimit: 40, postalAddress: '1 Main St, Springfield' });
    expect(parsePolicy(r.engine.text).mail).toEqual({ daily_limit: 40, postal_address: '1 Main St, Springfield' });
    info = await r.manager.unsuppress('gone@example.org', click());
    expect(info.suppressed).toEqual([]);
    expect(r.engine.calls.at(-3)).toMatchObject({ method: 'DELETE', url: '/v1/mail/suppressed/gone%40example.org' });
  });

  it('reports a policy it cannot read instead of failing', async () => {
    const r = rig();
    r.engine.request = async () => ({ text: null, problem: 'line 3: expected "="', accounts: null });
    const info = await r.manager.info();
    expect(info.problem).toMatch(/Fix the policy first.*line 3/);
    expect(info.accounts).toEqual([]);
  });

  it('needs a click for every policy change', async () => {
    const r = rig();
    const handlers = accountsHandlers(r.manager, new PresenceGate(), { warn: (area, message) => r.logs.push(`${area}: ${message}`) });
    const ctx = { sender: { id: 1 } as SenderLike } as InvokeContext;
    for (const result of [
      await handlers.accountsSave(ctx, IMAP),
      await handlers.accountsRemove(ctx, 'work'),
      await handlers.mailSettings(ctx, { dailyLimit: 5, postalAddress: null }),
      await handlers.mailUnsuppress(ctx, 'gone@example.org'),
      await handlers.accountsSignIn(ctx, 'home'),
    ]) {
      expect(result).toEqual({ ok: false, error: { code: 'presence_required', message: expect.any(String) } });
    }
    expect(r.engine.puts).toHaveLength(0);
    expect(r.keys.names()).toEqual([]);
    expect(r.opened).toEqual([]);
  });
});

describe('Google and Microsoft sign-ins', () => {
  const servers: { close(): void }[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  it('asks only for the scopes of the services ticked', () => {
    expect(scopesFor('google', ['calendar'])).toEqual(['https://www.googleapis.com/auth/calendar.events']);
    expect(scopesFor('microsoft', ['mail', 'contacts'])).toEqual(['offline_access', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Contacts.Read']);
  });

  it('asks Google for gmail.modify only when "Organize mail" is ticked; Microsoft\'s mail scope already covers it', () => {
    expect(scopesFor('google', ['mail'])).not.toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(scopesFor('google', ['mail', 'organize'])).toContain('https://www.googleapis.com/auth/gmail.modify');
    expect(scopesFor('microsoft', ['mail', 'organize'])).toEqual(scopesFor('microsoft', ['mail']));
  });

  it('passes the engine\'s LinkedIn token job to Settings → LinkedIn, or says there is no sign-in', async () => {
    const r = rig();
    await r.manager.answer({ id: 'job-00000010', op: 'token', kind: 'linkedin' } as never);
    expect(r.engine.calls.at(-1)).toEqual({ method: 'POST', url: '/v1/accounts/jobs/job-00000010', body: { error: { code: 'not_signed_in', message: expect.stringContaining('Settings → LinkedIn') } } });
    const seen: unknown[] = [];
    const engine = new FakeEngine();
    const manager = new AccountsManager({
      client: engine as never,
      keys: new MemoryKeys(),
      restartEngine: async () => {},
      log: { info: () => {}, warn: () => {} },
      emit: () => {},
      openExternal: async () => {},
      chooseFolder: async () => null,
      fetch: tokenServer([]).fetch,
      linkedinToken: (job) => {
        seen.push(job);
        return { access_token: 'li-token', expires_in: 100, member: 'abc' };
      },
    });
    await manager.answer({ id: 'job-00000011', op: 'token', kind: 'linkedin', fresh: true } as never);
    expect(seen).toEqual([{ id: 'job-00000011', op: 'token', kind: 'linkedin', fresh: true }]);
    expect(engine.calls.at(-1)).toEqual({ method: 'POST', url: '/v1/accounts/jobs/job-00000011', body: { access_token: 'li-token', expires_in: 100, member: 'abc' } });
  });

  it('builds the authorization address with PKCE (S256)', () => {
    const proof = pkce();
    expect(proof.challenge).toBe(createHash('sha256').update(proof.verifier).digest('base64url'));
    expect(proof.verifier.length).toBeGreaterThanOrEqual(43);
    const google = new URL(authorizeUrl({ kind: 'google', clientId: 'cid' }, { redirectUri: 'http://127.0.0.1:5000', scopes: ['a', 'b'], state: 's', challenge: proof.challenge, loginHint: 'me@x.org' }));
    expect(google.origin + google.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(google.searchParams)).toEqual({
      client_id: 'cid',
      redirect_uri: 'http://127.0.0.1:5000',
      response_type: 'code',
      scope: 'a b',
      state: 's',
      code_challenge: proof.challenge,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      login_hint: 'me@x.org',
    });
    const microsoft = new URL(authorizeUrl({ kind: 'microsoft', clientId: 'cid' }, { redirectUri: 'http://localhost:5000', scopes: ['offline_access'], state: 's', challenge: 'c' }));
    expect(microsoft.host).toBe('login.microsoftonline.com');
    expect(microsoft.searchParams.get('prompt')).toBe('select_account');
    expect(microsoft.searchParams.has('access_type')).toBe(false);
  });

  it('tells a refused refresh token from a server that did not answer', async () => {
    const refused = tokenServer([{ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }]);
    await expect(refresh({ kind: 'google', clientId: 'cid' }, 'rt', [], refused.fetch)).rejects.toMatchObject({ code: 'refused', message: 'invalid_grant: Token has been expired or revoked.' });
    const down = tokenServer([{ status: 503, body: {} }]);
    await expect(refresh({ kind: 'google', clientId: 'cid' }, 'rt', [], down.fetch)).rejects.toMatchObject({ code: 'failed' });
    const offline: FetchLike = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    await expect(refresh({ kind: 'google', clientId: 'cid' }, 'rt', [], offline)).rejects.toMatchObject({ code: 'failed' });
  });

  it('takes the code only from its own address, with the right state', async () => {
    const redirect = await listenForCode('google', 'the-state', 10_000);
    servers.push(redirect);
    const url = new URL(redirect.uri);
    const get = (path: string, host = url.host) =>
      new Promise<number>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: url.port, path, headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
      });
    expect(url.hostname).toBe('127.0.0.1');
    // A page that rebinds a name to 127.0.0.1 sends its own Host.
    expect(await get('/?code=evil&state=the-state', `attacker.example:${url.port}`)).toBe(404);
    expect(await get('/favicon.ico')).toBe(404);
    // Another state is turned away, and the wait goes on.
    expect(await get('/?code=evil&state=other')).toBe(400);
    expect(await get('/?code=the-code&state=the-state')).toBe(200);
    await expect(redirect.code).resolves.toBe('the-code');
    expect(await get('/?code=again&state=the-state')).toBe(410);
  });

  it('ends the wait when the person cancels or says no', async () => {
    const first = await listenForCode('microsoft', 's', 10_000);
    servers.push(first);
    expect(first.uri).toMatch(/^http:\/\/localhost:\d+$/);
    first.close();
    await expect(first.code).rejects.toMatchObject({ code: 'cancelled' });
    const second = await listenForCode('google', 's', 10_000);
    servers.push(second);
    await fetch(`${second.uri}/?error=access_denied&state=s`);
    await expect(second.code).rejects.toBeInstanceOf(OAuthError);
    await expect(second.code).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('signs in through the browser and keeps only the refresh token', async () => {
    const tokens = tokenServer([{ body: { access_token: 'at-1', expires_in: 3600, refresh_token: 'rt-1' } }]);
    const r = rig(tokens.fetch);
    // The "browser": follows the authorization address back to the loopback redirect.
    (r.manager as unknown as { deps: { openExternal(url: string): Promise<void> } }).deps.openExternal = async (address) => {
      r.opened.push(address);
      const url = new URL(address);
      setTimeout(() => void fetch(`${url.searchParams.get('redirect_uri')}/?code=the-code&state=${url.searchParams.get('state')}`), 10);
    };
    await r.manager.save(GOOGLE, click());
    expect(r.restarts()).toBe(0);
    expect(r.engine.text).not.toContain('GOCSPX');
    const info = await r.manager.signIn('home');
    expect(info.accounts[0]).toMatchObject({ name: 'home', signedIn: true, clientId: GOOGLE.clientId, services: ['mail', 'calendar'] });
    expect(r.keys.get('refresh:home')).toBe('rt-1');
    const opened = new URL(r.opened[0]!);
    expect(opened.searchParams.get('scope')).toBe(scopesFor('google', ['mail', 'calendar']).join(' '));
    expect(opened.searchParams.get('login_hint')).toBe('me@gmail.example');
    const form = tokens.calls[0]!.form;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('the-code');
    expect(form.get('client_secret')).toBe('GOCSPX-not-really-secret');
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(opened.searchParams.get('code_challenge'));
    expect(r.engine.calls).toContainEqual({ method: 'POST', url: '/v1/accounts/forget', body: { account: 'home' } });
    expect(r.logs.join('\n')).not.toMatch(/rt-1|at-1|the-code/);
    // The access token from the sign-in answers the engine's first job.
    await r.manager.answer({ id: 'job-00000001', op: 'token', account: 'home', kind: 'google' });
    expect(r.engine.calls.at(-1)).toEqual({ method: 'POST', url: '/v1/accounts/jobs/job-00000001', body: { access_token: 'at-1', expires_in: 3600 } });
    expect(tokens.calls).toHaveLength(1);
  });

  it('refreshes once for jobs at the same time, again when the engine says the token failed, and keeps a rotated token', async () => {
    const tokens = tokenServer([
      { body: { access_token: 'at-1', expires_in: 3600, refresh_token: 'rt-2' } },
      { body: { access_token: 'at-2', expires_in: 3600 } },
    ]);
    const r = rig(tokens.fetch);
    await r.manager.save({ ...GOOGLE, kind: 'microsoft', clientSecret: undefined } as AccountSave, click());
    r.keys.set('refresh:home', 'rt-1');
    const [a, b] = await Promise.all([r.manager.accessToken('home'), r.manager.accessToken('home')]);
    expect(a.token).toBe('at-1');
    expect(b.token).toBe('at-1');
    expect(tokens.calls).toHaveLength(1);
    expect(tokens.calls[0]!.form.get('scope')).toBe('offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite');
    expect(tokens.calls[0]!.form.has('client_secret')).toBe(false);
    expect(r.keys.get('refresh:home')).toBe('rt-2');
    await r.manager.answer({ id: 'job-00000002', op: 'token', account: 'home', kind: 'microsoft', fresh: true });
    expect(r.engine.calls.at(-1)!.body).toEqual({ access_token: 'at-2', expires_in: 3600 });
    expect(tokens.calls[1]!.form.get('refresh_token')).toBe('rt-2');
    // An hour later the cached one is stale.
    r.advance(3600_000);
    await r.manager.accessToken('home');
    expect(tokens.calls).toHaveLength(3);
  });

  it('answers the engine when there is no sign-in, or the sign-in no longer works', async () => {
    const tokens = tokenServer([{ status: 400, body: { error: 'invalid_grant' } }]);
    const r = rig(tokens.fetch);
    await r.manager.answer({ id: 'job-00000003', op: 'token', account: 'home', kind: 'google' });
    expect(r.engine.calls.at(-1)!.body).toEqual({ error: { code: 'not_signed_in', message: expect.stringContaining('Settings → Accounts') } });
    await r.manager.save(GOOGLE, click());
    r.keys.set('refresh:home', 'rt-old');
    await r.manager.answer({ id: 'job-00000004', op: 'token', account: 'home', kind: 'microsoft' });
    expect(r.engine.calls.at(-1)!.body).toMatchObject({ error: { code: 'refused' } });
    await r.manager.answer({ id: 'job-00000005', op: 'token', account: 'home', kind: 'google' });
    const answer = r.engine.calls.filter((c) => c.url === '/v1/accounts/jobs/job-00000005')[0]!;
    expect(answer.body).toMatchObject({ error: { code: 'refused', message: expect.stringContaining('sign in again') } });
    // A refused refresh token is dropped: Settings shows the account as signed out.
    expect(r.keys.get('refresh:home')).toBeNull();
  });

  it('forgets the sign-in when the client or the services change', async () => {
    const r = rig();
    await r.manager.save(GOOGLE, click());
    r.keys.set('refresh:home', 'rt-1');
    await r.manager.save({ ...GOOGLE, clientSecret: undefined, grants: ['mail.read'] }, click());
    expect(r.keys.get('refresh:home')).toBe('rt-1');
    expect(JSON.parse(r.keys.get('client:home')!)).toMatchObject({ clientSecret: 'GOCSPX-not-really-secret' });
    await r.manager.save({ ...GOOGLE, services: ['mail', 'calendar', 'contacts'] }, click());
    expect(r.keys.get('refresh:home')).toBeNull();
  });
});
