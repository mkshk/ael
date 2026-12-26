// AEL in the background while automations are on (docs/decisions/0014-integrations-and-triggers.md,
// item 13; the owner chose "on whenever automations exist").
//
// - While any automation is on, AEL shows an icon in the menu bar (macOS), the notification area
//   (Windows) or the status area (Linux), with Open AEL, Pause automations and Quit AEL. Closing the
//   window then hides it instead of quitting, so schedules, folders, webhooks and mail keep running;
//   the first time, a notification says so. With no automation on, closing quits as before.
// - "Start AEL when I log in" is the person's choice (Automations screen), off by default: a login
//   item on macOS and Windows, an XDG autostart entry on Linux. Started that way, AEL opens no window.
// - When a run that an automation started waits for an approval or fails, a notification says so;
//   clicking it opens the run.
import fs from 'node:fs';
import path from 'node:path';
import type { AutomationsInfo } from '../shared/automations';
import { desktopString } from './auth/registrar';

export interface MenuItemSpec {
  label?: string;
  type?: 'normal' | 'checkbox' | 'separator';
  checked?: boolean;
  enabled?: boolean;
  click?(): void;
}

export interface TrayLike {
  setToolTip(text: string): void;
  setMenu(items: MenuItemSpec[]): void;
  destroy(): void;
}

export interface BackgroundDeps {
  createTray(onClick: () => void): TrayLike;
  showWindow(): void;
  notify(title: string, body: string, onClick?: () => void): void;
  info(): Promise<AutomationsInfo>;
  /** Pauses or resumes every automation (a click on the tray's own menu counts as the person's). */
  pause(paused: boolean): Promise<unknown>;
  quit(): void;
  openRun(runId: string): void;
  /** Whether the person was told once that closing keeps AEL running. */
  told: { get(): boolean; set(): void };
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  platform: NodeJS.Platform;
}

const STATUS_WORDS: Record<string, string> = { waiting: 'waits for your approval', failed: 'failed' };

export class Background {
  private tray: TrayLike | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private paused = false;
  /** The last run of each automation, as last seen: a notification only for what changed since. */
  private seen: Map<string, string> | null = null;
  quitting = false;

  constructor(private readonly deps: BackgroundDeps) {}

