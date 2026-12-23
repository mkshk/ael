// Real provisioning, for CI (the "provision" job) and for a developer who asks for it:
// SetupManager downloads and unpacks the pinned Ollama and PostgreSQL for this OS, adds the
// pgvector that CI built (AEL_PGVECTOR_DIR), creates the cluster and the profile's database,
// starts the managed Ollama, pulls the smallest catalog model and checks it against its pin,
// warms it, then runs setup again (nothing may change), restarts the services, makes a backup,
// and resets. Only the engine is a stand-in: its doctor report and the policy file.
//
//   AEL_PROVISION_TEST=1 pnpm exec vitest run -c vitest.integration.config.mts
//
// with pgvector for this OS in app/build/pgvector (or AEL_PGVECTOR_DIR). It downloads about
// 2.5 GB on Linux and Windows (Ollama 1.8 GB, the model 0.64 GB) and 0.9 GB on macOS (Ollama
// 0.2 GB). Nothing is installed outside a temporary folder, which it deletes.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Progress } from '../../src/shared/setup';
import type { EngineClient } from '../../src/main/engine/client';
import { RotatingLog } from '../../src/main/log';
import { extract } from '../../src/main/setup/archive';
import { runtimeCatalog, targetOf } from '../../src/main/setup/catalog';
import { download, freeBytes, type FetchLike } from '../../src/main/setup/download';
import { isOwned } from '../../src/main/setup/fs-util';
import { SetupManager } from '../../src/main/setup/manager';
import { freePort, OllamaService, type JsonFetch } from '../../src/main/setup/ollama';
import { resolvePgvectorDir } from '../../src/main/setup/pgvector';
import { PostgresService } from '../../src/main/setup/postgres';
import { commandRunner } from '../../src/main/setup/run';
import { SecretStore, type Cipher } from '../../src/main/setup/secrets';
import { SetupStateStore } from '../../src/main/setup/state';

const enabled = process.env.AEL_PROVISION_TEST === '1';
const MODEL = 'qwen3-embedding:0.6b-q8_0';

const plainCipher: Cipher = {
  available: () => false,
  protected: () => false,
  encrypt: (v) => Buffer.from(v),
  decrypt: (b) => b.toString(),
};

/** The engine's doctor (tier T0 on a CI runner) and its policy file. */
function fakeEngine(state: { policy: string }): EngineClient {
  const doctor = {
    schema: 'ael-doctor/1',
    os: { system: process.platform, name: process.platform, version: null, arch: process.arch },
    cpu: { model: null, cores: os.cpus().length, threads: os.cpus().length, avx2: null },
    memory: { total_bytes: os.totalmem(), available_bytes: os.freemem() },
    disk: { path: os.tmpdir(), total_bytes: null, free_bytes: null },
    gpus: [],
    containers: { docker: { present: false, running: false, version: null }, podman: { present: false, version: null } },
    display: { server: 'none' },
    ollama: { binary: null, servers: [], not_probed: [] },
    tier: { id: 'T0', accelerator: 'cpu', reason: 'CI runner', describe: 'CPU only' },
    warnings: [],
  };
  return {
    request: async (method: string, route: string, options: { body?: { text: string } } = {}) => {
      if (route === '/v1/doctor') return doctor;
      if (route === '/v1/policy' && method === 'GET') return { text: state.policy };
      if (route === '/v1/policy' && method === 'PUT') {
        state.policy = options.body?.text ?? '';
        return {};
      }
      throw new Error(`unexpected engine request ${method} ${route}`);
    },
  } as unknown as EngineClient;
}

function until(manager: SetupManager, statuses: Progress['status'][], timeoutMs: number): Promise<Progress> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = (): void => {
      const progress = manager.installer.progress();
      if (statuses.includes(progress.status) && !manager.installer.busy) return resolve(progress);
      if (Date.now() - started > timeoutMs) return reject(new Error(`setup did not finish: ${JSON.stringify(progress, null, 1)}`));
      setTimeout(tick, 500);
    };
    tick();
  });
}

