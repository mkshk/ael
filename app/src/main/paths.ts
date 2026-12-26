// Where the app keeps its files (docs/plan/DESKTOP_PLAN.md, section 5.3).
//
// - dataDir: the data root. The engine's profiles live here, and later the managed
//   runtimes, models and modules. `AEL_DATA_DIR` overrides it (the dev environment and
//   the tests use this).
// - settingsDir: small app settings. Electron's own Chromium profile goes in a subfolder.
// - cacheDir: things that can be deleted at any time.
// - logsDir: the app's and the engine's log files.
// - updatesCacheDir: where electron-updater keeps a downloaded update (its own folder in the user's cache
//   folder, named after package.json's "name"; src/main/updates/updater.ts). Reset and the Windows
//   uninstaller remove it.
//
// Pure functions of the environment, so they can be tested for every OS on any OS.
import path from 'node:path';

export interface AppPaths {
  dataDir: string;
  settingsDir: string;
  cacheDir: string;
  logsDir: string;
  /** Electron's `userData` (Chromium profile, single-instance lock). */
  electronDir: string;
  /** electron-updater's downloads: `<the OS's cache folder>/@aelapp-updater`. */
  updatesCacheDir: string;
}

/** electron-updater's folder for downloads: app-builder-lib's updaterCacheDirName for "@ael/app". */
export const UPDATER_CACHE_NAME = '@aelapp-updater';

type Env = Record<string, string | undefined>;

export function resolvePaths(env: Env, platform: NodeJS.Platform, home: string): AppPaths {
  const p = platform === 'win32' ? path.win32 : path.posix;
  // XDG base directory spec: a relative path in these variables is invalid and must be ignored.
  const absolute = (value: string | undefined): string | undefined =>
    value && p.isAbsolute(value) ? value : undefined;

  let dataDir: string;
  let settingsDir: string;
  let cacheDir: string;
  let updatesCacheDir: string;
  const override = env.AEL_DATA_DIR?.trim();
  if (override) {
    dataDir = p.resolve(override);
    settingsDir = p.join(dataDir, 'settings');
    cacheDir = p.join(dataDir, 'cache');
    // inside the override, so a development or test Reset never touches the real one
    updatesCacheDir = p.join(cacheDir, UPDATER_CACHE_NAME);
  } else if (platform === 'darwin') {
    dataDir = p.join(home, 'Library', 'Application Support', 'AEL');
    settingsDir = dataDir;
    cacheDir = p.join(home, 'Library', 'Caches', 'AEL');
    updatesCacheDir = p.join(home, 'Library', 'Caches', UPDATER_CACHE_NAME);
  } else if (platform === 'win32') {
    const roaming = absolute(env.APPDATA) ?? p.join(home, 'AppData', 'Roaming');
    const local = absolute(env.LOCALAPPDATA) ?? p.join(home, 'AppData', 'Local');
    dataDir = p.join(local, 'AEL');
    settingsDir = p.join(roaming, 'AEL');
    cacheDir = p.join(local, 'AEL', 'Cache');
    updatesCacheDir = p.join(local, UPDATER_CACHE_NAME);
  } else {
    dataDir = p.join(absolute(env.XDG_DATA_HOME) ?? p.join(home, '.local', 'share'), 'ael');
    settingsDir = p.join(absolute(env.XDG_CONFIG_HOME) ?? p.join(home, '.config'), 'ael');
    const cacheHome = absolute(env.XDG_CACHE_HOME) ?? p.join(home, '.cache');
    cacheDir = p.join(cacheHome, 'ael');
    updatesCacheDir = p.join(cacheHome, UPDATER_CACHE_NAME);
  }
  return {
    dataDir,
    settingsDir,
    cacheDir,
    logsDir: p.join(dataDir, 'logs'),
    electronDir: p.join(settingsDir, 'electron'),
    updatesCacheDir,
  };
}
