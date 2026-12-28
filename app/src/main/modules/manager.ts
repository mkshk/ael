// The Modules screen (docs/modules.md; docs/decisions/0016): optional speech, voice, image, video and
// OCR modules, installed on request into <data>/modules/.
//
// - The engine decides: which modules and models fit this computer (GET /v1/modules) and exactly what an
//   install downloads (POST /v1/modules/<id>/plan, from the manifests the app ships in modules/). This
//   file only carries the plan out, and checks it on the way: every path stays inside its folder, every
//   file is pinned by SHA-256, and the module's own files come from the app's own catalogue folder.
// - Downloads go through setup's downloader (resumable, SHA-256-checked, allowlisted hosts). Python
//   packages come through uv from the lock the plan names: wheels only, every one hash-checked
//   (--require-hashes), no dependency resolution at install time (--no-deps).
// - Python and uv for modules are the app's pinned ones (catalog/runtimes.json, "workspace"), in
//   <data>/modules/.runtime/, apart from the Workspace's: removing a Workspace runtime must not break a module.
// - An install writes <data>/modules/<id>/installed.json last: until then the engine does not see it.
//   An update builds the new version beside the old one, which keeps working until the switch.
// - Before it changes or removes a module, this asks the engine to release it (POST /v1/modules/<id>/release),
//   which stops its server and refuses while a run is using it.
// - Installing, changing the models of and removing a module each need a click or key press just before.
// - Nothing goes system-wide; nothing needs administrator rights; nothing touches PATH.
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { IpcResult } from '../../shared/ipc';
import {
  FitStateSchema,
  MODULE_ID,
  type ModuleInfo,
  type ModuleInstall,
  type ModuleJob,
  type ModuleLicence,
  type ModulesInfo,
} from '../../shared/modules';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import type { ArchiveFormat } from '../setup/archive';
import type { RuntimeCatalog, Target } from '../setup/catalog';
import type { DownloadRequest } from '../setup/download';
import { ensureOwnedDir, writePrivate } from '../setup/fs-util';

export const INSTALL_SCHEMA = 'ael-module-install/1';
const RUNTIME_MARKER = '.ael-runtime.json';
const ARCHIVE_MARKER = '.ael-archive.json';
const VERIFIED = '.verified.json';
/** Kept free beyond what an install needs. */
const MARGIN_BYTES = 1 << 30;
const PROGRESS_EVERY_MS = 250;

export class ModulesError extends Error {
  constructor(
    readonly code: 'unavailable' | 'busy' | 'disk' | 'bad_plan' | 'failed' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ModulesError';
  }
}

// ---------------------------------------------------------------- what the engine says

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const EngineFit = z.object({ state: FitStateSchema, variant: z.string().nullable(), reasons: z.array(z.string()) });
const EngineModel = z.object({
  id: z.string().regex(MODULE_ID),
  name: z.string(),
  summary: z.string(),
  capabilities: z.array(z.string()),
  default: z.boolean(),
  verified: z.boolean(),
  licence: z.object({ name: z.string(), url: z.string() }),
  accept_licence: z.boolean(),
  download_bytes: z.number().int().nonnegative(),
  fit: EngineFit,
  installed: z.boolean(),
});
const EngineInstalled = z.object({
  id: z.string(),
  version: z.string(),
  variant: z.string(),
  models: z.array(z.string().regex(MODULE_ID)),
  accelerator: z.string(),
  installed_at: z.string(),
});
const EngineModule = z.object({
  id: z.string().regex(MODULE_ID),
  version: z.string(),
  name: z.string(),
  summary: z.string(),
  description: z.string(),
  capabilities: z.array(z.string()),
  components: z.array(z.object({ name: z.string(), licence: z.string(), url: z.string() })),
  fit: EngineFit,
  runtime: z.enum(['job', 'server', 'lsp']),
  accelerator: z.string().nullable(),
  download_bytes: z.number().int().nonnegative(),
  runtimes: z.array(z.literal('node')).default([]),
  languages: z.array(z.string()).default([]),
  models: z.array(EngineModel),
  installed: EngineInstalled.nullable(),
  update: z.boolean(),
  running: z.boolean().default(false),
  busy: z.boolean().default(false),
});
const EngineView = z.object({
  machine: z.object({
    target: z.string().nullable(),
    accelerator: z.string(),
    gpu: z.string(),
    vram_gb: z.number(),
    memory_gb: z.number(),
    ram_gb: z.number(),
    free_disk_bytes: z.number().nullable(),
  }),
  modules: z.array(EngineModule),
  errors: z.array(z.string()),
});

