// The Workspace (docs/desktop-app.md, "Workspace"): which folder is open, the editor server that
// serves it (./server.ts), the editor's page in the window (./view.ts), the preview tabs
// (./previews.ts) and the servers the terminals started (./servers.ts).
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
import {
  MAX_RECENT,
  RecentFolderSchema,
  type Placement,
  type PreviewAction,
  type RecentFolder,
  type WorkspaceInfo,
  type WorkspaceServer,
  type WorkspaceState,
  type WorkspaceTab,
} from '../../shared/workspace';
import type { RotatingLog } from '../log';
import { writePrivate } from '../setup/fs-util';
import { EditorSetupError, type EditorBundle } from './bundle';
import type { PreviewManager } from './previews';
import { PortTakenError, type EditorServer } from './server';
import { listServers, stopProcess, type Killer, type SystemProbe } from './servers';
import { previewAddress } from './urls';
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
    readonly code: 'no_profile' | 'not_a_folder' | 'not_recent' | 'no_window' | 'not_local' | 'no_preview' | 'too_many' | 'not_a_server' | 'not_open',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export interface WorkspaceManagerDeps {
  server: Pick<EditorServer, 'start' | 'stop' | 'engineChanged' | 'access' | 'state' | 'processes' | 'revealTerminal'>;
  view: Pick<WorkspaceView, 'open' | 'close' | 'place' | 'focus' | 'isOpen'>;
  previews: Pick<PreviewManager, 'list' | 'has' | 'open' | 'navigate' | 'act' | 'show' | 'focus' | 'close' | 'closeAll'>;
  probe: SystemProbe;
  killer: Killer;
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
  private active: WorkspaceTab = 'editor';
  private placement: Placement = null;
  private serversRun: Promise<WorkspaceServer[]> | null = null;

  constructor(private readonly deps: WorkspaceManagerDeps) {}

  info(): WorkspaceInfo {
    const profile = this.deps.profile();
    return {
      state: this.state,
      folder: this.folder,
      name: this.folder ? folderName(this.folder) : null,
      ...(this.error ? { error: this.error } : {}),
      recent: profile ? this.readState(profile).recent : [],
      previews: this.deps.previews.list(),
      active: this.active,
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
      this.closePreviews();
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

  /** Where the editor (or the preview on show) goes in the window; null hides it. */
  place(placement: Placement): void {
    this.placement = placement;
    this.applyPlacement();
  }

  private applyPlacement(): void {
    if (this.active === 'editor') {
      this.deps.previews.show(null, null);
      this.deps.view.place(this.placement);
    } else {
      this.deps.view.place(null);
      this.deps.previews.show(this.active, this.placement);
    }
  }

  /** Shows the editor, or one preview. */
  select(tab: WorkspaceTab): WorkspaceInfo {
    if (tab !== 'editor' && !this.deps.previews.has(tab)) throw new WorkspaceError('no_preview', 'That preview is closed.');
    this.active = tab;
    this.applyPlacement();
    if (tab === 'editor') this.deps.view.focus();
    else this.deps.previews.focus(tab);
    return this.changed();
  }

  /** Opens a local address in a new preview tab, and shows it. */
  openPreview(address: string): WorkspaceInfo {
    const profile = this.requireProfile();
    if (this.state !== 'ready') throw new WorkspaceError('not_open', 'Open a folder first.');
    const url = previewAddress(address);
    if (!url) throw new WorkspaceError('not_local', 'Previews show pages of this computer only: localhost, 127.0.0.1 or [::1].');
    const window = this.deps.window();
    if (!window) throw new WorkspaceError('no_window', 'The AEL window is not open.');
    let id: string;
    try {
      id = this.deps.previews.open(window, profile, url);
    } catch (error) {
      throw new WorkspaceError('too_many', error instanceof Error ? error.message : String(error));
    }
    return this.select(id);
  }

  navigatePreview(id: string, address: string): WorkspaceInfo {
    if (!this.deps.previews.has(id)) throw new WorkspaceError('no_preview', 'That preview is closed.');
    const url = previewAddress(address);
    if (!url) throw new WorkspaceError('not_local', 'Previews show pages of this computer only: localhost, 127.0.0.1 or [::1].');
    this.deps.previews.navigate(id, url);
    return this.changed();
  }

  previewAction(id: string, action: PreviewAction): WorkspaceInfo {
    if (!this.deps.previews.has(id)) throw new WorkspaceError('no_preview', 'That preview is closed.');
    this.deps.previews.act(id, action);
    return this.changed();
  }

  closePreview(id: string): WorkspaceInfo {
    this.deps.previews.close(id);
    if (this.active === id) {
      const rest = this.deps.previews.list();
      this.active = rest.at(-1)?.id ?? 'editor';
      this.applyPlacement();
    }
    return this.changed();
  }

  private closePreviews(): void {
    this.deps.previews.closeAll();
    this.active = 'editor';
    this.applyPlacement();
  }

  /** A preview's title, history or load state changed. */
  previewsChanged(): void {
    this.changed();
  }

  /** The ports that programs started in the editor's terminals and tasks listen on. */
  servers(): Promise<WorkspaceServer[]> {
    if (this.state !== 'ready') return Promise.resolve([]);
    // One listing at a time: the screen polls, and a listing can take a second on Windows.
    this.serversRun ??= this.deps.server
      .processes()
      .then((roots) => listServers(roots, this.deps.probe, this.deps.server.access?.port ?? null))
      .finally(() => (this.serversRun = null));
    return this.serversRun;
  }

  /** Stops a server's program, if it is still one of the workspace's servers. */
  async stopServer(pid: number): Promise<WorkspaceServer[]> {
    const current = await this.servers();
    const server = current.find((s) => s.pid === pid);
    if (!server) throw new WorkspaceError('not_a_server', 'That program is no longer a server of this workspace.');
    this.deps.log.info('workspace', `stopping the server on port ${server.port}`);
    await stopProcess(pid, this.deps.killer);
    return this.servers();
  }

  /** Shows the terminal a server runs in. */
  showServerOutput(terminalId: number): WorkspaceInfo {
    if (this.state !== 'ready') throw new WorkspaceError('not_open', 'Open a folder first.');
    this.deps.server.revealTerminal(terminalId);
    return this.select('editor');
  }

  /** The profile changes (sign-in, sign-out): close everything without asking. */
  profileChanged(): Promise<void> {
    return this.serial(async () => {
      this.closePreviews();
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
      this.closePreviews();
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
    this.closePreviews();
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
