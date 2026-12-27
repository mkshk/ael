// Registering AEL as the handler of ael:// links, for this user only (plan M4a; docs/decisions/0007).
//
// - macOS: the scheme is declared in the app's Info.plist (electron-builder `protocols`), and
//   Launch Services registers it when the app is first opened. Nothing to write.
// - Windows: Electron's setAsDefaultProtocolClient writes HKEY_CURRENT_USER\Software\Classes\ael,
//   which needs no admin rights. Reset removes it again.
// - Linux: a hidden .desktop entry in ~/.local/share/applications names the app as the handler,
//   the app makes it the default in ~/.config/mimeapps.list, and runs `xdg-mime` for desktops with
//   their own store. Reset removes both. (The
//   AppImage and deb of M9 will declare the scheme in their own .desktop file.)
//
// Registration happens when the person asks for a sign-in link, not at every start, and only in
// a packaged app: a development or test run would otherwise point ael:// at a dev build.
// AEL_REGISTER_PROTOCOL=1 registers an unpackaged app too, for testing by hand.
import fs from 'node:fs';
import path from 'node:path';
import { SCHEME } from './callback';

export interface Registrar {
  register(): void;
  unregister(): void;
}

export interface ElectronProtocolApi {
  setAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
  removeAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean;
}

export interface RegistrarDeps {
  platform: NodeJS.Platform;
  packaged: boolean;
  app: ElectronProtocolApi;
  execPath: string;
  /** The unpackaged app's folder (app.getAppPath()); unused when packaged. */
  appPath: string;
  env: Record<string, string | undefined>;
  home: string;
  /** Runs a command; resolves with its exit code, or rejects if it cannot start. */
  run: (command: string, args: string[]) => Promise<number>;
  log: (level: 'info' | 'warn', message: string) => void;
}

export const DESKTOP_FILE = 'ael-url-handler.desktop';
const MIME = `x-scheme-handler/${SCHEME}`;