const Pinned = z.object({
  url: z.string().startsWith('https://'),
  sha256: sha,
  size: z.number().int().positive(),
  dest: z.string(),
  format: z.literal('tar.gz').optional(),
  strip: z.number().int().min(0).max(4).optional(),
});
type PinnedFile = z.infer<typeof Pinned>;
export const PlanSchema = z.object({
  id: z.string().regex(MODULE_ID),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string(),
  variant: z.string().regex(MODULE_ID),
  accelerator: z.string(),
  source: z.string().nullable(),
  files: z.array(z.string()).min(1),
  /** null for a language server (runtime lsp): it installs no Python packages, only its archives. */
  lock: z
    .object({
      file: z.string(),
      index: z.string().startsWith('https://'),
      extra_index: z.array(z.string().startsWith('https://')),
      download_bytes: z.number().int().nonnegative(),
      packages: z.number().int().nonnegative(),
    })
    .nullable(),
  archives: z.array(Pinned),
  /** Runtimes for modules besides Python and uv: Node.js, for a language server that runs on it. */
  runtimes: z.array(z.literal('node')).default([]),
  models: z.array(z.object({ id: z.string().regex(MODULE_ID), name: z.string(), files: z.array(Pinned), custom_nodes: z.array(Pinned) })),
  download_bytes: z.number().int().nonnegative(),
  remove: z.object({ models: z.array(z.string()), home: z.array(z.string()) }),
  installed: EngineInstalled.nullable(),
  same_environment: z.boolean(),
});
export type Plan = z.infer<typeof PlanSchema>;

/** The package indexes a lock may name: PyPI and the PyTorch index (engine/src/ael/modules/manifest.py). */
const INDEX_PREFIXES = ['https://pypi.org/simple', 'https://download.pytorch.org/whl/'];

/** A relative path that stays inside its folder: no root, no drive, no `..`, forward slashes only. */
export function safeRelative(p: string): boolean {
  if (!p || p.length > 300 || p.includes('\\') || p.includes('\0') || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function inside(root: string, rel: string): string {
  if (!safeRelative(rel)) throw new ModulesError('bad_plan', `the install plan names an unsafe path: ${rel}`);
  return path.join(root, ...rel.split('/'));
}

/** Checks what the engine planned before anything is downloaded. */
export function checkPlan(plan: Plan, catalogDir: string | null): string {
  if (!catalogDir) throw new ModulesError('unavailable', 'this copy of AEL has no module catalogue');
  const source = path.join(catalogDir, plan.id);
  if (!plan.source || path.resolve(plan.source) !== path.resolve(source)) {
    throw new ModulesError('bad_plan', `the install plan reads ${plan.id} from outside the app's catalogue`);
  }
  for (const f of [...plan.files, ...(plan.lock ? [plan.lock.file] : []), ...plan.remove.models, ...plan.remove.home]) inside(source, f);
  for (const p of [...plan.archives, ...plan.models.flatMap((m) => [...m.files, ...m.custom_nodes])]) inside(source, p.dest);
  for (const a of [...plan.archives, ...plan.models.flatMap((m) => m.custom_nodes)]) {
    if (!a.format) throw new ModulesError('bad_plan', `the archive for ${a.dest} has no format`);
  }
  for (const index of plan.lock ? [plan.lock.index, ...plan.lock.extra_index] : []) {
    if (!INDEX_PREFIXES.some((prefix) => index.startsWith(prefix))) throw new ModulesError('bad_plan', `the lock names an unknown package index: ${index}`);
  }
  return source;
}

/** Bytes an install needs free: wheels in uv's cache and unpacked, archives unpacked, model files not there yet. */
export function bytesNeeded(plan: Plan, present: (file: PinnedFile) => boolean, runtimeBytes = 0): number {
  const packages = plan.same_environment ? 0 : (plan.lock?.download_bytes ?? 0) * 3 + plan.archives.reduce((n, a) => n + a.size * 4, 0);
  const files = plan.models.flatMap((m) => m.files).filter((f) => !present(f)).reduce((n, f) => n + f.size, 0);
  const nodes = plan.models.flatMap((m) => m.custom_nodes).reduce((n, a) => n + a.size * 4, 0);
  return packages + files + nodes + runtimeBytes * 4 + MARGIN_BYTES;
}

/** uv's lines while it installs: `Downloading torch (861.2MiB)` and ` Downloaded torch`. */
export function parseUvLine(line: string): { downloading?: { name: string; bytes: number }; downloaded?: string } | null {
  const start = /^\s*Downloading (\S+) \(([\d.]+)(B|KiB|MiB|GiB)\)/.exec(line);
  if (start) {
    const scale = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }[start[3] as 'B' | 'KiB' | 'MiB' | 'GiB'];
    return { downloading: { name: start[1]!, bytes: Math.round(Number(start[2]) * scale) } };
  }
  const done = /^\s*Downloaded (\S+)\s*$/.exec(line);
  return done ? { downloaded: done[1]! } : null;
}

const PASS_ENV = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

/** uv's environment: the few variables it needs from the app's, none of the keys or tokens, and its own settings. */
export function uvEnv(env: Record<string, string | undefined>, cacheDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && PASS_ENV.has(key.toUpperCase())) out[key] = value;
  return { ...out, UV_CACHE_DIR: cacheDir, UV_PYTHON_DOWNLOADS: 'never', UV_NO_CONFIG: '1', NO_COLOR: '1' };
}

