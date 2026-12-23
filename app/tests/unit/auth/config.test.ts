import { describe, expect, it } from 'vitest';
import { AuthConfigError, checkAuthConfig, checkPublishableKey, resolveAuthConfig } from '../../../src/main/auth/config';

const jwt = (payload: object): string =>
  `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
const KEY = 'sb_publishable_abcdefghijklmnop0123';

describe('checkAuthConfig', () => {
  it('is off without a URL and a key', () => {
    expect(checkAuthConfig({})).toBeNull();
    expect(checkAuthConfig({ url: ' ', key: '' })).toBeNull();
  });

  it('accepts a project with a publishable key, and a website', () => {
    expect(checkAuthConfig({ url: 'https://abcd.supabase.co/', key: KEY, site: 'https://ael.example.com' })).toEqual({
      url: 'https://abcd.supabase.co',
      publishableKey: KEY,
      site: 'https://ael.example.com',
    });
    expect(checkAuthConfig({ url: 'https://abcd.supabase.co', key: KEY })?.site).toBeNull();
  });

  it('refuses a legacy anon key and asks for the publishable key', () => {
    expect(() => checkAuthConfig({ url: 'https://abcd.supabase.co', key: jwt({ role: 'anon', iss: 'supabase' }) })).toThrow('sb_publishable_');
  });

  it('refuses a secret or service-role key: it must never ship in the app', () => {
    expect(() => checkPublishableKey('sb_secret_abcdefghijklmnop0123')).toThrow('secret key');
    expect(() => checkPublishableKey(jwt({ role: 'service_role' }))).toThrow('"service_role" key');
    expect(() => checkAuthConfig({ url: 'https://abcd.supabase.co', key: jwt({ role: 'service_role' }) })).toThrow(AuthConfigError);
  });

  it('refuses something that is not a Supabase key', () => {
    expect(() => checkPublishableKey('short')).toThrow('does not look like');
    expect(() => checkPublishableKey('abcdefghijklmnopqrstuvwxyz')).toThrow('sb_publishable_');
  });

  it('refuses half a configuration', () => {
    expect(() => checkAuthConfig({ url: 'https://abcd.supabase.co' })).toThrow('without AEL_SUPABASE_PUBLISHABLE_KEY');
    expect(() => checkAuthConfig({ key: KEY })).toThrow('without AEL_SUPABASE_URL');
    expect(() => checkAuthConfig({ site: 'https://ael.example.com' })).toThrow('AEL_SITE_URL is set without');
  });

  it('needs https, except on loopback, and just an origin', () => {
    expect(() => checkAuthConfig({ url: 'http://abcd.supabase.co', key: KEY })).toThrow('must use https');
    expect(checkAuthConfig({ url: 'http://127.0.0.1:54321', key: KEY })?.url).toBe('http://127.0.0.1:54321');
    expect(() => checkAuthConfig({ url: 'https://abcd.supabase.co/auth/v1', key: KEY })).toThrow('just the address');
    expect(() => checkAuthConfig({ url: 'https://abcd.supabase.co', key: KEY, site: 'https://x.example/?a=1' })).toThrow('just the address');
    expect(() => checkAuthConfig({ url: 'not a url', key: KEY })).toThrow('not a URL');
  });
});

describe('resolveAuthConfig', () => {
  const baked = { url: 'https://abcd.supabase.co', key: KEY, site: '' };

  it('uses the build configuration in a packaged app, whatever the environment says', () => {
    expect(resolveAuthConfig(baked, { AEL_SUPABASE_URL: '' }, true)?.url).toBe('https://abcd.supabase.co');
    expect(resolveAuthConfig({}, { AEL_SUPABASE_URL: 'http://127.0.0.1:1', AEL_SUPABASE_PUBLISHABLE_KEY: KEY }, true)).toBeNull();
  });

  it('lets an unpackaged app take it from the environment, or switch it off', () => {
    expect(resolveAuthConfig(baked, { AEL_SUPABASE_URL: 'http://127.0.0.1:5', AEL_SUPABASE_PUBLISHABLE_KEY: KEY }, false)?.url).toBe('http://127.0.0.1:5');
    expect(resolveAuthConfig(baked, { AEL_SUPABASE_URL: '' }, false)).toBeNull();
    expect(resolveAuthConfig(baked, {}, false)?.url).toBe('https://abcd.supabase.co');
    expect(resolveAuthConfig(undefined, {}, false)).toBeNull();
  });
});
