import { describe, expect, it, vi } from 'vitest';
import { classify, formatSize, latestRelease, parseRelease } from '../lib/releases';

const DL = 'https://github.com/mkshk/ael/releases/download/v0.9.0';
const SUM = 'a'.repeat(64);

const asset = (name: string, extra: object = {}) => ({ name, browser_download_url: `${DL}/${name}`, size: 150 * 1024 * 1024, digest: `sha256:${SUM}`, ...extra });

const RELEASE = {
  tag_name: 'v0.9.0',
  name: 'AEL 0.9.0',
  html_url: 'https://github.com/mkshk/ael/releases/tag/v0.9.0',
  published_at: '2027-03-01T10:00:00Z',
  draft: false,
  prerelease: false,
  assets: [
    asset('AEL-0.9.0-mac-arm64.dmg'),
    asset('AEL-0.9.0-mac-x64.dmg'),
    asset('AEL-0.9.0-mac-arm64.dmg.blockmap'),
    asset('AEL-0.9.0-win-x64.exe'),
    asset('AEL-0.9.0-linux-x64.AppImage'),
    asset('AEL-0.9.0-linux-x64.deb', { digest: null }),
    asset('latest-mac.yml'),
    asset('SHA256SUMS'),
    asset('ael-engine-0.7.0-linux-x64.tar.gz'),
    { name: 'AEL-0.9.0-win-arm64.exe', browser_download_url: 'https://evil.example/AEL.exe', size: 1 },
  ],
};

describe('the download list', () => {
  it('sorts installers by system and CPU', () => {
    expect(classify('AEL-0.9.0-mac-arm64.dmg')).toEqual({ target: 'mac-arm64', kind: 'Disk image' });
    expect(classify('AEL-0.9.0-win-x64.exe')).toEqual({ target: 'windows-x64', kind: 'Installer' });
    expect(classify('AEL-0.9.0-linux-x64.AppImage')).toEqual({ target: 'linux-x64', kind: 'AppImage' });
    expect(classify('AEL-0.9.0-linux-arm64.deb')?.target).toBe('linux-arm64');
    expect(classify('AEL-0.9.0.dmg')).toBeNull();
    expect(classify('AEL-0.9.0-mac-arm64.dmg.blockmap')).toBeNull();
    expect(classify('latest.yml')).toBeNull();
    expect(classify('ael-engine-0.7.0-linux-x64.tar.gz')).toBeNull();
  });

  it('reads a release with digests, and keeps only links to this repository', () => {
    const release = parseRelease(RELEASE);
    expect(release?.tag).toBe('v0.9.0');
    expect(release?.downloads['mac-arm64']).toEqual([
      { name: 'AEL-0.9.0-mac-arm64.dmg', url: `${DL}/AEL-0.9.0-mac-arm64.dmg`, size: 150 * 1024 * 1024, sha256: SUM, kind: 'Disk image' },
    ]);
    expect(release?.downloads['linux-x64']?.map((a) => [a.name, a.sha256])).toEqual([
      ['AEL-0.9.0-linux-x64.AppImage', SUM],
      ['AEL-0.9.0-linux-x64.deb', null],
    ]);
    expect(release?.downloads['windows-arm64']).toBeUndefined();
    expect(release?.checksums?.name).toBe('SHA256SUMS');
    expect(Object.keys(release?.downloads ?? {}).sort()).toEqual(['linux-x64', 'mac-arm64', 'mac-x64', 'windows-x64']);
  });

  it('ignores drafts, pre-releases and releases of other repositories', () => {
    expect(parseRelease({ ...RELEASE, draft: true })).toBeNull();
    expect(parseRelease({ ...RELEASE, prerelease: true })).toBeNull();
    expect(parseRelease({ ...RELEASE, html_url: 'https://github.com/someone/else/releases/tag/v1' })).toBeNull();
    expect(parseRelease(null)).toBeNull();
    expect(parseRelease([])).toBeNull();
  });

  it('says when there is no release yet, and when GitHub cannot be reached', async () => {
    const answer = (status: number, body: unknown = {}) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
    expect(await latestRelease(answer(404) as unknown as typeof fetch)).toEqual({ state: 'none' });
    expect(await latestRelease(answer(403) as unknown as typeof fetch)).toEqual({ state: 'unavailable' });
    expect(await latestRelease((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch)).toEqual({ state: 'unavailable' });
    const ok = answer(200, RELEASE);
    const latest = await latestRelease(ok as unknown as typeof fetch);
    expect(latest.state).toBe('ready');
    expect(ok).toHaveBeenCalledWith('https://api.github.com/repos/mkshk/ael/releases/latest', expect.objectContaining({ next: { revalidate: 600 } }));
  });

  it('formats sizes', () => {
    expect(formatSize(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatSize(2.5 * 1024 ** 3)).toBe('2.5 GB');
    expect(formatSize(100)).toBe('1 KB');
  });
});
