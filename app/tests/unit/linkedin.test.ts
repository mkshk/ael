// Settings → LinkedIn (main/accounts/linkedin.ts): the client ID, LinkedIn's native PKCE sign-in with a
// loopback redirect, the token kept in the key store and handed only to the engine's token job.
import { describe, expect, it } from 'vitest';
import { LINKEDIN_SCOPES, LINKEDIN_TOKEN, LINKEDIN_USERINFO, LinkedInJobSchema, LinkedInManager, linkedInAuthorizeUrl, linkedinHandlers, type LinkedInFetch } from '../../src/main/accounts/linkedin';
import type { InvokeContext, SenderLike } from '../../src/main/ipc';
import { PresenceGate } from '../../src/main/presence';
import type { LinkedInInfo } from '../../src/shared/linkedin';

class MemoryKeys {
  readonly protected = true;
  readonly map = new Map<string, string>();
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  set(name: string, value: string): void {
    this.map.set(name, value);
  }
  delete(name: string): void {
    this.map.delete(name);
  }
  names(): string[] {
    return [...this.map.keys()];
  }
}

const DAY = 86_400_000;

function setup(options: { token?: { status: number; body: unknown }; userinfo?: { status: number; body: unknown }; browser?: (url: URL) => Promise<void> } = {}) {
  const keys = new MemoryKeys();
  let now = Date.parse('2026-12-25T10:00:00Z');
  const calls: { url: string; method: string; body?: string; headers: Record<string, string> }[] = [];
  const opened: string[] = [];
  const emitted: LinkedInInfo[] = [];
  let forgot = 0;
  const fetch: LinkedInFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body ? { body: init.body } : {}) });
    const answer = url === LINKEDIN_TOKEN ? (options.token ?? { status: 200, body: { access_token: 'AQX-token-value-1234', expires_in: 5_184_000 } }) : url === LINKEDIN_USERINFO ? (options.userinfo ?? { status: 200, body: { sub: 'abc123', name: 'Ann Example' } }) : { status: 404, body: {} };
    return { status: answer.status, json: async () => answer.body };
  };
  const manager = new LinkedInManager({
    keys,
    fetch,
    openExternal: async (url) => {
      opened.push(url);
      const parsed = new URL(url);
      // The browser: LinkedIn sends it back to the loopback address with a code.
      void (options.browser ?? (async (u: URL) => void (await globalThis.fetch(`${u.searchParams.get('redirect_uri')}?code=the-code&state=${u.searchParams.get('state')}`))))(parsed);
    },
    forgetInEngine: async () => void (forgot += 1),
    log: { info: () => {}, warn: () => {} },
    emit: (info) => emitted.push(info),
    now: () => now,
  });
  return { manager, keys, calls, opened, emitted, forgot: () => forgot, advance: (ms: number) => (now += ms) };
}