  /** Follows the automations: now, every `intervalMs`, and whenever the screen changes them (update()). */
  start(intervalMs = 30_000): void {
    void this.poll();
    this.timer ??= setInterval(() => void this.poll(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.tray?.destroy();
    this.tray = null;
  }

  private async poll(): Promise<void> {
    try {
      this.update(await this.deps.info());
    } catch {
      // the engine is not up yet: the next poll asks again
    }
  }

  /** Whether automations keep AEL running: closing the window hides it. */
  get active(): boolean {
    return this.tray !== null;
  }

  update(info: AutomationsInfo): void {
    if (info.problem) return;
    const active = info.triggers.some((t) => t.on);
    this.paused = info.paused;
    if (active && !this.tray) {
      this.tray = this.deps.createTray(() => this.deps.showWindow());
      this.deps.log.info('background', 'automations are on: AEL keeps running in the background when its window is closed');
    } else if (!active && this.tray) {
      this.tray.destroy();
      this.tray = null;
      this.deps.log.info('background', 'no automation is on: closing the window quits AEL again');
    }
    if (this.tray) {
      const on = info.triggers.filter((t) => t.on).length;
      this.tray.setToolTip(info.paused ? 'AEL: automations paused' : `AEL: ${on} automation${on === 1 ? '' : 's'} on`);
      this.tray.setMenu([
        { label: 'Open AEL', click: () => this.deps.showWindow() },
        { type: 'separator' },
        { label: 'Pause automations', type: 'checkbox', checked: info.paused, click: () => void this.togglePause() },
        { type: 'separator' },
        { label: 'Quit AEL', click: () => this.quit() },
      ]);
    }
    this.notifyRuns(info);
  }

  private async togglePause(): Promise<void> {
    try {
      await this.deps.pause(!this.paused);
      await this.poll();
    } catch (error) {
      this.deps.log.warn('background', `could not ${this.paused ? 'resume' : 'pause'} the automations: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private notifyRuns(info: AutomationsInfo): void {
    const now = new Map(info.triggers.filter((t) => t.lastRun).map((t) => [t.name, `${t.lastRun?.id}:${t.lastRun?.status}`]));
    const before = this.seen;
    this.seen = now;
    if (!before) return; // the first look: nothing is new
    for (const trigger of info.triggers) {
      const run = trigger.lastRun;
      if (!run || before.get(trigger.name) === now.get(trigger.name)) continue;
      const words = STATUS_WORDS[run.status];
      if (!words) continue;
      this.deps.notify(`Automation ${trigger.name} ${words}`, run.status === 'waiting' ? 'Open the run to approve or deny the step.' : 'Open the run to see what happened.', () => {
        this.deps.showWindow();
        this.deps.openRun(run.id);
      });
    }
  }

  /** The window's close: hides it while automations are on (true), else lets it close (false). */
  hideOnClose(): boolean {
    if (this.quitting || !this.tray) return false;
    if (!this.deps.told.get()) {
      this.deps.told.set();
      const where = this.deps.platform === 'darwin' ? 'the menu bar' : this.deps.platform === 'win32' ? 'the notification area' : 'the status area';
      this.deps.notify('AEL keeps running', `Your automations go on while the window is closed. Open AEL or quit it from its icon in ${where}.`);
    }
    return true;
  }

  quit(): void {
    this.quitting = true;
    this.deps.quit();
  }
}

// ---------------------------------------------------------------- start at login

export interface LoginItemApp {
  getLoginItemSettings(): { openAtLogin: boolean };
  setLoginItemSettings(settings: { openAtLogin: boolean; args?: string[] }): void;
}

export const BACKGROUND_ARG = '--background';

/**
 * The XDG autostart entry for AEL (Linux): starts the AppImage, or the installed program, in the background.
 * TryExec names the program: once it is gone (an AppImage deleted, the deb removed), the desktop skips the
 * entry (XDG Autostart spec), so nothing fails at every login.
 */
export function autostartEntry(exec: string): string {
  const quoted = /[\s"'\\$`]/.test(exec) ? `"${exec.replace(/(["\\$`])/g, '\\$1')}"` : exec;
  return ['[Desktop Entry]', 'Type=Application', 'Name=AEL', 'Comment=Runs your AEL automations', `TryExec=${desktopString(exec)}`, `Exec=${quoted} ${BACKGROUND_ARG}`, 'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n');
}

/** Start AEL when the person logs in: the OS's login items on macOS and Windows, ~/.config/autostart on Linux. */
export function loginItem(options: { platform: NodeJS.Platform; app: LoginItemApp; env: Record<string, string | undefined>; home: string; execPath: string }): {
  get(): boolean;
  set(on: boolean): void;
} {
  if (options.platform !== 'linux') {
    return {
      get: () => options.app.getLoginItemSettings().openAtLogin,
      set: (on) => options.app.setLoginItemSettings({ openAtLogin: on, ...(options.platform === 'win32' ? { args: [BACKGROUND_ARG] } : {}) }),
    };
  }
  const dir = path.join(options.env.XDG_CONFIG_HOME || path.join(options.home, '.config'), 'autostart');
  const file = path.join(dir, 'ael.desktop');
  return {
    get: () => fs.existsSync(file),
    set: (on) => {
      if (!on) return fs.rmSync(file, { force: true });
      fs.mkdirSync(dir, { recursive: true });
      // An AppImage runs from a new mount each time: start the AppImage file itself.
      fs.writeFileSync(file, autostartEntry(options.env.APPIMAGE || options.execPath), { mode: 0o644 });
    },
  };
}

/** A program's absolute path from PATH (development: the editor runs on the `node` there), or null. */
export function findOnPath(program: string, pathVar: string, platform: NodeJS.Platform): string | null {
  const names = platform === 'win32' && !/\.exe$/i.test(program) ? [`${program}.exe`, program] : [program];
  for (const dir of pathVar.split(platform === 'win32' ? ';' : ':')) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}
