import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const e2e = path.join(__dirname, '..', 'e2e');
const specs = fs.readdirSync(e2e).filter((name) => name.endsWith('.spec.ts'));

// The E2E helpers' `test` closes each test's apps and checks their CSP after the test (an automatic fixture). A
// spec that takes `test` from '@playwright/test' skips both, and its apps stay open until the worker stops.
describe('the end-to-end specs', () => {
  it('are there to check', () => {
    expect(specs.length).toBeGreaterThan(10);
  });

  it.each(specs)("%s takes test from './helpers', not from '@playwright/test'", (name) => {
    const source = fs.readFileSync(path.join(e2e, name), 'utf8');
    const playwright = source.match(/import \{([^}]*)\} from '@playwright\/test'/);
    const names = (playwright?.[1] ?? '').split(',').map((part) => part.trim());
    expect(names).not.toContain('test');
    expect(source).not.toMatch(/import test\b|import \* as \w+ from '@playwright\/test'/);
    const helpers = source.match(/import \{([^}]*)\} from '\.\/helpers'/);
    expect((helpers?.[1] ?? '').split(',').map((part) => part.trim())).toContain('test');
  });
});
