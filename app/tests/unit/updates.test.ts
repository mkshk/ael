// Updates of AEL itself (main/updates/; docs/decisions/0017): how a copy updates, the GitHub check, the
// download and the install, with a fake GitHub API and a fake electron-updater.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdatesInfo } from '../../src/shared/updates';
import { UpdatesInfoSchema } from '../../src/shared/updates';
import { detectInstall, readBuildInfo, type InstallFacts } from '../../src/main/updates/kind';
import {
  compareVersions,
  isVersion,
  plainText,
  RELEASES_API,
  releaseFrom,
  updatesHandlers,
  UpdatesManager,
  type UpdaterLike,
  type UpdatesDeps,
} from '../../src/main/updates/manager';
import { updateRequestAllowed } from '../../src/main/updates/updater';
import { PresenceGate } from '../../src/main/presence';
import { tempDir } from './setup/helpers';

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------- how a copy updates

function facts(change: Partial<InstallFacts> = {}, files: Record<string, string> = {}): InstallFacts {
  return {
    platform: 'linux',
    packaged: true,
    execPath: '/opt/AEL/ael',
    resourcesPath: '/opt/AEL/resources',
    env: {},
    exists: (file) => file in files,
    readFile: (file) => {
      if (!(file in files)) throw new Error('ENOENT');
      return files[file] as string;
    },
    ...change,
  };
}

const build = (mac: string | null, notarized: boolean) =>
  JSON.stringify({ schema: 'ael-build/1', version: '0.1.0', target: 'mac-arm64', commit: null, engine: '0.7.0', signing: { mac, notarized, win: null }, installers: ['dmg', 'zip'] });