// ---------------------------------------------------------------- the manager

export interface RunResult {
  code: number | null;
  tail: string;
}

export interface ModulesDeps {
  dataDir: string;
  /** The app's module manifests (resources/modules when packaged, the checkout's modules/ in development). */
  catalogDir: string | null;
  platform: NodeJS.Platform;
  target: Target | null;
  runtimes: RuntimeCatalog['workspace'];
  client: { request(method: 'GET' | 'POST', path: string, options?: { body?: unknown; query?: Record<string, string>; timeoutMs?: number }): Promise<unknown> };
  download(request: DownloadRequest): Promise<void>;
  extract(archive: string, format: ArchiveFormat, dest: string, options: { signal?: AbortSignal; strip?: number }): Promise<void>;
  /** Runs uv: each output line goes to `onLine`. */
  run?(command: string, args: string[], options: { env: Record<string, string>; signal: AbortSignal; onLine(line: string): void }): Promise<RunResult>;
  freeBytes(dir: string): number | null;
  emit(info: ModulesInfo): void;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

interface Job {
  state: ModuleJob;
  controller: AbortController;
}

export class ModulesManager {
  private job: Job | null = null;
  private readonly failures = new Map<string, string>();
  private last: ModulesInfo | null = null;
  private lastEmit = 0;

  constructor(private readonly deps: ModulesDeps) {}

  get root(): string {
    return path.join(this.deps.dataDir, 'modules');
  }

  private jobs(): ModuleJob[] {
    return this.job ? [{ ...this.job.state }] : [];
  }

  private snapshot(): ModulesInfo {
    const base = this.last ?? { available: false, machine: null, modules: [], errors: [] };
    return { ...base, jobs: this.jobs(), failures: Object.fromEntries(this.failures) };
  }

  /** What the Modules screen shows; `refresh` probes the machine again (a new GPU, a new driver). */
  async info(refresh = false): Promise<ModulesInfo> {
    let raw: unknown;
    try {
      raw = await this.deps.client.request('GET', '/v1/modules', { ...(refresh ? { query: { refresh: '1' } } : {}), timeoutMs: 60_000 });
    } catch (error) {
      if (error instanceof EngineRequestError && !['engine_unavailable', 'network'].includes(error.code)) throw error;
      this.last = { available: false, machine: null, modules: [], errors: [], jobs: [], failures: {} };
      return this.snapshot();
    }
    const view = EngineView.parse(raw);
    this.last = {
      available: true,
      machine: {
        target: view.machine.target,
        accelerator: view.machine.accelerator,
        gpu: view.machine.gpu,
        vramGb: view.machine.vram_gb,
        memoryGb: view.machine.memory_gb,
        ramGb: view.machine.ram_gb,
        freeDiskBytes: view.machine.free_disk_bytes,
      },
      modules: view.modules.map((m) => toModule(m, this.missingRuntimeBytes(m.runtimes))),
      errors: view.errors,
      jobs: [],
      failures: {},
    };
    return this.snapshot();
  }

