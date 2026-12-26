// Backups of the signed-in profile (docs/backups.md; docs/decisions/0018).
//
// - A daily backup while AEL runs, into <data>/profiles/<profile>/backups/, keeping the newest 7. Back up
//   now and Export write the same archive; Export puts it where the person chooses.
// - The engine writes and reads archives (`ael profile backup|restore`, engine/src/ael/backup.py). The run
//   store's URL reaches it on stdin, as it does for `ael serve`: never in the arguments or the logs.
// - Restore needs a click (the presence gate), checks the archive first, backs the current state up, stops
//   the engine (and the Workspace editor, which may hold files open), restores, and starts them again.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SpawnOptions } from 'node:child_process';
import {
  BACKUP_KEEP,
  BackupFileNameSchema,
  type BackupEntry,
  type BackupExport,
  type BackupRef,
  type BackupsInfo,
  type BackupSummary,
} from '../../shared/backups';
import type { IpcResult } from '../../shared/ipc';
import type { InvokeContext } from '../ipc';
import type { EngineCommand } from '../engine/command';
import type { PresenceGate } from '../presence';

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 3 * 60 * 1000;

export class BackupsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface ChildLike {
  stdin: { write(data: string): unknown; end(): unknown; on(event: 'error', listener: () => void): unknown } | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface BackupsDeps {
  dataDir: string;
  /** The signed-in profile, or null. */
  profile(): string | null;
  engineCommand(): EngineCommand;
  spawn(command: string, args: string[], options: SpawnOptions): ChildLike;
  env(): Record<string, string>;
  /** The run store's URL when it is the app's PostgreSQL (a secret), as `ael serve` gets it. */
  store(): { store?: string };
  /** True while the engine runs on the profile: daily backups wait for it, so PostgreSQL is up. */
  engineReady(): boolean;
  stopEngine(): Promise<void>;
  startEngine(): void;
  /** Before the profile's folder is swapped: close what holds its files open (the Workspace editor). */
  beforeRestore(): Promise<void>;
  /** After a restore: forget what the app cached of the profile, and reload the window. */
  afterRestore(profile: string): void;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void; addSecret(secret: string): void };
  emit(info: BackupsInfo): void;
  now?: () => Date;
}

