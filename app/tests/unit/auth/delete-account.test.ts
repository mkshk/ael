// The "Delete my account" Edge Function's logic (supabase/functions/delete-account/handler.ts).
// withSupabase, which checks the caller's JWT before this code runs, is Supabase's own and is
// not run here; these tests cover what the function does with the identity it is given.
import { describe, expect, it, vi } from 'vitest';
import { deleteAccount, type DeleteContext } from '../../../../supabase/functions/delete-account/handler';

const ADA = '6f1c2e9a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';

function ctx(id: string | null, error: { message: string } | null = null) {
  const deleteUser = vi.fn(async (_id: string) => ({ error }));
  const context: DeleteContext = {
    userClaims: id === null ? null : { id },
    supabaseAdmin: { auth: { admin: { deleteUser } } },
  };
  return { context, deleteUser };
}

const post = (body?: string) => new Request('https://example.supabase.co/functions/v1/delete-account', { method: 'POST', body });

describe('delete-account function', () => {
  it('deletes the signed-in caller, and only them', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { context, deleteUser } = ctx(ADA);
    const res = await deleteAccount(post(JSON.stringify({ id: '00000000-0000-4000-8000-000000000000' })), context);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(deleteUser).toHaveBeenCalledExactlyOnceWith(ADA);
  });

  it('refuses anything but POST', async () => {
    const { context, deleteUser } = ctx(ADA);
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await deleteAccount(new Request('https://example.supabase.co/functions/v1/delete-account', { method }), context);
      expect(res.status).toBe(405);
    }
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('refuses a caller with no user identity', async () => {
    for (const id of [null, '', 'not-a-uuid', `${ADA}x`]) {
      const { context, deleteUser } = ctx(id);
      const res = await deleteAccount(post(), context);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'not_signed_in' });
      expect(deleteUser).not.toHaveBeenCalled();
    }
  });

  it('reports a failed delete without passing on the details', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { context } = ctx(ADA, { message: 'database is down' });
    const res = await deleteAccount(post(), context);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'delete_failed' });
    expect(err).toHaveBeenCalled();
    expect(String(err.mock.calls[0])).not.toContain(ADA);
  });
});