/** A value quoted for a .desktop file's Exec key (freedesktop Desktop Entry spec, "The Exec key"). */
export function desktopQuote(value: string): string {
  return `"${value.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
}

/**
 * A value for a .desktop file's string keys, such as TryExec (Desktop Entry spec, "Possible value types":
 * the escapes are \s for a leading space, \n, \t, \r and \\).
 */
export function desktopString(value: string): string {
  return value.replace(/[\\\n\t\r]/g, (c) => ({ '\\': '\\\\', '\n': '\\n', '\t': '\\t', '\r': '\\r' })[c]!).replace(/^ /, '\\s');
}

/**
 * The hidden .desktop entry that opens ael:// links with `command`. TryExec names the program: once it is
 * gone (an AppImage deleted, the deb removed), desktops ignore the entry, so AEL leaves no link handler
 * that opens nothing.
 */
export function desktopEntry(command: string[]): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=AEL',
    'Comment=Opens AEL sign-in links',
    `TryExec=${desktopString(command[0] ?? '')}`,
    `Exec=${command.map(desktopQuote).join(' ')} %u`,
    'NoDisplay=true',
    'Terminal=false',
    `MimeType=${MIME};`,
    '',
  ].join('\n');
}

/** mimeapps.list without AEL's default for ael:// (other entries untouched); null if there was none. */
export function withoutOurDefault(text: string): string | null {
  let changed = false;
  const lines = text.split('\n').flatMap((line) => {
    const match = /^\s*x-scheme-handler\/ael\s*=\s*(.*)$/.exec(line);
    if (!match) return [line];
    const handlers = (match[1] ?? '').split(';').map((h) => h.trim()).filter(Boolean);
    const rest = handlers.filter((h) => h !== DESKTOP_FILE);
    if (rest.length === handlers.length) return [line];
    changed = true;
    return rest.length ? [`${MIME}=${rest.join(';')};`] : [];
  });
  return changed ? lines.join('\n') : null;
}

/** mimeapps.list with AEL as the default for ael:// links, in [Default Applications]. */
export function withOurDefault(text: string): string {
  const entry = `${MIME}=${DESKTOP_FILE};`;
  const lines = text.length ? text.replace(/\n$/, '').split('\n') : [];
  const start = lines.findIndex((line) => line.trim() === '[Default Applications]');
  if (start < 0) return [...lines, ...(lines.length ? [''] : []), '[Default Applications]', entry, ''].join('\n');
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end).filter((line) => !/^\s*x-scheme-handler\/ael\s*=/.test(line));
  return [...lines.slice(0, start + 1), entry, ...section, ...lines.slice(end), ''].join('\n');
}

export function protocolRegistrar(deps: RegistrarDeps): Registrar {
  const enabled = deps.packaged || deps.env.AEL_REGISTER_PROTOCOL === '1';
  const xdgData = deps.env.XDG_DATA_HOME && path.isAbsolute(deps.env.XDG_DATA_HOME) ? deps.env.XDG_DATA_HOME : path.join(deps.home, '.local', 'share');
  const xdgConfig = deps.env.XDG_CONFIG_HOME && path.isAbsolute(deps.env.XDG_CONFIG_HOME) ? deps.env.XDG_CONFIG_HOME : path.join(deps.home, '.config');
  const desktopPath = path.join(xdgData, 'applications', DESKTOP_FILE);
  // An AppImage runs from a temporary mount; $APPIMAGE is the file the person keeps.
  const command = (): string[] =>
    deps.packaged ? [deps.env.APPIMAGE && path.isAbsolute(deps.env.APPIMAGE) ? deps.env.APPIMAGE : deps.execPath] : [deps.execPath, path.resolve(deps.appPath)];
  const electronArgs = (): [string?, string[]?] => (deps.packaged ? [] : [deps.execPath, [path.resolve(deps.appPath)]]);

  return {
    register() {
      if (!enabled) {
        deps.log('info', 'not registering ael:// links: this is not a packaged app');
        return;
      }
      if (deps.platform === 'linux') {
        fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
        fs.writeFileSync(desktopPath, desktopEntry(command()), { mode: 0o644 });
        // The default goes into mimeapps.list in the config folder, where the freedesktop spec puts
        // it and GIO and KDE read it. xdg-mime then tells desktops with their own store; it may be
        // missing (minimal desktops, WSL), and with no desktop running it may write elsewhere.
        const list = path.join(xdgConfig, 'mimeapps.list');
        try {
          let text = '';
          try {
            text = fs.readFileSync(list, 'utf8');
          } catch {
            // no mimeapps.list yet
          }
          fs.mkdirSync(xdgConfig, { recursive: true });
          fs.writeFileSync(list, withOurDefault(text));
          deps.log('info', 'ael:// links open AEL');
        } catch (error) {
          deps.log('warn', `could not register AEL for ael:// links (${String(error)}); the loopback address still works`);
        }
        deps
          .run('xdg-mime', ['default', DESKTOP_FILE, MIME])
          .then((code) => {
            if (code !== 0) deps.log('info', `xdg-mime exited with ${code}; mimeapps.list has the default`);
          })
          .catch(() => deps.log('info', 'xdg-mime is not available; mimeapps.list has the default'));
        return;
      }
      const ok = deps.app.setAsDefaultProtocolClient(SCHEME, ...electronArgs());
      deps.log(ok ? 'info' : 'warn', ok ? 'ael:// links open AEL' : 'could not register AEL for ael:// links');
    },
    unregister() {
      if (deps.platform === 'linux') {
        fs.rmSync(desktopPath, { force: true });
        // Older xdg-utils write the default next to the .desktop files instead of in the config folder.
        for (const list of [path.join(xdgConfig, 'mimeapps.list'), path.join(path.dirname(desktopPath), 'mimeapps.list')]) {
          try {
            const next = withoutOurDefault(fs.readFileSync(list, 'utf8'));
            if (next !== null) fs.writeFileSync(list, next);
          } catch {
            // no mimeapps.list there: nothing to undo
          }
        }
        return;
      }
      // Removes the registration only if it names this app.
      if (enabled) deps.app.removeAsDefaultProtocolClient(SCHEME, ...electronArgs());
    },
  };
}