interface EngineResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** `AEL-2026-12-26-073000-daily.aelbackup` → 2026-12-26T07:30:00Z, and its kind. */
export function parseBackupName(name: string): { createdAt: string; kind: string } | null {
  if (!BackupFileNameSchema.safeParse(name).success) return null;
  const m = /^AEL-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-([a-z-]+)\.aelbackup$/.exec(name);
  if (!m) return null;
  return { createdAt: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`, kind: m[7]! };
}

export class BackupManager {
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private busy: BackupsInfo['busy'] = null;
  private step: string | null = null;
  private error: string | null = null;
  private restored: BackupsInfo['restored'] = null;
  /** Files chosen in the Restore dialog, by the ref the renderer gets. */
  private readonly chosen = new Map<string, string>();

  constructor(private readonly deps: BackupsDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  folder(profile = this.deps.profile()): string | null {
    return profile ? path.join(this.deps.dataDir, 'profiles', profile, 'backups') : null;
  }

  list(): BackupEntry[] {
    const dir = this.folder();
    if (!dir || !fs.existsSync(dir)) return [];
    const entries: BackupEntry[] = [];
    for (const name of fs.readdirSync(dir)) {
      const parsed = parseBackupName(name);
      if (!parsed) continue;
      entries.push({ name, ...parsed, size: sizeOf(path.join(dir, name)) });
    }
    return entries.sort((a, b) => (a.name < b.name ? 1 : -1));
  }

  info(): BackupsInfo {
    const profile = this.deps.profile();
    const backups = this.list();
    const lastDaily = backups.find((b) => b.kind === 'daily')?.createdAt ?? null;
    return {
      available: !!profile,
      reason: profile ? null : 'Sign in first: backups are of your profile.',
      keep: BACKUP_KEEP,
      backups,
      lastAutomatic: lastDaily,
      nextAutomatic: profile ? new Date(Math.max(this.now().getTime(), (lastDaily ? Date.parse(lastDaily) : 0) + DAY_MS)).toISOString() : null,
      busy: this.busy,
      step: this.step,
      error: this.error,
      restored: this.restored,
    };
  }

  private emit(): void {
    this.deps.emit(this.info());
  }

  // -------------------------------------------------------------------------------------------- schedule
  start(): void {
    if (this.timer) return;
    const tick = (): void => void this.backupIfDue().catch((error: unknown) => this.deps.log.warn('backups', `the daily backup failed: ${String(error)}`));
    this.first = setTimeout(tick, FIRST_CHECK_MS);
    this.first.unref?.();
    this.timer = setInterval(tick, CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = null;
  }

  /** The daily backup, when the newest is a day old and the engine runs. The written entry, or null. */
  async backupIfDue(): Promise<BackupEntry | null> {
    if (this.busy || !this.deps.profile() || !this.deps.engineReady()) return null;
    const last = this.list().find((b) => b.kind === 'daily');
    if (last && this.now().getTime() - Date.parse(last.createdAt) < DAY_MS) return null;
    return this.backupNow('daily');
  }

  // -------------------------------------------------------------------------------------------- engine
  private run(action: 'backup' | 'restore' | 'inspect', args: string[], onLine?: (line: string) => void): Promise<EngineResult> {
    let command: EngineCommand;
    try {
      command = this.deps.engineCommand();
    } catch (error) {
      throw new BackupsError('no_engine', `AEL's engine was not found: ${error instanceof Error ? error.message : String(error)}`);
    }
    const store = action === 'inspect' ? {} : this.deps.store();
    if (store.store) {
      this.deps.log.addSecret(store.store);
      try {
        const password = decodeURIComponent(new URL(store.store).password);
        if (password) this.deps.log.addSecret(password);
      } catch {
        // not a URL
      }
    }
    const full = [...command.args, 'profile', action, ...args];
    return new Promise((resolve, reject) => {
      const child = this.deps.spawn(command.command, full, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: this.deps.dataDir, env: this.deps.env() });
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk: string) => (stdout += chunk));
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
        for (const line of chunk.split(/\r?\n/)) if (line.trim()) onLine?.(line.trim());
      });
      child.on('error', (error) => reject(new BackupsError('no_engine', `could not start the engine: ${error.message}`)));
      child.on('exit', (code) => resolve({ code, stdout, stderr }));
      child.stdin?.on('error', () => {});
      child.stdin?.write(`${JSON.stringify(store)}\n`);
      child.stdin?.end();
    });
  }

  private static failure(result: EngineResult, what: string): BackupsError {
    const line = result.stderr.trim().split(/\r?\n/).filter((l) => !l.startsWith('ael: restore:')).at(-1) ?? '';
    return new BackupsError('engine', `${what}: ${line.replace(/^ael: /, '').slice(0, 800) || `the engine exited with ${result.code}`}`);
  }

  private static lastJson(stdout: string): Record<string, unknown> {
    const line = stdout.trim().split(/\r?\n/).at(-1) ?? '';
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
    throw new BackupsError('engine', 'the engine gave no answer AEL could read');
  }

  private profileOrThrow(): string {
    const profile = this.deps.profile();
    if (!profile) throw new BackupsError('no_profile', 'Sign in first: backups are of your profile.');
    return profile;
  }

  private claim(what: NonNullable<BackupsInfo['busy']>): void {
    if (this.busy) throw new BackupsError('busy', `Wait for the ${this.busy} under way to finish.`);
    this.busy = what;
    this.error = null;
    this.emit();
  }

  private release(error?: unknown): void {
    this.busy = null;
    this.step = null;
    if (error !== undefined) this.error = error instanceof Error ? error.message : String(error);
    this.emit();
  }

  // -------------------------------------------------------------------------------------------- actions
  private async write(profile: string, kind: string, out?: string): Promise<{ file: string; size: number }> {
    const args = ['--data-dir', this.deps.dataDir, '--profile', profile, '--store-stdin', '--kind', kind, ...(out ? ['--out', out] : [])];
    const result = await this.run('backup', args);
    if (result.code !== 0) throw BackupManager.failure(result, 'the backup failed');
    const answer = BackupManager.lastJson(result.stdout);
    const file = typeof answer.file === 'string' ? answer.file : (out ?? '');
    return { file, size: sizeOf(file) };
  }

  /** Back up now (kind manual), the daily one, or the one before a restore. Keeps the newest 7. */
  async backupNow(kind: 'manual' | 'daily' | 'before-restore' = 'manual', { prune = true } = {}): Promise<BackupEntry> {
    const profile = this.profileOrThrow();
    this.claim('backup');
    try {
      const { file, size } = await this.write(profile, kind);
      if (prune) this.prune();
      this.deps.log.info('backups', `backed up the profile (${kind}, ${Math.round(size / 1024)} KB)`);
      const name = path.basename(file);
      const parsed = parseBackupName(name);
      this.release();
      return { name, kind, createdAt: parsed?.createdAt ?? this.now().toISOString(), size };
    } catch (error) {
      this.release(error);
      throw error;
    }
  }

  /** Writes an archive where the person chose (the save dialog is the caller's). */
  async exportTo(file: string): Promise<BackupExport> {
    const profile = this.profileOrThrow();
    this.claim('export');
    try {
      const written = await this.write(profile, 'export', file);
      this.deps.log.info('backups', `exported the profile (${Math.round(written.size / 1024)} KB)`);
      this.release();
      return written;
    } catch (error) {
      this.release(error);
      throw error;
    }
  }

  /** Keeps the newest `keep` archives in the backups folder. */
  prune(keep = BACKUP_KEEP): void {
    const dir = this.folder();
    if (!dir) return;
    for (const old of this.list().slice(keep)) fs.rmSync(path.join(dir, old.name), { force: true });
  }

  /** The path of a ref: a name in the list (checked again here), or a file chosen in the dialog. */
  private resolve(ref: BackupRef): string {
    if (ref.startsWith('list:')) {
      const name = ref.slice('list:'.length);
      const dir = this.folder();
      if (!dir || !BackupFileNameSchema.safeParse(name).success || !this.list().some((b) => b.name === name)) {
        throw new BackupsError('not_found', 'That backup is no longer in the list.');
      }
      return path.join(dir, name);
    }
    const file = this.chosen.get(ref);
    if (!file) throw new BackupsError('not_found', 'Choose the backup file again.');
    return file;
  }

  /** Checks an archive and says what it holds: for the confirmation before a restore. */
  async inspect(ref: BackupRef): Promise<BackupSummary> {
    const file = this.resolve(ref);
    const result = await this.run('inspect', [file]);
    if (result.code !== 0) throw BackupManager.failure(result, 'this is not a backup AEL can restore');
    const m = BackupManager.lastJson(result.stdout) as {
      created?: string;
      ael_version?: string;
      store?: string;
      profile?: string;
      size?: number;
      skipped?: unknown[];
      counts?: { runs?: { runs?: number }; memory?: { items?: number } };
    };
    return {
      ref,
      label: path.basename(file).slice(0, 300),
      created: String(m.created ?? '').slice(0, 40),
      aelVersion: String(m.ael_version ?? '').slice(0, 40),
      store: m.store === 'postgres' ? 'postgres' : 'sqlite',
      runs: Number(m.counts?.runs?.runs ?? 0) || 0,
      memoryItems: Number(m.counts?.memory?.items ?? 0) || 0,
      size: typeof m.size === 'number' ? m.size : sizeOf(file),
      skipped: Array.isArray(m.skipped) ? m.skipped.length : 0,
      sameProfile: m.profile === this.deps.profile(),
    };
  }

  /** A file the person chose in the open dialog: checked, and named by a ref for the confirmation. */
  async choose(file: string): Promise<BackupSummary> {
    const ref = `file:${randomBytes(8).toString('hex')}` as BackupRef;
    this.chosen.set(ref, file);
    return this.inspect(ref);
  }

  /** Replaces the profile with the backup's. The caller has checked for a click. */
  async restore(ref: BackupRef): Promise<BackupsInfo> {
    const profile = this.profileOrThrow();
    const file = this.resolve(ref);
    const summary = await this.inspect(ref);
    // the current state first, so a restore can be undone by restoring that one; pruned only after the
    // restore, so it cannot delete the backup being restored
    await this.backupNow('before-restore', { prune: false });
    this.claim('restore');
    let engineStopped = false;
    try {
      this.step = 'closing the Workspace editor';
      this.emit();
      await this.deps.beforeRestore();
      this.step = 'stopping the engine';
      this.emit();
      await this.deps.stopEngine();
      engineStopped = true;
      const result = await this.run('restore', ['--data-dir', this.deps.dataDir, '--profile', profile, '--store-stdin', file], (line) => {
        const m = /^ael: restore: (.+)$/.exec(line);
        if (m) {
          this.step = m[1]!.slice(0, 200);
          this.emit();
        }
      });
      if (result.code !== 0) throw BackupManager.failure(result, 'the restore failed');
      this.restored = { at: this.now().toISOString(), from: summary.label };
      this.deps.log.info('backups', `restored the profile from ${summary.label} (${summary.runs} runs)`);
      this.deps.startEngine();
      engineStopped = false;
      this.prune();
      this.deps.afterRestore(profile);
      this.release();
      return this.info();
    } catch (error) {
      if (engineStopped) this.deps.startEngine();
      this.release(error);
      throw error;
    }
  }
}

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof BackupsError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export interface BackupDialogs {
  /** The save dialog for Export: a path, or null if cancelled. */
  saveAs(suggested: string): Promise<string | null>;
  /** The open dialog for Restore from a file. */
  open(): Promise<string | null>;
  /** Shows the backups folder in the file manager. */
  showFolder(folder: string): Promise<void>;
}

