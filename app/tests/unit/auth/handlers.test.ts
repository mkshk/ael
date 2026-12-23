import { describe, expect, it, vi } from 'vitest';
import { authHandlers } from '../../../src/main/auth/handlers';
import { AuthError, type AuthManager } from '../../../src/main/auth/manager';
import { PresenceGate } from '../../../src/main/presence';

const view = { configured: true, state: 'signed-in' } as never;

function rig() {
  let now = 1_000;
  const presence = new PresenceGate({ now: () => now });
  const auth = {
    view: vi.fn(() => view),
    sendLink: vi.fn(async () => view),
    verifyCode: vi.fn(async () => {
      throw new AuthError('bad_code', 'That code is wrong or has expired.');
    }),
    deleteAccount: vi.fn(async () => view),
    siteUrl: vi.fn((page: string) => (page === 'privacy' ? 'https://ael.example.com/privacy' : null)),
  };
  const openExternal = vi.fn(async () => {});
  const log = vi.fn();
  const handlers = authHandlers({ auth: auth as unknown as AuthManager, presence, log, openExternal });
  const context = { sender: { id: 7 } } as never;
  return { handlers, auth, presence, openExternal, log, context, tick: (ms: number) => (now += ms) };
}

describe('authHandlers', () => {
  it('answers results, with the code of an AuthError', async () => {
    const r = rig();
    expect(await r.handlers.authSendLink(r.context, 'ada@example.com')).toEqual({ ok: true, value: view });
    expect(await r.handlers.authVerifyCode(r.context, '000000')).toEqual({
      ok: false,
      error: { code: 'bad_code', message: 'That code is wrong or has expired.' },
    });
  });

  it('deletes the account only right after a real click or key press, once', async () => {
    const r = rig();
    expect(await r.handlers.authDeleteAccount(r.context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(r.auth.deleteAccount).not.toHaveBeenCalled();
    r.presence.noteInput(7, { type: 'mouseUp', button: 'left' });
    expect(await r.handlers.authDeleteAccount(r.context)).toEqual({ ok: true, value: view });
    expect(await r.handlers.authDeleteAccount(r.context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    r.presence.noteInput(7, { type: 'mouseUp', button: 'left' });
    r.tick(2_000);
    expect(await r.handlers.authDeleteAccount(r.context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(r.auth.deleteAccount).toHaveBeenCalledTimes(1);
  });

  it("opens only the website's own pages", async () => {
    const r = rig();
    expect(await r.handlers.authOpenSite(r.context, 'privacy')).toEqual({ ok: true, value: null });
    expect(r.openExternal).toHaveBeenCalledWith('https://ael.example.com/privacy');
    expect(await r.handlers.authOpenSite(r.context, 'terms')).toMatchObject({ ok: false, error: { code: 'no_site' } });
  });
});
