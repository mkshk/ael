// The setup manager with every outside piece faked: the engine (doctor, policy), Ollama,
// PostgreSQL, downloads and archives. Real files: the state, secrets, markers and models folder.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { InstallRequest, Progress } from '../../../src/shared/setup';
import type { EngineClient } from '../../../src/main/engine/client';
import type { PresenceGrant } from '../../../src/main/presence';
import type { AppPaths } from '../../../src/main/paths';
import { modelCatalog } from '../../../src/main/setup/catalog';
import type { DownloadRequest } from '../../../src/main/setup/download';
import { isOwned } from '../../../src/main/setup/fs-util';
import { SetupManager, SetupError, type ManagerDeps } from '../../../src/main/setup/manager';
import { manifestPath, type OllamaLaunch, type OllamaService, type PullProgress } from '../../../src/main/setup/ollama';
import type { PostgresService } from '../../../src/main/setup/postgres';
import { SecretStore, type Cipher } from '../../../src/main/setup/secrets';
import { SetupStateStore } from '../../../src/main/setup/state';
import { readLog, tempDir, tempLog } from './helpers';

const plain: Cipher = {
  available: () => true,
  protected: () => true,
  encrypt: (v) => Buffer.from(v),
  decrypt: (b) => b.toString(),
};

const EXISTING = 'http://127.0.0.1:11434';
const NOW = new Date('2026-12-23T10:00:00Z');

function doctor(tier: 'T0' | 'T1', servers: { url: string; models: string[] }[]): unknown {
  return {
    schema: 'ael-doctor/1',
    os: { system: 'Linux', name: 'Ubuntu 24.04', version: '24.04', arch: 'x64', wsl: false },
    cpu: { model: 'CPU', cores: 8, threads: 16, avx2: true },
    memory: { total_bytes: 16e9, available_bytes: 12e9 },
    disk: { path: '/', total_bytes: 1e12, free_bytes: 5e11 },
    gpus: [],
    containers: { docker: { present: false, running: false, version: null }, podman: { present: false, version: null } },
    display: { server: 'none', xwayland: false },
    ollama: {
      binary: null,
      servers: servers.map((s) => ({ url: s.url, source: 'default', version: '0.40.25', models: s.models.map((name) => ({ name, size_bytes: 1, digest: 'x' })) })),
      not_probed: [],
    },
    tier: { id: tier, level: Number(tier[1]), accelerator: 'cpu', memory_bytes: 16e9, reason: 'test', describe: 'test machine' },
    warnings: [],
    took_ms: 1,
  };
}

/** The engine's doctor and policy endpoints. */
class FakeEngine {
  policy = '# my policy\n[permissions]\nallow = []\n';
  servers: { url: string; models: string[] }[] = [];
  doctorQueries: unknown[] = [];
  puts: { text: string; presence: unknown }[] = [];
  constructor(public tier: 'T0' | 'T1' = 'T0') {}
  client(): EngineClient {
    return {
      request: async (method: string, route: string, options: { query?: unknown; body?: { text: string }; presence?: unknown } = {}) => {
        if (method === 'GET' && route === '/v1/doctor') {
          this.doctorQueries.push(options.query ?? null);
          return doctor(this.tier, this.servers);
        }
        if (method === 'GET' && route === '/v1/policy') return { text: this.policy };
        if (method === 'PUT' && route === '/v1/policy') {
          this.puts.push({ text: options.body!.text, presence: options.presence });
          this.policy = options.body!.text;
          return {};
        }
        throw new Error(`unexpected ${method} ${route}`);
      },
    } as unknown as EngineClient;
  }
}

