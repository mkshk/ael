import { describe, expect, it } from 'vitest';
import { withPrefix } from '../src/node/path-prefix.js';

describe('withPrefix', () => {
  it('puts the app’s runtimes in front of the login shell’s PATH, each folder once', () => {
    expect(withPrefix('/opt/homebrew/bin:/usr/bin:/rt/node', '/rt/node:/rt/uv', ':')).toBe('/rt/node:/rt/uv:/opt/homebrew/bin:/usr/bin');
    expect(withPrefix('/usr/bin::/bin', undefined, ':')).toBe('/usr/bin:/bin');
    expect(withPrefix('C:\\Windows;C:\\rt', 'C:\\rt', ';')).toBe('C:\\rt;C:\\Windows');
  });
});
