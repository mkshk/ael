// The Workspace (docs/desktop-app.md, "Workspace"): which folder is open, the editor server that
// serves it (./server.ts), and the editor's page in the window (./view.ts).
//
// Per profile, in profiles/<id>/workspace/: state.json (the server's port and the recent
// folders), theia/ (the editor's settings, extensions and state: THEIA_CONFIG_DIR) and
// secrets.json (the editor's key store, ./secrets.ts). The port stays the same from one start to
// the next because the editor keeps its layout in its origin's storage.
//
// One thing happens at a time: open, close and restart wait for each other.
import fs from 'node:fs';
import path from 'node:path';
import type { BaseWindow } from 'electron';
import { z } from 'zod';
import { MAX_RECENT, RecentFolderSchema, type Placement, type RecentFolder, type WorkspaceInfo, type WorkspaceState } from '../../shared/workspace';
import type { RotatingLog } from '../log';
import { writePrivate } from '../setup/fs-util';
import { EditorSetupError, type EditorBundle } from './bundle';
import { PortTakenError, type EditorServer } from './server';
import type { WorkspaceView } from './view';

const StateFileSchema = z
  .object({
    version: z.literal(1),
    port: z.number().int().min(1024).max(65535).optional(),
    recent: z.array(RecentFolderSchema).max(MAX_RECENT),
  })
  .strict();
type StateFile = z.infer<typeof StateFileSchema>;

