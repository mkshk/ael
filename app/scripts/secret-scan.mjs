// Finds Supabase keys that must never ship inside the app (supabase/SETUP.md, step 6): secret
// keys (sb_secret_...) and JWTs whose role is service_role. scripts/check-package.mjs runs it
// over app.asar. It reports a short, harmless prefix of each finding, never the whole key.

const SECRET_KEY = /sb_secret_[A-Za-z0-9_-]{16,}/g;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

/** Returns one label per forbidden key found in `text`, such as "sb_secret_ab…". */
export function findSecretKeys(text) {
  const found = [];
  for (const match of text.matchAll(SECRET_KEY)) found.push(`${match[0].slice(0, 12)}…`);
  for (const match of text.matchAll(JWT)) {
    try {
      const payload = JSON.parse(Buffer.from(match[0].split('.')[1], 'base64url').toString('utf8'));
      if (payload?.role === 'service_role') found.push('a service_role JWT');
    } catch {
      // Not a JWT after all.
    }
  }
  return found;
}