/** Ollama: an "own" server and the managed one. Managed pulls write a manifest like Ollama's. */
class FakeOllama {
  state: 'absent' | 'starting' | 'running' | 'stopped' | 'failed' = 'absent';
  lastError: string | null = null;
  servers = new Map<string, Set<string>>();
  pulls: string[] = [];
  warmed: string[] = [];
  launches: OllamaLaunch[] = [];
  stops = 0;
  hold: Promise<void> | null = null;
  /** Pinned digests in the manifests managed pulls write (false: a model changed upstream). */
  matching = true;
  private managed: { url: string; modelsDir: string } | null = null;

  async version(url: string): Promise<string | null> {
    return this.servers.has(url) ? '0.40.25' : null;
  }
  async models(url: string): Promise<string[]> {
    const models = this.servers.get(url);
    if (!models) throw new Error(`nothing at ${url}`);
    return [...models];
  }
  async start(launch: OllamaLaunch): Promise<string> {
    this.launches.push(launch);
    const url = `http://127.0.0.1:${launch.port}`;
    this.managed = { url, modelsDir: launch.modelsDir };
    if (!this.servers.has(url)) this.servers.set(url, new Set());
    this.state = 'running';
    return url;
  }
  async stop(): Promise<void> {
    this.stops++;
    if (this.state === 'running') this.state = 'stopped';
  }
  async pull(url: string, ref: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    this.pulls.push(ref);
    onProgress({ status: 'pulling', done: 5, total: 10 });
    if (this.hold) {
      await Promise.race([
        this.hold,
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
      ]);
    }
    this.servers.get(url)!.add(ref);
    if (this.managed?.url === url) {
      const entry = modelCatalog.models[ref]!;
      const file = manifestPath(this.managed.modelsDir, ref);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const layers = [
        { mediaType: 'application/vnd.ollama.image.model', digest: this.matching ? entry.weights : 'sha256:0' },
        { mediaType: 'application/vnd.docker.distribution.manifest.v2+json', digest: entry.manifest },
      ];
      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, layers }));
    }
  }
  async warm(_url: string, ref: string, kind: 'chat' | 'embed'): Promise<void> {
    this.warmed.push(`${ref} ${kind}`);
  }
}