export function backupsHandlers(backups: BackupManager, presence: PresenceGate, dialogs: BackupDialogs, log: { warn(area: string, message: string): void }) {
  return {
    backupsInfo: (_: InvokeContext) => guard(() => backups.info()),
    backupsNow: (_: InvokeContext) =>
      guard(async () => {
        await backups.backupNow('manual');
        return backups.info();
      }),
    backupsExport: (_: InvokeContext) =>
      guard(async () => {
        const stamp = new Date().toISOString().slice(0, 10);
        const file = await dialogs.saveAs(`AEL backup ${stamp}.aelbackup`);
        return file ? backups.exportTo(file.endsWith('.aelbackup') ? file : `${file}.aelbackup`) : null;
      }),
    backupsInspect: (_: InvokeContext, ref: BackupRef) => guard(() => backups.inspect(ref)),
    backupsChoose: (_: InvokeContext) =>
      guard(async () => {
        const file = await dialogs.open();
        return file ? backups.choose(file) : null;
      }),
    backupsRestore: ({ sender }: InvokeContext, ref: BackupRef) =>
      guard(() => {
        if (!presence.consume(sender.id)) {
          log.warn('backups', 'refused a restore: no click or key press in the app just before');
          throw new BackupsError('presence_required', 'Restore with a click or a key press on the button.');
        }
        return backups.restore(ref);
      }),
    backupsOpenFolder: (_: InvokeContext) =>
      guard(async () => {
        const folder = backups.folder();
        if (!folder) throw new BackupsError('no_profile', 'Sign in first: backups are of your profile.');
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        await dialogs.showFolder(folder);
        return null;
      }),
  };
}
