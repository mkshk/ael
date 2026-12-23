// The delete-account Edge Function's logic, free of Deno and npm imports so the app's unit
// tests can run it (app/tests/unit/auth/delete-account.test.ts). index.ts wires it up.
//
// The caller is the signed-in person: withSupabase({ auth: 'user' }) has already checked the
// user JWT on the Authorization header. The function deletes exactly that user, with the admin
// client Supabase gives Edge Functions (its secret key never leaves Supabase). It takes no user
// id from the request, so nobody can delete someone else's account.

export interface DeleteContext {
  userClaims: { id: string } | null;
  supabaseAdmin: {
    auth: { admin: { deleteUser(id: string): Promise<{ error: { message: string } | null }> } };
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export async function deleteAccount(req: Request, ctx: DeleteContext): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const id = ctx.userClaims?.id;
  if (!id || !UUID.test(id)) return json(401, { error: 'not_signed_in' });
  const { error } = await ctx.supabaseAdmin.auth.admin.deleteUser(id);
  if (error) {
    console.error('delete-account: could not delete a user:', error.message);
    return json(500, { error: 'delete_failed' });
  }
  console.log('delete-account: deleted a user at their request');
  return json(200, { deleted: true });
}
