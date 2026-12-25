// Computer-use sessions (docs/decisions/0012): a run may see and act on the screen only while the person's
// approval of its session lasts. The app records a session when the person approves the run's
// `computer.session` request in the app (engine/api.ts), and refuses every job of a run without one. A
// session ends with the run (the engine's `end` job), at its time limit, or when the person presses Stop.

export interface ComputerSession {
  runId: string;
  /** The approval's node (`<step>@session<n>`). */
  node: string;
  apps: string[];
  minutes: number;
  startedAt: number;
  endsAt: number;
}

export type SessionEnd = 'ended' | 'expired' | 'stopped';

export type SessionState = { state: 'active'; session: ComputerSession } | { state: 'none' | SessionEnd };

export interface SessionStoreOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

const MAX_MINUTES = 24 * 60;

export class SessionStore {
  private readonly sessions = new Map<string, ComputerSession>();
  private readonly timers = new Map<string, unknown>();
  /** How each run's last session ended, so its next job hears why (expired, stopped). */
  private readonly ended = new Map<string, SessionEnd>();
  private readonly listeners = new Set<(sessions: ComputerSession[], why: SessionEnd | 'began' | null) => void>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;

  constructor(options: SessionStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  /** The person approved the run's session in the app. Replaces an older session of the same run. */
  begin(runId: string, node: string, apps: string[], minutes: number): ComputerSession {
    const length = Math.max(1, Math.min(MAX_MINUTES, Math.floor(minutes)));
    const startedAt = this.now();
    const session: ComputerSession = { runId, node, apps: [...apps], minutes: length, startedAt, endsAt: startedAt + length * 60_000 };
    this.clear(runId);
    this.sessions.set(runId, session);
    this.ended.delete(runId);
    this.timers.set(
      runId,
      this.setTimer(() => this.end(runId, 'expired'), length * 60_000),
    );
    this.emit('began');
    return session;
  }

  state(runId: string): SessionState {
    const session = this.sessions.get(runId);
    if (session) {
      if (this.now() < session.endsAt) return { state: 'active', session };
      this.end(runId, 'expired');
    }
    return { state: this.ended.get(runId) ?? 'none' };
  }

  /** Ends one run's session. `ended` (the run is over) forgets the run altogether. */
  end(runId: string, why: SessionEnd): boolean {
    const had = this.sessions.has(runId);
    this.clear(runId);
    this.sessions.delete(runId);
    if (why === 'ended') this.ended.delete(runId);
    else if (had || why === 'stopped') this.ended.set(runId, why);
    if (had) this.emit(why);
    return had;
  }

  /** Stop: ends every session. The run ids, so their runs can be cancelled. */
  stopAll(): string[] {
    const ids = [...this.sessions.keys()];
    for (const id of ids) {
      this.clear(id);
      this.sessions.delete(id);
      this.ended.set(id, 'stopped');
    }
    if (ids.length) this.emit('stopped');
    return ids;
  }

  /** A pending approval was not approved after all (the engine refused the decision): no session. */
  cancel(runId: string, startedAt: number): void {
    const session = this.sessions.get(runId);
    if (!session || session.startedAt !== startedAt) return;
    this.clear(runId);
    this.sessions.delete(runId);
    this.emit(null);
  }

  active(): ComputerSession[] {
    const now = this.now();
    return [...this.sessions.values()].filter((s) => now < s.endsAt);
  }

  onChange(listener: (sessions: ComputerSession[], why: SessionEnd | 'began' | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private clear(runId: string): void {
    const timer = this.timers.get(runId);
    if (timer !== undefined) this.clearTimer(timer);
    this.timers.delete(runId);
  }

  private emit(why: SessionEnd | 'began' | null): void {
    const sessions = this.active();
    for (const listener of this.listeners) listener(sessions, why);
  }
}
