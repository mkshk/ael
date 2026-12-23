import { describe, expect, it } from 'vitest';
import { errorMessage, handoff } from '../lib/callback';

const CODE = '5f0c2e8b-1c34-4d2a-9b7e-0123456789ab';

describe('the sign-in hand-off', () => {
  it('passes the code to the ael:// link and to the loopback port the app gave', () => {
    const links = handoff(`?lb=49152&code=${CODE}`, '');
    expect(links).toEqual({
      deepLink: `ael://auth/callback?code=${CODE}`,
      loopback: `http://127.0.0.1:49152/auth/callback?code=${CODE}`,
      error: null,
    });
  });

  it('offers no loopback without a valid port', () => {
    for (const lb of ['', '80', '0', '65536', '12ab', '1e4', '-5000', '49152.5']) {
      expect(handoff(`?lb=${lb}&code=${CODE}`, '')?.loopback).toBeNull();
    }
    expect(handoff(`?code=${CODE}`, '')?.loopback).toBeNull();
  });

  it('passes on nothing else from the address', () => {
    const links = handoff(`?code=${CODE}&next=https://evil.example&lb=50000&redirect_to=x`, '#access_token=abc');
    expect(links?.deepLink).toBe(`ael://auth/callback?code=${CODE}`);
    expect(links?.loopback).toBe(`http://127.0.0.1:50000/auth/callback?code=${CODE}`);
  });

  it('refuses a damaged or strange code', () => {
    for (const code of ['', 'short', 'has space in it', 'a'.repeat(513), 'abc<script>def', 'ael://x/y/z']) {
      expect(handoff(`?code=${encodeURIComponent(code)}`, '')).toBeNull();
    }
  });

  it('passes on an error from Supabase, in the query or the fragment', () => {
    const fromQuery = handoff('?lb=50000&error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired', '');
    expect(fromQuery?.error).toEqual({ code: 'otp_expired', description: 'Email link is invalid or has expired' });
    expect(fromQuery?.deepLink).toBe(
      'ael://auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
    );
    const fromFragment = handoff('?lb=50000', '#error=access_denied&error_code=otp_expired');
    expect(fromFragment?.error?.code).toBe('otp_expired');
    expect(fromFragment?.loopback).toBe('http://127.0.0.1:50000/auth/callback?error=access_denied&error_code=otp_expired');
  });

  it('cleans the error description and refuses odd error codes', () => {
    const links = handoff(`?error=server_error&error_description=${encodeURIComponent('bad\u0000\u202e thing <b>' + 'x'.repeat(400))}`, '');
    expect(links?.error?.description.length).toBeLessThanOrEqual(300);
    expect(links?.error?.description).not.toMatch(/[\u0000\u202e]/);
    expect(handoff('?error=Bad-Code', '')).toBeNull();
    expect(handoff('?error_code=x'.padEnd(80, 'y'), '')).toBeNull();
  });

  it('has nothing to hand over for a bare visit', () => {
    expect(handoff('', '')).toBeNull();
    expect(handoff('?lb=50000', '')).toBeNull();
  });

  it('explains errors in plain words', () => {
    expect(errorMessage('otp_expired')).toContain('expired');
    expect(errorMessage('anything_else')).toContain('ask for a new email');
  });
});
