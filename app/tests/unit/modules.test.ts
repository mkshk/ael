// The module manager (main/modules/manager.ts; docs/modules.md): it checks the engine's install plan, then
// downloads, unpacks and installs a module, with a fake engine, downloader, unpacker and uv.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModulesInfo } from '../../src/shared/modules';
import { modulesCatalogDir } from '../../src/main/modules/catalog-dir';
import {
  bytesNeeded,
  checkPlan,
  ModulesError,
  modulesHandlers,
  ModulesManager,
  parseUvLine,
  safeRelative,
  uvEnv,
  type ModulesDeps,
  type Plan,
} from '../../src/main/modules/manager';
import { EngineRequestError } from '../../src/main/engine/client';
import { PresenceGate } from '../../src/main/presence';
import { runtimeCatalog } from '../../src/main/setup/catalog';
import type { DownloadRequest } from '../../src/main/setup/download';
import { tempDir } from './setup/helpers';

const SHA = (c: string) => c.repeat(64);
const HF = `https://huggingface.co/org/repo/resolve/${'0'.repeat(40)}/`;

function catalog(): string {
  const dir = tempDir('ael-modules-catalog-');
  const talk = path.join(dir, 'talk');
  fs.mkdirSync(path.join(talk, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(talk, 'module.json'), '{"id": "talk"}\n');
  fs.writeFileSync(path.join(talk, 'runner.py'), 'print("v1")\n');
  fs.writeFileSync(path.join(talk, 'locks', 'any.txt'), 'numpy==2.3.0 --hash=sha256:aa\n');
  return dir;
}

function plan(catalogDir: string, change: Partial<Plan> = {}): Plan {
  return {
    id: 'talk',
    version: '1.0.0',
    name: 'Talk',
    variant: 'any',
    accelerator: 'cpu',
    source: path.join(catalogDir, 'talk'),
    files: ['module.json', 'runner.py', 'locks/any.txt'],
    lock: { file: 'locks/any.txt', index: 'https://pypi.org/simple', extra_index: [], download_bytes: 20 * 1024 ** 2, packages: 2 },
    archives: [{ url: 'https://github.com/org/app/archive/abc.tar.gz', sha256: SHA('b'), size: 40, dest: 'app/src', format: 'tar.gz', strip: 1 }],
    models: [
      { id: 'tiny', name: 'Tiny', files: [{ url: `${HF}tiny/model.bin`, sha256: SHA('a'), size: 5, dest: 'tiny/model.bin' }], custom_nodes: [] },
      { id: 'other', name: 'Other', files: [{ url: `${HF}other/extra.bin`, sha256: SHA('c'), size: 7, dest: 'other/extra.bin' }], custom_nodes: [] },
    ],
    download_bytes: 20 * 1024 ** 2 + 52,
    remove: { models: [], home: [] },
    installed: null,
    same_environment: false,
    runtimes: [],
    ...change,
  };
}

const VIEW = {
  machine: { target: 'linux-x64', accelerator: 'nvidia', gpu: 'RTX 3070', vram_gb: 8, memory_gb: 0, ram_gb: 15.6, free_disk_bytes: 10 ** 11 },
  modules: [
    {
      id: 'talk',
      version: '1.0.0',
      name: 'Talk',
      summary: 'Speech',
      description: '',
      capabilities: ['media.transcribe'],
      components: [{ name: 'faster-whisper', licence: 'MIT', url: 'https://github.com/SYSTRAN/faster-whisper' }],
      fit: { state: 'compatible', variant: 'any', reasons: [] },
      runtime: 'job',
      accelerator: 'cpu',
      download_bytes: 1000,
      models: [
        {
          id: 'tiny',
          name: 'Tiny',
          summary: 'small',
          capabilities: ['media.transcribe'],
          default: true,
          verified: true,
          licence: { name: 'MIT', url: 'https://example.com/mit' },
          accept_licence: false,
          download_bytes: 5,
          fit: { state: 'compatible', variant: 'any', reasons: [] },
          installed: false,
        },
      ],
      installed: null,
      update: false,
      running: false,
      busy: false,
    },
  ],
  errors: [],
  modules_dir: '/data/modules',
};

interface Harness {
  manager: ModulesManager;
  data: string;
  catalogDir: string;
  calls: { method: string; url: string; body?: unknown }[];
  downloads: DownloadRequest[];
  runs: { command: string; args: string[]; env: Record<string, string> }[];
  emitted: ModulesInfo[];
  set(change: { plan?: Plan; free?: number | null; release?: () => void; download?: (request: DownloadRequest) => Promise<void> }): void;
  done(): Promise<ModulesInfo>;
}

function harness(): Harness {
  const data = tempDir('ael-modules-data-');
  const catalogDir = catalog();
  const calls: Harness['calls'] = [];
  const downloads: DownloadRequest[] = [];
  const runs: Harness['runs'] = [];
  const emitted: ModulesInfo[] = [];
  let current = plan(catalogDir);
  let free: number | null = 10 ** 12;
  let release: () => void = () => undefined;
  let downloadHook: ((request: DownloadRequest) => Promise<void>) | null = null;
  const deps: ModulesDeps = {
    dataDir: data,
    catalogDir,
    platform: 'linux',
    target: 'linux-x64',
    runtimes: runtimeCatalog.workspace,
    client: {
      request: async (method, url, options) => {
        calls.push({ method, url, ...(options?.body !== undefined ? { body: options.body } : {}) });
        if (url === '/v1/modules') return VIEW;
        if (url.endsWith('/plan')) return current;
        if (url.endsWith('/release')) {
          release();
          return { id: 'talk', stopped: false };
        }
        throw new Error(`unexpected ${url}`);
      },
    },
    download: async (request) => {
      downloads.push(request);
      if (downloadHook) await downloadHook(request);
      fs.mkdirSync(path.dirname(request.dest), { recursive: true });
      fs.writeFileSync(request.dest, 'x'.repeat(Math.min(request.size, 64)));
      request.onProgress?.(request.size, request.size);
    },
    extract: async (archive, format, dest) => {
      expect(format).toBe('tar.gz');
      fs.mkdirSync(dest, { recursive: true });
      // a runtime archive holds its binary under its root folder; a source archive holds files
      for (const id of ['python', 'uv', 'node'] as const) {
        const spec = runtimeCatalog.workspace[id].targets['linux-x64'];
        if (spec && path.basename(archive) === spec.asset) {
          const binary = path.join(dest, ...(spec.root === '.' ? [] : spec.root.split('/')), ...spec.binary.split('/'));
          fs.mkdirSync(path.dirname(binary), { recursive: true });
          fs.writeFileSync(binary, '');
          return;
        }
      }
      fs.writeFileSync(path.join(dest, 'README.md'), 'source');
    },
    run: async (command, args, options) => {
      runs.push({ command, args, env: options.env });
      if (args[0] === 'venv') {
        const venv = args.at(-1)!;
        fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(venv, 'bin', 'python'), '');
      } else {
        for (const line of ['Resolved 2 packages', 'Downloading numpy (10.0MiB)', ' Downloaded numpy', 'Downloading av (10.0MiB)', ' Downloaded av', 'Prepared 2 packages in 3s', 'Installed 2 packages']) {
          options.onLine(line);
        }
      }
      return { code: 0, tail: '' };
    },
    freeBytes: () => free,
    emit: (info) => emitted.push(info),
    log: { info: () => undefined, warn: () => undefined },
    env: { PATH: '/usr/bin', HOME: '/home/u', OPENAI_API_KEY: 'sk-secret', HTTPS_PROXY: 'http://proxy:3128' },
    now: () => new Date('2026-12-25T10:00:00Z'),
  };
  const manager = new ModulesManager(deps);
  return {
    manager,
    data,
    catalogDir,
    calls,
    downloads,
    runs,
    emitted,
    set(change) {
      if (change.plan) current = change.plan;
      if (change.free !== undefined) free = change.free;
      if (change.release) release = change.release;
      if (change.download) downloadHook = change.download;
    },
    async done() {
      const start = emitted.length;
      for (let i = 0; i < 400; i++) {
        const last = emitted.at(-1);
        if (emitted.length > start - 1 && last && last.jobs.length === 0 && emitted.some((e, n) => n >= start - 1 && e.jobs.length > 0)) return last;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('the job did not finish');
    },
  };
}

const read = (file: string) => fs.readFileSync(file, 'utf8');

describe('checking an install plan', () => {
  it('accepts only relative paths that stay inside their folder', () => {
    for (const ok of ['a', 'a/b.json', 'models/x.safetensors', 'custom_nodes/ComfyUI-GGUF']) expect(safeRelative(ok), ok).toBe(true);
    for (const bad of ['', '/etc/passwd', '../x', 'a/../../b', 'a//b', './a', 'a\\b', 'C:/x', 'c:x', 'a/\0']) expect(safeRelative(bad), bad).toBe(false);
  });

  it('refuses a plan that reads outside the catalogue, names an unsafe path or an unknown index', () => {
    const dir = catalog();
    expect(checkPlan(plan(dir), dir)).toBe(path.join(dir, 'talk'));
    const fails = (p: Plan, catalogDir: string | null = dir) => {
      try {
        checkPlan(p, catalogDir);
      } catch (error) {
        expect(error).toBeInstanceOf(ModulesError);
        return `${(error as ModulesError).code}: ${(error as ModulesError).message}`;
      }
      throw new Error('accepted');
    };
    expect(fails(plan(dir), null)).toMatch(/^unavailable: /);
    expect(fails(plan(dir, { source: '/elsewhere/talk' }))).toMatch(/^bad_plan: .*outside the app's catalogue/);
    expect(fails(plan(dir, { source: null }))).toMatch(/^bad_plan: /);
    expect(fails(plan(dir, { files: ['../../.ssh/id_rsa'] }))).toMatch(/unsafe path: \.\.\/\.\.\/\.ssh\/id_rsa/);
    expect(fails(plan(dir, { remove: { models: ['/'], home: [] } }))).toMatch(/unsafe path/);
    const escape = plan(dir);
    escape.models[0]!.files[0]!.dest = '../../outside.bin';
    expect(fails(escape)).toMatch(/unsafe path/);
    expect(fails(plan(dir, { lock: { ...plan(dir).lock!, index: 'https://evil.example/simple' } }))).toMatch(/unknown package index/);
    expect(fails(plan(dir, { lock: { ...plan(dir).lock!, extra_index: ['https://pypi.org.evil.example/simple'] } }))).toMatch(/unknown package index/);
    const noFormat = plan(dir);
    delete noFormat.archives[0]!.format;
    expect(fails(noFormat)).toMatch(/has no format/);
  });

  it('counts the space an install needs: packages only for a new environment, files only when missing', () => {
    const p = plan('/c');
    const margin = 1 << 30;
    expect(bytesNeeded(p, () => false)).toBe(20 * 1024 ** 2 * 3 + 40 * 4 + 5 + 7 + margin);
    expect(bytesNeeded({ ...p, same_environment: true }, (f) => f.dest === 'tiny/model.bin')).toBe(7 + margin);
  });

  it('reads uv progress lines', () => {
    expect(parseUvLine('Downloading torch (861.2MiB)')).toEqual({ downloading: { name: 'torch', bytes: Math.round(861.2 * 1024 ** 2) } });
    expect(parseUvLine('   Downloading nvidia-cudnn-cu12 (1.1GiB)')).toEqual({ downloading: { name: 'nvidia-cudnn-cu12', bytes: Math.round(1.1 * 1024 ** 3) } });
    expect(parseUvLine(' Downloaded torch')).toEqual({ downloaded: 'torch' });
    expect(parseUvLine('Prepared 97 packages in 2m 3s')).toBeNull();
  });

  it('gives uv no keys or tokens, and its own settings', () => {
    const env = uvEnv({ PATH: '/bin', Path: 'C:\\x', OPENAI_API_KEY: 'sk', GH_PAT: 'ghp', HTTPS_PROXY: 'http://p', UV_INDEX_URL: 'https://evil' }, '/cache');
    expect(env).toEqual({
      PATH: '/bin',
      Path: 'C:\\x',
      HTTPS_PROXY: 'http://p',
      UV_CACHE_DIR: '/cache',
      UV_PYTHON_DOWNLOADS: 'never',
      UV_NO_CONFIG: '1',
      NO_COLOR: '1',
    });
  });
});

describe('ModulesManager', () => {
  it('reads the view from the engine, and says when the engine is not there', async () => {
    const h = harness();
    const info = await h.manager.info(true);
    expect(h.calls[0]).toEqual({ method: 'GET', url: '/v1/modules' });
    expect(info.available).toBe(true);
    expect(info.machine).toEqual({ target: 'linux-x64', accelerator: 'nvidia', gpu: 'RTX 3070', vramGb: 8, memoryGb: 0, ramGb: 15.6, freeDiskBytes: 10 ** 11 });
    expect(info.modules[0]).toMatchObject({ id: 'talk', downloadBytes: 1000, running: false, models: [{ id: 'tiny', acceptLicence: false, downloadBytes: 5 }] });
    expect(h.manager.licenceUrl({ id: 'talk', model: 'tiny' })).toBe('https://example.com/mit');
    expect(h.manager.licenceUrl({ id: 'talk', component: 'faster-whisper' })).toBe('https://github.com/SYSTRAN/faster-whisper');
    expect(() => h.manager.licenceUrl({ id: 'talk', model: 'huge' })).toThrow(ModulesError);

    const offline = new ModulesManager({
      ...(h.manager as unknown as { deps: ModulesDeps }).deps,
      client: {
        request: async () => {
          throw new EngineRequestError('engine_unavailable', 'the engine is not running');
        },
      },
    });
    expect(await offline.info()).toEqual({ available: false, machine: null, modules: [], errors: [], jobs: [], failures: {} });
  });

  it('installs a module: Python, packages from the lock, archives, model files, then installed.json', async () => {
    const h = harness();
    h.manager.install({ id: 'talk', models: ['tiny', 'other'], acceptLicences: [] });
    const info = await h.done();
    expect(info.failures).toEqual({});
    const base = path.join(h.data, 'modules', 'talk');
    expect(JSON.parse(read(path.join(base, 'installed.json')))).toEqual({
      schema: 'ael-module-install/1',
      id: 'talk',
      version: '1.0.0',
      variant: 'any',
      models: ['tiny', 'other'],
      installed_at: '2026-12-25T10:00:00.000Z',
    });
    expect(h.calls.find((c) => c.url.endsWith('/plan'))?.body).toEqual({ models: ['tiny', 'other'], accept_licences: [] });
    // released before the files change, and again after, so the engine forgets its old view
    expect(h.calls.filter((c) => c.url === '/v1/modules/talk/release')).toHaveLength(2);
    // the module's own files come from the catalogue folder
    expect(read(path.join(base, '1.0.0', 'runner.py'))).toBe('print("v1")\n');
    expect(fs.existsSync(path.join(base, '1.0.0', 'locks', 'any.txt'))).toBe(true);
    // Python and uv for modules, then a venv and a hash-checked, wheels-only install without resolution
    const runtimeDirs = fs.readdirSync(path.join(h.data, 'modules', '.runtime')).sort();
    expect(runtimeDirs).toEqual([`python-${runtimeCatalog.workspace.python.version}`, `uv-${runtimeCatalog.workspace.uv.version}`]);
    expect(h.runs.map((r) => r.args[0])).toEqual(['venv', 'pip']);
    const pip = h.runs[1]!.args;
    for (const flag of ['--require-hashes', '--no-deps', '--only-binary', ':all:', '--no-config']) expect(pip).toContain(flag);
    expect(pip.slice(pip.indexOf('--index-url'), pip.indexOf('--index-url') + 2)).toEqual(['--index-url', 'https://pypi.org/simple']);
    expect(h.runs[1]!.env).toMatchObject({ PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy:3128', UV_PYTHON_DOWNLOADS: 'never' });
    expect(h.runs[1]!.env.OPENAI_API_KEY).toBeUndefined();
    // the source archive, unpacked with its top folder stripped, and marked
    expect(JSON.parse(read(path.join(base, '1.0.0', 'app', 'src', '.ael-archive.json'))).sha256).toBe(SHA('b'));
    // model files, recorded as checked
    expect(fs.existsSync(path.join(base, 'models', 'tiny', 'model.bin'))).toBe(true);
    expect(Object.keys(JSON.parse(read(path.join(base, 'models', '.verified.json')))).sort()).toEqual(['other/extra.bin', 'tiny/model.bin']);
    expect(h.downloads.map((d) => d.url)).toContain(`${HF}tiny/model.bin`);
    // progress was shown phase by phase, with bytes while the packages downloaded
    const phases = new Set(h.emitted.flatMap((e) => e.jobs.map((j) => j.phase)));
    expect([...phases]).toEqual(expect.arrayContaining(['planning', 'runtime', 'packages', 'files', 'finishing']));
    expect(h.emitted.some((e) => e.jobs[0]?.phase === 'packages' && e.jobs[0].message === 'Installing the Python packages')).toBe(true);
    // downloads and uv's cache are gone afterwards
    expect(fs.existsSync(path.join(h.data, 'modules', '.downloads'))).toBe(false);
    expect(fs.existsSync(path.join(h.data, 'modules', '.cache'))).toBe(false);
  });

  it('installs a language server: its npm package and Node.js for modules, and no Python', async () => {
    const h = harness();
    const tgz = { url: 'https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz', sha256: SHA('d'), size: 4226827, dest: 'files', format: 'tar.gz' as const, strip: 1 };
    h.set({ plan: plan(h.catalogDir, { files: ['module.json'], lock: null, archives: [tgz], models: [], runtimes: ['node'], download_bytes: tgz.size }) });
    h.manager.install({ id: 'talk', models: [], acceptLicences: [] });
    const info = await h.done();
    expect(info.failures).toEqual({});
    const home = path.join(h.data, 'modules', 'talk', '1.0.0');
    expect(h.runs).toEqual([]); // no uv, no venv
    expect(JSON.parse(read(path.join(home, 'files', '.ael-archive.json'))).url).toBe(tgz.url);
    const runtimeDirs = fs.readdirSync(path.join(h.data, 'modules', '.runtime'));
    expect(runtimeDirs).toEqual([`node-${runtimeCatalog.workspace.node.version}`]);
    const marker = JSON.parse(read(path.join(h.data, 'modules', '.runtime', runtimeDirs[0]!, '.ael-runtime.json')));
    expect(marker).toMatchObject({ id: 'node', version: runtimeCatalog.workspace.node.version });
    expect(h.downloads.map((d) => new URL(d.url).hostname).sort()).toEqual(['nodejs.org', 'registry.npmjs.org']);
    expect(fs.existsSync(path.join(h.data, 'modules', 'talk', 'installed.json'))).toBe(true);
    // the Modules screen counts Node.js only until it is there
    expect(h.manager.missingRuntimeBytes(['node'])).toBe(0);
  });

  it('installs again without downloading, refreshes its own files, and drops models left out', async () => {
    const h = harness();
    h.manager.install({ id: 'talk', models: ['tiny', 'other'], acceptLicences: [] });
    await h.done();
    const base = path.join(h.data, 'modules', 'talk');
    h.downloads.length = 0;
    h.runs.length = 0;
    fs.writeFileSync(path.join(h.catalogDir, 'talk', 'runner.py'), 'print("v2")\n');
    h.set({
      plan: plan(h.catalogDir, {
        same_environment: true,
        installed: { id: 'talk', version: '1.0.0', variant: 'any', models: ['tiny', 'other'], accelerator: 'cpu', installed_at: '' },
        models: [plan(h.catalogDir).models[0]!],
        remove: { models: ['other/extra.bin'], home: [] },
      }),
    });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    const info = await h.done();
    expect(info.failures).toEqual({});
    expect(h.downloads).toEqual([]);
    expect(h.runs).toEqual([]);
    expect(read(path.join(base, '1.0.0', 'runner.py'))).toBe('print("v2")\n');
    expect(fs.existsSync(path.join(base, 'models', 'other', 'extra.bin'))).toBe(false);
    expect(fs.existsSync(path.join(base, 'models', 'tiny', 'model.bin'))).toBe(true);
    expect(JSON.parse(read(path.join(base, 'installed.json'))).models).toEqual(['tiny']);
    expect(Object.keys(JSON.parse(read(path.join(base, 'models', '.verified.json'))))).toEqual(['tiny/model.bin']);
  });

  it('hashes a changed model file again, and moves to a new version beside the old one', async () => {
    const h = harness();
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    await h.done();
    const base = path.join(h.data, 'modules', 'talk');
    fs.writeFileSync(path.join(base, 'models', 'tiny', 'model.bin'), 'changed on disk');
    h.downloads.length = 0;
    h.set({ plan: plan(h.catalogDir, { version: '1.1.0', models: [plan(h.catalogDir).models[0]!] }) });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    expect((await h.done()).failures).toEqual({});
    expect(h.downloads.map((d) => path.basename(d.dest))).toContain('model.bin');
    expect(fs.readdirSync(base).filter((n) => /^\d/.test(n))).toEqual(['1.1.0']);
    expect(JSON.parse(read(path.join(base, 'installed.json'))).version).toBe('1.1.0');
  }, 20_000); // two installs that hash every file: past 5 s on a slow macOS runner (main's CI on 106cae6)

  it('refuses when the disk is too small, the plan is bad or the module is in use, and says why', async () => {
    const h = harness();
    h.set({ free: 1000 });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    let info = await h.done();
    expect(info.failures.talk).toMatch(/^Talk needs 1\.1 GB free on the disk with AEL's data, and 0\.0 GB are free$/);
    expect(fs.existsSync(path.join(h.data, 'modules', 'talk', 'installed.json'))).toBe(false);

    h.set({ free: null, plan: plan(h.catalogDir, { source: '/tmp/elsewhere/talk' }) });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    info = await h.done();
    expect(info.failures.talk).toMatch(/outside the app's catalogue/);
    expect(h.downloads).toEqual([]);

    h.set({
      plan: plan(h.catalogDir),
      release: () => {
        throw new EngineRequestError('module_busy', 'the module is working on a call', 409);
      },
    });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    info = await h.done();
    expect(info.failures.talk).toBe('the module is working on a call');
  });

  it('runs one job at a time, and stops an install on request without calling it a failure', async () => {
    const h = harness();
    let unblock: () => void = () => undefined;
    let started: () => void = () => undefined;
    const downloading = new Promise<void>((resolve) => (started = resolve));
    h.set({
      download: (request) =>
        request.url.includes('model.bin')
          ? new Promise<void>((resolve, reject) => {
              started();
              unblock = resolve;
              request.signal?.addEventListener('abort', () => reject(new Error('paused')));
            })
          : Promise.resolve(),
    });
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    await downloading;
    expect(() => h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] })).toThrow(/talk is being installed/);
    expect(() => h.manager.remove('talk')).toThrow(ModulesError);
    const during = h.manager.cancel('talk');
    expect(during.jobs[0]?.message).toBe('Downloading model.bin');
    const info = await h.done();
    unblock();
    expect(info.failures).toEqual({});
    expect(fs.existsSync(path.join(h.data, 'modules', 'talk', 'installed.json'))).toBe(false);
  });

  it('removes a module after the engine releases it', async () => {
    const h = harness();
    h.manager.install({ id: 'talk', models: ['tiny'], acceptLicences: [] });
    await h.done();
    h.calls.length = 0;
    h.manager.remove('talk');
    expect((await h.done()).failures).toEqual({});
    expect(fs.existsSync(path.join(h.data, 'modules', 'talk'))).toBe(false);
    expect(h.calls[0]).toEqual({ method: 'POST', url: '/v1/modules/talk/release' });
    expect(() => h.manager.remove('../x')).toThrow(/there is no module/);
  });
});

describe('modulesHandlers', () => {
  it('install, remove and opening a licence need a click just before', async () => {
    const h = harness();
    await h.manager.info();
    const gate = new PresenceGate();
    const opened: string[] = [];
    const handlers = modulesHandlers(h.manager, gate, { warn: () => undefined }, (url) => opened.push(url));
    const sender = { sender: { id: 1 } } as Parameters<typeof handlers.modulesInfo>[0];
    expect(await handlers.modulesInstall(sender, { id: 'talk', models: ['tiny'], acceptLicences: [] })).toEqual({
      ok: false,
      error: { code: 'presence_required', message: 'Do it with a click or a key press on the button.' },
    });
    expect((await handlers.modulesRemove(sender, 'talk')).ok).toBe(false);
    expect((await handlers.modulesOpenLicence(sender, { id: 'talk', model: 'tiny' })).ok).toBe(false);
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(await handlers.modulesOpenLicence(sender, { id: 'talk', model: 'tiny' })).toEqual({ ok: true, value: null });
    expect(opened).toEqual(['https://example.com/mit']);
    gate.noteInput(1, { type: 'rawKeyDown', key: 'Enter' });
    const started = await handlers.modulesInstall(sender, { id: 'talk', models: ['tiny'], acceptLicences: [] });
    expect(started.ok && started.value.jobs[0]?.id).toBe('talk');
    await h.done();
    expect((await handlers.modulesInfo(sender, false)).ok).toBe(true);
  });
});

describe('modulesCatalogDir', () => {
  const exists = (dirs: string[]) => (dir: string) => dirs.includes(dir);
  it('is resources/modules when packaged, the checkout folder in development, or the test override', () => {
    const resources = path.resolve('/opt/AEL/resources');
    const app = path.resolve('/src/ael/app');
    expect(modulesCatalogDir({ packaged: true, resourcesPath: resources, appPath: app, env: {}, exists: exists([path.join(resources, 'modules')]) })).toBe(path.join(resources, 'modules'));
    expect(modulesCatalogDir({ packaged: false, resourcesPath: resources, appPath: app, env: {}, exists: exists([path.resolve('/src/ael/modules')]) })).toBe(path.resolve('/src/ael/modules'));
    const override = path.resolve('/tmp/catalog');
    expect(modulesCatalogDir({ packaged: false, resourcesPath: resources, appPath: app, env: { AEL_MODULES_DIR: override }, exists: exists([override]) })).toBe(override);
    // a packaged app ignores the override, and a missing folder gives null
    expect(modulesCatalogDir({ packaged: true, resourcesPath: resources, appPath: app, env: { AEL_MODULES_DIR: override }, exists: exists([override]) })).toBeNull();
    expect(modulesCatalogDir({ packaged: false, resourcesPath: resources, appPath: app, env: { AEL_MODULES_DIR: 'relative' }, exists: exists(['relative']) })).toBeNull();
  });
});
