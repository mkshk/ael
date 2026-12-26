// electron-updater, for the copies of AEL that update themselves (./kind.ts): the Windows installer
// (NsisUpdater), a signed macOS app (MacUpdater, through Squirrel.Mac) and the AppImage (AppImageUpdater).
//
// - It reads the release's latest.yml, latest-mac.yml or latest-linux.yml, downloads the file named there
//   and checks its SHA-512 against that file before anything runs it.
// - AEL decides when (./manager.ts): electron-updater never checks or downloads by itself, never takes a
//   prerelease or an older version, and installs only what the person downloaded: on Restart now, or when
//   AEL next quits (autoInstallOnAppQuit).
// - Its requests go through its own Electron session ("electron-updater"), which reaches only this
//   repository's release files on GitHub (updateRequestAllowed below; main/index.ts).
// - The download waits in the user's cache folder (electron-updater's <cache>/@aelapp-updater/): nothing
//   system-wide, no administrator rights.
import type { UpdaterLike } from './manager';
import { RELEASES_REPO } from './manager';

/** The partition electron-updater uses for its requests (electron-updater/out/electronHttpExecutor.js). */
export const UPDATER_PARTITION = 'electron-updater';

const RELEASE_PATHS = [`/${RELEASES_REPO}/releases.atom`, `/${RELEASES_REPO}/releases/latest`, `/${RELEASES_REPO}/releases/download/`];
/** Where github.com redirects release downloads. */
const ASSET_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

/** What electron-updater's session may reach: this repository's releases on GitHub, over HTTPS. */
export function updateRequestAllowed(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  if (parsed.hostname === 'github.com') return RELEASE_PATHS.some((p) => (p.endsWith('/') ? parsed.pathname.startsWith(p) : parsed.pathname === p));
  return ASSET_HOSTS.has(parsed.hostname);
}

export interface UpdaterLog {
  info(message: string): void;
  warn(message: string): void;
}

export async function createUpdater(platform: NodeJS.Platform, log: UpdaterLog): Promise<UpdaterLike> {
  const mod = await import('electron-updater');
  const updater = platform === 'win32' ? new mod.NsisUpdater() : platform === 'darwin' ? new mod.MacUpdater() : new mod.AppImageUpdater();
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  updater.fullChangelog = false;
  updater.logger = {
    info: (message?: unknown) => log.info(String(message)),
    warn: (message?: unknown) => log.warn(String(message)),
    error: (message?: unknown) => log.warn(String(message)),
    debug: () => undefined,
  };
  return {
    async download(onProgress) {
      const listener = (progress: { percent: number }): void => onProgress(progress.percent);
      updater.on('download-progress', listener);
      try {
        const result = await updater.checkForUpdates();
        if (!result?.isUpdateAvailable) throw new Error('GitHub has no newer version for this computer yet.');
        await updater.downloadUpdate();
        return result.updateInfo.version;
      } finally {
        updater.off('download-progress', listener);
      }
    },
    install() {
      // Silent: the Windows installer shows no pages; then AEL starts again.
      updater.quitAndInstall(true, true);
    },
  };
}
