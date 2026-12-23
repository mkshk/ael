// "Delete my account" (plan M4a; supabase/SETUP.md, step 7). Deploy with:
//   supabase functions deploy delete-account --project-ref <ref>
// withSupabase checks the caller's user JWT and hands over an admin client built from the
// project's secret key, which Supabase provides to Edge Functions; the key never reaches the app.
// Only the desktop app's main process calls this function, so browser CORS stays off.
import { withSupabase } from '@supabase/server';
import { deleteAccount, type DeleteContext } from './handler.ts';

export default {
  fetch: withSupabase({ auth: 'user', cors: 'disabled' }, (req, ctx) =>
    deleteAccount(req, ctx as unknown as DeleteContext),
  ),
};
