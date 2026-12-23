import { describe, expect, it } from 'vitest';
import config from '../next.config';
import { contentSecurityPolicy } from '../security-headers';

describe('the site headers', () => {
  it('loads nothing from other origins and cannot be framed', () => {
    const csp = contentSecurityPolicy(false);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/https?:/);
    expect(contentSecurityPolicy(true)).toContain("'unsafe-eval'");
  });

  it('sends no referrer anywhere, and keeps the sign-in page out of caches and search', async () => {
    const rules = await config.headers!();
    const all = rules.find((rule) => rule.source === '/:path*');
    expect(all?.headers).toContainEqual({ key: 'Referrer-Policy', value: 'no-referrer' });
    const callback = rules.find((rule) => rule.source === '/auth/callback');
    expect(callback?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Cache-Control', value: 'no-store' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
      ]),
    );
    expect(config.poweredByHeader).toBe(false);
  });
});
