// The environment of the Workspace editor server. Its terminals, tasks and VS Code extensions
// inherit it, so it is an allowlist: what a shell and the person's tools need (paths, locale,
// the user's identity, the desktop session, an SSH agent, proxies) and nothing of the app's own
// (Electron's variables, AEL_*, tokens, model API keys). The editor's secrets travel over the
// IPC channel instead (./protocol.ts).

/** Variables passed through by exact name; on Windows names are compared without case. */
const NAMES = [
  // Everywhere
  'PATH',
  'HOME',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'EDITOR',
  'VISUAL',
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  // POSIX
  'USER',
  'LOGNAME',
  'SHELL',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XAUTHORITY',
  // Windows
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'USERNAME',
  'USERDOMAIN',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'PUBLIC',
  'ALLUSERSPROFILE',
  'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'OS',
  'PSMODULEPATH',
];

/** Variables passed through by prefix (locale categories and the XDG base directories). */
const PREFIXES = ['LC_', 'XDG_'];

export interface EditorEnvOptions {
  platform: NodeJS.Platform;
  /** The application folder, for Theia's static files (THEIA_APP_PROJECT_PATH). */
  appRoot: string;
  /** Theia's settings, extensions and state for this profile (THEIA_CONFIG_DIR). */
  configDir: string;
  /** Folders put in front of PATH: the managed runtimes (M5b). */
  pathPrefix?: string[];
}

export function editorEnv(env: Record<string, string | undefined>, options: EditorEnvOptions): Record<string, string> {
  const win = options.platform === 'win32';
  const allowed = new Set(win ? NAMES.map((n) => n.toUpperCase()) : NAMES);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const name = win ? key.toUpperCase() : key;
    if (allowed.has(name) || PREFIXES.some((prefix) => name.startsWith(prefix))) out[key] = value;
  }
  const pathKey = Object.keys(out).find((k) => (win ? k.toUpperCase() === 'PATH' : k === 'PATH')) ?? 'PATH';
  const prefix = options.pathPrefix ?? [];
  if (prefix.length) {
    const delimiter = win ? ';' : ':';
    out[pathKey] = [...prefix, ...(out[pathKey] ? [out[pathKey]] : [])].join(delimiter);
    // The editor keeps these in front when it takes the login shell's PATH (macOS, Linux).
    out.AEL_WORKSPACE_PATH_PREFIX = prefix.join(delimiter);
  }
  out.THEIA_APP_PROJECT_PATH = options.appRoot;
  out.THEIA_CONFIG_DIR = options.configDir;
  return out;
}
