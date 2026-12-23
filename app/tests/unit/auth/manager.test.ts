// The sign-in manager with the real auth client (@supabase/auth-js) against the fake Supabase
// (tests/support/fake-supabase.ts), and the real loopback listener.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthView } from '../../../src/shared/auth';
import { parseDeepLink } from '../../../src/main/auth/callback';
import type { AuthConfig } from '../../../src/main/auth/config';
import { LoopbackServer } from '../../../src/main/auth/loopback';
import { AuthManager, GRACE_MS } from '../../../src/main/auth/manager';
import { AuthStore } from '../../../src/main/auth/store';
import { SecretStore, type Cipher } from '../../../src/main/setup/secrets';
import { FAKE_PUBLISHABLE_KEY, FakeSupabase } from '../../support/fake-supabase';
import { tempDir } from '../setup/helpers';

/** Stands in for safeStorage: reversible, and never the plain text. */
const cipher: Cipher = {
  protected: () => true,
  available: () => true,
  encrypt: (value) => Buffer.from(Buffer.from(value, 'utf8').map((b) => b ^ 0x5a)),
  decrypt: (data) => Buffer.from(data.map((b) => b ^ 0x5a)).toString('utf8'),
};

const fakes: FakeSupabase[] = [];
const managers: AuthManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) m.stop();
  for (const f of fakes.splice(0)) await f.stop();
});

const EMAIL = 'ada@example.com';
const T0 = Date.parse('2026-12-23T10:00:00Z');

async function rig(options: { site?: string | null; dir?: string; fake?: FakeSupabase; now?: { t: number } } = {}) {
  const fake = options.fake ?? (await new FakeSupabase().start());
  if (!options.fake) fakes.push(fake);
  const dir = options.dir ?? tempDir('ael-auth-');
  const clock = options.now ?? { t: T0 };
  const config: AuthConfig = { url: fake.url, publishableKey: FAKE_PUBLISHABLE_KEY, site: options.site ?? null };
  const profiles: (string | null)[] = [];
  const views: AuthView[] = [];
  const registrar = { register: vi.fn(), unregister: vi.fn() };
  const store = new AuthStore(new SecretStore(path.join(dir, 'auth.json'), cipher));
  const manager = new AuthManager({
    config,
    store,
    fetch: (input, init) => fetch(input, init),
    loopback: (onCallback) => new LoopbackServer({ onCallback, log: () => {} }),
    registrar,
    log: () => {},
    onChange: (view) => views.push(view),
    onProfile: (profile) => void profiles.push(profile),
    now: () => new Date(clock.t),
  });
  managers.push(manager);
  return { fake, dir, clock, manager, profiles, views, registrar, store, file: path.join(dir, 'auth.json') };
}

/** Signs in through the loopback address, as a browser would after the email link. */
async function signIn(r: Awaited<ReturnType<typeof rig>>, email = EMAIL): Promise<void> {
  await r.manager.start();
  await r.manager.sendLink(email);
  const target = await r.fake.followLink(email);
  const res = await fetch(target);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('You are signed in');
}

describe('without a Supabase project', () => {
  it('opens the profile "default" and needs no sign-in', async () => {
    const profiles: (string | null)[] = [];
    const manager = new AuthManager({
      config: null,
      store: new AuthStore(new SecretStore(path.join(tempDir(), 'auth.json'), cipher)),
      fetch,
      loopback: () => {
        throw new Error('unused');
      },
      registrar: { register: vi.fn(), unregister: vi.fn() },
      log: () => {},
      onChange: () => {},
      onProfile: (p) => void profiles.push(p),
    });
    managers.push(manager);
    await manager.start();
    expect(profiles).toEqual(['default']);
    expect(manager.view()).toMatchObject({ configured: false, state: 'unconfigured', account: null });
    await expect(manager.sendLink(EMAIL)).rejects.toMatchObject({ code: 'unconfigured' });
  });
});

