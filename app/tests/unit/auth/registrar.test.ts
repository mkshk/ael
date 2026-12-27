import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DESKTOP_FILE, desktopEntry, desktopQuote, desktopString, protocolRegistrar, withOurDefault, withoutOurDefault, type RegistrarDeps } from '../../../src/main/auth/registrar';
import { tempDir } from '../setup/helpers';

function deps(over: Partial<RegistrarDeps> = {}) {
  const app = { setAsDefaultProtocolClient: vi.fn(() => true), removeAsDefaultProtocolClient: vi.fn(() => true) };
  const run = vi.fn(async () => 0);
  const home = tempDir('ael-reg-');
  return {
    app,
    run,
    home,
    deps: { platform: 'linux', packaged: true, app, execPath: '/opt/AEL/ael', appPath: '/src/app', env: {}, home, run, log: () => {}, ...over } as RegistrarDeps,
  };
}

describe('desktop entries', () => {
  it('quotes the Exec arguments', () => {
    expect(desktopQuote('/opt/My "AEL"/$x`y\\z')).toBe('"/opt/My \\"AEL\\"/\\$x\\`y\\\\z"');
    expect(desktopEntry(['/opt/AEL/ael'])).toContain('Exec="/opt/AEL/ael" %u');
    expect(desktopEntry(['/opt/AEL/ael'])).toContain('MimeType=x-scheme-handler/ael;');
    expect(desktopEntry(['/opt/AEL/ael'])).toContain('NoDisplay=true');
  });

  it('names the program in TryExec, so the handler is ignored once AEL is gone', () => {
    expect(desktopEntry(['/home/me/AEL.AppImage'])).toContain('\nTryExec=/home/me/AEL.AppImage\n');
    expect(desktopString(' lead\\back\nline\ttab')).toBe('\\slead\\\\back\\nline\\ttab');
  });

  it("removes only AEL's default from mimeapps.list", () => {
    const text = '[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/ael=ael-url-handler.desktop\n';
    expect(withoutOurDefault(text)).toBe('[Default Applications]\ntext/html=firefox.desktop\n');
    expect(withoutOurDefault('x-scheme-handler/ael=other.desktop;ael-url-handler.desktop;\n')).toBe('x-scheme-handler/ael=other.desktop;\n');
    expect(withoutOurDefault('x-scheme-handler/ael=other.desktop\n')).toBeNull();
    expect(withoutOurDefault('text/html=firefox.desktop\n')).toBeNull();
  });
  it('sets AEL as the default in mimeapps.list, keeping everything else', () => {
    expect(withOurDefault('')).toBe('[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop;\n');
    expect(withOurDefault('[Added Associations]\ntext/plain=gedit.desktop;\n')).toBe(
      '[Added Associations]\ntext/plain=gedit.desktop;\n\n[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop;\n',
    );
    expect(withOurDefault('[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/ael=old.desktop\n[Added Associations]\na=b;\n')).toBe(
      '[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop;\ntext/html=firefox.desktop\n[Added Associations]\na=b;\n',
    );
    const once = withOurDefault('[Default Applications]\ntext/html=firefox.desktop\n');
    expect(withOurDefault(once)).toBe(once);
    expect(withoutOurDefault(once)).toBe('[Default Applications]\ntext/html=firefox.desktop\n');
  });
});

describe('protocolRegistrar on Linux', () => {
  it('writes a hidden handler entry and makes it the default, and Reset undoes both', async () => {
    const t = deps();
    const r = protocolRegistrar(t.deps);
    r.register();
    const file = path.join(t.home, '.local', 'share', 'applications', DESKTOP_FILE);
    expect(fs.readFileSync(file, 'utf8')).toContain('Exec="/opt/AEL/ael" %u');
    expect(t.run).toHaveBeenCalledWith('xdg-mime', ['default', DESKTOP_FILE, 'x-scheme-handler/ael']);
    const list = path.join(t.home, '.config', 'mimeapps.list');
    fs.mkdirSync(path.dirname(list), { recursive: true });
    fs.writeFileSync(list, '[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop\ntext/html=firefox.desktop\n');
    const oldList = path.join(path.dirname(file), 'mimeapps.list');
    fs.writeFileSync(oldList, '[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop;\n');
    r.unregister();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(list, 'utf8')).toBe('[Default Applications]\ntext/html=firefox.desktop\n');
    expect(fs.readFileSync(oldList, 'utf8')).toBe('[Default Applications]\n');
  });

  it('uses the AppImage file, and XDG folders when set', () => {
    const t = deps();
    const data = tempDir('ael-xdg-');
    protocolRegistrar({ ...t.deps, env: { APPIMAGE: '/home/u/AEL.AppImage', XDG_DATA_HOME: data } }).register();
    expect(fs.readFileSync(path.join(data, 'applications', DESKTOP_FILE), 'utf8')).toContain('Exec="/home/u/AEL.AppImage" %u');
  });

  it('does nothing in an unpackaged app unless asked', () => {
    const t = deps({ packaged: false });
    protocolRegistrar(t.deps).register();
    expect(fs.existsSync(path.join(t.home, '.local'))).toBe(false);
    expect(t.run).not.toHaveBeenCalled();
    protocolRegistrar({ ...t.deps, env: { AEL_REGISTER_PROTOCOL: '1' } }).register();
    expect(fs.readFileSync(path.join(t.home, '.local', 'share', 'applications', DESKTOP_FILE), 'utf8')).toContain(
      `Exec="/opt/AEL/ael" ${desktopQuote(path.resolve('/src/app'))} %u`,
    );
  });

  it('writes the default itself, whether or not xdg-mime is there', async () => {
    for (const run of [vi.fn(async () => Promise.reject(new Error('ENOENT'))), vi.fn(async () => 2), vi.fn(async () => 0)]) {
      const log = vi.fn();
      const t = deps({ run, log });
      const list = path.join(t.home, '.config', 'mimeapps.list');
      fs.mkdirSync(path.dirname(list), { recursive: true });
      fs.writeFileSync(list, '[Default Applications]\ntext/html=firefox.desktop\n');
      const r = protocolRegistrar(t.deps);
      r.register();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fs.readFileSync(list, 'utf8')).toBe('[Default Applications]\nx-scheme-handler/ael=ael-url-handler.desktop;\ntext/html=firefox.desktop\n');
      expect(log).toHaveBeenCalledWith('info', 'ael:// links open AEL');
      expect(run).toHaveBeenCalledWith('xdg-mime', ['default', DESKTOP_FILE, 'x-scheme-handler/ael']);
      r.unregister();
      expect(fs.readFileSync(list, 'utf8')).toBe('[Default Applications]\ntext/html=firefox.desktop\n');
    }
  });
});

describe('protocolRegistrar on Windows and macOS', () => {
  it("uses Electron's per-user registration", () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const t = deps({ platform });
      const r = protocolRegistrar(t.deps);
      r.register();
      expect(t.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('ael');
      r.unregister();
      expect(t.app.removeAsDefaultProtocolClient).toHaveBeenCalledWith('ael');
    }
  });

  it('registers an unpackaged app with its folder only when asked', () => {
    const t = deps({ platform: 'win32', packaged: false });
    protocolRegistrar(t.deps).register();
    expect(t.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
    protocolRegistrar({ ...t.deps, env: { AEL_REGISTER_PROTOCOL: '1' } }).register();
    expect(t.app.setAsDefaultProtocolClient).toHaveBeenCalledWith('ael', '/opt/AEL/ael', [path.resolve('/src/app')]);
  });
});
