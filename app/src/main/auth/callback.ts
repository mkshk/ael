// Sign-in links coming back to the app (docs/decisions/0007).
//
// The link in the sign-in email goes to Supabase, which sends the browser on with a one-time
// code: to the website's /auth/callback page, which opens ael://auth/callback?code=..., or to
// the app's own loopback address, http://127.0.0.1:<port>/auth/callback?code=... Both arrive
// here. Anything can open an ael:// link or a loopback URL, so the content is untrusted: the
// parser accepts only this one path and these parameters, and the code is worthless without the
// PKCE verifier the app keeps for the sign-in it started.

export const SCHEME = 'ael';
export const DEEP_LINK = `${SCHEME}://auth/callback`;
export const CALLBACK_PATH = '/auth/callback';

export type AuthCallback = { kind: 'code'; code: string } | { kind: 'error'; code: string; description: string };

const CODE = /^[A-Za-z0-9._~-]{8,512}$/;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

/** The code or the error in a callback's query (and, for errors, its fragment). Null if neither. */
export function parseCallbackParams(query: URLSearchParams, fragment: URLSearchParams = new URLSearchParams()): AuthCallback | null {
  const code = query.get('code');
  if (code !== null) return CODE.test(code) ? { kind: 'code', code } : null;
  for (const params of [query, fragment]) {
    const error = params.get('error_code') ?? params.get('error');
    if (error === null) continue;
    if (!ERROR_CODE.test(error)) return null;
    const description = (params.get('error_description') ?? '').replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, '').slice(0, 300);
    return { kind: 'error', code: error, description };
  }
  return null;
}

/** An ael://auth/callback link, parsed; null for any other URL. */
export function parseDeepLink(raw: string): AuthCallback | null {
  if (raw.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${SCHEME}:` || url.host !== 'auth' || !['/callback', '/callback/'].includes(url.pathname)) return null;
  if (url.username || url.password || url.port) return null;
  return parseCallbackParams(url.searchParams, new URLSearchParams(url.hash.replace(/^#/, '')));
}

/** The ael:// argument in a command line (Windows and Linux open the app with the link as an argument). */
export function findDeepLink(argv: readonly string[]): string | null {
  return argv.find((arg) => arg.toLowerCase().startsWith(`${SCHEME}://`)) ?? null;
}
