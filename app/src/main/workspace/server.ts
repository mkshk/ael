// Runs the Workspace editor server: the Theia backend on its own Node.js (./bundle.ts), as a
// child process with a Node IPC channel (docs/decisions/0002-editor-integration.md).
//
// - Start: a new random access token for every start. The config (token, port, the engine's URL
//   and editor token) goes over the IPC channel, never on the command line or in the
//   environment, which terminals and extensions inherit. The server answers `ael:ready` once it
//   listens on 127.0.0.1:<port>.
// - Requests from the server (./protocol.ts) are untrusted: secrets for the editor's own key
//   store, and "open in the app" (approvals, or an .ael file in the app's editor).
// - Stop: disconnect the IPC channel, on which the server exits (with its terminals and
//   extension host); kill it if it is still there after a few seconds. If the app dies, the
//   channel closes, and the server exits the same way.
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { RotatingLog } from '../log';
import type { EditorBundle } from './bundle';
import { parseEditorMessage, type EditorProcess, type EngineAccess, type HostMessage, type OpenTarget, type SecretsOp } from './protocol';

export interface ServerChild {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly connected: boolean;
  send(message: HostMessage): boolean;
  disconnect(): void;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export type ServerSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; stdio: ['ignore', 'pipe', 'pipe', 'ipc']; windowsHide: true },
) => ServerChild;

export type ServerState = 'stopped' | 'starting' | 'ready' | 'failed' | 'stopping';

export interface EditorServerDeps {
  spawn: ServerSpawn;
  log: Pick<RotatingLog, 'info' | 'warn' | 'error' | 'addSecret' | 'removeSecret'>;
  /** Where the server's own output goes (logs/workspace.log). */
  serverLog: Pick<RotatingLog, 'info' | 'warn' | 'addSecret' | 'removeSecret'>;
  /** The engine's URL and editor token, or null while the engine is not ready. */
  engine(): EngineAccess | null;
  secrets(op: SecretsOp): unknown;
  open(target: OpenTarget): void;
  onState(state: ServerState, error?: string): void;
  token?: () => string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
}

export interface LaunchOptions {
  bundle: EditorBundle;
  port: number;
  env: Record<string, string>;
}

/** Thrown when the server did not come up; its message is shown to the person. */
export class EditorStartError extends Error {
  override name = 'EditorStartError';
}

/** Another program listens on the port (over IPv6): start again on a different one. */
export class PortTakenError extends EditorStartError {
  override name = 'PortTakenError';
}

function lines(stream: Readable | null, write: (line: string) => void): void {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trimEnd();
      buffer = buffer.slice(index + 1);
      if (line) write(line);
    }
    if (buffer.length > 64 * 1024) {
      write(buffer);
      buffer = '';
    }
  });
}

export class EditorServer {
  private child: ServerChild | null = null;
  private current: ServerState = 'stopped';
  private accessToken: string | null = null;
  private listenPort: number | null = null;
  private exited: Promise<void> = Promise.resolve();
  private lastError: string | undefined;
  private nextRequest = 1;
  private readonly waiting = new Map<number, (processes: EditorProcess[]) => void>();

  constructor(private readonly deps: EditorServerDeps) {}

  get state(): ServerState {
    return this.current;
  }

  get error(): string | undefined {
    return this.lastError;
  }

  /** The port and token of the running server, or null. */
  get access(): { port: number; token: string } | null {
    return this.current === 'ready' && this.listenPort !== null && this.accessToken ? { port: this.listenPort, token: this.accessToken } : null;
  }

  private setState(state: ServerState, error?: string): void {
    this.current = state;
    this.lastError = error;
    this.deps.onState(state, error);
  }