class FakePostgres {
  state: 'absent' | 'starting' | 'running' | 'stopped' | 'failed' = 'absent';
  port: number | null = null;
  lastError: string | null = null;
  pgvector = false;
  initialized = false;
  calls: string[] = [];
  databases: { profile: string; password: string }[] = [];
  roots: string[] = [];
  async hasPgvector(): Promise<boolean> {
    return this.pgvector;
  }
  async addPgvector(root: string, from: string): Promise<void> {
    this.calls.push(`addPgvector ${path.basename(root)} ${path.basename(from)}`);
    this.pgvector = true;
  }
  isInitialized(): boolean {
    return this.initialized;
  }
  async init(_root: string, cluster: string, password: string): Promise<void> {
    this.calls.push(`init ${password.length}`);
    fs.mkdirSync(cluster, { recursive: true });
    this.initialized = true;
  }
  async start(root: string, _cluster: string, port: number): Promise<number> {
    this.calls.push(`start ${port}`);
    this.roots.push(root);
    this.state = 'running';
    this.port = port;
    return port;
  }
  async stop(): Promise<void> {
    this.calls.push('stop');
    this.state = 'stopped';
    this.port = null;
  }
  async ensureDatabase(_root: string, _port: number, _admin: string, profile: string, password: string): Promise<void> {
    this.databases.push({ profile, password });
  }
  async backup(_root: string, _port: number, profile: string, _password: string, dir: string, now: Date): Promise<string> {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${profile}-${now.toISOString().slice(0, 10)}.dump`);
    fs.writeFileSync(file, 'dump');
    return file;
  }
}

interface Rig {
  manager: SetupManager;
  engine: FakeEngine;
  ollama: FakeOllama;
  postgres: FakePostgres;
  paths: AppPaths;
  state: SetupStateStore;
  secrets: SecretStore;
  downloads: DownloadRequest[];
  restarts: number;
  emitted: Progress[];
  log: ReturnType<typeof tempLog>;
  free: { bytes: number | null };
  pgvector: { dir: string | null };
  restartFails: { value: boolean };
}

function rig(options: { tier?: 'T0' | 'T1'; platform?: NodeJS.Platform; arch?: string; now?: () => Date; profile?: () => string | null } = {}): Rig {
  const root = tempDir();
  const dataDir = path.join(root, 'data');
  const paths: AppPaths = {
    dataDir,
    settingsDir: path.join(dataDir, 'settings'),
    cacheDir: path.join(dataDir, 'cache'),
    logsDir: path.join(dataDir, 'logs'),
    electronDir: path.join(dataDir, 'settings', 'electron'),
  };
  fs.mkdirSync(paths.logsDir, { recursive: true });
  const pgvectorDir = path.join(root, 'pgvector');
  fs.mkdirSync(pgvectorDir);
  const engine = new FakeEngine(options.tier ?? 'T0');
  const ollama = new FakeOllama();
  const postgres = new FakePostgres();
  const state = new SetupStateStore(path.join(paths.settingsDir, 'setup.json'), () => NOW);
  const secrets = new SecretStore(path.join(paths.settingsDir, 'secrets.json'), plain);
  const downloads: DownloadRequest[] = [];
  const emitted: Progress[] = [];
  const log = tempLog(paths.logsDir);
  const free = { bytes: 1e12 as number | null };
  const pgvector = { dir: pgvectorDir as string | null };
  const restartFails = { value: false };
  let port = 52000;
  const r: Rig = { engine, ollama, postgres, paths, state, secrets, downloads, restarts: 0, emitted, log, free, pgvector, restartFails } as Rig;
  const deps: ManagerDeps = {
    paths,
    platform: options.platform ?? 'linux',
    arch: options.arch ?? 'x64',
    client: engine.client(),
    state,
    secrets,
    ollama: ollama as unknown as OllamaService,
    postgres: postgres as unknown as PostgresService,
    download: async (request) => {
      downloads.push(request);
      fs.mkdirSync(path.dirname(request.dest), { recursive: true });
      fs.writeFileSync(request.dest, 'archive');
      request.onProgress?.(request.size, request.size);
    },
    extract: async (archive, _format, dest) => {
      if (path.basename(archive).startsWith('ollama')) {
        fs.mkdirSync(path.join(dest, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(dest, 'bin', 'ollama'), '');
      } else {
        fs.mkdirSync(path.join(dest, 'postgresql-17.12.0-x86_64-unknown-linux-gnu', 'bin'), { recursive: true });
      }
    },
    freeBytes: () => free.bytes,
    freePort: async () => port++,
    pgvectorDir: () => pgvector.dir,
    restartEngine: async () => {
      r.restarts++;
      if (restartFails.value && r.restarts === 1) throw new Error('the engine did not come up');
    },
    log,
    emit: (progress) => emitted.push(progress),
    now: options.now ?? (() => NOW),
    ...(options.profile ? { profile: options.profile } : {}),
  };
  r.manager = new SetupManager(deps);
  return r;
}

/** Starts an install and waits for the run to end. */
async function install(r: Rig, request: InstallRequest): Promise<Progress> {
  await r.manager.install(request);
  await r.manager.installer.start();
  return r.manager.installer.progress();
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

const states = (progress: Progress): Record<string, string> => Object.fromEntries(progress.steps.map((s) => [s.id, s.state]));
const grant = { kind: 'click' } as unknown as PresenceGrant;

describe('SetupManager: plans', () => {
  it("proposes the tier's two plans for AEL's own Ollama, with sizes", async () => {
    const r = rig({ tier: 'T0' });
    r.engine.servers = [{ url: EXISTING, models: ['qwen3-embedding:0.6b-q8_0'] }];
    const proposal = await r.manager.proposal();
    expect(proposal.tier).toBe('T0');
    expect(proposal.target).toBe('linux-x64');
    expect(proposal.existingOllama).toEqual({ url: EXISTING, version: '0.40.25', models: ['qwen3-embedding:0.6b-q8_0'] });
    expect(proposal.minimal.items.map((i) => i.id)).toEqual(['ollama', 'model:qwen3:1.7b-q4_K_M', 'model:qwen3-embedding:0.6b-q8_0']);
    expect(proposal.recommended.items.map((i) => i.id)).toContain('postgres');
    const sum = proposal.minimal.items.reduce((s, i) => s + i.downloadBytes, 0);
    expect(proposal.minimal.downloadBytes).toBe(sum);
    expect(proposal.modelsDir).toBe(path.join(r.paths.dataDir, 'models'));
    expect(proposal.freeBytes).toBe(1e12);
    expect(r.engine.doctorQueries).toEqual([null]);
  });

  it("counts an existing Ollama's models as there, reading that server now, not the last scan", async () => {
    const r = rig();
    r.engine.servers = [{ url: EXISTING, models: [] }];
    r.ollama.servers.set(EXISTING, new Set(['qwen3-embedding:0.6b-q8_0']));
    await r.manager.proposal();
    const plan = await r.manager.plan({ choice: 'minimal', ollama: 'existing' });
    expect(plan.items.map((i) => [i.id, i.present])).toEqual([
      ['model:qwen3:1.7b-q4_K_M', false],
      ['model:qwen3-embedding:0.6b-q8_0', true],
    ]);
    expect(plan.downloadBytes).toBe(modelCatalog.models['qwen3:1.7b-q4_K_M']!.size_bytes);
  });

  it('refuses an existing Ollama when none runs, and custom roles a model cannot fill', async () => {
    const r = rig();
    await expect(r.manager.plan({ choice: 'minimal', ollama: 'existing' })).rejects.toMatchObject({ code: 'no_ollama' });
    await expect(r.manager.plan({ choice: 'custom', ollama: 'managed', roles: { default: 'qwen3-embedding:0.6b-q8_0', embed: 'qwen3:1.7b-q4_K_M' } })).rejects.toMatchObject({
      code: 'bad_plan',
    });
    await expect(r.manager.plan({ choice: 'custom', ollama: 'managed', roles: { embed: 'qwen3-embedding:0.6b-q8_0' } })).rejects.toBeInstanceOf(SetupError);
  });

  it('on a computer it cannot install on, plans only models for an existing Ollama', async () => {
    const r = rig({ platform: 'freebsd', arch: 'x64' });
    r.engine.servers = [{ url: EXISTING, models: [] }];
    r.ollama.servers.set(EXISTING, new Set());
    const proposal = await r.manager.proposal();
    expect(proposal.target).toBeNull();
    expect(proposal.recommended.items.some((i) => i.kind !== 'model')).toBe(false);
    await expect(r.manager.install({ choice: 'minimal', ollama: 'managed' })).rejects.toMatchObject({ code: 'unsupported' });
    const progress = await install(r, { choice: 'minimal', ollama: 'existing' });
    expect(progress.status).toBe('done');
  });

  it('moves the models folder only before models are installed there', async () => {
    const r = rig();
    const elsewhere = path.join(tempDir(), 'models');
    expect(r.manager.setModelsDir(elsewhere)).toBe(elsewhere);
    expect((await r.manager.proposal()).modelsDir).toBe(elsewhere);
    await install(r, { choice: 'minimal', ollama: 'managed' });
    expect(r.state.read().modelsDir).toBe(elsewhere);
    expect(fs.existsSync(manifestPath(elsewhere, 'qwen3:1.7b-q4_K_M'))).toBe(true);
    expect(() => r.manager.setModelsDir(path.join(tempDir(), 'other'))).toThrow(expect.objectContaining({ code: 'models_installed' }));
  });
});

describe('SetupManager: installs', () => {
  it("installs AEL's own Ollama, PostgreSQL and the models; a second run changes nothing", async () => {
    const r = rig();
    const first = await install(r, { choice: 'recommended', ollama: 'managed' });
    expect(first.error).toBeUndefined();
    expect(first.status).toBe('done');
    expect(states(first)).toEqual({
      space: 'done',
      'ollama-install': 'done',
      'ollama-start': 'done',
      'postgres-install': 'done',
      'postgres-init': 'done',
      'postgres-start': 'done',
      'postgres-database': 'done',
      'model:qwen3.5:4b-q4_K_M': 'done',
      'model:qwen2.5-coder:1.5b-instruct-q4_K_M': 'done',
      'model:qwen3-embedding:0.6b-q8_0': 'done',
      warm: 'done',
      store: 'done',
    });
    expect(r.downloads.map((d) => path.basename(d.dest))).toEqual(['ollama-linux-amd64.tar.zst', 'postgresql-17.12.0-x86_64-unknown-linux-gnu.tar.gz']);
    expect(r.downloads[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Archives go once unpacked; the install folders are AEL's (reset deletes them).
    expect(fs.readdirSync(path.join(r.paths.dataDir, 'downloads'))).toEqual(['.ael-owned']);
    expect(isOwned(path.join(r.paths.dataDir, 'bin'))).toBe(true);
    expect(r.postgres.calls).toEqual(['addPgvector postgresql-17.12.0-x86_64-unknown-linux-gnu pgvector', 'init 43', 'start 52001']);
    expect(r.postgres.databases).toEqual([{ profile: 'default', password: r.secrets.get('postgres.profile.default') }]);
    expect(r.ollama.launches[0]).toMatchObject({ port: 52000, binary: path.join(r.paths.dataDir, 'bin', 'ollama', '0.40.25', 'bin', 'ollama') });
    expect(r.ollama.warmed).toEqual(['qwen3.5:4b-q4_K_M chat', 'qwen2.5-coder:1.5b-instruct-q4_K_M chat', 'qwen3-embedding:0.6b-q8_0 embed']);
    expect(r.restarts).toBe(1);
    const details = Object.fromEntries(first.steps.map((s) => [s.id, s.detail]));
    expect(details).toMatchObject({
      'ollama-install': 'Downloaded, checked and unpacked',
      'postgres-install': 'Downloaded, checked and unpacked, with pgvector 1.0.0',
      warm: 'Loaded each of the 3 models once',
      store: 'The engine keeps runs in PostgreSQL now',
    });

    const state = r.state.read();
    expect(state).toMatchObject({ status: 'incomplete', tier: 'T0', choice: 'recommended', store: 'postgres' });
    expect(state.ollama).toEqual({ mode: 'managed', version: '0.40.25', port: 52000, url: null });
    expect(state.postgres).toMatchObject({ version: '17.12.0', initialized: true, databases: ['default'] });
    expect(state.models.every((m) => m.warmed)).toBe(true);
    const launch = r.manager.engineLaunch();
    expect(launch.store).toBe(`postgresql://ael_default:${r.secrets.get('postgres.profile.default')}@127.0.0.1:52001/ael_default?connect_timeout=10`);

    // Again, with everything running: every step skips, nothing downloads or pulls.
    const pulls = r.ollama.pulls.length;
    const second = await install(r, { choice: 'recommended', ollama: 'managed' });
    expect(second.status).toBe('done');
    expect(Object.values(states(second)).every((s) => s === 'skipped')).toBe(true);
    expect(r.downloads).toHaveLength(2);
    expect(r.ollama.pulls).toHaveLength(pulls);
    expect(r.restarts).toBe(1);
    expect(r.state.read().ollama.port).toBe(52000);
  });

  it('uses an existing Ollama: no runtime, only the missing models', async () => {
    const r = rig();
    r.engine.servers = [{ url: EXISTING, models: [] }];
    r.ollama.servers.set(EXISTING, new Set(['qwen3-embedding:0.6b-q8_0']));
    const progress = await install(r, { choice: 'minimal', ollama: 'existing' });
    expect(states(progress)).toEqual({
      space: 'done',
      'ollama-check': 'done',
      'model:qwen3:1.7b-q4_K_M': 'done',
      'model:qwen3-embedding:0.6b-q8_0': 'skipped',
      warm: 'done',
    });
    expect(r.ollama.pulls).toEqual(['qwen3:1.7b-q4_K_M']);
    expect(r.downloads).toEqual([]);
    expect(r.state.read().ollama).toEqual({ mode: 'existing', version: '0.40.25', port: null, url: EXISTING });
    expect(r.manager.engineLaunch()).toEqual({});
  });

  it('stops for a full disk, a missing pgvector, or a busy installer', async () => {
    const r = rig();
    r.free.bytes = 2e9;
    const full = await install(r, { choice: 'minimal', ollama: 'managed' });
    expect(full.status).toBe('failed');
    expect(full.error?.code).toBe('disk_full');
    expect(full.error?.message).toMatch(/needs \d+\.\d GB on the drive of .* which has 2\.0 GB free/);
    expect(r.downloads).toEqual([]);

    r.pgvector.dir = null;
    await expect(r.manager.install({ choice: 'recommended', ollama: 'managed' })).rejects.toMatchObject({ code: 'no_pgvector' });

    r.free.bytes = null; // unknown: not a reason to stop
    r.ollama.hold = new Promise(() => undefined);
    await r.manager.install({ choice: 'minimal', ollama: 'managed' });
    await expect(r.manager.install({ choice: 'minimal', ollama: 'managed' })).rejects.toMatchObject({ code: 'busy' });
    expect(() => r.manager.setModelsDir(tempDir())).toThrow(expect.objectContaining({ code: 'busy' }));
    r.manager.cancel();
    expect((await r.manager.installer.start().then(() => r.manager.installer.progress())).status).toBe('cancelled');
  });

  it('pauses during a pull and resumes where it stopped', async () => {
    const r = rig();
    r.ollama.hold = new Promise(() => undefined);
    await r.manager.install({ choice: 'minimal', ollama: 'managed' });
    await until(() => r.emitted.some((p) => p.steps.some((s) => s.id.startsWith('model:') && s.state === 'running' && s.bytesDone === 5)));
    r.manager.pause();
    await until(() => r.manager.installer.status === 'paused');
    const paused = states(r.manager.installer.progress());
    expect(paused['ollama-install']).toBe('done');
    expect(paused['model:qwen3:1.7b-q4_K_M']).toBe('paused');
    r.ollama.hold = null;
    r.manager.resume();
    await r.manager.installer.start();
    expect(r.manager.installer.progress().status).toBe('done');
    expect(r.downloads).toHaveLength(1);
    expect(r.ollama.pulls).toEqual(['qwen3:1.7b-q4_K_M', 'qwen3:1.7b-q4_K_M', 'qwen3-embedding:0.6b-q8_0']);
  });

  it('refuses a managed model whose manifest does not match the pinned digests', async () => {
    const r = rig();
    r.ollama.matching = false;
    const progress = await install(r, { choice: 'minimal', ollama: 'managed' });
    expect(progress.status).toBe('failed');
    expect(progress.error).toMatchObject({ code: 'unverified' });
    expect(r.state.read().models).toEqual([]);
  });

  it('stays on SQLite when the engine cannot use PostgreSQL', async () => {
    const r = rig();
    r.restartFails.value = true;
    const progress = await install(r, { choice: 'recommended', ollama: 'managed' });
    expect(progress.status).toBe('failed');
    expect(progress.error?.code).toBe('store_failed');
    expect(r.state.read().store).toBe('sqlite');
    expect(r.restarts).toBe(2);
    expect(r.manager.engineLaunch()).toEqual({});
  });
});