describe.skipIf(!enabled)('provisioning on this OS', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-provision-'));
  const dataDir = path.join(root, 'data');
  const paths = {
    dataDir,
    settingsDir: path.join(dataDir, 'settings'),
    cacheDir: path.join(dataDir, 'cache'),
    logsDir: path.join(dataDir, 'logs'),
    electronDir: path.join(dataDir, 'settings', 'electron'),
  };
  const log = new RotatingLog(path.join(paths.logsDir, 'app.log'));
  const engine = { policy: '[permissions]\n"filesystem.read" = []\n' };
  const restarts: number[] = [];
  const target = targetOf(process.platform, process.arch);
  const ollama = new OllamaService({
    spawn: (command, args, options) => spawn(command, args, options),
    fetch: ((url, init) => fetch(url, init)) as JsonFetch,
    log,
    serverLog: new RotatingLog(path.join(paths.logsDir, 'ollama.log')),
    platform: process.platform,
    env: process.env,
  });
  const postgres = new PostgresService({ run: commandRunner(), log, platform: process.platform, env: process.env });
  const manager = new SetupManager({
    paths,
    platform: process.platform,
    arch: process.arch,
    client: fakeEngine(engine),
    state: new SetupStateStore(path.join(paths.settingsDir, 'setup.json')),
    secrets: new SecretStore(path.join(paths.settingsDir, 'secrets.json'), plainCipher),
    ollama,
    postgres,
    download: (request) => download(request, ((url: string, init: Parameters<FetchLike>[1]) => fetch(url, init)) as unknown as FetchLike),
    extract: (archive, format, dest, signal) => extract(archive, format, dest, { signal }),
    freeBytes,
    freePort,
    pgvectorDir: () =>
      resolvePgvectorDir({
        packaged: false,
        resourcesPath: '',
        appPath: path.resolve(__dirname, '..', '..'),
        env: process.env,
        target,
        pgvectorVersion: runtimeCatalog.pgvector.version,
        postgresMajor: runtimeCatalog.postgres.major,
      }),
    restartEngine: async () => void restarts.push(Date.now()),
    log,
    emit: () => {},
  });
  const request = { choice: 'custom' as const, ollama: 'managed' as const, roles: { default: MODEL, embed: MODEL }, postgres: true };

  afterAll(async () => {
    await manager.stopServices().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('installs Ollama, PostgreSQL with pgvector, and a model', { timeout: 30 * 60_000 }, async () => {
    expect(target, 'this OS and CPU are a catalog target').not.toBeNull();
    expect(manager.engineLaunch()).toEqual({});
    await manager.proposal();
    await manager.install(request);
    const progress = await until(manager, ['done', 'failed', 'cancelled'], 25 * 60_000);
    expect(progress.error, JSON.stringify(progress.error)).toBeUndefined();
    expect(progress.status).toBe('done');
    expect(Object.fromEntries(progress.steps.map((s) => [s.id, s.state]))).toEqual({
      space: 'done',
      'ollama-install': 'done',
      'ollama-start': 'done',
      'postgres-install': 'done',
      'postgres-init': 'done',
      'postgres-start': 'done',
      'postgres-database': 'done',
      [`model:${MODEL}`]: 'done',
      warm: 'done',
      store: 'done',
    });
    expect(restarts).toHaveLength(1);
    for (const owned of ['bin', 'pg', 'ollama', 'models']) expect(isOwned(path.join(dataDir, owned)), owned).toBe(true);
    expect(fs.readdirSync(path.join(dataDir, 'downloads'))).toEqual(['.ael-owned']); // archives deleted once unpacked
  });

  it('gives the engine a working store URL, with pgvector, under the profile role', { timeout: 120_000 }, async () => {
    const { store } = manager.engineLaunch();
    expect(store).toMatch(/^postgresql:\/\/ael_default:[A-Za-z0-9_-]{43}@127\.0\.0\.1:\d+\/ael_default\?connect_timeout=10$/);
    const psql = path.join(dataDir, 'bin', 'postgres', runtimeCatalog.postgres.version, runtimeCatalog.postgres.targets[target!].root, 'bin', process.platform === 'win32' ? 'psql.exe' : 'psql');
    const url = new URL(store!);
    const result = await commandRunner()(psql, ['-h', '127.0.0.1', '-p', url.port, '-U', 'ael_default', '-d', 'ael_default', '-X', '-A', '-t', '-c',
      "SELECT extversion, '[1,2,3]'::vector <-> '[1,2,4]'::vector FROM pg_extension WHERE extname = 'vector'"], {
      env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) } as Record<string, string>,
      timeoutMs: 60_000,
    });
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(`${runtimeCatalog.pgvector.version}|1`);
  });

  it('applies the model settings, then a second run changes nothing', { timeout: 10 * 60_000 }, async () => {
    const change = await manager.policyChange();
    expect(change?.applied).toBe(false);
    expect(change?.after).toContain(`embed = { model = "${MODEL}", options = {} }`);
    await manager.applyPolicy({} as never);
    expect((await manager.view()).status).toBe('ready');
    const policy = engine.policy;
    expect(policy).toContain('[permissions]');

    await manager.install(request);
    const progress = await until(manager, ['done', 'failed', 'cancelled'], 5 * 60_000);
    expect(progress.status).toBe('done');
    const ran = progress.steps.filter((s) => s.state !== 'skipped').map((s) => s.id);
    expect(ran).toEqual([]);
    expect(restarts).toHaveLength(1);
    expect(engine.policy).toBe(policy);
    expect((await manager.view()).status).toBe('ready');
  });

  it('stops and starts the services, and backs the database up', { timeout: 5 * 60_000 }, async () => {
    await manager.stopServices();
    expect(ollama.state).toBe('stopped');
    expect(postgres.state).toBe('stopped');
    await manager.startServices();
    expect(postgres.state).toBe('running');
    await expect.poll(() => ollama.state, { timeout: 60_000, interval: 500 }).toBe('running');
    const backup = await manager.backupIfDue();
    expect(backup).not.toBeNull();
    expect(fs.statSync(backup!).size).toBeGreaterThan(0);
    expect(await manager.backupIfDue()).toBeNull(); // one a day
  });

  it('reset leaves nothing of AEL behind', { timeout: 5 * 60_000 }, async () => {
    const result = await manager.reset();
    expect(result.kept).toEqual([]);
    expect(ollama.state).toBe('stopped');
    const left = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
    // The settings folder stays until the app exits: Electron's profile is in it.
    expect(left.filter((n) => n !== 'settings')).toEqual([]);
    expect(fs.readdirSync(paths.settingsDir)).toEqual([]);
  });
});
