import { describe, expect, it } from 'vitest';
import { findDeepLink, parseCallbackParams, parseDeepLink } from '../../../src/main/auth/callback';

const CODE = '6c4b1f0e-1f7a-4c9e-a1f2-3b4c5d6e7f80';

describe('parseDeepLink', () => {
  it('takes the code from ael://auth/callback', () => {
    expect(parseDeepLink(`ael://auth/callback?code=${CODE}`)).toEqual({ kind: 'code', code: CODE });
    expect(parseDeepLink(`ael://auth/callback/?code=${CODE}`)).toEqual({ kind: 'code', code: CODE });
    expect(parseDeepLink(`AEL://auth/callback?code=${CODE}`)).toEqual({ kind: 'code', code: CODE });
  });

  it("takes Supabase's error, from the query or the fragment", () => {
    expect(parseDeepLink('ael://auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid')).toEqual({
      kind: 'error',
      code: 'otp_expired',
      description: 'Email link is invalid',
    });
    expect(parseDeepLink('ael://auth/callback#error=access_denied&error_description=x')).toMatchObject({ kind: 'error', code: 'access_denied' });
  });

  it('refuses every other link', () => {
    for (const url of [
      `ael://evil/callback?code=${CODE}`,
      `ael://auth/other?code=${CODE}`,
      `ael://user:pw@auth/callback?code=${CODE}`,
      `https://auth/callback?code=${CODE}`,
      'ael://auth/callback',
      'ael://auth/callback?code=../../etc',
      'ael://auth/callback?code=short',
      `ael://auth/callback?code=${'a'.repeat(5000)}`,
      'ael://auth/callback?error=<script>',
      'not a url',
    ]) {
      expect(parseDeepLink(url), url).toBeNull();
    }
  });

  it('strips odd characters from an error description', () => {
    const parsed = parseCallbackParams(new URLSearchParams({ error: 'x', error_description: 'bad\u0000\u202e text' }));
    expect(parsed).toEqual({ kind: 'error', code: 'x', description: 'bad text' });
  });
});

describe('findDeepLink', () => {
  it('finds the link among the arguments', () => {
    expect(findDeepLink(['/opt/AEL/ael', '--no-sandbox', `ael://auth/callback?code=${CODE}`])).toBe(`ael://auth/callback?code=${CODE}`);
    expect(findDeepLink(['/opt/AEL/ael', '.'])).toBeNull();
  });
});