describe('SetupManager: policy, services, backups, reset', () => {
  it('proposes the [models] change and applies it only through applyPolicy with a grant', async () => {
    const r = rig();
    expect(await r.manager.policyChange()).toBeNull();
    await expect(r.manager.applyPolicy(grant)).rejects.toMatchObject({ code: 'nothing_to_apply' });
    await install(r, { choice: 'minimal', ollama: 'managed' });
    const change = await r.manager.policyChange();
    expect(change).toMatchObject({ before: null, applied: false });
    expect(change!.after).toContain('url = "http://127.0.0.1:52000"');
    expect(change!.after).toContain('default = "qwen3:1.7b-q4_K_M"');
    expect(change!.after).toContain('num_ctx = 4096');
    expect(r.engine.puts).toEqual([]);
    expect((await r.manager.view()).status).toBe('incomplete');

    await r.manager.applyPolicy(grant);
    expect(r.engine.puts).toHaveLength(1);
    expect(r.engine.puts[0]!.presence).toBe(grant);
    expect(r.engine.policy.startsWith('# my policy\n[permissions]\nallow = []\n')).toBe(true);
    expect(await r.manager.policyChange()).toMatchObject({ applied: true });
    expect(r.state.read().status).toBe('ready');
    expect(readLog(r.log)).toContain('applied in the app');

    // Running setup again finishes as ready on its own: the policy already says this.
    await install(r, { choice: 'minimal', ollama: 'managed' });
    expect(r.engine.puts).toHaveLength(1);
    expect(r.state.read().status).toBe('ready');
  });

  it('starts and stops the managed services, PostgreSQL only if it started', async () => {
    const r = rig();
    await r.manager.startServices();
    expect(r.ollama.launches).toEqual([]);
    expect(r.postgres.calls).toEqual([]);
    await r.manager.stopServices();
    expect(r.postgres.calls).toEqual([]);

    await install(r, { choice: 'recommended', ollama: 'managed' });
    await r.manager.stopServices();
    expect(r.postgres.calls.at(-1)).toBe('stop');
    expect(r.manager.engineLaunch()).toEqual({});
    r.postgres.calls = [];
    await r.manager.startServices();
    expect(r.ollama.launches.at(-1)).toMatchObject({ port: 52000 });
    expect(r.postgres.calls).toEqual([expect.stringMatching(/^start \d+$/)]);
    expect(r.manager.engineLaunch().store).toContain(`@127.0.0.1:${r.postgres.port}/`);
    await r.manager.stopServices();
  });

  it('starts the PostgreSQL that is installed, even when the catalog has a newer one', async () => {
    const r = rig();
    await install(r, { choice: 'recommended', ollama: 'managed' });
    await r.manager.stopServices();
    r.state.update((s) => void (s.postgres.version = '17.11.0'));
    await r.manager.startServices();
    expect(r.postgres.roots.at(-1)).toBe(path.join(r.paths.dataDir, 'bin', 'postgres', '17.11.0', 'postgresql-17.12.0-x86_64-unknown-linux-gnu'));
    await r.manager.stopServices();
  });

  it('backs up the profile database once a day', async () => {
    let now = NOW;
    const r = rig({ now: () => now });
    expect(await r.manager.backupIfDue()).toBeNull();
    await install(r, { choice: 'recommended', ollama: 'managed' });
    const file = await r.manager.backupIfDue();
    expect(file).toBe(path.join(r.paths.dataDir, 'profiles', 'default', 'backups', 'default-2026-12-23.dump'));
    expect(r.state.read().postgres.lastBackupAt).toBe(NOW.toISOString());
    now = new Date(NOW.getTime() + 60 * 60_000);
    expect(await r.manager.backupIfDue()).toBeNull();
    now = new Date(NOW.getTime() + 25 * 60 * 60_000);
    expect(await r.manager.backupIfDue()).toMatch(/default-2026-12-24\.dump$/);
  });

  it("gives each account its own database: on install, and when another account signs in later", async () => {
    const ADA = '3f1c2b9e-8d4a-4b6e-9f0a-1c2d3e4f5a6b';
    const BOB = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    let profile: string | null = ADA;
    const r = rig({ profile: () => profile });
    await install(r, { choice: 'recommended', ollama: 'managed' });
    expect(r.state.read().postgres.databases).toEqual([ADA]);
    expect(r.manager.engineLaunch().store).toContain(`/ael_${ADA.replace(/-/g, '_')}?`);
    // Bob signs in on the same computer: his database is made before the engine starts on his profile.
    profile = BOB;
    expect(r.manager.engineLaunch()).toEqual({});
    await r.manager.prepareProfile(BOB);
    expect(r.state.read().postgres.databases).toEqual([ADA, BOB]);
    expect(r.manager.engineLaunch().store).toContain(`/ael_${BOB.replace(/-/g, '_')}?`);
    await r.manager.prepareProfile(BOB);
    expect(r.postgres.databases.filter((d) => d.profile === BOB)).toHaveLength(1);
    // Nobody signed in: no store.
    profile = null;
    expect(r.manager.engineLaunch()).toEqual({});
    // Both are backed up.
    expect(await r.manager.backupIfDue()).toBe(path.join(r.paths.dataDir, 'profiles', BOB, 'backups', `${BOB}-2026-12-23.dump`));
    expect(fs.existsSync(path.join(r.paths.dataDir, 'profiles', ADA, 'backups'))).toBe(true);
  });

  it('leaves a new account on SQLite when runs are not in PostgreSQL', async () => {
    const r = rig({ profile: () => 'default' });
    await r.manager.prepareProfile('3f1c2b9e-8d4a-4b6e-9f0a-1c2d3e4f5a6b');
    expect(r.postgres.databases).toEqual([]);
  });

  it('describes setup for the screens', async () => {
    const r = rig();
    const fresh = await r.manager.view();
    expect(fresh).toMatchObject({ status: 'new', ollama: { mode: 'none', state: 'absent' }, postgres: { state: 'absent' }, models: [], store: 'sqlite', policy: null, secretsProtected: true });
    r.manager.skip();
    expect(r.state.read().status).toBe('skipped');
    await install(r, { choice: 'recommended', ollama: 'managed' });
    const view = await r.manager.view();
    expect(view.ollama).toEqual({ mode: 'managed', state: 'running', version: '0.40.25', url: 'http://127.0.0.1:52000', error: null });
    expect(view.postgres).toMatchObject({ state: 'running', version: '17.12.0' });
    expect(view.roles.map((x) => x.role)).toEqual(['default', 'coder', 'embed']);
    expect(view.models.find((m) => m.name === 'qwen3-embedding:0.6b-q8_0')).toEqual({ name: 'qwen3-embedding:0.6b-q8_0', sizeBytes: 639150858, warmed: true });
    expect(view.progress.status).toBe('done');
    r.manager.skip(); // only from new
    expect(r.state.read().status).toBe('incomplete');
  });

  it('reset stops the services and deletes what AEL made, keeping what it did not', async () => {
    const r = rig();
    await install(r, { choice: 'recommended', ollama: 'managed' });
    const mine = path.join(r.paths.dataDir, 'my-notes.txt');
    fs.writeFileSync(mine, 'keep me');
    const result = await r.manager.reset();
    expect(r.postgres.calls.at(-1)).toBe('stop');
    expect(r.ollama.stops).toBeGreaterThan(0);
    for (const gone of ['bin', 'pg', 'ollama', 'downloads']) expect(fs.existsSync(path.join(r.paths.dataDir, gone))).toBe(false);
    expect(fs.existsSync(path.join(r.paths.settingsDir, 'setup.json'))).toBe(false);
    expect(fs.existsSync(path.join(r.paths.settingsDir, 'secrets.json'))).toBe(false);
    expect(result.kept).toEqual([mine]);
    expect(r.state.read().status).toBe('new');
  });
});
