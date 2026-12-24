// The setup wizard's main-process side (docs/desktop-app.md, "Setup"): the machine report,
// the plans, the install steps, the managed services' lifecycle, the policy change, backups.
import fs from 'node:fs';
import path from 'node:path';
import type { Machine, PlanItem, Plan, PolicyChange, Progress, Proposal, Role, SetupView, TierId, InstallRequest, OllamaMode, PlanChoice } from '../../shared/setup';
import { ROLES } from '../../shared/setup';
import type { EngineClient } from '../engine/client';
import type { RotatingLog } from '../log';
import type { PresenceGrant } from '../presence';
import type { AppPaths } from '../paths';
import type { ArchiveFormat } from './archive';
import {
  chatOptions,
  modelCatalog,
  modelsOf,
  rolesFor,
  runtimeCatalog,
  targetOf,
  unpackedSize,
  type DownloadSpec,
  type ModelCatalog,
  type RuntimeCatalog,
  type Target,
} from './catalog';
import type { DownloadRequest } from './download';
import { ensureOwnedDir, writePrivate } from './fs-util';
import { Aborted, Installer, type StepDef } from './installer';
import { manifestPath, verifyManifest, type OllamaService } from './ollama';
import { modelsSection, sameModels, splitModels, withModels } from './policy-models';
import { storeUrl, type PostgresService } from './postgres';
import { resetFiles } from './reset';
import type { SecretStore } from './secrets';
import { setupPaths, type SetupFile, type SetupPaths, type SetupStateStore } from './state';
import { toMachine } from './views';

/** The profile of a build without sign-in (and of everything set up before M4). */
export const DEFAULT_PROFILE = 'default';
const ADMIN_SECRET = 'postgres.admin';
const profileSecret = (profile: string): string => `postgres.profile.${profile}`;
const INSTALL_MARKER = '.ael-install.json';
const BACKUP_EVERY_MS = 24 * 60 * 60 * 1000;
const GB = 1e9; // decimal, as the wizard shows sizes

export class SetupError extends Error {
  override name = 'SetupError';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ManagerDeps {
  paths: AppPaths;
  platform: NodeJS.Platform;
  arch: string;
  client: EngineClient;
  state: SetupStateStore;
  secrets: SecretStore;
  ollama: OllamaService;
  postgres: PostgresService;
  download: (request: DownloadRequest) => Promise<void>;
  extract: (archive: string, format: ArchiveFormat, dest: string, signal: AbortSignal) => Promise<void>;
  freeBytes: (dir: string) => number | null;
  freePort: () => Promise<number>;
  /** The pgvector files for this target (lib/ and extension/), or null if this build has none. */
  pgvectorDir: () => string | null;
  /** Restarts the engine (it asks engineLaunch() for the store) and resolves once it is ready. */
  restartEngine: () => Promise<void>;
  /** The open profile (the signed-in account's), or null while nobody is signed in. Default: "default". */
  profile?: () => string | null;
  log: RotatingLog;
  emit: (progress: Progress) => void;
  now?: () => Date;
  catalogs?: { models: ModelCatalog; runtimes: RuntimeCatalog };
}

interface ResolvedPlan {
  tier: TierId;
  choice: PlanChoice;
  roles: Partial<Record<Role, string>>;
  postgres: boolean;
  ollama: OllamaMode;
  existingUrl: string | null;
}

function readMarker(dir: string): { version?: string; sha256?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, INSTALL_MARKER), 'utf8')) as { version?: string; sha256?: string };
  } catch {
    return null;
  }
}

export class SetupManager {
  readonly installer: Installer;
  private readonly p: SetupPaths;
  private readonly models: ModelCatalog;
  private readonly runtimes: RuntimeCatalog;
  private readonly now: () => Date;
  private readonly target: Target | null;
  private lastMachine: Machine | null = null;
  private pendingModelsDir: string | null = null;
  private backupTimer: NodeJS.Timeout | null = null;
  private backingUp = false;

  constructor(private readonly deps: ManagerDeps) {
    this.p = setupPaths(deps.paths.dataDir);
    this.models = deps.catalogs?.models ?? modelCatalog;
    this.runtimes = deps.catalogs?.runtimes ?? runtimeCatalog;
    this.now = deps.now ?? (() => new Date());
    this.target = targetOf(deps.platform, deps.arch);
    this.installer = new Installer((progress) => deps.emit(progress), undefined, () => this.finish());
  }

  private state(): SetupFile {
    return this.deps.state.read((message) => this.deps.log.warn('setup', message));
  }

  /** The open profile; setup steps that touch a profile need one. */
  private profile(): string {
    const profile = this.deps.profile ? this.deps.profile() : DEFAULT_PROFILE;
    if (!profile) throw new SetupError('no_profile', 'Sign in first.');
    return profile;
  }