describe('signing in', () => {
  it('by the link, through the loopback address: a profile per account', async () => {
    const r = await rig();
    await r.manager.start();
    expect(r.manager.view()).toMatchObject({ configured: true, state: 'signed-out', reason: null, account: null });
    expect(r.profiles).toEqual([]);
    const view = await r.manager.sendLink('  Ada@Example.com ');
    expect(view).toMatchObject({ state: 'waiting', pending: { email: EMAIL } });
    expect(r.registrar.register).toHaveBeenCalledTimes(1);
    const mail = r.fake.mail(EMAIL)!;
    expect(mail.redirectTo).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    const target = await r.fake.followLink(EMAIL);
    const res = await fetch(target);
    expect(await res.text()).toContain('You are signed in');
    const userId = r.fake.userId(EMAIL)!;
    expect(r.profiles).toEqual([userId]);
    expect(r.manager.activeProfile()).toBe(userId);
    expect(r.manager.view()).toMatchObject({
      state: 'signed-in',
      account: { email: EMAIL, userId, lastVerifiedAt: new Date(T0).toISOString(), graceEndsAt: new Date(T0 + GRACE_MS).toISOString(), connection: 'online' },
      pending: null,
      error: null,
    });
    // The loopback address closed with the sign-in.
    await expect(fetch(target)).rejects.toThrow();
    // Only the publishable key went to Supabase, on the apikey header.
    expect(new Set(r.fake.requests.filter((q) => q.path !== '/auth/v1/verify').map((q) => q.apikey))).toEqual(new Set([FAKE_PUBLISHABLE_KEY]));
  });

  it("sends the link through the website's callback page when there is one", async () => {
    const r = await rig({ site: 'https://ael.example.com' });
    await r.manager.start();
    await r.manager.sendLink(EMAIL);
    expect(r.fake.mail(EMAIL)!.redirectTo).toMatch(/^https:\/\/ael\.example\.com\/auth\/callback\?lb=\d+$/);
  });

  it('by the link, as a deep link (ael://auth/callback)', async () => {
    const r = await rig({ site: 'https://ael.example.com' });
    await r.manager.start();
    await r.manager.sendLink(EMAIL);
    const code = new URL(await r.fake.followLink(EMAIL)).searchParams.get('code')!;
    const outcome = await r.manager.handleCallback(parseDeepLink(`ael://auth/callback?code=${code}`)!, 'deep-link');
    expect(outcome.ok).toBe(true);
    expect(r.manager.view().state).toBe('signed-in');
    // The same link again changes nothing.
    expect((await r.manager.handleCallback({ kind: 'code', code }, 'deep-link')).ok).toBe(true);
  });

  it('by the code from the email', async () => {
    const r = await rig();
    await r.manager.start();
    await r.manager.sendLink(EMAIL);
    await expect(r.manager.verifyCode('12')).rejects.toMatchObject({ code: 'bad_code' });
    const wrong = r.fake.mail(EMAIL)!.code === '000000' ? '111111' : '000000';
    await expect(r.manager.verifyCode(wrong)).rejects.toMatchObject({ code: 'bad_code' });
    expect(r.manager.view()).toMatchObject({ state: 'waiting', error: { code: 'bad_code' } });
    await r.manager.verifyCode(r.fake.mail(EMAIL)!.code);
    expect(r.manager.view().state).toBe('signed-in');
    expect(r.profiles).toEqual([r.fake.userId(EMAIL)]);
  });

  it('refuses a link from an earlier email (only the newest works, as in Supabase)', async () => {
    const r = await rig();
    await r.manager.start();
    await r.manager.sendLink(EMAIL);
    const first = r.fake.mail(EMAIL)!;
    await expect(r.manager.sendLink(EMAIL)).rejects.toMatchObject({ code: 'too_soon' });
    r.clock.t += 61_000;
    await r.manager.sendLink(EMAIL);
    const res = await fetch(first.link, { redirect: 'manual' });
    const target = res.headers.get('location')!;
    const page = await (await fetch(target)).text();
    expect(page).toContain('expired or was already used');
    expect(r.manager.view()).toMatchObject({ state: 'waiting', error: { code: 'link_expired' } });
    expect(r.profiles).toEqual([]);
  });

  it('ignores a link when no sign-in is waiting', async () => {
    const r = await rig();
    await r.manager.start();
    const outcome = await r.manager.handleCallback({ kind: 'code', code: '6c4b1f0e-1f7a-4c9e-a1f2-3b4c5d6e7f80' }, 'deep-link');
    expect(outcome).toMatchObject({ ok: false, title: 'No sign-in is waiting' });
    expect(r.manager.view().state).toBe('signed-out');
  });

  it('says so when the service cannot be reached, and stops listening', async () => {
    const r = await rig();
    await r.manager.start();
    await r.fake.goOffline();
    await expect(r.manager.sendLink(EMAIL)).rejects.toMatchObject({ code: 'offline' });
    expect(r.manager.view()).toMatchObject({ state: 'signed-out', error: { code: 'offline' } });
  });

  it('cancels a pending sign-in', async () => {
    const r = await rig();
    await r.manager.start();
    await r.manager.sendLink(EMAIL);
    expect(r.manager.cancel()).toMatchObject({ state: 'signed-out', pending: null });
  });

  it('keeps no token in the view or in plain text on disk', async () => {
    const r = await rig();
    await signIn(r);
    const text = fs.readFileSync(r.file, 'utf8');
    expect(text).not.toContain('refresh_token');
    expect(text).not.toContain('access_token');
    expect(text).not.toContain(EMAIL);
    expect(JSON.stringify(r.views)).not.toMatch(/token|eyJ/);
    expect(fs.statSync(r.file).mode & 0o777).toBe(process.platform === 'win32' ? fs.statSync(r.file).mode & 0o777 : 0o600);
  });
});

