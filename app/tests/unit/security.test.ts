import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RotatingLog } from '../../src/main/log';
import { contentSecurityPolicy, hardenSession, hardenWebContents, isAllowedRendererRequest } from '../../src/main/security';

const dirs: string[] = [];
function tempLog(): RotatingLog {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-sec-'));
  dirs.push(dir);
  return new RotatingLog(path.join(dir, 'app.log'));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const origins = new Set(['app://ael']);

describe('contentSecurityPolicy', () => {
  it('is strict in production', () => {
    const csp = contentSecurityPolicy('production');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe');
    expect(csp).not.toContain('http');
  });

  it('relaxes only what the dev server needs in development', () => {
    const csp = contentSecurityPolicy('development', 'http://localhost:5173');
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self' ws://localhost:5173");
    expect(csp).not.toContain('unsafe-eval');
  });
});

describe('isAllowedRendererRequest', () => {
  it('allows the app origin and local schemes', () => {
    expect(isAllowedRendererRequest('app://ael/assets/x.js', origins)).toBe(true);
    expect(isAllowedRendererRequest('data:image/png;base64,AA==', origins)).toBe(true);
    expect(isAllowedRendererRequest('devtools://devtools/bundled/x.html', origins)).toBe(true);
  });

  it('blocks everything else, the engine included', () => {
    for (const url of [
      'https://example.com/',
      'http://127.0.0.1:52817/v1/health',
      'file:///etc/passwd',
      'app://other/x.js',
      'ws://localhost:5173/',
      'not a url',
    ]) {
      expect(isAllowedRendererRequest(url, origins), url).toBe(false);
    }
  });

  it("allows the dev server's websocket only when the dev server is an app origin", () => {
    const dev = new Set(['app://ael', 'http://localhost:5173']);
    expect(isAllowedRendererRequest('http://localhost:5173/src/main.tsx', dev)).toBe(true);
    expect(isAllowedRendererRequest('ws://localhost:5173/', dev)).toBe(true);
    expect(isAllowedRendererRequest('ws://localhost:9999/', dev)).toBe(false);
  });
});

/** A stand-in for Electron's Session that records the handlers it is given. */
class FakeSession extends EventEmitter {
  permissionRequest?: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void;
  permissionCheck?: () => boolean;
  devicePermission?: () => boolean;
  spellcheck = true;
  beforeRequest?: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void;
  setPermissionRequestHandler(handler: FakeSession['permissionRequest']) {
    this.permissionRequest = handler;
  }
  setPermissionCheckHandler(handler: FakeSession['permissionCheck']) {
    this.permissionCheck = handler;
  }
  setDevicePermissionHandler(handler: FakeSession['devicePermission']) {
    this.devicePermission = handler;
  }
  setSpellCheckerEnabled(enabled: boolean) {
    this.spellcheck = enabled;
  }
  webRequest = {
    onBeforeRequest: (handler: FakeSession['beforeRequest']) => {
      this.beforeRequest = handler;
    },
  };
}

describe('hardenSession', () => {
  const harden = () => {
    const session = new FakeSession();
    hardenSession(session as never, origins, tempLog());
    return session;
  };

  it('denies every permission request and check', () => {
    const session = harden();
    for (const permission of ['media', 'notifications', 'geolocation', 'clipboard-read', 'openExternal']) {
      let granted: boolean | undefined;
      session.permissionRequest?.(null, permission, (value) => (granted = value));
      expect(granted, permission).toBe(false);
    }
    expect(session.permissionCheck?.()).toBe(false);
    expect(session.devicePermission?.()).toBe(false);
  });

  it('turns the spellchecker off', () => {
    expect(harden().spellcheck).toBe(false);
  });

  it('cancels downloads', () => {
    const session = harden();
    let prevented = false;
    session.emit('will-download', { preventDefault: () => (prevented = true) }, { getURL: () => 'https://example.com/x.zip' });
    expect(prevented).toBe(true);
  });

  it('cancels renderer requests that leave the app', () => {
    const session = harden();
    const decide = (url: string) => {
      let cancel: boolean | undefined;
      session.beforeRequest?.({ url }, (response) => (cancel = response.cancel));
      return cancel;
    };
    expect(decide('app://ael/index.html')).toBe(false);
    expect(decide('https://example.com/')).toBe(true);
  });

  it('admits more only where the caller says (the Workspace editor’s own server)', () => {
    const session = new FakeSession();
    hardenSession(session as never, origins, tempLog(), (url) => url.startsWith('http://localhost:4100/'));
    const decide = (url: string) => {
      let cancel: boolean | undefined;
      session.beforeRequest?.({ url }, (response) => (cancel = response.cancel));
      return cancel;
    };
    expect(decide('http://localhost:4100/bundle.js')).toBe(false);
    expect(decide('http://localhost:4101/')).toBe(true);
    expect(decide('https://example.com/')).toBe(true);
    let granted: boolean | undefined;
    session.permissionRequest?.(null, 'media', (value) => (granted = value));
    expect(granted).toBe(false);
  });
});

class FakeContents extends EventEmitter {
  openHandler?: (details: { url: string }) => { action: string };
  setWindowOpenHandler(handler: FakeContents['openHandler']) {
    this.openHandler = handler;
  }
}

function navigate(contents: FakeContents, event: string, url: string): boolean {
  let prevented = false;
  contents.emit(event, { url, preventDefault: () => (prevented = true) });
  return prevented;
}

describe('hardenWebContents', () => {
  const harden = () => {
    const contents = new FakeContents();
    hardenWebContents(contents as never, origins, tempLog());
    return contents;
  };

  it('refuses every new window', () => {
    const contents = harden();
    expect(contents.openHandler?.({ url: 'https://example.com/' })).toEqual({ action: 'deny' });
    expect(contents.openHandler?.({ url: 'app://ael/index.html' })).toEqual({ action: 'deny' });
  });

  it('blocks navigation, frame navigation and redirects away from the app', () => {
    const contents = harden();
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      expect(navigate(contents, event, 'https://example.com/'), event).toBe(true);
      expect(navigate(contents, event, 'file:///etc/passwd'), event).toBe(true);
      expect(navigate(contents, event, 'app://ael/index.html'), event).toBe(false);
    }
  });

  it('lets the Workspace editor’s page navigate within its own server only', () => {
    const contents = new FakeContents();
    hardenWebContents(contents as never, origins, tempLog(), (url) => url.startsWith('http://localhost:4100/'));
    expect(navigate(contents, 'will-navigate', 'http://localhost:4100/#/w')).toBe(false);
    expect(navigate(contents, 'will-navigate', 'http://localhost:4101/')).toBe(true);
    expect(navigate(contents, 'will-redirect', 'https://example.com/')).toBe(true);
  });

  it('refuses <webview>', () => {
    const contents = harden();
    let prevented = false;
    contents.emit('will-attach-webview', { preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
  });
});