  modelsDir(state: SetupFile = this.state()): string {
    return state.modelsDir ?? this.pendingModelsDir ?? this.p.defaultModels;
  }

  private managedUrl(state: SetupFile = this.state()): string | null {
    return state.ollama.mode === 'managed' && state.ollama.port ? `http://127.0.0.1:${state.ollama.port}` : null;
  }

  /** Where the policy's [models] should point. */
  private modelsUrl(state: SetupFile): string | null {
    return state.ollama.mode === 'managed' ? this.managedUrl(state) : state.ollama.mode === 'existing' ? state.ollama.url : null;
  }

  // ------------------------------------------------------------------ machine and plans

  async machine(): Promise<Machine> {
    const managed = this.managedUrl();
    const raw = await this.deps.client.request('GET', '/v1/doctor', { ...(managed ? { query: { ollama: managed } } : {}), timeoutMs: 60_000 });
    this.lastMachine = toMachine(raw);
    return this.lastMachine;
  }

  private existingOllama(machine: Machine): { url: string; version: string | null; models: string[] } | null {
    const managed = this.managedUrl();
    const server = machine.ollama.servers.find((s) => s.url !== managed);
    return server ? { url: server.url, version: server.version, models: server.models } : null;
  }

  private ollamaInstalled(): boolean {
    if (!this.target) return false;
    const spec = this.runtimes.ollama.targets[this.target];
    const marker = readMarker(this.p.ollamaRoot(this.runtimes.ollama.version));
    return !!spec && marker?.sha256 === spec.sha256;
  }

  private postgresInstalled(): boolean {
    if (!this.target) return false;
    const spec = this.runtimes.postgres.targets[this.target];
    const marker = readMarker(this.p.postgresVersionDir(this.runtimes.postgres.version));
    return !!spec && marker?.sha256 === spec.sha256;
  }

  private modelPresent(ref: string, mode: OllamaMode, existing: string[] | null): boolean {
    if (mode === 'existing') return !!existing?.includes(ref);
    const entry = this.models.models[ref];
    if (!entry) return false;
    try {
      return verifyManifest(fs.readFileSync(manifestPath(this.modelsDir(), ref), 'utf8'), entry);
    } catch {
      return false;
    }
  }

  private requireTarget(what: string): Target {
    if (!this.target) throw new SetupError('unsupported', `AEL cannot install ${what} on ${this.deps.platform}-${this.deps.arch} yet.`);
    return this.target;
  }

  private ollamaSpec(): DownloadSpec & { binary: string } {
    return this.runtimes.ollama.targets[this.requireTarget('Ollama')];
  }

  private postgresSpec(): DownloadSpec & { root: string } {
    return this.runtimes.postgres.targets[this.requireTarget('PostgreSQL')];
  }

  private resolve(request: InstallRequest, machine: Machine): ResolvedPlan {
    const tier = machine.tier.id;
    let roles: Partial<Record<Role, string>>;
    try {
      roles = rolesFor(tier, request.choice, request.roles, this.models);
    } catch (error) {
      throw new SetupError('bad_plan', error instanceof Error ? error.message : String(error));
    }
    const plan = this.models.tiers[tier];
    const postgres = request.choice === 'custom' ? !!request.postgres : !!plan?.[request.choice].postgres;
    let existingUrl: string | null = null;
    if (request.ollama === 'existing') {
      const existing = this.existingOllama(machine);
      if (!existing) throw new SetupError('no_ollama', 'No Ollama is running on this computer to use; choose the one AEL installs.');
      existingUrl = existing.url;
    }
    return { tier, choice: request.choice, roles, postgres, ollama: request.ollama, existingUrl };
  }

  /** The models an existing Ollama has now (the machine scan may be older than the last install). */
  private async liveModels(plan: ResolvedPlan): Promise<string[] | undefined> {
    if (plan.ollama !== 'existing' || !plan.existingUrl) return undefined;
    return this.deps.ollama.models(plan.existingUrl).catch(() => undefined);
  }

