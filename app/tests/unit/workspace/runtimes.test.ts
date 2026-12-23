import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RuntimesView } from '../../../src/shared/workspace';
import { runtimeCatalog, type Target } from '../../../src/main/setup/catalog';
import type { DownloadRequest } from '../../../src/main/setup/download';
import { RuntimeManager } from '../../../src/main/workspace/runtimes';
import { tempDir } from '../setup/helpers';

const catalog = runtimeCatalog.workspace;

/** Unpacks a fake archive with the layout the catalog says: the root folder and the binary in it. */
function fakeExtract(target: Target, broken = new Set<string>()) {
  return async (archive: string, _format: string, dest: string) => {
    const name = path.basename(archive);
    const spec = Object.values(catalog).map((r) => (typeof r === 'object' ? (r as typeof catalog.node).targets?.[target] : undefined)).find((s) => s?.asset === name)!;
    const root = spec.root === '.' ? dest : path.join(dest, spec.root);
    fs.mkdirSync(root, { recursive: true });
    if (broken.has(name)) return;
    const binary = path.join(root, ...spec.binary.split('/'));
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, 'binary');
    if (spec.binary === 'bin/python3') fs.writeFileSync(path.join(root, 'bin', 'pip3'), 'pip');
  };
}

function setup(options: { target?: Target | null; platform?: NodeJS.Platform; failDownload?: boolean; broken?: Set<string>; hold?: boolean } = {}) {
  const dataDir = tempDir('ael-runtimes-');
  const target = options.target === undefined ? 'linux-x64' : options.target;
  const views: RuntimesView[] = [];
  const downloads: DownloadRequest[] = [];
  let release: () => void = () => {};
  const runtimes = new RuntimeManager({
    dataDir,
    target,
    platform: options.platform ?? 'linux',
    catalog,
    download: async (request) => {
      downloads.push(request);
      request.onProgress?.(request.size / 2, request.size);
      if (options.hold) {
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          request.signal?.addEventListener('abort', () => reject(Object.assign(new Error('paused'), { code: 'aborted' })));
        });
      }
      if (options.failDownload) throw new Error('the archive does not match its pinned checksum');
      fs.writeFileSync(request.dest, 'archive');
    },
    extract: fakeExtract(target ?? 'linux-x64', options.broken),
    git: async () => ({ found: true, version: 'git version 2.50.0', path: '/usr/bin/git' }),
    emit: (view) => void views.push(view),
    log: { info() {}, warn() {} },
  });
  const settled = async () => {
    for (let i = 0; i < 50 && (await runtimes.view()).runtimes.some((r) => r.state === 'installing'); i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { runtimes, dataDir, views, downloads, settled, release: () => release() };
}

describe('the Workspace runtimes', () => {
  it('lists what can be installed here, with sizes and licences, and git', async () => {
    const { runtimes } = setup();
    const view = await runtimes.view();
    expect(view.runtimes.map((r) => [r.id, r.state, r.version])).toEqual([
      ['node', 'not-installed', catalog.node.version],
      ['python', 'not-installed', catalog.python.version],
      ['uv', 'not-installed', catalog.uv.version],
    ]);
    expect(view.runtimes[0]!.sizeBytes).toBe(catalog.node.targets['linux-x64'].size_bytes);
    expect(view.git).toMatchObject({ found: true });
    expect(view.restartNeeded).toBe(false);
    expect(runtimes.pathPrefix()).toEqual([]);
  });

  it('installs a pinned archive into runtimes/, and puts its folders on the terminal PATH', async () => {
    const t = setup();
    expect(t.runtimes.install('node').runtimes[0]!.state).toBe('installing');
    await t.settled();
    expect(t.downloads[0]).toMatchObject({ url: catalog.node.targets['linux-x64'].url, sha256: catalog.node.targets['linux-x64'].sha256 });
    expect(t.runtimes.installed('node')).toBe(true);
    const dir = path.join(t.dataDir, 'runtimes', `node-${catalog.node.version}`);
    expect(t.runtimes.pathPrefix()).toEqual([path.join(dir, 'bin')]);
    // The marker names the same folders for the engine (the coding agent's commands).
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.ael-runtime.json'), 'utf8'))).toMatchObject({ id: 'node', path: ['bin'] });
    expect(fs.existsSync(path.join(t.dataDir, 'runtimes', '.ael-owned'))).toBe(true);
    // The staging folder and the archive are gone.
    expect(fs.readdirSync(path.join(t.dataDir, 'runtimes')).sort()).toEqual(['.ael-owned', '.downloads', `node-${catalog.node.version}`]);
    expect(fs.readdirSync(path.join(t.dataDir, 'runtimes', '.downloads'))).toEqual([]);
    expect(t.views.some((v) => v.runtimes[0]!.state === 'installing' && v.runtimes[0]!.doneBytes! > 0)).toBe(true);
  });

  // Symlinks need extra rights on a Windows host; the names are for macOS and Linux anyway.
  it.skipIf(process.platform === 'win32')('gives Python the usual names on macOS and Linux', async () => {
    const t = setup();
    t.runtimes.install('python');
    await t.settled();
    const bin = path.join(t.dataDir, 'runtimes', `python-${catalog.python.version}`, 'bin');
    expect(fs.readlinkSync(path.join(bin, 'python'))).toBe('python3');
    expect(fs.readlinkSync(path.join(bin, 'pip'))).toBe('pip3');
  });

  it('on Windows, puts Python, its Scripts and uv on PATH', async () => {
    const win = setup({ target: 'win-x64', platform: 'win32' });
    win.runtimes.install('python');
    win.runtimes.install('uv');
    await win.settled();
    const py = path.join(win.dataDir, 'runtimes', `python-${catalog.python.version}`);
    expect(win.runtimes.pathPrefix()).toEqual([py, path.join(py, 'Scripts'), path.join(win.dataDir, 'runtimes', `uv-${catalog.uv.version}`)]);
  });

  it('says why an install failed, and leaves nothing half-installed', async () => {
    const t = setup({ failDownload: true });
    t.runtimes.install('uv');
    await t.settled();
    const uv = (await t.runtimes.view()).runtimes[2]!;
    expect(uv).toMatchObject({ state: 'failed', error: 'the archive does not match its pinned checksum' });
    expect(t.runtimes.pathPrefix()).toEqual([]);

    const broken = setup({ broken: new Set([catalog.node.targets['linux-x64'].asset]) });
    broken.runtimes.install('node');
    await broken.settled();
    expect((await broken.runtimes.view()).runtimes[0]).toMatchObject({ state: 'failed', error: expect.stringContaining('has no bin/node') });
    expect(fs.existsSync(path.join(broken.dataDir, 'runtimes', `node-${catalog.node.version}`))).toBe(false);
  });

  it('stops an install on request, and removes an installed runtime', async () => {
    const t = setup({ hold: true });
    t.runtimes.install('node');
    expect(t.runtimes.cancel('node').runtimes[0]!.state).toBe('installing');
    await t.settled();
    expect((await t.runtimes.view()).runtimes[0]!.state).toBe('not-installed');

    const done = setup();
    done.runtimes.install('node');
    await done.settled();
    expect(() => done.runtimes.install('node')).not.toThrow();
    expect(done.runtimes.remove('node').runtimes[0]!.state).toBe('not-installed');
    expect(done.runtimes.pathPrefix()).toEqual([]);
  });

  it('says the editor needs a restart when its PATH no longer matches the runtimes', async () => {
    const t = setup();
    t.runtimes.serverStarted(t.runtimes.pathPrefix());
    expect((await t.runtimes.view()).restartNeeded).toBe(false);
    t.runtimes.install('node');
    await t.settled();
    expect((await t.runtimes.view()).restartNeeded).toBe(true);
    t.runtimes.serverStarted(t.runtimes.pathPrefix());
    expect((await t.runtimes.view()).restartNeeded).toBe(false);
    t.runtimes.serverStopped();
    t.runtimes.remove('node');
    expect((await t.runtimes.view()).restartNeeded).toBe(false);
  });

  it('offers nothing on a computer the catalog has no build for', async () => {
    const t = setup({ target: null });
    expect((await t.runtimes.view()).runtimes.every((r) => r.state === 'unavailable')).toBe(true);
    expect(() => t.runtimes.install('node')).toThrow(expect.objectContaining({ code: 'unavailable' }));
  });

  it('does not take a folder without its marker for an installed runtime', () => {
    const t = setup();
    const dir = path.join(t.dataDir, 'runtimes', `node-${catalog.node.version}`, 'bin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'node'), 'x');
    expect(t.runtimes.installed('node')).toBe(false);
  });
});
