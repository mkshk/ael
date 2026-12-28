// Computer use in the app, put together (docs/decisions/0012): the helper, the sessions, the job service,
// the overlay and the stop key, and what Settings → "Computer use" shows.
//
// - When the engine is ready, the helper says hello once, and the app tells the engine what it found
//   (POST /v1/computer/status), for the Tools roster. The helper then stops until a session needs it.
// - A session begins when the person approves a run's `computer.session` request in the app
//   (beginFromApproval, called by the approvals handler before it sends the decision).
// - While a session is active: the overlay is up and the stop key is held. Stop (banner, key or Settings)
//   ends every session, kills the helper and cancels the runs. On Wayland the desktop's own sharing indicator
//   stands in for the overlay, and its Stop does the same (decision 0024).
import fs from 'node:fs';
import { z } from 'zod';
import { COMPUTER_MODEL, STOP_HOTKEY, StopKeySchema, type ComputerInfo, type PermissionPane, type Retention, type ShotRequest, type ShotView, type StopKey } from '../../shared/computer';
import type { IpcResult } from '../../shared/ipc';
import type { Progress } from '../../shared/setup';
import type { InvokeContext } from '../ipc';
import type { EngineClient } from '../engine/client';
import type { RotatingLog } from '../log';
import type { HandsHelper } from './helper';
import type { ComputerService } from './service';
import type { SessionStore } from './sessions';
import type { ShotStore } from './shots';
import { MACOS_SETTINGS_PANES } from '../external';

const SettingsSchema = z.object({
  retentionDays: z.union([z.literal(1), z.literal(7), z.literal(30)]).default(7),
  stopKey: StopKeySchema.default(STOP_HOTKEY),
});

/** macOS System Settings panes for the two permissions computer use needs. */
const PANES: Record<PermissionPane, string> = MACOS_SETTINGS_PANES;

export interface ComputerManagerDeps {
  client: Pick<EngineClient, 'request'>;
  helper: Pick<HandsHelper, 'start' | 'stop' | 'protect' | 'hello' | 'startError' | 'running'>;
  sessions: SessionStore;
  service: Pick<ComputerService, 'start' | 'stop'>;
  shots: Pick<ShotStore, 'crop' | 'cleanup'>;
  overlay: { show(): void; hide(): void };
  hotkey: { register(accelerator: string, fn: () => void): boolean; unregister(accelerator: string): void };
  settingsFile: string;
  broadcast: (info: ComputerInfo) => void;
  log: Pick<RotatingLog, 'info' | 'warn'>;
  platform: NodeJS.Platform;
  openExternal: (url: string) => Promise<void>;
  addRole: (role: 'computer', ref: string) => Promise<Progress>;
  modelSize: (ref: string) => number | null;
  now?: () => number;
}

interface PendingApproval {
  run_id: string;
  path: string;
  capability: string;
  args?: { apps?: unknown; minutes?: unknown } | null;
  status: string;
}

