import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.join(__dirname, '..', '..', 'scripts', 'check-package.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

describe('the packaging scripts parse their arguments kindly', () => {
  it('explains a pasted zsh comment instead of printing a stack trace', () => {
    const result = run('--target', 'mac-arm64', '#', 'expect', '"all package checks passed"');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("check-package: Unexpected argument '#'");
    expect(result.stderr).toContain('usage: node scripts/check-package.mjs --target <linux-x64|win-x64|mac-x64|mac-arm64> [--launch]');
    expect(result.stderr).toContain('setopt interactivecomments');
    expect(result.stderr).not.toContain('at main');
  });

  it('names an unknown option and prints the usage', () => {
    const result = run('--targt', 'linux-x64');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown option '--targt'");
    expect(result.stderr).not.toContain('interactivecomments');
  });

  it('prints the usage for --help', () => {
    const result = run('--help');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('usage: node scripts/check-package.mjs');
  });
});
