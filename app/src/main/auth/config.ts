// Which Supabase project the app signs in with (plan M4a, D12; docs/decisions/0007).
//
// A build gets the project from three environment variables when it is built (see
// electron.vite.config.ts and supabase/SETUP.md):
// - AEL_SUPABASE_URL: the project URL, https://<ref>.supabase.co;
// - AEL_SUPABASE_PUBLISHABLE_KEY: the publishable key (sb_publishable_...) or the legacy anon key.
//   Both are meant to ship inside apps. A secret or service-role key never may: the build and the
//   app refuse one;
// - AEL_SITE_URL: the website, whose /auth/callback page hands sign-in links to the app. Optional.
// Without the first two the build has no sign-in and runs on the profile "default", as before M4.
//
// An unpackaged app (development, tests) reads the same variables at run time instead, when
// AEL_SUPABASE_URL is set at all; set it empty to switch sign-in off. A packaged app never does.

export interface AuthConfig {
  /** The project URL, without a trailing slash. */
  url: string;
  publishableKey: string;
  /** The website's origin, or null. */
  site: string | null;
}

export interface RawAuthConfig {
  url?: string | undefined;
  key?: string | undefined;
  site?: string | undefined;
}

export class AuthConfigError extends Error {
  override name = 'AuthConfigError';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** An origin: https, or http on a loopback address (the tests' fake server). Nothing after the host. */
function origin(value: string, what: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AuthConfigError(`${what} is not a URL`);
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!secure) throw new AuthConfigError(`${what} must use https`);
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new AuthConfigError(`${what} must be just the address, like https://example.com`);
  }
  return url.origin;
}

function jwtRole(key: string): string | null {
  const parts = key.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as { role?: unknown };
    return typeof payload.role === 'string' ? payload.role : '';
  } catch {
    return '';
  }
}

/** Throws unless `key` is a key an app may carry: a new-format publishable key (sb_publishable_...). */
export function checkPublishableKey(key: string): void {
  if (key.startsWith('sb_secret_')) {
    throw new AuthConfigError('AEL_SUPABASE_PUBLISHABLE_KEY is a secret key; apps get the publishable key only');
  }
  if (!/^[A-Za-z0-9._-]{20,2000}$/.test(key)) throw new AuthConfigError('AEL_SUPABASE_PUBLISHABLE_KEY does not look like a Supabase key');
  const role = jwtRole(key);
  if (role === null) {
    if (!key.startsWith('sb_publishable_')) throw new AuthConfigError('AEL_SUPABASE_PUBLISHABLE_KEY must start with sb_publishable_');
    return;
  }
  if (role !== 'anon') {
    throw new AuthConfigError(`AEL_SUPABASE_PUBLISHABLE_KEY is a "${role || 'unknown'}" key; apps get the publishable key only`);
  }
  // A legacy anon key would sign people in, but Supabase retires those keys and the
  // delete-account function (@supabase/server) refuses them: ask for the new-format key.
  throw new AuthConfigError('AEL_SUPABASE_PUBLISHABLE_KEY is a legacy anon key; use the publishable key (sb_publishable_...) from Settings, API Keys');
}

/** The checked configuration; null when neither the URL nor the key is set. Throws when it is half set or wrong. */
export function checkAuthConfig(raw: RawAuthConfig): AuthConfig | null {
  const url = raw.url?.trim() ?? '';
  const key = raw.key?.trim() ?? '';
  const site = raw.site?.trim() ?? '';
  if (!url && !key) {
    if (site) throw new AuthConfigError('AEL_SITE_URL is set without AEL_SUPABASE_URL and AEL_SUPABASE_PUBLISHABLE_KEY');
    return null;
  }
  if (!url) throw new AuthConfigError('AEL_SUPABASE_PUBLISHABLE_KEY is set without AEL_SUPABASE_URL');
  if (!key) throw new AuthConfigError('AEL_SUPABASE_URL is set without AEL_SUPABASE_PUBLISHABLE_KEY');
  checkPublishableKey(key);
  return { url: origin(url, 'AEL_SUPABASE_URL'), publishableKey: key, site: site ? origin(site, 'AEL_SITE_URL') : null };
}

type Env = Record<string, string | undefined>;

/** The configuration baked into the build, or (unpackaged only) the one from the environment. */
export function resolveAuthConfig(baked: RawAuthConfig | undefined, env: Env, packaged: boolean): AuthConfig | null {
  if (!packaged && 'AEL_SUPABASE_URL' in env) {
    return checkAuthConfig({ url: env.AEL_SUPABASE_URL, key: env.AEL_SUPABASE_PUBLISHABLE_KEY, site: env.AEL_SITE_URL });
  }
  return checkAuthConfig(baked ?? {});
}