export class ComputerManager {
  private hotkeyHeld = false;
  private retention: Retention = 7;
  private stopKey: StopKey = STOP_HOTKEY;
  private model: ComputerInfo['model'] = null;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: ComputerManagerDeps) {
    const settings = this.readSettings();
    this.retention = settings.retentionDays;
    this.stopKey = settings.stopKey;
    deps.sessions.onChange((sessions, why) => {
      if (sessions.length > 0) {
        // Wayland: the desktop shows its own sharing indicator, with its own Stop. AEL's overlay windows could
        // not stay on top there, and one coming to the front would take it from the window the person shared.
        if (deps.helper.hello?.backend !== 'wayland') deps.overlay.show();
        this.holdKey();
      } else {
        deps.overlay.hide();
        this.releaseKey();
        // No session needs the helper: end it, so nothing can act until the next approval.
        deps.helper.stop(why === 'stopped' ? 'stopped' : 'no_session', why === 'stopped' ? 'the person pressed Stop' : 'the computer-use session ended');
      }
      if (why && why !== 'began') deps.log.info('computer', `a session ${why === 'expired' ? 'reached its time limit' : why === 'stopped' ? 'was stopped' : 'ended'}`);
      this.changed();
    });
  }

  private readSettings(): z.infer<typeof SettingsSchema> {
    try {
      return SettingsSchema.parse(JSON.parse(fs.readFileSync(this.deps.settingsFile, 'utf8')));
    } catch {
      return { retentionDays: 7, stopKey: STOP_HOTKEY };
    }
  }

  private writeSettings(): void {
    fs.writeFileSync(this.deps.settingsFile, JSON.stringify({ retentionDays: this.retention, stopKey: this.stopKey }), { mode: 0o600 });
  }

  /** The app has started: delete old screenshots now and once a day. */
  startCleanup(): void {
    const run = (): void => {
      const removed = this.deps.shots.cleanup(this.retention);
      if (removed) this.deps.log.info('computer', `deleted ${removed} screenshot${removed === 1 ? '' : 's'} older than ${this.retention} days`);
    };
    run();
    this.cleanupTimer ??= setInterval(run, 86_400_000);
    this.cleanupTimer.unref?.();
  }

  /** The engine is ready: follow its jobs, and tell it what the helper can do here. */
  async engineReady(): Promise<void> {
    this.deps.service.start();
    await this.refreshModel();
    let status: Record<string, unknown>;
    try {
      const hello = await this.deps.helper.start();
      status = {
        backend: hello.backend,
        accessibility: hello.accessibility,
        platform: hello.platform,
        size: hello.size,
        ...(hello.accessibility_note ? { accessibility_note: hello.accessibility_note } : {}),
        ...(hello.permissions ? { permissions: hello.permissions } : {}),
        ...(hello.note ? { note: hello.note } : {}),
      };
    } catch (error) {
      status = { error: error instanceof Error ? error.message : String(error), platform: this.deps.platform };
    }
    if (this.deps.sessions.active().length === 0) this.deps.helper.stop('no_session', 'no computer-use session');
    try {
      await this.deps.client.request('POST', '/v1/computer/status', { body: status });
    } catch (error) {
      this.deps.log.warn('computer', `could not tell the engine about computer use: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.changed();
  }

  /** The engine stopped or restarts: its runs and their sessions are gone. */
  engineStopped(): void {
    this.deps.service.stop();
    for (const session of this.deps.sessions.active()) this.deps.sessions.end(session.runId, 'ended');
  }

  private async refreshModel(): Promise<void> {
    try {
      const body = (await this.deps.client.request('GET', '/v1/models')) as { roles?: { name?: unknown; model?: unknown; provider?: unknown }[] };
      const roles = Array.isArray(body.roles) ? body.roles : [];
      const pick = (name: string) => roles.find((r) => r.name === name && r.provider === 'ollama' && typeof r.model === 'string');
      const computer = pick('computer');
      const vision = pick('vision');
      this.model = computer ? { role: 'computer', model: String(computer.model) } : vision ? { role: 'vision', model: String(vision.model) } : null;
    } catch {
      this.model = null;
    }
  }

  /**
   * The person is approving a request in the app. For a run's computer-use session, the session begins
   * now, before the decision goes to the engine, so the run's first job finds it. The returned function
   * takes it back if the engine does not record the approval.
   */
  async beginFromApproval(runId: string, node: string, decision: 'approve' | 'deny'): Promise<(approved: boolean) => void> {
    const noop = (): void => {};
    if (decision !== 'approve' || !/@session\d+$/.test(node)) return noop;
    const body = (await this.deps.client.request('GET', '/v1/approvals')) as { approvals?: PendingApproval[] };
    const record = (body.approvals ?? []).find((a) => a.run_id === runId && a.path === node && a.capability === 'computer.session' && a.status === 'pending');
    if (!record) return noop;
    const apps = Array.isArray(record.args?.apps) ? record.args.apps.filter((a): a is string => typeof a === 'string') : [];
    const minutes = typeof record.args?.minutes === 'number' ? record.args.minutes : 30;
    if (apps.length === 0) return noop;
    const session = this.deps.sessions.begin(runId, node, apps, minutes);
    this.deps.log.info('computer', `session for run ${runId} approved in the app: ${apps.includes('*') ? 'any app' : apps.join(', ')}, ${session.minutes} minutes`);
    return (approved) => {
      if (!approved) this.deps.sessions.cancel(runId, session.startedAt);
    };
  }

  /** Stop: every session ends, the helper is killed, and the runs are cancelled. */
  async stop(source: string): Promise<void> {
    this.deps.helper.stop('stopped', 'the person pressed Stop');
    const runs = this.deps.sessions.stopAll();
    this.deps.log.info('computer', `Stop pressed (${source}): ${runs.length} session${runs.length === 1 ? '' : 's'} ended`);
    await Promise.all(
      runs.map((id) =>
        this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(id)}/cancel`).catch((error: unknown) => {
          this.deps.log.warn('computer', `could not cancel run ${id} after Stop: ${error instanceof Error ? error.message : String(error)}`);
        }),
      ),
    );
  }

  private holdKey(): void {
    if (this.hotkeyHeld) return;
    this.hotkeyHeld = this.deps.hotkey.register(this.stopKey, () => void this.stop('the stop key'));
    if (!this.hotkeyHeld) this.deps.log.warn('computer', `another program holds ${this.stopKey}; Stop is on the banner`);
  }

  private releaseKey(): void {
    if (!this.hotkeyHeld) return;
    this.deps.hotkey.unregister(this.stopKey);
    this.hotkeyHeld = false;
  }

  info(): ComputerInfo {
    const hello = this.deps.helper.hello;
    const sessions = this.deps.sessions.active();
    const size = this.deps.modelSize(COMPUTER_MODEL);
    return {
      backend: hello?.backend ?? null,
      accessibility: hello?.accessibility ?? false,
      accessibilityNote: hello?.accessibility_note ?? null,
      permissions: hello?.permissions ?? null,
      problem: this.deps.helper.startError?.message ?? null,
      platform: this.deps.platform,
      sessions: sessions.map((s) => ({ runId: s.runId, node: s.node, apps: s.apps, minutes: s.minutes, endsAt: s.endsAt })),
      hotkey: this.stopKey,
      hotkeyRegistered: this.hotkeyHeld || sessions.length === 0,
      retentionDays: this.retention,
      model: this.model,
      offer: this.model?.role === 'computer' || !size ? null : { model: COMPUTER_MODEL, sizeBytes: size },
    };
  }

  setRetention(days: Retention): ComputerInfo {
    this.retention = days;
    this.writeSettings();
    this.deps.shots.cleanup(days);
    this.changed();
    return this.info();
  }

  /** A new stop key: held at once when a session runs, else from the next session on. */
  setStopKey(key: StopKey): ComputerInfo {
    const held = this.hotkeyHeld;
    this.releaseKey();
    this.stopKey = StopKeySchema.parse(key);
    this.writeSettings();
    if (held) this.holdKey();
    this.deps.log.info('computer', `the stop key is now ${key}`);
    this.changed();
    return this.info();
  }

  shot(request: ShotRequest): ShotView | null {
    return this.deps.shots.crop(request.id, request.box);
  }

  async openPermission(pane: PermissionPane): Promise<void> {
    if (this.deps.platform !== 'darwin') return;
    await this.deps.openExternal(PANES[pane]);
  }

  /** Downloads the offered model for the `computer` role, through setup; the [models] change waits for Apply. */
  addModel(): Promise<Progress> {
    this.deps.log.info('computer', `downloading ${COMPUTER_MODEL} for the computer role, asked in Settings`);
    return this.deps.addRole('computer', COMPUTER_MODEL);
  }

  private changed(): void {
    this.deps.broadcast(this.info());
  }

  dispose(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.releaseKey();
    this.deps.overlay.hide();
    this.deps.service.stop();
  }
}

/** The IPC handlers. Errors with a code (setup's, the engine's, the helper's) become failed results. */
export function computerHandlers(manager: ComputerManager) {
  const guard = async <T>(work: () => T | Promise<T>): Promise<IpcResult<T>> => {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      const code: unknown = error instanceof Error ? (error as unknown as { code?: unknown }).code : undefined;
      if (error instanceof Error && typeof code === 'string') return { ok: false, error: { code, message: error.message } };
      throw error;
    }
  };
  return {
    computerInfo: () => guard(() => manager.info()),
    computerStop: () =>
      guard(async () => {
        await manager.stop('the app');
        return null;
      }),
    computerShot: (_: InvokeContext, request: ShotRequest) => guard(() => manager.shot(request)),
    computerSetRetention: (_: InvokeContext, days: Retention) => guard(() => manager.setRetention(days)),
    computerSetStopKey: (_: InvokeContext, key: StopKey) => guard(() => manager.setStopKey(key)),
    computerOpenPermission: (_: InvokeContext, pane: PermissionPane) =>
      guard(async () => {
        await manager.openPermission(pane);
        return null;
      }),
    computerAddModel: () => guard(() => manager.addModel()),
  };
}
