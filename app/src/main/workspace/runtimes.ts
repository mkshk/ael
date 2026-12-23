// Managed runtimes for the Workspace terminals (docs/desktop-app.md, "Workspace"): Node.js, CPython
// and uv, each pinned in catalog/runtimes.json ("workspace") and installed only when the person
// asks, into <data>/runtimes/<id>-<version>/.
//
// - Downloads go through setup's downloader: resumable, SHA-256-checked, from GitHub Releases or
//   nodejs.org/dist only (../setup/download.ts).
// - An archive is unpacked into a staging folder and moved into place once complete, with a
//   marker naming what it is; a folder without a matching marker is not an installed runtime.
// - Installed runtimes go first on the editor server's PATH (and so on every terminal's), and
//   nowhere else: not the system's PATH, not the app's, not the engine's.
// - Nothing is installed system-wide, and nothing needs administrator rights.
import fs from 'node:fs';
import path from 'node:path';
import type { GitInfo, RuntimeId, RuntimeInfo, RuntimesView } from '../../shared/workspace';
import type { ArchiveFormat } from '../setup/archive';
import type { RuntimeCatalog, RuntimeDownloadSpec, Target } from '../setup/catalog';
import type { DownloadRequest } from '../setup/download';
import { ensureOwnedDir } from '../setup/fs-util';
import type { RotatingLog } from '../log';

export const RUNTIME_IDS: readonly RuntimeId[] = ['node', 'python', 'uv'];
const NAMES: Record<RuntimeId, string> = { node: 'Node.js', python: 'Python', uv: 'uv' };
const MARKER = '.ael-runtime.json';

export interface RuntimeManagerDeps {
  dataDir: string;
  target: Target | null;
  platform: NodeJS.Platform;
  catalog: RuntimeCatalog['workspace'];
  download(request: DownloadRequest): Promise<void>;
  extract(archive: string, format: ArchiveFormat, dest: string, options: { signal?: AbortSignal }): Promise<void>;
  git(): Promise<GitInfo>;
  emit(view: RuntimesView): void;
  log: Pick<RotatingLog, 'info' | 'warn'>;
}

interface Job {
  controller: AbortController;
  doneBytes: number;
}