describe('detectInstall', () => {
  it('never checks in a development build', () => {
    expect(detectInstall(facts({ packaged: false, env: { APPIMAGE: '/x.AppImage' } }))).toEqual({ mode: 'off', why: 'development' });
  });

  it('updates the Windows installer by itself and points the portable zip to the release page', () => {
    const exe = 'C:\\Users\\me\\AppData\\Local\\Programs\\AEL\\AEL.exe';
    const win = { platform: 'win32' as const, execPath: exe, resourcesPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\AEL\\resources' };
    expect(detectInstall(facts(win, { 'C:\\Users\\me\\AppData\\Local\\Programs\\AEL\\Uninstall AEL.exe': '' }))).toEqual({ mode: 'auto', why: 'installer' });
    expect(detectInstall(facts(win))).toEqual({ mode: 'notify', why: 'portable' });
  });

  it('updates a macOS app only when it is signed with a Developer ID and notarised', () => {
    const mac = { platform: 'darwin' as const, execPath: '/Applications/AEL.app/Contents/MacOS/AEL', resourcesPath: '/Applications/AEL.app/Contents/Resources' };
    const file = '/Applications/AEL.app/Contents/Resources/build.json';
    expect(detectInstall(facts(mac, { [file]: build('developer-id', true) }))).toEqual({ mode: 'auto', why: 'signed-mac' });
    expect(detectInstall(facts(mac, { [file]: build('developer-id', false) }))).toEqual({ mode: 'notify', why: 'unsigned-mac' });
    expect(detectInstall(facts(mac, { [file]: build('ad-hoc', false) }))).toEqual({ mode: 'notify', why: 'unsigned-mac' });
    expect(detectInstall(facts(mac, { [file]: 'not json' }))).toEqual({ mode: 'notify', why: 'unsigned-mac' });
    expect(detectInstall(facts(mac))).toEqual({ mode: 'notify', why: 'unsigned-mac' });
  });

  it('updates the AppImage by itself and leaves the .deb and the .tar.gz to the person', () => {
    expect(detectInstall(facts({ env: { APPIMAGE: '/home/me/AEL.AppImage' }, resourcesPath: '/tmp/.mount_AEL/resources' }))).toEqual({ mode: 'auto', why: 'appimage' });
    expect(detectInstall(facts({}, { '/opt/AEL/resources/package-type': 'deb' }))).toEqual({ mode: 'notify', why: 'deb' });
    expect(detectInstall(facts({ execPath: '/home/me/AEL-0.1.0/ael', resourcesPath: '/home/me/AEL-0.1.0/resources' }))).toEqual({ mode: 'notify', why: 'archive' });
  });

  it('reads build.json only when it has the expected shape', () => {
    expect(readBuildInfo('/r', () => build('ad-hoc', false))?.signing.mac).toBe('ad-hoc');
    expect(readBuildInfo('/r', () => '{"schema":"other"}')).toBeNull();
    expect(
      readBuildInfo('/r', () => {
        throw new Error('missing');
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- versions and GitHub's answer

describe('compareVersions', () => {
  it('orders versions as semantic versioning does', () => {
    const ordered = ['0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-alpha.beta', '0.1.0-beta', '0.1.0-beta.2', '0.1.0-beta.11', '0.1.0-rc.1', '0.1.0', '0.1.1', '0.2.0', '0.10.0', '1.0.0'];
    for (let i = 0; i < ordered.length - 1; i++) {
      expect(compareVersions(ordered[i] as string, ordered[i + 1] as string), `${ordered[i]} < ${ordered[i + 1]}`).toBeLessThan(0);
      expect(compareVersions(ordered[i + 1] as string, ordered[i] as string)).toBeGreaterThan(0);
    }
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareVersions('1.2.3+build.5', '1.2.3')).toBe(0);
  });

  it('refuses what is not a version', () => {
    expect(() => compareVersions('1.2', '1.2.3')).toThrow(/not a version/);
    expect(isVersion('v1.2.3')).toBe(false);
    expect(isVersion('1.2.3')).toBe(true);
    expect(isVersion(`1.2.3-${'a'.repeat(80)}`)).toBe(false);
  });
});

describe('releaseFrom', () => {
  it('takes the version from the tag and keeps the notes as plain text', () => {
    const release = releaseFrom({ tag_name: 'v0.2.0', name: 'AEL 0.2.0', body: 'Fixes\r\n- one\u202e\u0007', published_at: '2027-01-10T12:00:00Z', draft: false, prerelease: false, html_url: 'https://evil.example/' });
    expect(release).toEqual({ version: '0.2.0', name: 'AEL 0.2.0', notes: 'Fixes\n- one', publishedAt: '2027-01-10T12:00:00Z' });
  });

  it('ignores drafts, prereleases, odd tags and other shapes', () => {
    expect(releaseFrom({ tag_name: 'v0.2.0', draft: true })).toBeNull();
    expect(releaseFrom({ tag_name: 'v0.2.0', prerelease: true })).toBeNull();
    expect(releaseFrom({ tag_name: 'nightly' })).toBeNull();
    expect(releaseFrom({ name: 'no tag' })).toBeNull();
    expect(releaseFrom('text')).toBeNull();
  });

  it('caps long notes and names, and drops a date it cannot read', () => {
    const release = releaseFrom({ tag_name: '0.3.0', name: 'n'.repeat(500), body: 'x'.repeat(10_000), published_at: 'soon' });
    expect(release?.name.length).toBe(200);
    expect(release?.notes.length).toBe(4000);
    expect(release?.notes.endsWith('…')).toBe(true);
    expect(release?.publishedAt).toBeNull();
    expect(plainText('  a\tb  ', 10)).toBe('a\tb');
  });
});

// ---------------------------------------------------------------- what electron-updater may reach

describe('updateRequestAllowed', () => {
  it('admits only this repository\'s release files on GitHub, over HTTPS', () => {
    expect(updateRequestAllowed('https://github.com/mkshk/ael/releases.atom')).toBe(true);
    expect(updateRequestAllowed('https://github.com/mkshk/ael/releases/latest')).toBe(true);
    expect(updateRequestAllowed('https://github.com/mkshk/ael/releases/download/v0.2.0/latest-linux.yml')).toBe(true);
    expect(updateRequestAllowed('https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sp=r')).toBe(true);
    expect(updateRequestAllowed('https://objects.githubusercontent.com/github-production-release-asset-2e65be/1')).toBe(true);
    for (const url of [
      'http://github.com/mkshk/ael/releases.atom',
      'https://github.com/other/repo/releases/download/v1/x.exe',
      'https://github.com/mkshk/ael/releases/download',
      'https://github.com/mkshk/ael/issues',
      'https://api.github.com/repos/mkshk/ael/releases/latest',
      'https://github.com:8443/mkshk/ael/releases.atom',
      'https://user:pw@github.com/mkshk/ael/releases.atom',
      'https://raw.githubusercontent.com/mkshk/ael/main/x',
      'https://example.com/',
      'not a url',
    ]) {
      expect(updateRequestAllowed(url), url).toBe(false);
    }
  });
});

// ---------------------------------------------------------------- the manager

interface Harness {
  manager: UpdatesManager;
  events: UpdatesInfo[];
  requests: { url: string; headers: Record<string, string> }[];
  updater: { download: ReturnType<typeof vi.fn>; install: ReturnType<typeof vi.fn> };
  prepared: { count: number };
  settingsFile: string;
}

function json(status: number, body: unknown): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const LATEST = { tag_name: 'v0.2.0', name: 'AEL 0.2.0', body: 'New things', published_at: '2027-01-10T12:00:00Z', draft: false, prerelease: false };

function harness(change: Partial<UpdatesDeps> = {}, answer: () => Response | Promise<Response> = () => json(200, LATEST)): Harness {
  const dir = tempDir('ael-updates-');
  const events: UpdatesInfo[] = [];
  const requests: Harness['requests'] = [];
  const prepared = { count: 0 };
  const updater = {
    download: vi.fn(async (onProgress: (p: number) => void) => {
      onProgress(10.4);
      onProgress(10.9);
      onProgress(55);
      return '0.2.0';
    }),
    install: vi.fn(),
  };
  const manager = new UpdatesManager({
    version: '0.1.0',
    kind: { mode: 'auto', why: 'installer' },
    settingsFile: path.join(dir, 'updates.json'),
    fetch: async (url, init) => {
      requests.push({ url, headers: init.headers as Record<string, string> });
      return answer();
    },
    updater: async () => updater as UpdaterLike,
    prepareInstall: async () => {
      prepared.count++;
      return true;
    },
    emit: (info) => events.push(UpdatesInfoSchema.parse(info)),
    log: { info: () => undefined, warn: () => undefined },
    ...change,
  });
  return { manager, events, requests, updater, prepared, settingsFile: path.join(dir, 'updates.json') };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('UpdatesManager', () => {
  it('asks GitHub for the latest release with only its version, and announces a newer one', async () => {
    const h = harness();
    const info = await h.manager.check();
    expect(h.requests).toEqual([{ url: RELEASES_API, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AEL/0.1.0', 'X-GitHub-Api-Version': '2022-11-28' } }]);
    expect(info).toMatchObject({ state: 'available', latest: { version: '0.2.0', notes: 'New things' }, error: null });
    expect(info.checkedAt).not.toBeNull();
    expect(h.events.map((e) => e.state)).toEqual(['checking', 'available']);
    expect(h.manager.releaseUrl()).toBe('https://github.com/mkshk/ael/releases/tag/v0.2.0');
  });

  it('says this is the latest version when GitHub has nothing newer, or no release yet', async () => {
    const same = harness({}, () => json(200, { ...LATEST, tag_name: 'v0.1.0' }));
    expect(await same.manager.check()).toMatchObject({ state: 'idle', latest: null, error: null });
    const older = harness({}, () => json(200, { ...LATEST, tag_name: 'v0.0.9' }));
    expect(await older.manager.check()).toMatchObject({ state: 'idle', latest: null });
    const none = harness({}, () => json(404, { message: 'Not Found' }));
    expect(await none.manager.check()).toMatchObject({ state: 'idle', latest: null });
    expect(none.manager.releaseUrl()).toBe('https://github.com/mkshk/ael/releases');
  });

  it('reports a failed check the person asked for, and keeps quiet about an automatic one', async () => {
    const limited = harness({}, () => json(403, { message: 'rate limit' }));
    expect(await limited.manager.check()).toMatchObject({ state: 'error', error: expect.stringMatching(/wait/) });
    const offline = harness({}, () => Promise.reject(new TypeError('fetch failed')));
    expect(await offline.manager.check(true)).toMatchObject({ state: 'idle', error: null });
    const garbled = harness({}, () => json(200, '<html>'));
    expect(await garbled.manager.check()).toMatchObject({ state: 'error', error: expect.stringMatching(/does not understand/) });
  });

  it('does not ask GitHub again within seconds, nor twice at once', async () => {
    const h = harness();
    const [a, b] = await Promise.all([h.manager.check(), h.manager.check()]);
    expect(a).toEqual(b);
    await h.manager.check();
    expect(h.requests).toHaveLength(1);
  });

  it('downloads on request, reports progress, then installs after stopping AEL cleanly', async () => {
    const h = harness();
    await h.manager.check();
    expect(h.manager.download()).toMatchObject({ state: 'downloading', progress: 0 });
    await settle();
    expect(h.manager.info()).toMatchObject({ state: 'ready', progress: 100 });
    // One event per whole percent, not one per progress report.
    expect(h.events.filter((e) => e.state === 'downloading').map((e) => e.progress)).toEqual([0, 10.4, 55]);
    expect(h.updater.install).not.toHaveBeenCalled();
    await h.manager.install();
    expect(h.prepared.count).toBe(1);
    expect(h.updater.install).toHaveBeenCalledOnce();
  });

  it('does not install when the person keeps AEL open (unsaved work in the editor)', async () => {
    const h = harness({ prepareInstall: async () => false });
    await h.manager.check();
    h.manager.download();
    await settle();
    await h.manager.install();
    expect(h.updater.install).not.toHaveBeenCalled();
  });

  it('refuses a download that is not newer, and lets the person try again', async () => {
    const h = harness();
    h.updater.download.mockResolvedValueOnce('0.1.0');
    await h.manager.check();
    h.manager.download();
    await settle();
    expect(h.manager.info()).toMatchObject({ state: 'error', error: expect.stringMatching(/not newer/), latest: { version: '0.2.0' } });
    h.manager.download();
    await settle();
    expect(h.manager.info().state).toBe('ready');
  });

  it('only points to the release page in notify mode, and never checks in a development build', async () => {
    const notify = harness({ kind: { mode: 'notify', why: 'deb' } });
    await notify.manager.check();
    expect(() => notify.manager.download()).toThrow(/release page/);
    await expect(notify.manager.install()).rejects.toThrow(/Download the update first/);
    const dev = harness({ kind: { mode: 'off', why: 'development' } });
    await expect(dev.manager.check()).rejects.toThrow(/development build/);
    expect(() => dev.manager.setAutomatic(true)).toThrow(/development build/);
    expect(dev.requests).toHaveLength(0);
  });

  it('checks 10 seconds after start and every 6 hours, until automatic checks are turned off', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.start();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(h.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(h.requests).toHaveLength(2);
    h.manager.setAutomatic(false);
    expect(JSON.parse(fs.readFileSync(h.settingsFile, 'utf8'))).toEqual({ automatic: false });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(h.requests).toHaveLength(2);
    h.manager.stop();
  });

  it('remembers that automatic checks are off', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.manager.setAutomatic(false);
    const again = harness({ settingsFile: h.settingsFile });
    expect(again.manager.info().automatic).toBe(false);
    again.manager.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(again.requests).toHaveLength(0);
  });
});

describe('updatesHandlers', () => {
  it('needs a click for downloading, installing, opening the page and changing automatic checks', async () => {
    const h = harness();
    const gate = new PresenceGate();
    const opened: string[] = [];
    const ipc = updatesHandlers(h.manager, gate, { warn: () => undefined }, (url) => opened.push(url));
    const sender = { id: 1, send: () => undefined, isDestroyed: () => false, once: () => undefined };
    expect(await ipc.updatesCheck({ sender })).toMatchObject({ ok: true, value: { state: 'available' } });
    const refused = { ok: false, error: { code: 'presence_required', message: 'Do it with a click or a key press on the button.' } };
    expect(await ipc.updatesDownload({ sender })).toEqual(refused);
    expect(await ipc.updatesInstall({ sender })).toEqual(refused);
    expect(await ipc.updatesOpenRelease({ sender })).toEqual(refused);
    expect(await ipc.updatesSetAutomatic({ sender }, false)).toEqual(refused);
    expect(opened).toEqual([]);
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(await ipc.updatesOpenRelease({ sender })).toEqual({ ok: true, value: null });
    expect(opened).toEqual(['https://github.com/mkshk/ael/releases/tag/v0.2.0']);
    gate.noteInput(1, { type: 'rawKeyDown', key: 'Enter' });
    expect(await ipc.updatesDownload({ sender })).toMatchObject({ ok: true, value: { state: 'downloading' } });
  });
});
