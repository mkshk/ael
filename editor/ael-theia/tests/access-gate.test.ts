import { describe, expect, it } from 'vitest';
import { checkRequest, checkUpgrade, cookieValue, parseHost, sameSecret, type RequestFacts } from '../src/node/access-gate.js';

const config = { token: 't'.repeat(43), port: 41000 };
const good: RequestFacts = {
  method: 'GET',
  path: '/',
  host: 'localhost:41000',
  cookie: `theme=dark; ael-workspace=${config.token}`,
  origin: undefined,
  secFetchSite: 'none',
};

describe('the access gate', () => {
  it('reads cookies, hosts and secrets carefully', () => {
    expect(cookieValue('a=1; ael-workspace=xyz ; b=2', 'ael-workspace')).toBe('xyz');
    expect(cookieValue('xael-workspace=1', 'ael-workspace')).toBeUndefined();
    expect(cookieValue(undefined, 'ael-workspace')).toBeUndefined();
    expect(parseHost('LocalHost:41000')).toEqual({ name: 'localhost', port: 41000 });
    expect(parseHost('localhost')).toBeNull();
    expect(parseHost('[::1]:41000')).toBeNull();
    expect(parseHost(`${'a'.repeat(300)}:1`)).toBeNull();
    expect(sameSecret('abc', 'abc')).toBe(true);
    expect(sameSecret('abd', 'abc')).toBe(false);
    expect(sameSecret('ab', 'abc')).toBe(false);
    expect(sameSecret(undefined, 'abc')).toBe(false);
  });

  it('serves the editor page and its own requests', () => {
    expect(checkRequest(config, good)).toEqual({ allow: true, kind: 'editor' });
    expect(checkRequest(config, { ...good, method: 'POST', path: '/x', origin: 'http://localhost:41000', secFetchSite: 'same-origin' })).toEqual({
      allow: true,
      kind: 'editor',
    });
    // Requests without fetch metadata (older clients) still need the cookie.
    expect(checkRequest(config, { ...good, secFetchSite: undefined })).toMatchObject({ allow: true });
  });

  it('stays locked until the app has configured it', () => {
    expect(checkRequest(null, good)).toMatchObject({ allow: false, status: 503 });
    expect(checkUpgrade(null, good)).toBe(false);
  });

  it('refuses other hosts, including a rebound DNS name and the bare IP', () => {
    for (const host of ['attacker.example:41000', '127.0.0.1:41000', 'localhost:41001', 'localhost', undefined, 'evil.localhost:41000']) {
      expect(checkRequest(config, { ...good, host }), String(host)).toMatchObject({ allow: false, status: 421 });
    }
  });

  it('wants the access token', () => {
    expect(checkRequest(config, { ...good, cookie: undefined })).toMatchObject({ allow: false, status: 401 });
    expect(checkRequest(config, { ...good, cookie: 'ael-workspace=wrong' })).toMatchObject({ allow: false, status: 401 });
  });

  it('refuses requests from other origins, webviews included, even with the cookie', () => {
    expect(checkRequest(config, { ...good, secFetchSite: 'same-site' })).toMatchObject({ allow: false, status: 403 });
    expect(checkRequest(config, { ...good, secFetchSite: 'cross-site' })).toMatchObject({ allow: false, status: 403 });
    expect(checkRequest(config, { ...good, origin: 'http://abc.webview.localhost:41000', secFetchSite: undefined })).toMatchObject({ allow: false, status: 403 });
    expect(checkRequest(config, { ...good, origin: 'null', secFetchSite: undefined })).toMatchObject({ allow: false, status: 403 });
  });

  it('gives webview hosts the webview loader files only', () => {
    const webview = { ...good, host: '0a1b2c-3d.webview.localhost:41000', cookie: undefined };
    expect(checkRequest(config, { ...webview, path: '/webview/index.html' })).toEqual({ allow: true, kind: 'webview-static' });
    expect(checkRequest(config, { ...webview, method: 'HEAD', path: '/webview/main.js' })).toMatchObject({ allow: true });
    expect(checkRequest(config, { ...webview, method: 'POST', path: '/webview/index.html' })).toMatchObject({ allow: false, status: 404 });
    expect(checkRequest(config, { ...webview, path: '/services/ael' })).toMatchObject({ allow: false, status: 404 });
    expect(checkRequest(config, { ...webview, path: '/webview/../services' })).toMatchObject({ allow: false, status: 404 });
    expect(checkRequest(config, { ...webview, host: 'a.b.webview.localhost:41000', path: '/webview/index.html' })).toMatchObject({ allow: false, status: 421 });
  });

  it('accepts WebSockets from the editor page only', () => {
    const socket = { host: 'localhost:41000', cookie: good.cookie, origin: 'http://localhost:41000' };
    expect(checkUpgrade(config, socket)).toBe(true);
    expect(checkUpgrade(config, { ...socket, origin: undefined })).toBe(false);
    expect(checkUpgrade(config, { ...socket, origin: 'http://abc.webview.localhost:41000' })).toBe(false);
    expect(checkUpgrade(config, { ...socket, origin: 'https://attacker.example' })).toBe(false);
    expect(checkUpgrade(config, { ...socket, host: 'attacker.example:41000' })).toBe(false);
    expect(checkUpgrade(config, { ...socket, cookie: 'ael-workspace=nope' })).toBe(false);
  });
});