describe('offline (D7: 30 days)', () => {
  it('opens the profile at once on the next start, then stays signed in while the service is unreachable', async () => {
    const first = await rig();
    await signIn(first);
    first.manager.stop();
    const userId = first.fake.userId(EMAIL)!;
    await first.fake.goOffline();
    first.clock.t += 20 * 24 * 3600_000;
    const r = await rig({ fake: first.fake, dir: first.dir, now: first.clock });
    await r.manager.start();
    expect(r.profiles).toEqual([userId]);
    await vi.waitFor(() => expect(r.manager.view().account?.connection).toBe('offline'));
    expect(r.manager.view().state).toBe('signed-in');
    // Back online: the check confirms the session and moves the limit.
    await first.fake.goOnline();
    await r.manager.verify();
    expect(r.manager.view().account).toMatchObject({ connection: 'online', lastVerifiedAt: new Date(r.clock.t).toISOString() });
  });

  it('treats a server error as unreachable, not as a sign-out', async () => {
    const r = await rig();
    await signIn(r);
    r.fake.failWith = 503;
    await r.manager.verify();
    expect(r.manager.view()).toMatchObject({ state: 'signed-in', account: { connection: 'offline' } });
  });

  it('closes the profile after 30 days without a confirmation, and opens it again once the service confirms', async () => {
    const r = await rig();
    await signIn(r);
    const userId = r.fake.userId(EMAIL)!;
    await r.fake.goOffline();
    r.clock.t += GRACE_MS + 1;
    await r.manager.verify();
    expect(r.profiles).toEqual([userId, null]);
    expect(r.manager.view()).toMatchObject({ state: 'signed-out', reason: 'expired', account: { email: EMAIL, connection: 'offline' } });
    await r.fake.goOnline();
    await r.manager.verify();
    expect(r.profiles).toEqual([userId, null, userId]);
    expect(r.manager.view()).toMatchObject({ state: 'signed-in', reason: null });
  });

  it('does not open the profile at start past the limit', async () => {
    const first = await rig();
    await signIn(first);
    first.manager.stop();
    await first.fake.goOffline();
    first.clock.t += GRACE_MS + 1;
    const r = await rig({ fake: first.fake, dir: first.dir, now: first.clock });
    await r.manager.start();
    expect(r.profiles).toEqual([]);
    expect(r.manager.view()).toMatchObject({ state: 'signed-out', reason: 'expired' });
  });

  it('signs out when Supabase refuses the session (revoked), keeping local data', async () => {
    const r = await rig();
    await signIn(r);
    r.fake.revokeAll(EMAIL);
    await r.manager.verify();
    expect(r.manager.view()).toMatchObject({ state: 'signed-out', reason: 'revoked', account: null });
    expect(r.profiles.at(-1)).toBeNull();
    expect(r.store.account()).toBeNull();
  });
});

describe('signing out and deleting the account', () => {
  it('signs out here and ends the session on the service', async () => {
    const r = await rig();
    await signIn(r);
    expect(r.fake.activeSessions(EMAIL)).toBe(1);
    expect(await r.manager.signOut()).toMatchObject({ state: 'signed-out', reason: 'signed-out', account: null });
    expect(r.fake.activeSessions(EMAIL)).toBe(0);
    expect(r.profiles.at(-1)).toBeNull();
    expect(r.store.account()).toBeNull();
    // Signing in again opens the same profile.
    await r.manager.sendLink(EMAIL);
    await fetch(await r.fake.followLink(EMAIL));
    expect(r.profiles.at(-1)).toBe(r.fake.userId(EMAIL));
  });

  it('signs out offline too', async () => {
    const r = await rig();
    await signIn(r);
    await r.fake.goOffline();
    expect(await r.manager.signOut()).toMatchObject({ state: 'signed-out', account: null });
  });

  it('deletes the account through the Edge Function, keeping local data', async () => {
    const r = await rig();
    await signIn(r);
    const userId = r.fake.userId(EMAIL)!;
    expect(await r.manager.deleteAccount()).toMatchObject({ state: 'signed-out', reason: 'deleted' });
    expect(r.fake.deletedUsers).toEqual([userId]);
    const call = r.fake.requests.find((q) => q.path === '/functions/v1/delete-account')!;
    expect(call.apikey).toBe(FAKE_PUBLISHABLE_KEY);
    expect(call.authorization).toMatch(/^Bearer /);
  });

  it('says so when the function is not deployed, and stays signed in', async () => {
    const r = await rig();
    await signIn(r);
    r.fake.functionDeployed = false;
    await expect(r.manager.deleteAccount()).rejects.toMatchObject({ code: 'not_available' });
    expect(r.manager.view().state).toBe('signed-in');
  });

  it('needs the service to delete the account', async () => {
    const r = await rig();
    await signIn(r);
    await r.fake.goOffline();
    await expect(r.manager.deleteAccount()).rejects.toMatchObject({ code: 'offline' });
    expect(r.manager.view().state).toBe('signed-in');
  });

  it('for Reset: ends the session and removes the ael:// registration', async () => {
    const r = await rig();
    await signIn(r);
    await r.manager.forReset();
    expect(r.fake.activeSessions(EMAIL)).toBe(0);
    expect(r.registrar.unregister).toHaveBeenCalledTimes(1);
  });
});
