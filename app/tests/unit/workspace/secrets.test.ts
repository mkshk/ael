import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SecretStore, type Cipher } from '../../../src/main/setup/secrets';
import { EditorSecrets, MAX_SECRETS } from '../../../src/main/workspace/secrets';
import { tempDir } from '../setup/helpers';

const cipher: Cipher = {
  protected: () => true,
  available: () => true,
  encrypt: (value) => Buffer.from(`enc:${value}`),
  decrypt: (data) => data.toString().replace(/^enc:/, ''),
};

const store = () => new EditorSecrets(new SecretStore(path.join(tempDir('ael-ws-secrets-'), 'secrets.json'), cipher));

describe("the editor's key store", () => {
  it('keeps passwords per service and account', () => {
    const secrets = store();
    expect(secrets.handle({ op: 'get', service: 'git', account: 'me' })).toBeNull();
    expect(secrets.handle({ op: 'set', service: 'git', account: 'me', password: 'p1' })).toBeNull();
    secrets.handle({ op: 'set', service: 'git', account: 'you', password: 'p2' });
    secrets.handle({ op: 'set', service: 'other', account: 'me', password: 'p3' });
    expect(secrets.handle({ op: 'get', service: 'git', account: 'me' })).toBe('p1');
    expect(secrets.handle({ op: 'keys', service: 'git' })).toEqual(['me', 'you']);
    expect(secrets.handle({ op: 'find', service: 'git' })).toBe('p1');
    expect(secrets.handle({ op: 'find', service: 'none' })).toBeNull();
    expect(secrets.handle({ op: 'credentials', service: 'git' })).toEqual([
      { account: 'me', password: 'p1' },
      { account: 'you', password: 'p2' },
    ]);
    expect(secrets.handle({ op: 'delete', service: 'git', account: 'me' })).toBe(true);
    expect(secrets.handle({ op: 'delete', service: 'git', account: 'me' })).toBe(false);
    expect(secrets.handle({ op: 'keys', service: 'git' })).toEqual(['you']);
  });

  // Each set writes the store's file, 500 times over: CI's Intel macOS runners have taken 6.7 s.
  it('does not grow without bound', { timeout: 30_000 }, () => {
    const secrets = store();
    for (let i = 0; i < MAX_SECRETS; i++) secrets.handle({ op: 'set', service: 's', account: `a${i}`, password: 'x' });
    expect(() => secrets.handle({ op: 'set', service: 's', account: 'one-more', password: 'x' })).toThrow(/full/);
    // Replacing an entry that exists is still fine.
    expect(secrets.handle({ op: 'set', service: 's', account: 'a0', password: 'y' })).toBeNull();
  });
});