describe('LinkedInManager', () => {
  it('builds LinkedIn\u2019s native PKCE authorization address', () => {
    const url = new URL(linkedInAuthorizeUrl('77abcdefgh', 'http://127.0.0.1:5555/', 'st4te', 'ch4llenge'));
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/native-pkce/authorization');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: '77abcdefgh',
      redirect_uri: 'http://127.0.0.1:5555/',
      state: 'st4te',
      scope: 'openid profile w_member_social',
      code_challenge: 'ch4llenge',
      code_challenge_method: 'S256',
    });
    expect(LINKEDIN_SCOPES).not.toContain('r_liteprofile');
  });

  it('keeps a client ID that looks like one, and signs out when it changes', async () => {
    const { manager, keys, forgot } = setup();
    await expect(manager.setClientId('not a client id!')).rejects.toMatchObject({ code: 'bad_request' });
    expect((await manager.setClientId(' 77abcdefgh ')).clientId).toBe('77abcdefgh');
    keys.set('linkedin:token', JSON.stringify({ token: 'AQX-token-value-1234', expiresAt: Date.now() + DAY, member: 'abc', name: 'Ann' }));
    await manager.setClientId('77abcdefgh');
    expect(keys.get('linkedin:token')).not.toBeNull();
    await manager.setClientId('88zyxwvuts');
    expect(keys.get('linkedin:token')).toBeNull();
    expect(forgot()).toBe(1);
    expect((await manager.setClientId(null)).clientId).toBeNull();
  });

  it('signs in through the browser and keeps the token where only the engine\u2019s job gets it', async () => {
    const { manager, calls, opened, emitted, forgot } = setup();
    await expect(manager.signIn()).rejects.toMatchObject({ code: 'no_client' });
    await manager.setClientId('77abcdefgh');
    const info = await manager.signIn();
    expect(info).toMatchObject({ signedIn: true, name: 'Ann Example', expired: false, expiresAt: '2027-02-23T10:00:00.000Z' });
    expect(opened).toHaveLength(1);
    const authorize = new URL(opened[0]!);
    expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/);
    const exchange = calls.find((c) => c.url === LINKEDIN_TOKEN)!;
    const form = new URLSearchParams(exchange.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('the-code');
    expect(form.get('client_id')).toBe('77abcdefgh');
    expect(form.get('client_secret')).toBeNull();
    expect(form.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(form.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
    expect(calls.find((c) => c.url === LINKEDIN_USERINFO)!.headers.Authorization).toBe('Bearer AQX-token-value-1234');
    expect(forgot()).toBe(1);
    expect(emitted.at(-1)?.signedIn).toBe(true);
    expect(JSON.stringify(info)).not.toContain('AQX-token');

    expect(manager.tokenAnswer(LinkedInJobSchema.parse({ id: 'job-12345678', op: 'token', kind: 'linkedin' }))).toEqual({ access_token: 'AQX-token-value-1234', expires_in: 5_184_000, member: 'abc123' });
  });

  it('says why a sign-in failed: refused, or no member id', async () => {
    const refused = setup({ token: { status: 400, body: { error: 'invalid_request', error_description: 'PKCE is not enabled for this app' } } });
    await refused.manager.setClientId('77abcdefgh');
    await expect(refused.manager.signIn()).rejects.toThrow(/invalid_request: PKCE is not enabled/);
    expect(refused.keys.get('linkedin:token')).toBeNull();

    const nobody = setup({ userinfo: { status: 403, body: {} } });
    await nobody.manager.setClientId('77abcdefgh');
    await expect(nobody.manager.signIn()).rejects.toThrow(/OpenID Connect/);
  });

  it('can be cancelled while it waits for the browser', async () => {
    const { manager } = setup({ browser: async () => {} });
    await manager.setClientId('77abcdefgh');
    const pending = manager.signIn();
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.cancelSignIn();
    await expect(pending).rejects.toThrow();
  });

  it('answers the token job with why there is no token: not signed in, or run out', async () => {
    const { manager, keys, advance } = setup();
    const job = LinkedInJobSchema.parse({ id: 'job-12345678', op: 'token', kind: 'linkedin', fresh: true });
    expect(manager.tokenAnswer(job)).toEqual({ error: { code: 'not_signed_in', message: expect.stringContaining('Settings → LinkedIn') } });
    keys.set('linkedin:token', JSON.stringify({ token: 'AQX-token-value-1234', expiresAt: Date.parse('2026-12-26T10:00:00Z'), member: 'abc', name: 'Ann' }));
    expect(manager.tokenAnswer(job)).toMatchObject({ access_token: 'AQX-token-value-1234', expires_in: 86_400 });
    advance(DAY);
    expect(manager.tokenAnswer(job)).toMatchObject({ error: { code: 'expired' } });
    expect(manager.info()).toMatchObject({ signedIn: false, expired: true, name: 'Ann' });
    keys.set('linkedin:token', 'not json');
    expect(manager.info().signedIn).toBe(false);
  });

  it('signs out, and tells the engine to drop its copy', async () => {
    const { manager, keys, forgot } = setup();
    keys.set('linkedin:token', JSON.stringify({ token: 'AQX-token-value-1234', expiresAt: Date.now() + DAY, member: 'abc', name: 'Ann' }));
    expect((await manager.signOut()).signedIn).toBe(false);
    expect(keys.get('linkedin:token')).toBeNull();
    expect(forgot()).toBe(1);
  });

  it('needs a click to change the client ID or to sign in', async () => {
    const { manager } = setup();
    const handlers = linkedinHandlers(manager, new PresenceGate(), { warn: () => {} });
    const context = { sender: { id: 1 } as SenderLike } as InvokeContext;
    expect(await handlers.linkedinSetClient(context, '77abcdefgh')).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(await handlers.linkedinSignIn(context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(await handlers.linkedinInfo()).toMatchObject({ ok: true, value: { clientId: null } });
  });
});
