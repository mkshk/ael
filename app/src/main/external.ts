// The one way AEL hands a link to the operating system (Electron's security checklist, item 15: "Do not use
// shell.openExternal with untrusted content"; docs/security/electron-checklist.md).
//
// shell.openExternal opens whatever the OS associates with a URL's scheme: a file: URL can start a
// program, and smb:, ms-msdt: or a custom scheme can reach other handlers. Every call in the main process
// goes through `guardedOpenExternal`, which lets through only:
// - web links: http: or https:, with a host, no user name or password, at most 8 KB;
// - the two macOS System Settings panes computer use asks the person to open (MACOS_SETTINGS_PANES).
// Anything else is refused and logged, whoever asked for it.

/** The System Settings panes computer use opens (src/main/computer/manager.ts). */
export const MACOS_SETTINGS_PANES = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
} as const;

const PANE_LINKS: ReadonlySet<string> = new Set(Object.values(MACOS_SETTINGS_PANES));
const MAX_LENGTH = 8192;

/** Whether AEL may hand `url` to the OS: a web link, or one of the System Settings panes. */
export function externalLinkAllowed(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_LENGTH) return false;
  if (PANE_LINKS.has(url)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  // a control character or space would be read differently by the OS's URL handler than by URL()
  if (/[\u0000-\u0020\u007f]/.test(url)) return false;
  return parsed.hostname !== '' && parsed.username === '' && parsed.password === '';
}

export class ExternalLinkRefused extends Error {
  constructor() {
    super('AEL opens only web links in the browser.');
  }
}

/**
 * `open` (shell.openExternal) behind the check. Resolves once the OS has the link; rejects with
 * ExternalLinkRefused, without calling `open`, for anything else.
 */
export function guardedOpenExternal(
  open: (url: string) => Promise<void>,
  log: { warn(area: string, message: string): void },
): (url: string) => Promise<void> {
  return async (url: string) => {
    if (!externalLinkAllowed(url)) {
      const scheme = typeof url === 'string' ? (/^[a-z][a-z0-9+.-]{0,30}:/i.exec(url)?.[0] ?? 'no scheme') : typeof url;
      log.warn('security', `refused to open a link outside AEL (${scheme}); only web links are opened`);
      throw new ExternalLinkRefused();
    }
    await open(url);
  };
}
