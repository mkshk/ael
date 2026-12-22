import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentTypeFor, createAppProtocolHandler, originOf, resolveAssetPath } from '../../src/main/protocol';

const root = path.resolve('/srv/renderer');

describe('resolveAssetPath', () => {
  it.each([
    ['app://ael/', 'index.html'],
    ['app://ael/index.html', 'index.html'],
    ['app://ael/assets/index-abc.js', path.join('assets', 'index-abc.js')],
    ['app://ael/assets/a%20b.css', path.join('assets', 'a b.css')],
    ['app://ael/index.html?x=1#y', 'index.html'],
  ])('maps %s into the renderer folder', (url, relative) => {
    expect(resolveAssetPath(root, url)).toBe(path.join(root, relative));
  });

  it.each(['app://ael/../secret.txt', 'app://ael/%2e%2e/secret.txt', 'app://ael/assets/../../secret.txt'])(
    'keeps %s inside the folder (the URL parser resolves dot segments at the root)',
    (url) => {
      expect(resolveAssetPath(root, url)).toBe(path.join(root, 'secret.txt'));
    },
  );

  it.each([
    'app://ael/assets/..%2f..%2fsecret.txt',
    'app://ael/..%2fsecret.txt',
    'app://ael/..%5csecret.txt',
    'app://ael/a%00b',
    'app://ael/%E0%A4%A',
    'app://other/index.html',
    'file:///srv/renderer/index.html',
    'https://ael/index.html',
    'not a url',
  ])('refuses %s', (url) => {
    expect(resolveAssetPath(root, url)).toBeNull();
  });
});

describe('originOf', () => {
  it('works for custom schemes, whose WHATWG origin is "null"', () => {
    expect(originOf('app://ael/index.html')).toBe('app://ael');
    expect(originOf('http://localhost:5173/x')).toBe('http://localhost:5173');
    expect(originOf('nope')).toBeNull();
  });
});

describe('contentTypeFor', () => {
  it('knows the renderer file types', () => {
    expect(contentTypeFor('a.HTML')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('a.js')).toBe('text/javascript; charset=utf-8');
    expect(contentTypeFor('a.woff2')).toBe('font/woff2');
    expect(contentTypeFor('a.unknown')).toBe('application/octet-stream');
  });
});

describe('createAppProtocolHandler', () => {
  const files: Record<string, string> = {
    [path.join(root, 'index.html')]: '<!doctype html>',
    [path.join(root, 'assets', 'app.js')]: 'console.log(1)',
  };
  const readFile = async (file: string): Promise<Uint8Array> => {
    const text = files[file];
    if (text === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return new TextEncoder().encode(text);
  };
  const handler = createAppProtocolHandler(root, "default-src 'none'", readFile);

  it('serves files with the CSP and hardening headers', async () => {
    const response = await handler(new Request('app://ael/index.html'));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<!doctype html>');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });

  it('answers 404 for missing files and for paths outside the folder, with the CSP', async () => {
    for (const url of ['app://ael/missing.js', 'app://ael/..%2f..%2fetc%2fpasswd']) {
      const response = await handler(new Request(url));
      expect(response.status).toBe(404);
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
    }
  });

  it('refuses methods other than GET and HEAD', async () => {
    const response = await handler(new Request('app://ael/index.html', { method: 'POST', body: 'x' }));
    expect(response.status).toBe(405);
  });
});