  /**
   * Sizes and items of a plan, from what is already on disk or, for an existing Ollama, on that
   * server: `live` is its model list now, else the machine scan's.
   */
  planView(plan: ResolvedPlan, machine: Machine, live?: string[]): Plan {
    const items: PlanItem[] = [];
    if (plan.ollama === 'managed' && this.target) {
      const spec = this.ollamaSpec();
      const present = this.ollamaInstalled();
      items.push({
        id: 'ollama',
        kind: 'ollama',
        label: `Ollama ${this.runtimes.ollama.version}`,
        detail: 'Runs the local models, on a private port',
        downloadBytes: spec.size_bytes,
        diskBytes: unpackedSize(spec),
        licence: this.runtimes.ollama.licence,
        present,
      });
    }
    if (plan.postgres && this.target) {
      const spec = this.postgresSpec();
      items.push({
        id: 'postgres',
        kind: 'postgres',
        label: `PostgreSQL ${this.runtimes.postgres.version} with pgvector ${this.runtimes.pgvector.version}`,
        detail: 'Keeps runs and, later, memory',
        downloadBytes: spec.size_bytes,
        diskBytes: unpackedSize(spec) + 64 * 1024 ** 2,
        licence: this.runtimes.postgres.licence,
        present: this.postgresInstalled(),
      });
    }
    const existing = plan.ollama === 'existing' ? (live ?? this.existingOllama(machine)?.models ?? []) : null;
    for (const ref of modelsOf(plan.roles)) {
      const entry = this.models.models[ref];
      if (!entry) continue;
      const roles = ROLES.filter((r) => plan.roles[r] === ref);
      items.push({
        id: `model:${ref}`,
        kind: 'model',
        label: entry.family,
        detail: `${ref}: ${roles.join(', ')}`,
        downloadBytes: entry.size_bytes,
        diskBytes: entry.size_bytes,
        licence: entry.licence,
        present: this.modelPresent(ref, plan.ollama, existing),
      });
    }
    const missing = items.filter((i) => !i.present);
    return {
      choice: plan.choice,
      tier: plan.tier,
      roles: ROLES.filter((r) => plan.roles[r]).map((role) => ({ role, model: plan.roles[role] as string })),
      postgres: plan.postgres,
      ollama: plan.ollama,
      items,
      downloadBytes: missing.reduce((sum, i) => sum + i.downloadBytes, 0),
      diskBytes: missing.reduce((sum, i) => sum + i.diskBytes, 0),
    };
  }

  async plan(request: InstallRequest): Promise<Plan> {
    const machine = this.lastMachine ?? (await this.machine());
    const plan = this.resolve(request, machine);
    return this.planView(plan, machine, await this.liveModels(plan));
  }

  async proposal(): Promise<Proposal> {
    const machine = await this.machine();
    const mode: OllamaMode = 'managed';
    const recommended = this.planView(this.resolve({ choice: 'recommended', ollama: mode }, machine), machine);
    const minimal = this.planView(this.resolve({ choice: 'minimal', ollama: mode }, machine), machine);
    const models = Object.entries(this.models.models)
      .map(([name, m]) => ({ name, family: m.family, licence: m.licence, uses: m.uses, sizeBytes: m.size_bytes }))
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    return {
      machine,
      tier: machine.tier.id,
      target: this.target,
      recommended,
      minimal,
      models,
      existingOllama: this.existingOllama(machine),
      modelsDir: this.modelsDir(),
      freeBytes: this.deps.freeBytes(this.modelsDir()),
      catalogVersion: this.models.version,
    };
  }

  /** Sets the models folder, before anything is installed there. */
  setModelsDir(dir: string): string {
    const state = this.state();
    if (state.models.length > 0 && state.modelsDir && state.modelsDir !== dir) {
      throw new SetupError('models_installed', 'Models are already installed. Moving them to another folder is not built yet.');
    }
    if (this.installer.busy) throw new SetupError('busy', 'Setup is running.');
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    this.pendingModelsDir = dir;
    return dir;
  }

  // ------------------------------------------------------------------ the install

  async install(request: InstallRequest): Promise<Progress> {
    if (this.installer.busy) throw new SetupError('busy', 'Setup is already running.');
    const machine = this.lastMachine ?? (await this.machine());
    const plan = this.resolve(request, machine);
    if (!this.target && (plan.ollama === 'managed' || plan.postgres)) {
      throw new SetupError('unsupported', `AEL cannot install Ollama or PostgreSQL on ${this.deps.platform}-${this.deps.arch} yet. Use an Ollama you run yourself.`);
    }
    if (plan.postgres && !this.deps.pgvectorDir()) {
      throw new SetupError('no_pgvector', 'This build of AEL has no pgvector, so it cannot set up PostgreSQL. Choose a plan without it (Minimal).');
    }
    const modelsDir = this.modelsDir();
    this.deps.state.update((s) => {
      s.status = 'incomplete';
      s.tier = plan.tier;
      s.choice = plan.choice;
      s.roles = plan.roles;
      s.modelsDir = modelsDir;
      s.catalogVersion = this.models.version;
      if (plan.ollama === 'existing') s.ollama = { mode: 'existing', version: null, port: null, url: plan.existingUrl };
    });
    this.deps.log.info('setup', `install: ${plan.choice} for ${plan.tier}, Ollama ${plan.ollama}, PostgreSQL ${plan.postgres ? 'yes' : 'no'}, models ${modelsOf(plan.roles).join(', ')}`);
    this.installer.load(this.steps(plan, machine));
    void this.installer.start();
    return this.installer.progress();
  }

