// The helper process that sees and acts on the screen: `python -I -m ael.hands`, the engine's own Python
// (engine/src/ael/hands, docs/decisions/0012). JSON lines on stdin and stdout; each request carries an id
// that its answer repeats. The app starts it for a computer-use session and stops it at Stop, so a stuck
// action cannot outlive the person's decision.
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { EngineSetupError, type EngineCommand } from '../engine/command';
import type { RotatingLog } from '../log';
import { HelloSchema, type Hello, type JobError } from './protocol';

/** The helper's command: the engine's interpreter, isolated (-I), running ael.hands instead of ael. */
export function helperCommand(engine: EngineCommand): { command: string; args: string[] } {
  const args = [...engine.args];
  const at = args.findIndex((a, i) => a === '-m' && args[i + 1] === 'ael');
  if (at < 0) {
    throw new EngineSetupError('Computer use needs the engine to run as "python -m ael"; AEL_ENGINE_COMMAND runs it some other way.');
  }
  args[at + 1] = 'ael.hands';
  const flags = args.slice(0, at);
  if (!flags.includes('-I')) args.splice(at, 0, '-I');
  return { command: engine.command, args };
}

/**
 * The helper's command. A development run may set AEL_HANDS_COMMAND (a JSON array), as it may set
 * AEL_ENGINE_COMMAND; a packaged app ignores both and runs its bundled engine's Python.
 */
export function resolveHelperCommand(options: { packaged: boolean; env: Record<string, string | undefined>; engine: () => EngineCommand }): { command: string; args: string[] } {
  const override = options.packaged ? undefined : options.env.AEL_HANDS_COMMAND?.trim();
  if (override) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(override);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((v) => typeof v === 'string' && v.length > 0)) {
      throw new EngineSetupError('AEL_HANDS_COMMAND must be a JSON array of strings, e.g. ["python", "-I", "-m", "ael.hands"].');
    }
    const [command, ...args] = parsed as [string, ...string[]];
    return { command, args };
  }
  return helperCommand(options.engine());
}

export type HelperAnswer = { ok: true; [key: string]: unknown } | { ok: false; code: string; error: string };

export class HelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }

  toJob(): JobError {
    return { code: this.code, message: this.message };
  }
}

export interface HelperDeps {
  command: () => { command: string; args: string[] };
  spawn: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  env: () => Record<string, string>;
  log: Pick<RotatingLog, 'info' | 'warn'>;
  /** AEL's own processes: the helper never acts on their windows. */
  protectedPids: () => number[];
  timeoutMs?: number;
}

interface Pending {
  resolve: (answer: HelperAnswer) => void;
  reject: (error: HelperError) => void;
  timer: NodeJS.Timeout;
}

export class HandsHelper {
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<Hello> | null = null;
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';
  /** The running helper has said hello. */
  private ready = false;
  /** The last hello: backend, accessibility, permissions, screen size. Kept while the helper is stopped. */
  hello: Hello | null = null;
  /** Why the helper could not start (Wayland, no display, macOS permissions). */
  startError: JobError | null = null;

  constructor(private readonly deps: HelperDeps) {}

  get running(): boolean {
    return this.child !== null;
  }

  /** Starts the helper if it is not running, and says hello (the protected pids). */
  start(): Promise<Hello> {
    if (this.child && this.ready && this.hello) return Promise.resolve(this.hello);
    this.starting ??= this.launch().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async launch(): Promise<Hello> {
    let spec: { command: string; args: string[] };
    try {
      spec = this.deps.command();
    } catch (error) {
      throw new HelperError('unsupported', error instanceof Error ? error.message : String(error));
    }
    const child = this.deps.spawn(spec.command, spec.args, {
      env: { ...this.deps.env(), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      windowsHide: true,
      stdio: 'pipe',
    } as SpawnOptionsWithoutStdio);
    this.child = child;
    this.ready = false;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.feed(child, chunk));
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) this.deps.log.warn('computer', `helper: ${text.slice(0, 500)}`);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => this.gone(child, `the helper could not start: ${error.message}`));
    child.on('exit', (code, signal) => this.gone(child, `the helper stopped (${signal ?? `exit code ${code}`})`));
    const answer = await this.send({ op: 'hello', protect: this.deps.protectedPids() }, 20_000);
    if (!answer.ok) {
      this.stop(answer.code, answer.error);
      throw new HelperError(answer.code, answer.error);
    }
    const hello = HelloSchema.safeParse(answer);
    if (!hello.success) {
      this.stop('failed', 'the helper said hello in a way the app does not understand');
      throw new HelperError('failed', 'the helper said hello in a way the app does not understand');
    }
    this.hello = hello.data;
    this.ready = true;
    this.startError = null;
    this.deps.log.info('computer', `helper started: ${hello.data.backend}, accessibility ${hello.data.accessibility ? 'on' : 'off'}`);
    return hello.data;
  }

  /** One request; the answer, or a HelperError when the helper is gone or too slow. */
  async request(op: string, fields: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperAnswer> {
    await this.start();
    return this.send({ op, ...fields }, timeoutMs ?? this.deps.timeoutMs ?? 30_000);
  }

  /** Tells a running helper the protected pids again (AEL starts and ends renderer processes). */
  async protect(): Promise<void> {
    if (!this.child || !this.ready) return;
    await this.send({ op: 'protect', pids: this.deps.protectedPids() }, 5_000).catch(() => undefined);
  }

  private send(request: Record<string, unknown>, timeoutMs: number): Promise<HelperAnswer> {
    const child = this.child;
    if (!child) return Promise.reject(new HelperError('gone', 'the helper is not running'));
    const id = this.next++;
    return new Promise<HelperAnswer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HelperError('failed', `the helper did not answer ${String(request.op)} in time`));
        // A helper that hangs on one request may hang on the next: start afresh.
        this.stop('failed', 'the helper was restarted after a request took too long');
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ ...request, id })}\n`);
    });
  }

  private feed(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (child !== this.child) return;
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let answer: Record<string, unknown>;
      try {
        answer = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.deps.log.warn('computer', 'the helper wrote a line that is not JSON');
        continue;
      }
      if (answer.id === null && answer.ok === false) {
        // It could not start at all (Wayland, no display): every waiting request fails with that.
        this.startError = { code: String(answer.code ?? 'failed'), message: String(answer.error ?? 'the helper could not start') };
        this.failAll(new HelperError(this.startError.code, this.startError.message));
        continue;
      }
      const pending = typeof answer.id === 'number' ? this.pending.get(answer.id) : undefined;
      if (!pending) continue;
      this.pending.delete(answer.id as number);
      clearTimeout(pending.timer);
      if (answer.ok === true) pending.resolve(answer as HelperAnswer);
      else pending.resolve({ ok: false, code: String(answer.code ?? 'failed'), error: String(answer.error ?? 'the helper failed') });
    }
  }

  private gone(child: ChildProcessWithoutNullStreams, why: string): void {
    if (child !== this.child) return;
    this.child = null;
    this.ready = false;
    this.failAll(new HelperError('gone', why));
  }

  private failAll(error: HelperError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  /** Ends the helper now: Stop, the end of every session, or the app quitting. */
  stop(code = 'stopped', message = 'the person pressed Stop'): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.ready = false;
    this.failAll(new HelperError(code, message));
    child.stdin.end();
    child.kill();
  }
}