export class WorkspaceError extends Error {
  constructor(
    readonly code: 'no_profile' | 'not_a_folder' | 'not_recent' | 'no_window',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export interface WorkspaceManagerDeps {
  server: Pick<EditorServer, 'start' | 'stop' | 'engineChanged' | 'access' | 'state'>;
  view: Pick<WorkspaceView, 'open' | 'close' | 'place' | 'focus' | 'isOpen'>;
  bundle(): EditorBundle;
  env(bundle: EditorBundle, configDir: string): Record<string, string>;
  dataDir: string;
  profile(): string | null;
  window(): BaseWindow | null;
  chooseFolder(window: BaseWindow | null): Promise<string | null>;
  portAvailable(port: number): Promise<boolean>;
  freePort(): Promise<number>;
  emit(info: WorkspaceInfo): void;
  log: Pick<RotatingLog, 'info' | 'warn' | 'error'>;
  now?: () => number;
}

/** profiles/<id>/workspace */
export function workspaceDir(dataDir: string, profile: string): string {
  return path.join(dataDir, 'profiles', profile, 'workspace');
}

function folderName(folder: string): string {
  return path.basename(folder) || folder;
}

export class WorkspaceManager {
  private state: WorkspaceState = 'closed';
  private folder: string | null = null;
  private error: string | undefined;
  /** The profile the running server belongs to. */
  private serverProfile: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: WorkspaceManagerDeps) {}

  info(): WorkspaceInfo {
    const profile = this.deps.profile();
    return {
      state: this.state,
      folder: this.folder,
      name: this.folder ? folderName(this.folder) : null,
      ...(this.error ? { error: this.error } : {}),
      recent: profile ? this.readState(profile).recent : [],
    };
  }

  /** Asks for a folder and opens it; null if the person cancelled. */
  openFolder(): Promise<WorkspaceInfo | null> {
    return this.serial(async () => {
      this.requireProfile();
      const chosen = await this.deps.chooseFolder(this.deps.window());
      if (!chosen) return null;
      return this.doOpen(chosen);
    });
  }

  /** Opens a folder from the recent list (the renderer names it; only listed folders open). */
  openRecent(folder: string): Promise<WorkspaceInfo> {
    return this.serial(async () => {
      const profile = this.requireProfile();
      if (!this.readState(profile).recent.some((r) => r.path === folder)) {
        throw new WorkspaceError('not_recent', 'That folder is not in the recent list.');
      }
      return this.doOpen(folder);
    });
  }

  forgetRecent(folder: string): Promise<WorkspaceInfo> {
    return this.serial(async () => {
      const profile = this.requireProfile();
      const state = this.readState(profile);
      this.writeState(profile, { ...state, recent: state.recent.filter((r) => r.path !== folder) });
      return this.changed();
    });
  }

  /** Closes the folder and stops the editor server; the info is unchanged if the person stays. */
  close(): Promise<WorkspaceInfo> {
    return this.serial(async () => {
      if (!(await this.deps.view.close())) return this.info();
      this.setState('stopping');
      await this.deps.server.stop();
      this.serverProfile = null;
      this.folder = null;
      this.setState('closed');
      return this.info();
    });
  }

  /** Starts the editor server again and reloads the folder. */
  restart(): Promise<WorkspaceInfo> {
    return this.serial(async () => {
      const folder = this.folder;
      if (!(await this.deps.view.close())) return this.info();
      this.setState('stopping');
      await this.deps.server.stop();
      this.serverProfile = null;
      if (!folder) {
        this.setState('closed');
        return this.info();
      }
      return this.doOpen(folder);
    });
  }

  place(placement: Placement): void {
    this.deps.view.place(placement);
  }

  /** The profile changes (sign-in, sign-out): close everything without asking. */
  profileChanged(): Promise<void> {
    return this.serial(async () => {
      await this.deps.view.close({ force: true });
      await this.deps.server.stop();
      this.serverProfile = null;
      this.folder = null;
      this.setState('closed');
    });
  }

  /** Before the app quits or its window closes: false if the person chose to keep editing. */
  confirmClose(): Promise<boolean> {
    return this.serial(async () => {
      if (!this.deps.view.isOpen) return true;
      if (!(await this.deps.view.close())) return false;
      this.folder = null;
      this.setState('closed');
      return true;
    });
  }

  /** The server stopped on its own (./server.ts calls onState). */
  serverFailed(message: string): void {
    if (this.state === 'ready') {
      this.error = message;
      this.setState('failed', message);
    }
  }

  engineChanged(): void {
    this.deps.server.engineChanged();
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private requireProfile(): string {
    const profile = this.deps.profile();
    if (!profile) throw new WorkspaceError('no_profile', 'Sign in first.');
    return profile;
  }

  private setState(state: WorkspaceState, error?: string): void {
    this.state = state;
    this.error = error;
    this.changed();
  }

  private changed(): WorkspaceInfo {
    const info = this.info();
    this.deps.emit(info);
    return info;
  }

  private async doOpen(chosen: string): Promise<WorkspaceInfo> {
    const profile = this.requireProfile();
    let folder: string;
    try {
      folder = fs.realpathSync(path.resolve(chosen));
      if (!fs.statSync(folder).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new WorkspaceError('not_a_folder', `${chosen} is not a folder that can be opened.`);
    }
    const window = this.deps.window();
    if (!window) throw new WorkspaceError('no_window', 'The AEL window is not open.');
    if (!(await this.deps.view.close())) return this.info();
    this.folder = folder;
    this.setState('starting');
    try {
      const access = await this.ensureServer(profile);
      await this.deps.view.open(window, profile, access, folder);
      const state = this.readState(profile);
      const recent: RecentFolder[] = [
        { path: folder, name: folderName(folder), openedAt: (this.deps.now ?? Date.now)() },
        ...state.recent.filter((r) => r.path !== folder),
      ].slice(0, MAX_RECENT);
      this.writeState(profile, { ...state, recent });
      this.deps.log.info('workspace', 'opened a folder in the editor');
      this.setState('ready');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('workspace', `the editor did not open: ${message}`);
      await this.deps.view.close({ force: true });
      this.setState('failed', error instanceof EditorSetupError ? error.message : `The editor did not start: ${message}`);
    }
    return this.info();
  }

  /** The running server for this profile, or a new one on the profile's port (or a free one). */
  private async ensureServer(profile: string): Promise<{ port: number; token: string }> {
    const running = this.deps.server.access;
    if (running && this.serverProfile === profile) return running;
    await this.deps.server.stop();
    this.serverProfile = null;
    const bundle = this.deps.bundle();
    const dir = workspaceDir(this.deps.dataDir, profile);
    const configDir = path.join(dir, 'theia');
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const state = this.readState(profile);
    let port = state.port && (await this.deps.portAvailable(state.port)) ? state.port : await this.deps.freePort();
    for (let attempt = 1; ; attempt++) {
      try {
        const access = await this.deps.server.start({ bundle, port, env: this.deps.env(bundle, configDir) });
        this.serverProfile = profile;
        if (state.port !== port) this.writeState(profile, { ...this.readState(profile), port });
        return access;
      } catch (error) {
        if (!(error instanceof PortTakenError) || attempt >= 3) throw error;
        this.deps.log.warn('workspace', `port ${port} is taken over IPv6; trying another`);
        port = await this.deps.freePort();
      }
    }
  }

  private stateFile(profile: string): string {
    return path.join(workspaceDir(this.deps.dataDir, profile), 'state.json');
  }

  private readState(profile: string): StateFile {
    try {
      return StateFileSchema.parse(JSON.parse(fs.readFileSync(this.stateFile(profile), 'utf8')));
    } catch {
      return { version: 1, recent: [] };
    }
  }

  private writeState(profile: string, state: StateFile): void {
    const file = this.stateFile(profile);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writePrivate(file, `${JSON.stringify(state, null, 2)}\n`);
  }
}