  /**
   * Adds a model role to what setup installed: computer use offers qwen3-vl for its `computer` role
   * (docs/decisions/0012). The same steps as the wizard's, so the model is checked against the catalog's
   * digest, and the [models] change then waits for Apply like any other.
   */
  async addRole(role: Role, ref: string): Promise<Progress> {
    const state = this.state();
    if (!state.tier || !state.roles.default || !state.roles.embed || state.ollama.mode === 'none') {
      throw new SetupError('no_setup', 'Set up the local models first: this adds one model to them.');
    }
    if (!this.models.models[ref]) throw new SetupError('unknown_model', `${ref} is not in the catalog`);
    return this.install({ choice: 'custom', ollama: state.ollama.mode, roles: { ...state.roles, [role]: ref }, postgres: state.store === 'postgres' });
  }

  resume(): Progress {
    if (!this.installer.busy && (this.installer.status === 'paused' || this.installer.status === 'failed')) {
      void this.installer.start();
    }
    return this.installer.progress();
  }

  pause(): Progress {
    this.installer.pause();
    return this.installer.progress();
  }

  cancel(): Progress {
    this.installer.cancel();
    return this.installer.progress();
  }

  skip(): void {
    this.deps.state.update((s) => {
      if (s.status === 'new') s.status = 'skipped';
    });
  }

  /** Every step finished: setup is ready if the policy already names these models. */
  private async finish(): Promise<void> {
    const change = await this.policyChange().catch(() => null);
    if (change?.applied) this.deps.state.update((s) => void (s.status = 'ready'));
    this.deps.log.info('setup', `install finished${change?.applied ? '; the policy already names these models' : '; the policy change waits for Apply'}`);
  }

  private steps(plan: ResolvedPlan, machine: Machine): StepDef[] {
    const steps: StepDef[] = [this.spaceStep(plan, machine)];
    if (plan.ollama === 'managed') steps.push(this.ollamaInstallStep(), this.ollamaStartStep());
    else steps.push(this.ollamaCheckStep(plan.existingUrl as string));
    if (plan.postgres) steps.push(this.postgresInstallStep(), this.postgresInitStep(), this.postgresStartStep(), this.postgresDatabaseStep());
    for (const ref of modelsOf(plan.roles)) steps.push(this.modelStep(ref, plan));
    steps.push(this.warmStep(plan));
    if (plan.postgres) steps.push(this.storeStep());
    return steps;
  }

  private spaceStep(plan: ResolvedPlan, machine: Machine): StepDef {
    return {
      id: 'space',
      label: 'Check free disk space',
      run: async ({ report }) => {
        const view = this.planView(plan, machine, await this.liveModels(plan));
        const models = view.items.filter((i) => !i.present && i.kind === 'model').reduce((s, i) => s + i.diskBytes, 0);
        // An archive and its unpacked copy exist together for a moment.
        const runtimes = view.items.filter((i) => !i.present && i.kind !== 'model').reduce((s, i) => s + i.diskBytes + i.downloadBytes, 0);
        const needs = new Map<string, { dir: string; bytes: number }>();
        const add = (dir: string, bytes: number): void => {
          if (bytes <= 0) return;
          const key = deviceOf(dir);
          const entry = needs.get(key) ?? { dir, bytes: 0 };
          entry.bytes += bytes;
          needs.set(key, entry);
        };
        add(this.deps.paths.dataDir, runtimes);
        // Your own Ollama keeps models where it is set up to; only AEL's own folder is checked.
        if (plan.ollama === 'managed') add(this.modelsDir(), models);
        for (const { dir, bytes } of needs.values()) {
          const free = this.deps.freeBytes(dir);
          const wanted = bytes + GB; // room to spare
          if (free !== null && free < wanted) {
            throw new SetupError('disk_full', `This plan needs ${(wanted / GB).toFixed(1)} GB on the drive of ${dir}, which has ${(free / GB).toFixed(1)} GB free. Free some space, choose Minimal, or put models on another drive.`);
          }
        }
        report({ detail: models + runtimes > 0 ? `${((models + runtimes) / GB).toFixed(1)} GB needed` : 'Nothing to download' });
        return models + runtimes > 0 ? 'done' : 'skipped';
      },
    };
  }