  /** Starts the server and resolves once it listens. Stops a running one first. */
  async start(options: LaunchOptions): Promise<{ port: number; token: string }> {
    await this.stop();
    const token = (this.deps.token ?? (() => randomBytes(32).toString('base64url')))();
    this.deps.log.addSecret(token);
    this.deps.serverLog.addSecret(token);
    this.accessToken = token;
    this.listenPort = options.port;
    this.setState('starting');
    const { bundle, port } = options;
    this.deps.log.info('workspace', `starting the editor server (${bundle.source}) on port ${port}`);
    let child: ServerChild;
    try {
      child = this.deps.spawn(
        bundle.node,
        [bundle.main, '--hostname=127.0.0.1', `--port=${port}`, `--plugins=local-dir:${bundle.plugins}`],
        { cwd: bundle.root, env: options.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true },
      );
    } catch (error) {
      const message = `the editor server did not start: ${error instanceof Error ? error.message : String(error)}`;
      this.setState('failed', message);
      throw new EditorStartError(message);
    }
    this.child = child;
    lines(child.stdout, (line) => this.deps.serverLog.info('editor', line));
    lines(child.stderr, (line) => this.deps.serverLog.warn('editor', line));

    let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const ready = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
    this.exited = new Promise<void>((resolve) => {
      child.on('exit', (code, signal) => {
        const how = signal ? `signal ${signal}` : `exit code ${code}`;
        if (this.child === child) {
          this.child = null;
          if (this.current === 'stopping' || this.current === 'stopped') {
            this.deps.log.info('workspace', `the editor server stopped (${how})`);
            this.setState('stopped');
          } else {
            const message = `the editor server stopped unexpectedly (${how}); see logs/workspace.log`;
            this.deps.log.warn('workspace', message);
            this.setState('failed', message);
          }
        }
        settle?.reject(new EditorStartError(`the editor server exited before it was ready (${how}); see logs/workspace.log`));
        resolve();
      });
    });
    child.on('error', (error) => {
      this.deps.log.warn('workspace', `editor server process error: ${error.message}`);
      settle?.reject(new EditorStartError(`the editor server did not start: ${error.message}`));
    });
    child.on('message', (raw) => {
      const message = parseEditorMessage(raw);
      if (!message) {
        this.deps.log.warn('workspace', 'ignored a message from the editor server that is not one of ours');
        return;
      }
      if (message.type === 'ael:ready') {
        if (message.port !== port) {
          settle?.reject(new EditorStartError(`the editor server listens on ${message.port}, not ${port}`));
          return;
        }
        if (message.ipv6 === 'in-use') {
          settle?.reject(new PortTakenError(`another program listens on [::1]:${port}`));
          return;
        }
        settle?.resolve();
      } else if (message.type === 'ael:secrets') {
        const { type: _type, id, ...op } = message;
        void this.answerSecrets(child, id, op);
      } else if (message.type === 'ael:open') {
        this.deps.open(message);
      } else if (message.type === 'ael:processes-reply') {
        const answer = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        answer?.(message.processes);
      }
    });

    this.send(child, { type: 'ael:config', token, port, engine: this.deps.engine() });
    const timeoutMs = this.deps.readyTimeoutMs ?? 60_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new EditorStartError(`the editor server did not start within ${Math.round(timeoutMs / 1000)} s; see logs/workspace.log`)), timeoutMs);
    });
    try {
      await Promise.race([ready, timeout]);
    } catch (error) {
      settle = null;
      clearTimeout(timer);
      const message = error instanceof Error ? error.message : String(error);
      if (this.child === child) {
        this.setState('stopping');
        await this.terminate(child);
      }
      this.setState('failed', message);
      throw error;
    }
    settle = null;
    clearTimeout(timer);
    if (this.child !== child) throw new EditorStartError('the editor server stopped while starting');
    this.deps.log.info('workspace', `the editor server is ready (pid ${child.pid ?? '?'})`);
    this.setState('ready');
    return { port, token };
  }

  /** The terminals and tasks the running editor has open; empty when it does not answer in time. */
  processes(timeoutMs = 3_000): Promise<EditorProcess[]> {
    const child = this.child;
    if (!child || this.current !== 'ready') return Promise.resolve([]);
    const id = this.nextRequest++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve([]);
      }, timeoutMs);
      this.waiting.set(id, (processes) => {
        clearTimeout(timer);
        resolve(processes);
      });
      this.send(child, { type: 'ael:processes', id });
    });
  }

  /** Shows a terminal in the editor. */
  revealTerminal(terminalId: number): void {
    if (this.child && this.current === 'ready') this.send(this.child, { type: 'ael:reveal-terminal', terminalId });
  }

  /** Tells the running server that the engine restarted (new URL or token) or stopped. */
  engineChanged(): void {
    if (this.child && this.current !== 'stopping') this.send(this.child, { type: 'ael:engine', engine: this.deps.engine() });
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.forgetToken();
      return;
    }
    this.setState('stopping');
    await this.terminate(child);
    this.forgetToken();
    if (this.current === 'stopping') this.setState('stopped');
  }

  private forgetToken(): void {
    if (!this.accessToken) return;
    this.deps.log.removeSecret(this.accessToken);
    this.deps.serverLog.removeSecret(this.accessToken);
    this.accessToken = null;
    this.listenPort = null;
  }

  private async terminate(child: ServerChild): Promise<void> {
    const exited = this.exited;
    try {
      if (child.connected) child.disconnect();
    } catch {
      // Already gone.
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), this.deps.stopTimeoutMs ?? 5_000)));
    const outcome = await Promise.race([exited.then(() => 'exited' as const), late]);
    clearTimeout(timer);
    if (outcome === 'late') {
      this.deps.log.warn('workspace', 'the editor server did not exit when asked; killing it');
      child.kill('SIGKILL');
      await exited;
    }
  }

  private send(child: ServerChild, message: HostMessage): void {
    try {
      if (child.connected) child.send(message);
    } catch (error) {
      this.deps.log.warn('workspace', `could not message the editor server: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async answerSecrets(child: ServerChild, id: number, op: SecretsOp): Promise<void> {
    try {
      const value = await this.deps.secrets(op);
      this.send(child, { type: 'ael:secrets-reply', id, ok: true, value });
    } catch (error) {
      this.send(child, { type: 'ael:secrets-reply', id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