export class RuntimeError extends Error {
  constructor(
    readonly code: 'unavailable' | 'busy',
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

export class RuntimeManager {
  private readonly jobs = new Map<RuntimeId, Job>();
  private readonly failures = new Map<RuntimeId, string>();
  private gitInfo: GitInfo | null = null;
  /** The PATH folders the running editor server was started with. */
  private serverPrefix: string | null = null;

  constructor(private readonly deps: RuntimeManagerDeps) {}

  get root(): string {
    return path.join(this.deps.dataDir, 'runtimes');
  }

  private spec(id: RuntimeId): { version: string; licence: string; download: RuntimeDownloadSpec } | null {
    const entry = this.deps.catalog[id];
    const download = this.deps.target ? entry.targets[this.deps.target] : undefined;
    return download ? { version: entry.version, licence: entry.licence, download } : null;
  }

  private dir(id: RuntimeId, version: string): string {
    return path.join(this.root, `${id}-${version}`);
  }

  /** Whether `id` is installed: its folder, a marker for this exact archive, and its binary. */
  installed(id: RuntimeId): boolean {
    const spec = this.spec(id);
    if (!spec) return false;
    const dir = this.dir(id, spec.version);
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')) as { id?: string; version?: string; sha256?: string };
      return marker.id === id && marker.version === spec.version && marker.sha256 === spec.download.sha256 && fs.existsSync(path.join(dir, ...spec.download.binary.split('/')));
    } catch {
      return false;
    }
  }

  /** The folders to put first on the editor's PATH: those of the installed runtimes. */
  pathPrefix(): string[] {
    const out: string[] = [];
    for (const id of RUNTIME_IDS) {
      const spec = this.spec(id);
      if (!spec || !this.installed(id)) continue;
      for (const p of spec.download.path) out.push(path.join(this.dir(id, spec.version), ...p.split('/').filter((s) => s !== '.')));
    }
    return out;
  }

  /** The editor server started with `prefix` (what pathPrefix() gave). */
  serverStarted(prefix: string[]): void {
    this.serverPrefix = prefix.join(path.delimiter);
    this.changed();
  }

  serverStopped(): void {
    this.serverPrefix = null;
    this.changed();
  }

  private info(id: RuntimeId): RuntimeInfo {
    const spec = this.spec(id);
    const entry = this.deps.catalog[id];
    const base = { id, name: NAMES[id], version: entry.version, licence: entry.licence, sizeBytes: spec?.download.size_bytes ?? 0 };
    if (!spec) return { ...base, state: 'unavailable' };
    const job = this.jobs.get(id);
    if (job) return { ...base, state: 'installing', doneBytes: job.doneBytes };
    if (this.installed(id)) return { ...base, state: 'installed' };
    const failure = this.failures.get(id);
    return failure ? { ...base, state: 'failed', error: failure } : { ...base, state: 'not-installed' };
  }

  async view(refreshGit = false): Promise<RuntimesView> {
    if (refreshGit || !this.gitInfo) this.gitInfo = await this.deps.git();
    return this.snapshot();
  }

  private snapshot(): RuntimesView {
    const restartNeeded = this.serverPrefix !== null && this.serverPrefix !== this.pathPrefix().join(path.delimiter);
    return {
      runtimes: RUNTIME_IDS.map((id) => this.info(id)),
      git: this.gitInfo ?? { found: false, help: this.deps.platform === 'win32' ? 'windows' : this.deps.platform === 'darwin' ? 'macos' : 'linux' },
      restartNeeded,
    };
  }

  private changed(): void {
    this.deps.emit(this.snapshot());
  }

  /** Starts installing `id`; progress and the outcome arrive through `emit`. */
  install(id: RuntimeId): RuntimesView {
    const spec = this.spec(id);
    if (!spec) throw new RuntimeError('unavailable', `${NAMES[id]} is not available for this computer.`);
    if (this.jobs.has(id) || this.installed(id)) return this.snapshot();
    const job: Job = { controller: new AbortController(), doneBytes: 0 };
    this.jobs.set(id, job);
    this.failures.delete(id);
    void this.run(id, spec, job)
      .then(() => this.deps.log.info('workspace', `installed ${NAMES[id]} ${spec.version} for the Workspace`))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (job.controller.signal.aborted) this.deps.log.info('workspace', `stopped installing ${NAMES[id]}`);
        else {
          this.failures.set(id, message);
          this.deps.log.warn('workspace', `could not install ${NAMES[id]}: ${message}`);
        }
      })
      .finally(() => {
        this.jobs.delete(id);
        this.changed();
      });
    return this.snapshot();
  }

  private async run(id: RuntimeId, spec: { version: string; download: RuntimeDownloadSpec }, job: Job): Promise<void> {
    const { download } = spec;
    const signal = job.controller.signal;
    ensureOwnedDir(this.root);
    const downloads = path.join(this.root, '.downloads');
    fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const archive = path.join(downloads, download.asset);
    let last = 0;
    await this.deps.download({
      url: download.url,
      sha256: download.sha256,
      size: download.size_bytes,
      dest: archive,
      signal,
      onProgress: (done) => {
        job.doneBytes = done;
        const now = Date.now();
        if (now - last > 250) {
          last = now;
          this.changed();
        }
      },
    });
    const staging = path.join(this.root, `.staging-${id}-${spec.version}`);
    fs.rmSync(staging, { recursive: true, force: true });
    await this.deps.extract(archive, download.format, staging, { signal });
    const unpacked = download.root === '.' ? staging : path.join(staging, ...download.root.split('/'));
    if (!fs.existsSync(path.join(unpacked, ...download.binary.split('/')))) throw new Error(`${download.asset} has no ${download.binary}`);
    if (id === 'python' && this.deps.platform !== 'win32') addPythonNames(path.join(unpacked, 'bin'));
    // `path` tells the engine which folders to put first on PATH for the coding agent's commands
    // (engine/src/ael/terminal.py, runtime_path), as pathPrefix() does for the editor's terminals.
    fs.writeFileSync(path.join(unpacked, MARKER), `${JSON.stringify({ id, version: spec.version, sha256: download.sha256, path: download.path })}\n`);
    const dest = this.dir(id, spec.version);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(unpacked, dest);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(archive, { force: true });
  }

  /** Stops an install; what was downloaded stays for next time. */
  cancel(id: RuntimeId): RuntimesView {
    this.jobs.get(id)?.controller.abort();
    return this.snapshot();
  }

  remove(id: RuntimeId): RuntimesView {
    if (this.jobs.has(id)) throw new RuntimeError('busy', `${NAMES[id]} is being installed.`);
    const spec = this.spec(id);
    if (spec) fs.rmSync(this.dir(id, spec.version), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    this.failures.delete(id);
    this.deps.log.info('workspace', `removed ${NAMES[id]} from the Workspace`);
    this.changed();
    return this.snapshot();
  }

  /** Stops every install (the app quits or resets). */
  stopAll(): void {
    for (const job of this.jobs.values()) job.controller.abort();
  }
}

/** python-build-standalone names its interpreter python3: add `python` and `pip` beside it. */
function addPythonNames(bin: string): void {
  for (const [alias, target] of [
    ['python', 'python3'],
    ['pip', 'pip3'],
  ] as const) {
    const link = path.join(bin, alias);
    if (!fs.existsSync(link) && fs.existsSync(path.join(bin, target))) fs.symlinkSync(target, link);
  }
}