  /** Download, check, unpack into a staging folder, then move into place. */
  private async installArchive(
    spec: DownloadSpec,
    finalDir: string,
    signal: AbortSignal,
    report: (u: { detail?: string; bytesDone?: number; bytesTotal?: number }) => void,
    validate: (staging: string) => void,
  ): Promise<void> {
    ensureOwnedDir(this.p.bin);
    ensureOwnedDir(this.p.downloads);
    const archive = path.join(this.p.downloads, spec.asset);
    report({ detail: `Downloading ${spec.asset}`, bytesDone: 0, bytesTotal: spec.size_bytes });
    await this.deps.download({
      url: spec.url,
      sha256: spec.sha256,
      size: spec.size_bytes,
      dest: archive,
      signal,
      onProgress: (done, total) => report({ bytesDone: done, bytesTotal: total }),
    });
    if (signal.aborted) throw new Aborted('paused');
    report({ detail: 'Checked its SHA-256; unpacking' });
    const staging = `${finalDir}.staging`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      await this.deps.extract(archive, spec.format, staging, signal);
      validate(staging);
      writePrivate(path.join(staging, INSTALL_MARKER), JSON.stringify({ version: spec.asset, sha256: spec.sha256, installedAt: this.now().toISOString() }) + '\n');
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(finalDir), { recursive: true });
      fs.renameSync(staging, finalDir);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    fs.rmSync(archive, { force: true });
    report({ detail: 'Downloaded, checked and unpacked' });
  }

  private ollamaInstallStep(): StepDef {
    const version = this.runtimes.ollama.version;
    return {
      id: 'ollama-install',
      label: `Install Ollama ${version}`,
      run: async ({ signal, report }) => {
        const state = this.state();
        if (!state.ollama.port || state.ollama.mode !== 'managed') {
          const port = await this.deps.freePort();
          this.deps.state.update((s) => void (s.ollama = { mode: 'managed', version: s.ollama.mode === 'managed' ? s.ollama.version : null, port, url: null }));
        }
        if (this.ollamaInstalled()) {
          this.deps.state.update((s) => void (s.ollama.version = version));
          return 'skipped';
        }
        const spec = this.ollamaSpec();
        await this.installArchive(spec, this.p.ollamaRoot(version), signal, report, (staging) => {
          if (!fs.existsSync(path.join(staging, spec.binary))) throw new SetupError('bad_archive', `the Ollama archive has no ${spec.binary}`);
        });
        this.deps.state.update((s) => void (s.ollama.version = version));
        return 'done';
      },
    };
  }

  /** How the managed Ollama is launched, from the state. */
  private ollamaLaunch(state: SetupFile) {
    const version = state.ollama.version ?? this.runtimes.ollama.version;
    const spec = this.ollamaSpec();
    ensureOwnedDir(this.p.ollamaDir);
    const modelsDir = this.modelsDir(state);
    ensureOwnedDir(modelsDir);
    return {
      binary: path.join(this.p.ollamaRoot(version), spec.binary),
      port: state.ollama.port as number,
      modelsDir,
      homeDir: this.p.ollamaHome,
      cudaCache: this.p.cudaCache,
    };
  }

  private ollamaStartStep(): StepDef {
    return {
      id: 'ollama-start',
      label: 'Start Ollama',
      run: async ({ report }) => {
        if (this.deps.ollama.state === 'running') return 'skipped';
        const state = this.state();
        report({ detail: `On 127.0.0.1:${state.ollama.port}` });
        await this.deps.ollama.start(this.ollamaLaunch(state));
        return 'done';
      },
    };
  }

  private ollamaCheckStep(url: string): StepDef {
    return {
      id: 'ollama-check',
      label: 'Connect to your Ollama',
      run: async ({ report }) => {
        const version = await this.deps.ollama.version(url);
        if (!version) throw new SetupError('ollama_unreachable', `Your Ollama at ${url} does not answer. Start it, then resume.`);
        report({ detail: `Ollama ${version} at ${url}` });
        this.deps.state.update((s) => void (s.ollama = { mode: 'existing', version, port: null, url }));
        return 'done';
      },
    };
  }

  /** Where the catalog's PostgreSQL goes: what setup installs. */
  private postgresRoot(): string {
    const spec = this.postgresSpec();
    return this.p.postgresRoot(this.runtimes.postgres.version, spec.root);
  }

  /**
   * The PostgreSQL that is installed, as setup.json records it. It can be older than the
   * catalog's after an app update, until setup runs again.
   */
  private installedPostgresRoot(state: SetupFile): string {
    return state.postgres.version && state.postgres.root ? this.p.postgresRoot(state.postgres.version, state.postgres.root) : this.postgresRoot();
  }

  private postgresInstallStep(): StepDef {
    const { version } = this.runtimes.postgres;
    return {
      id: 'postgres-install',
      label: `Install PostgreSQL ${version} with pgvector ${this.runtimes.pgvector.version}`,
      run: async ({ signal, report }) => {
        const spec = this.postgresSpec();
        const root = this.postgresRoot();
        if (this.postgresInstalled() && (await this.deps.postgres.hasPgvector(root))) {
          this.deps.state.update((s) => void Object.assign(s.postgres, { version, root: spec.root }));
          return 'skipped';
        }
        await this.installArchive(spec, this.p.postgresVersionDir(version), signal, report, (staging) => {
          if (!fs.existsSync(path.join(staging, spec.root, 'bin'))) throw new SetupError('bad_archive', `the PostgreSQL archive has no ${spec.root}/bin`);
        });
        const pgvector = this.deps.pgvectorDir();
        if (!pgvector) throw new SetupError('no_pgvector', 'This build of AEL has no pgvector.');
        report({ detail: 'Adding pgvector' });
        await this.deps.postgres.addPgvector(root, pgvector);
        report({ detail: `Downloaded, checked and unpacked, with pgvector ${this.runtimes.pgvector.version}` });
        this.deps.state.update((s) => void Object.assign(s.postgres, { version, root: spec.root }));
        return 'done';
      },
    };
  }

  private postgresInitStep(): StepDef {
    return {
      id: 'postgres-init',
      label: 'Create the database cluster',
      run: async () => {
        if (this.deps.postgres.isInitialized(this.p.cluster)) {
          this.deps.state.update((s) => void (s.postgres.initialized = true));
          return 'skipped';
        }
        ensureOwnedDir(this.p.pg);
        const admin = this.deps.secrets.getOrCreate(ADMIN_SECRET);
        await this.deps.postgres.init(this.postgresRoot(), this.p.cluster, admin);
        this.deps.state.update((s) => void (s.postgres.initialized = true));
        return 'done';
      },
    };
  }

  private postgresStartStep(): StepDef {
    return {
      id: 'postgres-start',
      label: 'Start PostgreSQL',
      run: async ({ report }) => {
        if (this.deps.postgres.state === 'running') return 'skipped';
        const port = await this.deps.postgres.start(this.postgresRoot(), this.p.cluster, await this.deps.freePort(), path.join(this.deps.paths.logsDir, 'postgres.log'));
        report({ detail: `On 127.0.0.1:${port}` });
        return 'done';
      },
    };
  }

  private postgresDatabaseStep(): StepDef {
    const profile = this.profile();
    return {
      id: 'postgres-database',
      label: profile === DEFAULT_PROFILE ? `Create the database for profile "${profile}"` : 'Create the database for your account',
      run: async () => {
        if (this.state().postgres.databases.includes(profile)) return 'skipped';
        await this.createDatabase(profile);
        return 'done';
      },
    };
  }

  private async createDatabase(profile: string): Promise<void> {
    const port = this.deps.postgres.port;
    if (!port) throw new SetupError('postgres_down', 'PostgreSQL is not running.');
    const admin = this.deps.secrets.getOrCreate(ADMIN_SECRET);
    const password = this.deps.secrets.getOrCreate(profileSecret(profile));
    await this.deps.postgres.ensureDatabase(this.postgresRoot(), port, admin, profile, password);
    this.deps.state.update((s) => void (s.postgres.databases = [...new Set([...s.postgres.databases, profile])]));
  }

  /**
   * Before the engine starts on a profile: if runs are kept in PostgreSQL on this computer and
   * the profile has no database yet (an account signing in for the first time here), creates it.
   * Failing that, the profile keeps its runs in SQLite.
   */
  async prepareProfile(profile: string): Promise<void> {
    const state = this.state();
    if (state.store !== 'postgres' || !this.deps.postgres.port || state.postgres.databases.includes(profile)) return;
    try {
      await this.createDatabase(profile);
      this.deps.log.info('setup', 'created the PostgreSQL database for the account that signed in');
    } catch (error) {
      this.deps.log.warn('setup', `could not create the account's database, so its runs stay in SQLite: ${String(error)}`);
    }
  }

  private ollamaUrl(plan: ResolvedPlan): string {
    const url = plan.ollama === 'managed' ? this.managedUrl() : plan.existingUrl;
    if (!url) throw new SetupError('ollama_down', 'Ollama is not set up.');
    return url;
  }

  private modelStep(ref: string, plan: ResolvedPlan): StepDef {
    const entry = this.models.models[ref];
    const family = entry?.family ?? ref;
    return {
      id: `model:${ref}`,
      label: `Download ${family}`,
      run: async ({ signal, report }) => {
        if (!entry) throw new SetupError('unknown_model', `${ref} is not in the catalog`);
        const url = this.ollamaUrl(plan);
        const record = (): void =>
          void this.deps.state.update((s) => {
            if (!s.models.some((m) => m.name === ref)) s.models.push({ name: ref, warmed: false });
          });
        const existing = plan.ollama === 'existing' ? await this.deps.ollama.models(url) : null;
        if (this.modelPresent(ref, plan.ollama, existing)) {
          record();
          return 'skipped';
        }
        report({ detail: ref, bytesDone: 0, bytesTotal: entry.size_bytes });
        await this.deps.ollama.pull(
          url,
          ref,
          (p) => report({ detail: `${ref}: ${p.status}`, bytesDone: p.done, ...(p.total ? { bytesTotal: Math.max(p.total, p.done) } : {}) }),
          signal,
        );
        if (plan.ollama === 'managed' && !this.modelPresent(ref, 'managed', null)) {
          throw new SetupError('unverified', `${ref} does not match the digest the catalog pins; it may have changed upstream. Nothing uses it until it matches.`);
        }
        record();
        return 'done';
      },
    };
  }

  private warmStep(plan: ResolvedPlan): StepDef {
    return {
      id: 'warm',
      label: 'Warm up the models',
      run: async ({ signal, report }) => {
        const url = this.ollamaUrl(plan);
        const cold = modelsOf(plan.roles).filter((ref) => !this.state().models.find((m) => m.name === ref)?.warmed);
        if (cold.length === 0) return 'skipped';
        for (const [index, ref] of cold.entries()) {
          const entry = this.models.models[ref];
          const embed = !!entry?.uses.includes('embed');
          report({ detail: `Loading ${entry?.family ?? ref} (${index + 1} of ${cold.length}). The first load compiles GPU code and can take a minute or two.` });
          await this.deps.ollama.warm(url, ref, embed ? 'embed' : 'chat', signal);
          this.deps.state.update((s) => {
            const model = s.models.find((m) => m.name === ref);
            if (model) model.warmed = true;
          });
        }
        report({ detail: cold.length === 1 ? 'Loaded the model once' : `Loaded each of the ${cold.length} models once` });
        return 'done';
      },
    };
  }

  private storeStep(): StepDef {
    return {
      id: 'store',
      label: 'Keep runs in PostgreSQL',
      run: async ({ report }) => {
        if (this.state().store === 'postgres') return 'skipped';
        report({ detail: 'Restarting the engine; runs kept so far are copied over' });
        this.deps.state.update((s) => void (s.store = 'postgres'));
        try {
          await this.deps.restartEngine();
        } catch (error) {
          this.deps.state.update((s) => void (s.store = 'sqlite'));
          await this.deps.restartEngine().catch(() => undefined);
          throw new SetupError('store_failed', `The engine could not use PostgreSQL, so it stays on SQLite: ${error instanceof Error ? error.message : String(error)}`);
        }
        report({ detail: 'The engine keeps runs in PostgreSQL now' });
        return 'done';
      },
    };
  }

  // ------------------------------------------------------------------ the policy change

  private section(state: SetupFile): string | null {
    const url = this.modelsUrl(state);
    if (!url || !state.tier || !state.roles.default) return null;
    return modelsSection({ url, roles: state.roles, chatOptions: chatOptions(state.tier, this.models), tier: state.tier, catalogVersion: state.catalogVersion ?? this.models.version });
  }

  async policyChange(): Promise<PolicyChange | null> {
    const state = this.state();
    if (state.models.length === 0) return null;
    const section = this.section(state);
    if (!section) return null;
    const policy = (await this.deps.client.request('GET', '/v1/policy')) as { text?: unknown };
    const text = typeof policy.text === 'string' ? policy.text : '';
    return { before: splitModels(text).section, after: section, applied: sameModels(text, section) };
  }

  /** Writes the [models] section into the policy. Only with a presence grant (a click on Apply). */
  async applyPolicy(grant: PresenceGrant): Promise<void> {
    const state = this.state();
    const section = this.section(state);
    if (!section) throw new SetupError('nothing_to_apply', 'Setup has not installed any models yet.');
    const policy = (await this.deps.client.request('GET', '/v1/policy')) as { text?: unknown };
    const text = typeof policy.text === 'string' ? policy.text : '';
    const next = withModels(text, section).text;
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info('setup', `the policy's [models] now names the ${state.tier} models, applied in the app`);
    if (state.status === 'incomplete') this.deps.state.update((s) => void (s.status = 'ready'));
  }

  // ------------------------------------------------------------------ services

  /** Starts the managed services setup installed. PostgreSQL first: the engine needs it. */
  async startServices(): Promise<void> {
    const state = this.state();
    if (state.ollama.mode === 'managed' && state.ollama.version && state.ollama.port && this.target) {
      this.deps.ollama.start(this.ollamaLaunch(state)).catch((error: unknown) => this.deps.log.warn('ollama', String(error)));
    }
    if (state.postgres.initialized && state.postgres.version && state.postgres.root && this.target) {
      try {
        await this.deps.postgres.start(this.installedPostgresRoot(state), this.p.cluster, await this.deps.freePort(), path.join(this.deps.paths.logsDir, 'postgres.log'));
      } catch (error) {
        this.deps.log.error('postgres', `could not start: ${String(error)}`);
      }
      this.scheduleBackups();
    }
  }

  async stopServices(): Promise<void> {
    if (this.backupTimer) clearInterval(this.backupTimer);
    this.backupTimer = null;
    this.installer.cancel();
    const state = this.state();
    const started = this.deps.postgres.state !== 'stopped' && this.deps.postgres.state !== 'absent';
    await Promise.all([
      this.deps.ollama.stop(),
      started && state.postgres.root && this.target ? this.deps.postgres.stop(this.installedPostgresRoot(state), this.p.cluster) : Promise.resolve(),
    ]);
  }

  /** What the engine gets on stdin besides its tokens: the run store, if it is PostgreSQL. */
  engineLaunch(): { store?: string } {
    const state = this.state();
    const port = this.deps.postgres.port;
    const profile = this.deps.profile ? this.deps.profile() : DEFAULT_PROFILE;
    if (state.store !== 'postgres' || !port || !profile || !state.postgres.databases.includes(profile)) return {};
    const password = this.deps.secrets.get(profileSecret(profile));
    return password ? { store: storeUrl(profile, port, password) } : {};
  }

  private scheduleBackups(): void {
    if (this.backupTimer) return;
    const tick = (): void => void this.backupIfDue().catch((error: unknown) => this.deps.log.warn('postgres', `backup failed: ${String(error)}`));
    setTimeout(tick, 2 * 60_000).unref();
    this.backupTimer = setInterval(tick, 60 * 60_000);
    this.backupTimer.unref();
  }

  /**
   * A pg_dump of each profile's database when the last round is a day old (plan: scheduled
   * pg_dump). Returns the last file written, or null if none was due.
   */
  async backupIfDue(): Promise<string | null> {
    const state = this.state();
    const port = this.deps.postgres.port;
    if (this.backingUp || state.store !== 'postgres' || !port || state.postgres.databases.length === 0) return null;
    const last = state.postgres.lastBackupAt ? Date.parse(state.postgres.lastBackupAt) : 0;
    if (this.now().getTime() - last < BACKUP_EVERY_MS) return null;
    this.backingUp = true;
    try {
      let written: string | null = null;
      for (const profile of state.postgres.databases) {
        const password = this.deps.secrets.get(profileSecret(profile));
        if (!password) continue;
        written = await this.deps.postgres.backup(this.installedPostgresRoot(state), port, profile, password, this.p.backups(profile), this.now());
      }
      if (written) this.deps.state.update((s) => void (s.postgres.lastBackupAt = this.now().toISOString()));
      return written;
    } finally {
      this.backingUp = false;
    }
  }

  // ------------------------------------------------------------------ the view and reset

  async view(): Promise<SetupView> {
    const state = this.state();
    const policy = await this.policyChange().catch(() => null);
    const progress = this.installer.progress();
    return {
      status: state.status,
      tier: state.tier,
      choice: state.choice,
      roles: ROLES.filter((r) => state.roles[r]).map((role) => ({ role, model: state.roles[role] as string })),
      ollama: {
        mode: state.ollama.mode,
        state: state.ollama.mode === 'managed' ? this.deps.ollama.state : state.ollama.mode === 'existing' ? 'running' : 'absent',
        version: state.ollama.version,
        url: this.modelsUrl(state),
        error: state.ollama.mode === 'managed' ? this.deps.ollama.lastError : null,
      },
      postgres: {
        state: state.postgres.initialized ? this.deps.postgres.state : 'absent',
        version: state.postgres.version,
        error: this.deps.postgres.lastError,
      },
      models: state.models.map((m) => ({ name: m.name, sizeBytes: this.models.models[m.name]?.size_bytes ?? 0, warmed: m.warmed })),
      store: state.store,
      secretsProtected: this.deps.secrets.protected,
      policy,
      dataDir: this.deps.paths.dataDir,
      modelsDir: this.modelsDir(state),
      progress,
    };
  }

  /** Stops the services and deletes what AEL created (./reset.ts). The engine must be stopped first. */
  async reset(): Promise<{ removed: string[]; kept: string[] }> {
    const modelsDir = this.modelsDir();
    await this.stopServices();
    // The last line logged: the log folder is about to go.
    this.deps.log.info('setup', 'reset: deleting what AEL put on this computer');
    const result = resetFiles({ ...this.deps.paths, modelsDir });
    this.deps.state.forget();
    return result;
  }
}

/** A key for the file system holding `dir` (or its nearest existing parent). */
function deviceOf(dir: string): string {
  let current = path.resolve(dir);
  for (;;) {
    try {
      return String(fs.statSync(current).dev);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}
