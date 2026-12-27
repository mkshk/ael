// The one door for links to the OS (src/main/external.ts; docs/security/electron-checklist.md, item 15).
import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ExternalLinkRefused, externalLinkAllowed, guardedOpenExternal, MACOS_SETTINGS_PANES } from '../../src/main/external';

describe('externalLinkAllowed', () => {
  it('lets web links and the two System Settings panes through', () => {
    for (const url of ['https://ael.run/', 'http://127.0.0.1:5173/preview', 'https://github.com/mkshk/ael/releases/tag/v0.1.0', ...Object.values(MACOS_SETTINGS_PANES)]) {
      expect(externalLinkAllowed(url), url).toBe(true);
    }
  });

  it('refuses every other scheme, credentials in a link, and odd characters', () => {
    for (const url of [
      'file:///C:/Windows/System32/calc.exe',
      'file:///etc/passwd',
      'smb://attacker.example/share',
      'ms-msdt:/id PCWDiagnostic',
      'search-ms:query=x',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'ael://auth/callback',
      'vscode://file/etc/passwd',
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
      'https://user:pass@ael.run/',
      'https://user@bank.example/',
      'https://ael.run/ a',
      'https://ael.run/\nfile:///x',
      'http://',
      '',
      `https://ael.run/${'a'.repeat(9000)}`,
    ]) {
      expect(externalLinkAllowed(url), url).toBe(false);
    }
    expect(externalLinkAllowed(undefined)).toBe(false);
    expect(externalLinkAllowed({ toString: () => 'https://ael.run/' })).toBe(false);
  });

  it('never lets a scheme other than http or https through (property)', () => {
    const scheme = fc.stringMatching(/^[a-z][a-z0-9+.-]{0,12}$/).filter((s) => s !== 'http' && s !== 'https');
    fc.assert(
      fc.property(scheme, fc.string({ maxLength: 60 }), (s, rest) => {
        const url = `${s}:${rest}`;
        return !externalLinkAllowed(url) || Object.values(MACOS_SETTINGS_PANES).includes(url as never);
      }),
      { numRuns: 2000 },
    );
  });

  it('lets through only what URL() reads as http or https with a host and no credentials (property)', () => {
    fc.assert(
      fc.property(fc.oneof(fc.webUrl({ withQueryParameters: true, withFragments: true }), fc.string({ maxLength: 80 })), (url) => {
        if (!externalLinkAllowed(url)) return true;
        if (Object.values(MACOS_SETTINGS_PANES).includes(url as never)) return true;
        const parsed = new URL(url);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== '' && !parsed.username && !parsed.password;
      }),
      { numRuns: 2000 },
    );
  });
});

describe('guardedOpenExternal', () => {
  it('opens an allowed link and refuses the rest without calling the OS', async () => {
    const opened: string[] = [];
    const warnings: string[] = [];
    const open = guardedOpenExternal(async (url) => void opened.push(url), { warn: (_area, message) => void warnings.push(message) });
    await open('https://ael.run/docs');
    await expect(open('file:///etc/passwd')).rejects.toBeInstanceOf(ExternalLinkRefused);
    await expect(open('smb://host/share')).rejects.toBeInstanceOf(ExternalLinkRefused);
    expect(opened).toEqual(['https://ael.run/docs']);
    // the log names the scheme, never the link (it may carry a token)
    expect(warnings).toEqual([expect.stringContaining('(file:)'), expect.stringContaining('(smb:)')]);
    expect(warnings.join()).not.toContain('passwd');
  });

  it('is the only way the main process opens a link', () => {
    const root = path.resolve(import.meta.dirname, '../../src/main');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts') && full !== path.join(root, 'index.ts') && full !== path.join(root, 'external.ts')) {
          if (/shell\.openExternal\s*\(/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
    const index = fs.readFileSync(path.join(root, 'index.ts'), 'utf8');
    expect(index.match(/shell\.openExternal\s*\(/g)).toEqual(['shell.openExternal(']);
    expect(index).toContain('guardedOpenExternal((url) => shell.openExternal(url), log)');
  });
});
