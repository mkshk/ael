import { describe, expect, it } from 'vitest';
import { findSecretKeys } from '../../scripts/secret-scan.mjs';

const jwt = (payload: object): string =>
  `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;

describe('the package secret scan', () => {
  it('finds a secret key without echoing it', () => {
    const found = findSecretKeys(`var k="sb_secret_${'x'.repeat(30)}";`);
    expect(found).toEqual(['sb_secret_xx…']);
  });

  it('finds a service_role JWT but not an anon one', () => {
    expect(findSecretKeys(`a=${jwt({ role: 'service_role', iss: 'supabase' })}`)).toEqual(['a service_role JWT']);
    expect(findSecretKeys(`a=${jwt({ role: 'anon', iss: 'supabase' })}`)).toEqual([]);
  });

  it('ignores the app code that refuses secret keys, and publishable keys', () => {
    expect(findSecretKeys(`if (key.startsWith('sb_secret_')) throw e; k="sb_publishable_${'y'.repeat(30)}"`)).toEqual([]);
  });
});
