// Runs the engine (`ael serve`, engine/docs/SERVE.md) as a child process and keeps it running.
//
// - Spawn: new random tokens for every start, written as one JSON line on stdin. Tokens
//   never go on the command line or into the environment. Stdin stays open: the engine
//   stops when it closes, so it also exits if the app is killed.
// - Ready: the engine's single stdout line gives its loopback URL, pid and version.
// - Health: GET /v1/health with the app token every few seconds.
// - Restart: after an unexpected exit, a failed start or repeated health failures, with
//   exponential backoff. After too many failures in a row it stops trying ("failed") until
//   the person restarts it.
// - Logs: the engine's stdout and stderr go to engine.log; the supervisor's own events go
//   to the app log. Tokens are registered as secrets with both logs, so they are masked.
// - Stop: close stdin, wait, then SIGTERM, then SIGKILL.
//
// The tokens stay in the main process: endpoint() hands them to the engine client
// (./client.ts), which sends the presence token only with a decision the person made in the
// app's own window (../presence.ts, docs/decisions/0004).
import type { SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { EngineState, EngineStatus } from '../../shared/ipc';
import { redact, type RotatingLog } from '../log';
import type { EngineEndpoint } from './client';
import { EngineSetupError, type EngineCommand } from './command';

export interface ChildLike {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface EngineTokens {
  app: string;
  editor: string;
  presence: string;
}

/** Three distinct random tokens of 43 URL-safe characters (256 bits each). */
export function newTokens(random: (bytes: number) => Buffer = randomBytes): EngineTokens {
  const make = (): string => random(32).toString('base64url');
  const tokens = { app: make(), editor: make(), presence: make() };
  if (new Set(Object.values(tokens)).size !== 3) throw new Error('token generator returned duplicates');
  return tokens;
}

export interface SupervisorOptions {
  readyTimeoutMs: number;
  healthIntervalMs: number;
  healthTimeoutMs: number;
  /** Consecutive failed health checks before the engine is restarted. */
  healthFailureLimit: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Failed starts in a row before giving up. */
  maxAttempts: number;
  /** A run that stays ready this long resets the count of failures in a row. */
  stableAfterMs: number;
  /** How long to wait after closing stdin before SIGTERM, then before SIGKILL. */
  stopGraceMs: number;
  killGraceMs: number;
}

export const defaultOptions: SupervisorOptions = {
  readyTimeoutMs: 60_000,
  healthIntervalMs: 5_000,
  healthTimeoutMs: 3_000,
  healthFailureLimit: 3,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  maxAttempts: 5,
  stableAfterMs: 60_000,
  stopGraceMs: 5_000,
  killGraceMs: 3_000,
};

/** Delay before start attempt number `failures + 1`: base, 2×base, 4×base, … up to max. */
export function backoffDelay(failures: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, failures - 1));
}

const ReadyLine = z.object({
  event: z.literal('ready'),
  url: z.string(),
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  version: z.string(),
  ir_version: z.string(),
});

/** Variables the engine must not inherit from Electron. */
export function childEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS' || key === 'AEL_ENGINE_COMMAND') continue;
    out[key] = value;
  }
  return out;
}

export type HealthFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean }>;

export interface SupervisorDeps {
  resolveCommand: () => EngineCommand;
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildLike;
  fetch: HealthFetch;
  dataDir: string;
  log: RotatingLog;
  engineLog: RotatingLog;
  /** The engine's environment, asked for at every start (cloud keys change between starts). */
  env?: Record<string, string | undefined> | (() => Record<string, string | undefined>);
  tokens?: () => EngineTokens;
  /**
   * More keys for the stdin line, asked for at every start: the run store's URL when it is the
   * app's PostgreSQL (docs/desktop-app.md, "Setup"). Values are secrets: masked in the logs.
   */
  launchExtra?: () => { store?: string };
  /**
   * The profile to run, asked for at every start (`--profile`): the signed-in account's, or
   * "default" without sign-in. Null means nobody is signed in: the engine stays stopped.
   * Without this the engine uses its own default profile.
   */
  profile?: () => string | null;
  now?: () => number;
  options?: Partial<SupervisorOptions>;
}

const STDERR_TAIL = 20;

