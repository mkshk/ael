// The sign-in hand-off (/auth/callback). The link in a sign-in email goes to Supabase, which
// sends the browser here with ?code=... (or an error) and the lb=<port> the app added. This
// page passes those on to the app: by the ael:// link, or to the app's own loopback address
// when the link does not open it. The code is useless without the secret the app kept when it
// sent the email (PKCE), so a copy of it seen elsewhere cannot sign anyone in.
//
// The rules match the app's own checks (app/src/main/auth/callback.ts).

export const DEEP_LINK = 'ael://auth/callback';

const CODE = /^[A-Za-z0-9._~-]{8,512}$/;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

export interface Handoff {
  /** ael://auth/callback?... */
  deepLink: string;
  /** http://127.0.0.1:<port>/auth/callback?..., when the app said which port it listens on. */
  loopback: string | null;
  /** Set when Supabase reported a problem instead of a code. */
  error: { code: string; description: string } | null;
}

function params(text: string): URLSearchParams {
  return new URLSearchParams(text.replace(/^[?#]/, ''));
}

function cleanDescription(text: string | null): string {
  return (text ?? '')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function port(text: string | null): number | null {
  if (!text || !/^[0-9]{4,5}$/.test(text)) return null;
  const value = Number(text);
  return value >= 1024 && value <= 65535 ? value : null;
}

/**
 * What to hand to the app, from the page's query string and fragment; null when there is
 * nothing valid to hand over (someone opened the page directly, or the link was damaged).
 */
export function handoff(search: string, hash: string): Handoff | null {
  const query = params(search);
  const fragment = params(hash);
  const get = (name: string): string | null => query.get(name) ?? fragment.get(name);
  const forward = new URLSearchParams();
  let error: Handoff['error'] = null;

  const code = get('code');
  if (code !== null && CODE.test(code)) {
    forward.set('code', code);
  } else {
    const valid = (value: string | null): string | null => (value !== null && ERROR_CODE.test(value) ? value : null);
    const kind = valid(get('error'));
    const errorCode = valid(get('error_code')) ?? kind;
    if (!errorCode) return null;
    const description = cleanDescription(get('error_description'));
    forward.set('error', kind ?? 'server_error');
    forward.set('error_code', errorCode);
    if (description) forward.set('error_description', description);
    error = { code: errorCode, description };
  }

  const passOn = forward.toString();
  const lb = port(query.get('lb'));
  return {
    deepLink: `${DEEP_LINK}?${passOn}`,
    loopback: lb === null ? null : `http://127.0.0.1:${lb}/auth/callback?${passOn}`,
    error,
  };
}

/** Plain words for the errors Supabase sends back. */
export function errorMessage(code: string): string {
  switch (code) {
    case 'otp_expired':
      return 'This sign-in link has expired or was already used. Go back to AEL and ask for a new email.';
    case 'access_denied':
      return 'This sign-in link was refused. Go back to AEL and ask for a new email.';
    default:
      return 'This sign-in link did not work. Go back to AEL and ask for a new email.';
  }
}