  private changed(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmit < PROGRESS_EVERY_MS) return;
    this.lastEmit = now;
    this.deps.emit(this.snapshot());
  }

  private async refreshAndEmit(): Promise<void> {
    try {
      await this.info();
    } catch (error) {
      this.deps.log.warn('modules', `could not read the modules from the engine: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.changed(true);
  }

  private start(id: string, kind: ModuleJob['kind'], work: (job: Job) => Promise<void>): ModulesInfo {
    if (this.job) throw new ModulesError('busy', `${this.job.state.id} is being ${this.job.state.kind === 'remove' ? 'removed' : 'installed'}: wait for it, or stop it`);
    const job: Job = {
      controller: new AbortController(),
      state: { id, kind, phase: 'planning', message: kind === 'remove' ? 'Removing' : 'Preparing', fraction: null, doneBytes: 0, totalBytes: 0 },
    };
    this.job = job;
    this.failures.delete(id);
    void work(job)
      .then(() => this.deps.log.info('modules', `${kind === 'remove' ? 'removed' : 'installed'} the ${id} module`))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (job.controller.signal.aborted) {
          this.deps.log.info('modules', `stopped ${kind === 'remove' ? 'removing' : 'installing'} the ${id} module`);
        } else {
          this.failures.set(id, message);
          this.deps.log.warn('modules', `could not ${kind} the ${id} module: ${message}`);
        }
      })
      .finally(() => {
        this.job = null;
        void this.refreshAndEmit();
      });
    this.changed(true);
    return this.snapshot();
  }

  private step(job: Job, phase: ModuleJob['phase'], message: string, fraction: number | null = null): void {
    if (job.controller.signal.aborted) throw new ModulesError('failed', 'stopped');
    job.state = { ...job.state, phase, message, fraction };
    this.changed(true);
  }

  /** Installs `request.id` with exactly `request.models` (adding and dropping models as needed). */
  install(request: ModuleInstall): ModulesInfo {
    return this.start(request.id, 'install', async (job) => {
      const raw = await this.deps.client.request('POST', `/v1/modules/${request.id}/plan`, {
        body: { models: request.models, accept_licences: request.acceptLicences },
        timeoutMs: 60_000,
      });
      const plan = PlanSchema.parse(raw);
      if (plan.id !== request.id) throw new ModulesError('bad_plan', 'the engine planned another module');
      await this.carryOut(plan, job);
    });
  }

  /** Removes a module: its environment, its models and its working files. */
  remove(id: string): ModulesInfo {
    if (!MODULE_ID.test(id)) throw new ModulesError('not_found', `there is no module ${id}`);
    return this.start(id, 'remove', async (job) => {
      await this.release(id);
      const base = path.join(this.root, id);
      fs.rmSync(path.join(base, 'installed.json'), { force: true });
      this.step(job, 'finishing', 'Deleting its files');
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    });
  }

  /** Stops an install; what was downloaded stays for next time. Removing cannot be stopped. */
  cancel(id: string): ModulesInfo {
    if (this.job?.state.id === id && this.job.state.kind === 'install') this.job.controller.abort();
    return this.snapshot();
  }

  /** Stops the module's server (ComfyUI) to give its memory back. */
  async stop(id: string): Promise<ModulesInfo> {
    await this.release(id);
    return this.info();
  }

  stopAll(): void {
    this.job?.controller.abort();
  }

  /** The licence page of a model or a component, from the manifests as the engine last read them. */
  licenceUrl(licence: ModuleLicence): string {
    const module = this.last?.modules.find((m) => m.id === licence.id);
    const url = licence.model
      ? module?.models.find((m) => m.id === licence.model)?.licence.url
      : module?.components.find((c) => c.name === licence.component)?.url;
    if (!url || !url.startsWith('https://')) throw new ModulesError('not_found', 'there is no such licence');
    return url;
  }

  private async release(id: string): Promise<void> {
    try {
      await this.deps.client.request('POST', `/v1/modules/${id}/release`, { timeoutMs: 30_000 });
    } catch (error) {
      if (error instanceof EngineRequestError && error.code === 'no_module') return;
      if (error instanceof EngineRequestError && error.code === 'module_busy') throw new ModulesError('busy', error.message);
      throw error;
    }
  }

  // ------------------------------------------------------------ an install, step by step

  private async carryOut(plan: Plan, job: Job): Promise<void> {
    const signal = job.controller.signal;
    const source = checkPlan(plan, this.deps.catalogDir);
    ensureOwnedDir(this.root);
    const base = path.join(this.root, plan.id);
    const home = path.join(base, plan.version);
    const modelsDir = path.join(base, 'models');
    fs.mkdirSync(modelsDir, { recursive: true, mode: 0o700 });
    const verified = readVerified(modelsDir);
    const present = (f: PinnedFile) => isVerified(verified, modelsDir, f);
    const lock = plan.lock;
    // a language server (no lock) has no Python environment: its version folder is what it installed
    const fresh = !plan.same_environment || !fs.existsSync(lock ? venvPython(home, this.deps.platform) : path.join(home, 'module.json'));

    const free = this.deps.freeBytes(this.root);
    const need = bytesNeeded({ ...plan, same_environment: !fresh }, present, this.missingRuntimeBytes(plan.runtimes));
    if (free !== null && free < need) {
      throw new ModulesError('disk', `${plan.name} needs ${gb(need)} GB free on the disk with AEL's data, and ${gb(free)} GB are free`);
    }

    // Stop the module's server, if it runs, before its files change; refused while a run uses it.
    await this.release(plan.id);

    let runtimes: Record<string, string> | null = null;
    if (fresh) {
      if (lock) {
        this.step(job, 'runtime', 'Getting Python for modules');
        runtimes = await this.ensureRuntimes(['python', 'uv'], signal);
      }
      if (plan.installed && plan.installed.version === plan.version) fs.rmSync(path.join(base, 'installed.json'), { force: true });
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    }
    // The module's own files (its manifest, runner, graphs and lock) are small: copied at every install, so
    // an app update that changes them reaches an installed copy of the same version too.
    for (const rel of plan.files) {
      const to = inside(home, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(inside(source, rel), to);
    }
    if (fresh) {
      if (lock && runtimes) await this.installPackages(plan, job, { python: runtimes.python!, uv: runtimes.uv!, home, lock: inside(source, lock.file) });
      for (const archive of plan.archives) await this.unpack(archive, home, job);
    }
    if (plan.runtimes.includes('node')) {
      // Node.js for modules, apart from the Workspace's; the engine finds it there (ael.modules.modules_node)
      this.step(job, 'runtime', 'Getting Node.js for modules');
      await this.ensureRuntimes(['node'], signal);
    }

    // Model files and custom nodes: kept across versions, fetched only when missing or changed.
    const files = plan.models.flatMap((m) => m.files);
    const todo = files.filter((f) => !present(f));
    job.state.totalBytes = todo.reduce((n, f) => n + f.size, 0);
    job.state.doneBytes = 0;
    let before = 0;
    for (const file of files) {
      const dest = inside(modelsDir, file.dest);
      if (present(file)) continue;
      // A file already there (left by an install that stopped part way) is hashed, not fetched again.
      const verb = fs.existsSync(dest) ? 'Checking' : 'Downloading';
      this.step(job, 'files', `${verb} ${path.basename(file.dest)}`, job.state.totalBytes ? before / job.state.totalBytes : null);
      await this.deps.download({
        url: file.url,
        sha256: file.sha256,
        size: file.size,
        dest,
        signal,
        onProgress: (done) => {
          job.state.doneBytes = before + done;
          job.state.fraction = job.state.totalBytes ? Math.min(1, job.state.doneBytes / job.state.totalBytes) : null;
          this.changed();
        },
      });
      before += file.size;
      const stat = fs.statSync(dest);
      verified[file.dest] = { sha256: file.sha256, size: stat.size, mtimeMs: stat.mtimeMs };
      writeVerified(modelsDir, verified);
    }
    for (const node of plan.models.flatMap((m) => m.custom_nodes)) await this.unpack(node, home, job);

    // Models left out: their files go (unless a kept model shares them).
    for (const rel of plan.remove.models) {
      fs.rmSync(inside(modelsDir, rel), { force: true });
      delete verified[rel];
    }
    writeVerified(modelsDir, verified);
    for (const rel of plan.remove.home) fs.rmSync(inside(home, rel), { recursive: true, force: true });

    this.step(job, 'finishing', 'Finishing');
    const record = {
      schema: INSTALL_SCHEMA,
      id: plan.id,
      version: plan.version,
      variant: plan.variant,
      models: plan.models.map((m) => m.id),
      installed_at: (this.deps.now?.() ?? new Date()).toISOString(),
    };
    writePrivate(path.join(base, 'installed.json'), `${JSON.stringify(record, null, 2)}\n`);
    // Other versions, the downloaded archives and uv's cache are no longer needed.
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name) && entry.name !== plan.version) {
        fs.rmSync(path.join(base, entry.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      }
    }
    fs.rmSync(path.join(this.root, '.downloads'), { recursive: true, force: true });
    fs.rmSync(path.join(this.root, '.cache'), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    await this.release(plan.id).catch(() => undefined); // the engine forgets what it cached about the old install
  }

  /** The bytes still to download for these runtimes for modules (none when they are there). */
  missingRuntimeBytes(ids: readonly 'node'[]): number {
    const target = this.deps.target;
    if (!target) return 0;
    let n = 0;
    for (const id of ids) {
      const entry = this.deps.runtimes[id];
      const spec = entry.targets[target];
      if (!spec) continue;
      const dir = path.join(this.root, '.runtime', `${id}-${entry.version}`);
      if (!runtimeMatches(dir, id, entry.version, spec.sha256) || !fs.existsSync(path.join(dir, ...spec.binary.split('/')))) n += spec.size_bytes;
    }
    return n;
  }

  private async ensureRuntimes(ids: readonly ('python' | 'uv' | 'node')[], signal: AbortSignal): Promise<Record<string, string>> {
    const target = this.deps.target;
    if (!target) throw new ModulesError('unavailable', 'modules are not available for this computer');
    const out: Record<string, string> = {};
    for (const id of ids) {
      const entry = this.deps.runtimes[id];
      const spec = entry.targets[target];
      if (!spec) throw new ModulesError('unavailable', `no ${id} for ${target}`);
      const dir = path.join(this.root, '.runtime', `${id}-${entry.version}`);
      const binary = path.join(dir, ...spec.binary.split('/'));
      if (!runtimeMatches(dir, id, entry.version, spec.sha256) || !fs.existsSync(binary)) {
        const downloads = path.join(this.root, '.downloads');
        const archive = path.join(downloads, spec.asset);
        await this.deps.download({ url: spec.url, sha256: spec.sha256, size: spec.size_bytes, dest: archive, signal });
        const staging = path.join(this.root, '.runtime', `.staging-${id}`);
        fs.rmSync(staging, { recursive: true, force: true });
        await this.deps.extract(archive, spec.format, staging, { signal });
        const unpacked = spec.root === '.' ? staging : path.join(staging, ...spec.root.split('/'));
        if (!fs.existsSync(path.join(unpacked, ...spec.binary.split('/')))) throw new ModulesError('failed', `${spec.asset} has no ${spec.binary}`);
        fs.writeFileSync(path.join(unpacked, RUNTIME_MARKER), `${JSON.stringify({ id, version: entry.version, sha256: spec.sha256 })}\n`);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(unpacked, dir);
        fs.rmSync(staging, { recursive: true, force: true });
      }
      out[id] = binary;
    }
    return out;
  }

  private async installPackages(plan: Plan, job: Job, at: { python: string; uv: string; home: string; lock: string }): Promise<void> {
    const lock = plan.lock;
    if (!lock) return; // a language server: no Python packages
    const signal = job.controller.signal;
    const env = uvEnv(this.deps.env ?? process.env, path.join(this.root, '.cache', 'uv'));
    const run = this.deps.run ?? runCommand;
    const venv = path.join(at.home, 'venv');
    this.step(job, 'packages', 'Creating its Python environment');
    let result = await run(at.uv, ['venv', '--no-config', '--quiet', '--python', at.python, venv], { env, signal, onLine: () => undefined });
    if (result.code !== 0) throw new ModulesError('failed', `uv could not create the environment (exit ${result.code}): ${result.tail}`);
    const total = Math.max(lock.download_bytes, 1);
    let done = 0;
    const sizes = new Map<string, number>();
    job.state.totalBytes = lock.download_bytes;
    job.state.doneBytes = 0;
    this.step(job, 'packages', `Downloading ${lock.packages} Python packages`, 0);
    const args = [
      'pip', 'install', '--no-config', '--python', venvPython(at.home, this.deps.platform),
      '--require-hashes', '--no-deps', '--only-binary', ':all:',
      '--index-url', lock.index, ...lock.extra_index.flatMap((i) => ['--extra-index-url', i]),
      '--index-strategy', 'unsafe-best-match', '-r', at.lock,
    ];
    result = await run(at.uv, args, {
      env,
      signal,
      onLine: (line) => {
        const parsed = parseUvLine(line);
        if (parsed?.downloading) sizes.set(parsed.downloading.name, parsed.downloading.bytes);
        if (parsed?.downloaded) {
          done += sizes.get(parsed.downloaded) ?? 0;
          job.state.doneBytes = Math.min(done, total);
          job.state.fraction = Math.min(0.99, done / total);
          this.changed();
        }
        if (/^\s*Prepared \d+ packages?/.test(line)) {
          job.state.message = 'Installing the Python packages';
          job.state.fraction = 0.99;
          this.changed(true);
        }
      },
    });
    if (signal.aborted) throw new ModulesError('failed', 'stopped');
    if (result.code !== 0) throw new ModulesError('failed', `the Python packages did not install (exit ${result.code}): ${result.tail}`);
  }

  /** Downloads a pinned archive and unpacks it into `home/<dest>`, unless the same archive is there already. */
  private async unpack(archive: PinnedFile, home: string, job: Job): Promise<void> {
    const dest = inside(home, archive.dest);
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dest, ARCHIVE_MARKER), 'utf8')) as { sha256?: string };
      if (marker.sha256 === archive.sha256) return;
    } catch {
      // not there yet
    }
    this.step(job, 'files', `Downloading ${path.basename(archive.dest)}`);
    const file = path.join(this.root, '.downloads', `${archive.sha256.slice(0, 16)}.${archive.format}`);
    await this.deps.download({ url: archive.url, sha256: archive.sha256, size: archive.size, dest: file, signal: job.controller.signal });
    const staging = `${dest}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    await this.deps.extract(file, archive.format as ArchiveFormat, staging, { signal: job.controller.signal, strip: archive.strip ?? 0 });
    fs.writeFileSync(path.join(staging, ARCHIVE_MARKER), `${JSON.stringify({ sha256: archive.sha256, url: archive.url })}\n`);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(staging, dest);
  }
}

function toModule(m: z.infer<typeof EngineModule>, runtimeBytes = 0): ModuleInfo {
  return {
    id: m.id,
    version: m.version,
    name: m.name,
    summary: m.summary,
    description: m.description,
    capabilities: m.capabilities,
    components: m.components,
    fit: m.fit,
    runtime: m.runtime,
    accelerator: m.accelerator,
    downloadBytes: m.download_bytes,
    languages: m.languages,
    runtimeBytes,
    models: m.models.map((x) => ({
      id: x.id,
      name: x.name,
      summary: x.summary,
      capabilities: x.capabilities,
      default: x.default,
      verified: x.verified,
      licence: x.licence,
      acceptLicence: x.accept_licence,
      downloadBytes: x.download_bytes,
      fit: x.fit,
      installed: x.installed,
    })),
    installed: m.installed
      ? { version: m.installed.version, variant: m.installed.variant, accelerator: m.installed.accelerator, models: m.installed.models, installedAt: m.installed.installed_at }
      : null,
    update: m.update,
    running: m.running,
    busy: m.busy,
  };
}

export function venvPython(home: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? path.join(home, 'venv', 'Scripts', 'python.exe') : path.join(home, 'venv', 'bin', 'python');
}

function runtimeMatches(dir: string, id: string, version: string, sha256: string): boolean {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, RUNTIME_MARKER), 'utf8')) as { id?: string; version?: string; sha256?: string };
    return marker.id === id && marker.version === version && marker.sha256 === sha256;
  } catch {
    return false;
  }
}

type Verified = Record<string, { sha256: string; size: number; mtimeMs: number }>;

/** Model files already checked, by size and modification time, so a 10 GB file is not hashed at every install. */
function readVerified(dir: string): Verified {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, VERIFIED), 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Verified) : {};
  } catch {
    return {};
  }
}

function writeVerified(dir: string, verified: Verified): void {
  writePrivate(path.join(dir, VERIFIED), `${JSON.stringify(verified, null, 1)}\n`);
}

function isVerified(verified: Verified, dir: string, file: PinnedFile): boolean {
  const entry = verified[file.dest];
  if (!entry || entry.sha256 !== file.sha256 || entry.size !== file.size) return false;
  try {
    const stat = fs.statSync(path.join(dir, ...file.dest.split('/')));
    return stat.size === entry.size && stat.mtimeMs === entry.mtimeMs;
  } catch {
    return false;
  }
}

function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(1);
}

/** Runs a command, passing each line of its output on, and keeps the last lines for an error message. */
export function runCommand(
  command: string,
  args: string[],
  options: { env: Record<string, string>; signal: AbortSignal; onLine(line: string): void },
  spawn: (command: string, args: string[], options: SpawnOptions) => ReturnType<typeof nodeSpawn> = nodeSpawn,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: options.signal });
    let tail: string[] = [];
    let partial = { out: '', err: '' };
    const feed = (which: 'out' | 'err') => (chunk: Buffer) => {
      const text = partial[which] + chunk.toString('utf8');
      const lines = text.split(/\r?\n|\r/);
      partial = { ...partial, [which]: lines.pop() ?? '' };
      for (const line of lines) {
        if (!line.trim()) continue;
        tail = [...tail.slice(-7), line.trim()];
        options.onLine(line);
      }
    };
    child.stdout?.on('data', feed('out'));
    child.stderr?.on('data', feed('err'));
    child.once('error', (error) => {
      if (options.signal.aborted) resolve({ code: null, tail: 'stopped' });
      else reject(new ModulesError('failed', `could not run ${path.basename(command)}: ${error.message}`));
    });
    child.once('close', (code) => resolve({ code, tail: tail.join(' | ').slice(-1500) }));
  });
}

// ---------------------------------------------------------------- IPC

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof ModulesError || error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** The Modules screen. Installing (or changing the models of) and removing a module need a click or key press just before. */
export function modulesHandlers(
  modules: ModulesManager,
  presence: PresenceGate,
  log: { warn(area: string, message: string): void },
  openExternal: (url: string) => void,
) {
  const withPresence = <T>(sender: { id: number }, what: string, work: () => T | Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      if (!presence.consume(sender.id)) {
        log.warn('modules', `refused to ${what}: no click or key press in the app just before`);
        throw new EngineRequestError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work();
    });
  return {
    modulesInfo: (_: InvokeContext, refresh?: boolean) => guard(() => modules.info(refresh === true)),
    modulesInstall: ({ sender }: InvokeContext, request: ModuleInstall) => withPresence(sender, 'install a module', () => modules.install(request)),
    modulesRemove: ({ sender }: InvokeContext, id: string) => withPresence(sender, 'remove a module', () => modules.remove(id)),
    modulesCancel: (_: InvokeContext, id: string) => guard(() => modules.cancel(id)),
    modulesStop: (_: InvokeContext, id: string) => guard(() => modules.stop(id)),
    modulesOpenLicence: ({ sender }: InvokeContext, licence: ModuleLicence) =>
      withPresence(sender, 'open a licence', () => {
        openExternal(modules.licenceUrl(licence));
        return null;
      }),
  };
}