export class EngineSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly opts: SupervisorOptions;
  private readonly now: () => number;
  private readonly listeners = new Set<(status: EngineStatus) => void>();

  private state: EngineState = 'stopped';
  private child: ChildLike | null = null;
  private tokens: EngineTokens | null = null;
  private url: string | null = null;
  private info: { version?: string; irVersion?: string; pid?: number } = {};
  private restarts = 0;
  private failures = 0;
  private lastError: string | undefined;
  private retryAt: number | undefined;
  private healthFailures = 0;
  private healthInFlight = false;
  private killReason: string | null = null;
  private stderrTail: string[] = [];
  private stopping: Promise<void> | null = null;
  /** Bumped whenever a child is retired, so late events from it are ignored. */
  private generation = 0;
  private timers: { ready?: NodeJS.Timeout; health?: NodeJS.Timeout; stable?: NodeJS.Timeout; retry?: NodeJS.Timeout } = {};

  constructor(deps: SupervisorDeps) {
    this.deps = deps;
    this.opts = { ...defaultOptions, ...deps.options };
    this.now = deps.now ?? (() => Date.now());
  }

  status(): EngineStatus {
    const status: EngineStatus = { state: this.state, restarts: this.restarts };
    if (this.state === 'ready' || this.state === 'stopping') {
      if (this.info.version !== undefined) status.version = this.info.version;
      if (this.info.irVersion !== undefined) status.irVersion = this.info.irVersion;
      if (this.info.pid !== undefined) status.pid = this.info.pid;
    }
    if (this.lastError !== undefined) status.lastError = this.lastError;
    if (this.retryAt !== undefined) status.retryAt = this.retryAt;
    return status;
  }

  /** Where and how to reach the engine while it is ready; null otherwise. */
  endpoint(): EngineEndpoint | null {
    if (this.state !== 'ready' || !this.url || !this.tokens) return null;
    return { url: this.url, appToken: this.tokens.app, presenceToken: this.tokens.presence };
  }

  /**
   * The engine as the Workspace editor may use it: its URL and the editor token (check,
   * compile, dry runs and its own runs; engine/docs/SERVE.md). Never the app or presence token.
   */
  editorAccess(): { url: string; token: string } | null {
    if (this.state !== 'ready' || !this.url || !this.tokens) return null;
    return { url: this.url, token: this.tokens.editor };
  }

  onStatus(listener: (status: EngineStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts the engine if it is stopped or has given up. */
  start(): void {
    if (this.state !== 'stopped' && this.state !== 'failed') return;
    this.failures = 0;
    this.launch();
  }

  /** The person asked for a restart: stop, forget past failures, start again. */
  async restart(): Promise<EngineStatus> {
    await this.stop();
    this.failures = 0;
    this.lastError = undefined;
    this.launch();
    return this.status();
  }

  /** Stops the engine and any pending restart. Resolves once the process has exited. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.clearTimers();
    this.retryAt = undefined;
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.retire();
      this.setState('stopped');
      return Promise.resolve();
    }
    this.log('info', 'stopping');
    this.setState('stopping');
    this.stopping = new Promise<void>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      const done = (): void => {
        timers.forEach(clearTimeout);
        resolve();
      };
      child.once('exit', done);
      child.stdin?.end(); // the engine stops when stdin closes
      timers.push(
        setTimeout(() => {
          this.log('warn', `still running ${this.opts.stopGraceMs} ms after stdin closed; sending SIGTERM`);
          child.kill('SIGTERM');
          timers.push(
            setTimeout(() => {
              this.log('warn', 'still running after SIGTERM; killing it');
              child.kill('SIGKILL');
              timers.push(setTimeout(done, this.opts.killGraceMs)); // never hang the app's exit
            }, this.opts.killGraceMs),
          );
        }, this.opts.stopGraceMs),
      );
    }).finally(() => {
      this.stopping = null;
      this.retire();
      this.setState('stopped');
      this.log('info', 'stopped');
    });
    return this.stopping;
  }

  private launch(): void {
    this.clearTimers();
    this.retire();
    const gen = this.generation;
    this.info = {};
    this.healthFailures = 0;
    this.killReason = null;
    this.stderrTail = [];
    this.retryAt = undefined;

    const profile = this.deps.profile ? this.deps.profile() : undefined;
    if (profile === null) {
      this.log('info', 'not starting: no profile is open (nobody is signed in)');
      this.setState('stopped');
      return;
    }
    if (profile !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(profile)) {
      this.lastError = `The profile name ${JSON.stringify(profile)} is not valid.`;
      this.log('error', this.lastError);
      this.setState('failed');
      return;
    }

    let command: EngineCommand;
    try {
      command = this.deps.resolveCommand();
    } catch (error) {
      // A setup problem does not fix itself, so there is no automatic retry.
      this.lastError = error instanceof EngineSetupError ? error.message : `Could not find the engine: ${message(error)}`;
      this.log('error', this.lastError);
      this.setState('failed');
      return;
    }

    const tokens = (this.deps.tokens ?? newTokens)();
    for (const token of Object.values(tokens)) {
      this.deps.log.addSecret(token);
      this.deps.engineLog.addSecret(token);
    }
    this.tokens = tokens;
    let extra: { store?: string } = {};
    try {
      extra = this.deps.launchExtra?.() ?? {};
    } catch (error) {
      this.log('warn', `starting without the configured run store: ${message(error)}`);
    }
    for (const value of Object.values(extra)) {
      if (typeof value !== 'string') continue;
      const secrets = [value];
      try {
        const password = decodeURIComponent(new URL(value).password);
        if (password) secrets.push(password);
      } catch {
        // not a URL: the whole value is the secret
      }
      for (const secret of secrets) {
        this.deps.log.addSecret(secret);
        this.deps.engineLog.addSecret(secret);
      }
    }
    const args = [...command.args, 'serve', '--data-dir', this.deps.dataDir, ...(profile ? ['--profile', profile] : []), '--tokens-stdin'];
    this.log('info', `starting (${command.source}): ${[command.command, ...args].join(' ')}`);
    this.setState('starting');

    let child: ChildLike;
    try {
      child = this.deps.spawn(command.command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: this.deps.dataDir,
        env: childEnv((typeof this.deps.env === 'function' ? this.deps.env() : this.deps.env) ?? process.env),
      });
    } catch (error) {
      this.fail(gen, `Could not start the engine: ${message(error)}`);
      return;
    }
    this.child = child;
    child.on('error', (error) => this.fail(gen, `Could not start the engine: ${message(error)}`));
    child.on('exit', (code, signal) => this.onExit(gen, code, signal));
    child.stdin?.on('error', () => {}); // EPIPE when the engine exits before reading
    child.stdin?.write(`${JSON.stringify({ ...tokens, ...extra })}\n`);

    let first = true;
    lines(child.stdout, (line) => {
      if (first) {
        first = false;
        this.onReadyLine(gen, line);
      } else {
        this.deps.engineLog.info('stdout', line);
      }
    });
    lines(child.stderr, (line) => {
      this.deps.engineLog.info('stderr', line);
      if (line.trim()) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
      }
    });
    this.timers.ready = setTimeout(
      () => this.killForRestart(gen, `The engine did not report ready within ${this.opts.readyTimeoutMs / 1000} s`),
      this.opts.readyTimeoutMs,
    );
  }

  private onReadyLine(gen: number, line: string): void {
    if (gen !== this.generation) return;
    let ready: z.infer<typeof ReadyLine>;
    try {
      ready = ReadyLine.parse(JSON.parse(line));
    } catch {
      this.deps.engineLog.warn('stdout', `unexpected first line: ${line.slice(0, 200)}`);
      this.killForRestart(gen, 'The engine did not start as expected (no ready line)');
      return;
    }
    const loopback = [`http://127.0.0.1:${ready.port}`, `http://[::1]:${ready.port}`];
    if (!loopback.includes(ready.url)) {
      this.killForRestart(gen, 'The engine reported an address outside this machine');
      return;
    }
    clearTimeout(this.timers.ready);
    this.url = ready.url;
    this.info = { version: ready.version, irVersion: ready.ir_version, pid: ready.pid };
    this.lastError = undefined;
    this.log('info', `ready: pid ${ready.pid}, version ${ready.version}, ${ready.ir_version}, port ${ready.port}`);
    this.setState('ready');
    this.timers.health = setInterval(() => void this.checkHealth(gen), this.opts.healthIntervalMs);
    this.timers.stable = setTimeout(() => {
      this.failures = 0;
    }, this.opts.stableAfterMs);
  }

  private async checkHealth(gen: number): Promise<void> {
    if (this.healthInFlight || gen !== this.generation || this.state !== 'ready' || !this.url || !this.tokens) return;
    this.healthInFlight = true;
    let ok = false;
    try {
      const response = await this.deps.fetch(`${this.url}/v1/health`, {
        headers: { Authorization: `Bearer ${this.tokens.app}` },
        signal: AbortSignal.timeout(this.opts.healthTimeoutMs),
      });
      ok = response.ok;
    } catch {
      ok = false;
    } finally {
      this.healthInFlight = false;
    }
    if (gen !== this.generation || this.state !== 'ready') return;
    if (ok) {
      this.healthFailures = 0;
      return;
    }
    this.healthFailures += 1;
    this.log('warn', `health check failed (${this.healthFailures} of ${this.opts.healthFailureLimit})`);
    if (this.healthFailures >= this.opts.healthFailureLimit) {
      this.killForRestart(gen, `The engine stopped answering (${this.opts.healthFailureLimit} health checks failed)`);
    }
  }

  /** The engine misbehaves: kill it hard. Its exit then schedules the restart. */
  private killForRestart(gen: number, reason: string): void {
    if (gen !== this.generation || !this.child) return;
    this.killReason = reason;
    this.clearTimers();
    this.log('warn', `${reason}; killing it`);
    this.child.kill('SIGKILL');
  }

  private onExit(gen: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (gen !== this.generation || this.state === 'stopping') return;
    const reason =
      this.killReason ??
      (signal ? `The engine was stopped by ${signal}` : `The engine exited unexpectedly (code ${code ?? 'unknown'})`);
    this.fail(gen, reason);
  }

  private fail(gen: number, reason: string): void {
    if (gen !== this.generation || this.state === 'stopping') return;
    const last = this.stderrTail.at(-1);
    const detail = last && !this.killReason ? `: ${last.trim().slice(0, 300)}` : '';
    const secrets = this.secretValues();
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL');
    this.retire();
    this.failures += 1;
    this.lastError = redact(`${reason}${detail}`, secrets);
    if (this.failures >= this.opts.maxAttempts) {
      this.retryAt = undefined;
      this.log('error', `giving up after ${this.failures} failed starts in a row. ${this.lastError}`);
      this.setState('failed');
      return;
    }
    const delay = backoffDelay(this.failures, this.opts.backoffBaseMs, this.opts.backoffMaxMs);
    this.restarts += 1;
    this.retryAt = this.now() + delay;
    this.log('warn', `${this.lastError}. Restarting in ${delay} ms (attempt ${this.failures + 1} of ${this.opts.maxAttempts})`);
    this.setState('restarting');
    this.timers.retry = setTimeout(() => this.launch(), delay);
  }

  /** Forget the current child: its late events are ignored from now on. */
  private retire(): void {
    this.generation += 1;
    this.child = null;
    this.url = null;
    this.tokens = null;
    this.clearTimers();
  }

  private secretValues(): string[] {
    return this.tokens ? Object.values(this.tokens) : [];
  }

  private clearTimers(): void {
    clearTimeout(this.timers.ready);
    clearInterval(this.timers.health);
    clearTimeout(this.timers.stable);
    clearTimeout(this.timers.retry);
    this.timers = {};
  }

  private setState(state: EngineState): void {
    this.state = state;
    const status = this.status();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        this.log('error', `status listener failed: ${message(error)}`);
      }
    }
  }

  private log(level: 'info' | 'warn' | 'error', text: string): void {
    this.deps.log[level]('engine', text);
  }
}

function message(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && !error.message.includes(code) ? `${error.message} (${code})` : error.message;
  }
  return String(error);
}

/** Calls `onLine` for each complete line of a text stream. */
function lines(stream: Readable | null, onLine: (line: string) => void): void {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      onLine(buffer.slice(0, index).replace(/\r$/, ''));
      buffer = buffer.slice(index + 1);
    }
  });
  stream.on('end', () => {
    if (buffer) onLine(buffer);
    buffer = '';
  });
  stream.on('error', () => {});
}
