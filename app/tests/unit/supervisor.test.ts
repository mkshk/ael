import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineSetupError, type EngineCommand } from '../../src/main/engine/command';
import {
  backoffDelay,
  childEnv,
  EngineSupervisor,
  newTokens,
  type EngineTokens,
  type SupervisorOptions,
} from '../../src/main/engine/supervisor';
import { RotatingLog } from '../../src/main/log';
import type { EngineStatus } from '../../src/shared/ipc';

class FakeChild extends EventEmitter {
  readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: string[] = [];
  stdinText = '';
  stdinEnded = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
    this.stdin.on('data', (chunk: Buffer) => (this.stdinText += chunk.toString()));
    this.stdin.on('finish', () => (this.stdinEnded = true));
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }

  ready(port = 52817, overrides: Record<string, unknown> = {}): void {
    const line = { event: 'ready', url: `http://127.0.0.1:${port}`, port, pid: this.pid, version: '0.7.0', ir_version: 'ael-ir/1', profile: 'default', ...overrides };
    this.stdout.write(`${JSON.stringify(line)}\n`);
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  tokens(): EngineTokens {
    return JSON.parse(this.stdinText.trim()) as EngineTokens;
  }
}

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  // setImmediate stays real: flush() uses it to let stream events through.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};

interface HarnessOptions {
  options?: Partial<SupervisorOptions>;
  resolveCommand?: () => EngineCommand;
  launchExtra?: () => { store?: string };
  profile?: () => string | null;
}

function harness({ options, resolveCommand, launchExtra, profile }: HarnessOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-sup-'));
  dirs.push(dir);
  const log = new RotatingLog(path.join(dir, 'app.log'));
  const engineLog = new RotatingLog(path.join(dir, 'engine.log'));
  const children: FakeChild[] = [];
  const spawns: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const healthCalls: { url: string; headers: Record<string, string> }[] = [];
  let healthy = true;
  const supervisor = new EngineSupervisor({
    resolveCommand: resolveCommand ?? (() => ({ command: '/engine/python', args: ['-m', 'ael'], source: 'override' })),
    spawn: (command, args, spawnOptions) => {
      spawns.push({ command, args, options: spawnOptions as Record<string, unknown> });
      const child = new FakeChild(1000 + children.length);
      children.push(child);
      return child;
    },
    fetch: async (url, init) => {
      healthCalls.push({ url, headers: init.headers });
      return { ok: healthy };
    },
    dataDir: '/data',
    log,
    engineLog,
    ...(launchExtra ? { launchExtra } : {}),
    ...(profile ? { profile } : {}),
    env: { PATH: '/usr/bin', HOME: '/home/u', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', AEL_ENGINE_COMMAND: '["x"]' },
    options,
  });
  const statuses: EngineStatus[] = [];
  supervisor.onStatus((status) => statuses.push(status));
  return {
    supervisor,
    children,
    spawns,
    statuses,
    healthCalls,
    setHealthy: (value: boolean) => (healthy = value),
    child: () => children.at(-1)!,
    appLog: () => fs.readFileSync(path.join(dir, 'app.log'), 'utf8'),
    engineLog: () => fs.readFileSync(path.join(dir, 'engine.log'), 'utf8'),
  };
}

async function startReady(h: ReturnType<typeof harness>, port = 52817): Promise<FakeChild> {
  h.supervisor.start();
  await flush();
  h.child().ready(port);
  await flush();
  return h.child();
}

describe('starting', () => {
  it('passes the tokens on stdin, never in the arguments or the environment', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    const spawn = h.spawns[0]!;
    expect(spawn.command).toBe('/engine/python');
    expect(spawn.args).toEqual(['-m', 'ael', 'serve', '--data-dir', '/data', '--tokens-stdin']);
    expect(spawn.options).toMatchObject({ stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: '/data' });
    const tokens = h.child().tokens();
    expect(Object.keys(tokens).sort()).toEqual(['app', 'editor', 'presence']);
    expect(new Set(Object.values(tokens)).size).toBe(3);
    const env = spawn.options.env as Record<string, string>;
    for (const token of Object.values(tokens)) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(spawn.args.join(' ')).not.toContain(token);
      expect(Object.values(env).join(' ')).not.toContain(token);
      expect(h.appLog()).not.toContain(token);
    }
    expect(h.child().stdinEnded).toBe(false); // the engine stops when stdin closes
    expect(h.supervisor.status().state).toBe('starting');
  });

  it('adds the run store to the stdin line, asked for at every start, and masks it in both logs', async () => {
    const password = 'p@ss/word+1';
    const url = `postgresql://ael_default:${encodeURIComponent(password)}@127.0.0.1:52001/ael_default`;
    let calls = 0;
    const h = harness({ launchExtra: () => (++calls === 1 ? { store: url } : {}) });
    h.supervisor.start();
    await flush();
    const line = JSON.parse(h.child().stdinText.trim()) as Record<string, string>;
    expect(Object.keys(line).sort()).toEqual(['app', 'editor', 'presence', 'store']);
    expect(line.store).toBe(url);
    expect(h.spawns[0]!.args.join(' ')).not.toContain('postgresql');
    h.child().stderr.write(`connecting to ${url}\nthe password is ${password}\n`);
    await flush();
    expect(h.engineLog()).not.toContain(password);
    expect(h.engineLog()).not.toContain(encodeURIComponent(password));
    expect(h.engineLog()).not.toContain('ael_default:');
    // The next start asks again: after a switch back to SQLite there is no store.
    h.child().exit(1);
    await advance(60_000);
    expect(calls).toBe(2);
    expect(Object.keys(JSON.parse(h.child().stdinText.trim()) as object).sort()).toEqual(['app', 'editor', 'presence']);
  });

  it("runs the open profile, asked for at every start, and stays stopped while there is none", async () => {
    let profile: string | null = null;
    const h = harness({ profile: () => profile });
    h.supervisor.start();
    await flush();
    expect(h.spawns).toHaveLength(0);
    expect(h.supervisor.status().state).toBe('stopped');
    expect(h.appLog()).toContain('no profile is open');
    profile = '3f1c2b9e-8d4a-4b6e-9f0a-1c2d3e4f5a6b';
    h.supervisor.start();
    await flush();
    expect(h.spawns[0]!.args).toEqual(['-m', 'ael', 'serve', '--data-dir', '/data', '--profile', profile, '--tokens-stdin']);
    // The next start asks again.
    profile = 'default';
    h.child().exit(1);
    await advance(60_000);
    expect(h.spawns[1]!.args).toEqual(['-m', 'ael', 'serve', '--data-dir', '/data', '--profile', 'default', '--tokens-stdin']);
  });

  it('refuses a profile name the engine would refuse', async () => {
    const h = harness({ profile: () => '../other' });
    h.supervisor.start();
    await flush();
    expect(h.spawns).toHaveLength(0);
    expect(h.supervisor.status()).toMatchObject({ state: 'failed', lastError: 'The profile name "../other" is not valid.' });
  });

  it('starts without a store when asking for it fails', async () => {
    const h = harness({
      launchExtra: () => {
        throw new Error('the secrets file is damaged');
      },
    });
    h.supervisor.start();
    await flush();
    expect(Object.keys(h.child().tokens()).sort()).toEqual(['app', 'editor', 'presence']);
    expect(h.appLog()).toContain('starting without the configured run store: the secrets file is damaged');
  });

  it('does not pass Electron variables or NODE_OPTIONS to the engine', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    const env = h.spawns[0]!.options.env as Record<string, string>;
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/u' });
  });

  it('becomes ready from the ready line', async () => {
    const h = harness();
    await startReady(h);
    expect(h.supervisor.status()).toEqual({ state: 'ready', version: '0.7.0', irVersion: 'ael-ir/1', pid: 1000, restarts: 0 });
    expect(h.statuses.map((s) => s.state)).toEqual(['starting', 'ready']);
  });

  it('uses fresh tokens for every start', async () => {
    const h = harness();
    const first = await startReady(h);
    first.exit(1);
    await advance(1000);
    expect(h.children).toHaveLength(2);
    expect(h.children[1]!.tokens().app).not.toBe(first.tokens().app);
  });

  it('refuses a ready line with an address outside this machine', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    h.child().ready(52817, { url: 'http://192.168.1.5:52817' });
    await flush();
    expect(h.child().signals).toEqual(['SIGKILL']);
    h.child().exit(null, 'SIGKILL');
    expect(h.supervisor.status()).toMatchObject({ state: 'restarting', lastError: expect.stringContaining('outside this machine') });
  });

  it('kills an engine that sends no ready line in time, then retries', async () => {
    const h = harness();
    h.supervisor.start();
    await advance(60_000);
    expect(h.child().signals).toEqual(['SIGKILL']);
    h.child().exit(null, 'SIGKILL');
    expect(h.supervisor.status()).toMatchObject({ state: 'restarting', lastError: expect.stringContaining('did not report ready within 60 s') });
  });

  it('fails at once on a setup problem, without retrying', async () => {
    const h = harness({
      resolveCommand: () => {
        throw new EngineSetupError('No engine found for development.');
      },
    });
    h.supervisor.start();
    expect(h.supervisor.status()).toEqual({ state: 'failed', restarts: 0, lastError: 'No engine found for development.' });
    await advance(120_000);
    expect(h.spawns).toHaveLength(0);
  });

  it('counts a spawn error once, even when an exit follows', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    h.child().emit('error', Object.assign(new Error('spawn /engine/python ENOENT'), { code: 'ENOENT' }));
    h.child().exit(-2);
    expect(h.supervisor.status()).toMatchObject({ state: 'restarting', restarts: 1, lastError: expect.stringContaining('ENOENT') });
  });
});

describe('restarting', () => {
  it('backs off exponentially, then gives up after five failed starts in a row', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 4; attempt++) {
      h.child().stderr.write("ModuleNotFoundError: No module named 'starlette'\n");
      await flush();
      h.child().exit(1);
      const status = h.supervisor.status();
      expect(status.state).toBe('restarting');
      delays.push(status.retryAt! - Date.now());
      await advance(status.retryAt! - Date.now() - 1);
      expect(h.children).toHaveLength(attempt);
      await advance(1);
      expect(h.children).toHaveLength(attempt + 1);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    h.child().exit(1);
    expect(h.supervisor.status()).toEqual({
      state: 'failed',
      restarts: 4,
      lastError: 'The engine exited unexpectedly (code 1)',
    });
    await advance(120_000);
    expect(h.children).toHaveLength(5);
  });

  it('adds the last line the engine wrote to stderr to the reason', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    h.child().stderr.write("Traceback (most recent call last):\nModuleNotFoundError: No module named 'starlette'\n");
    await flush();
    h.child().exit(1);
    expect(h.supervisor.status().lastError).toBe(
      "The engine exited unexpectedly (code 1): ModuleNotFoundError: No module named 'starlette'",
    );
  });

  it('forgets earlier failures once a run has been stable for a minute', async () => {
    const h = harness();
    h.supervisor.start();
    await flush();
    for (let i = 0; i < 3; i++) {
      h.child().exit(1);
      await advance(h.supervisor.status().retryAt! - Date.now());
    }
    h.child().ready();
    await flush();
    await advance(60_000);
    h.child().exit(1);
    expect(h.supervisor.status().retryAt! - Date.now()).toBe(1000);
  });

  it('restarts an engine that stops answering health checks, using the app token', async () => {
    const h = harness();
    const child = await startReady(h);
    await advance(5_000);
    expect(h.healthCalls[0]).toEqual({
      url: 'http://127.0.0.1:52817/v1/health',
      headers: { Authorization: `Bearer ${child.tokens().app}` },
    });
    h.setHealthy(false);
    await advance(5_000);
    await advance(5_000);
    expect(child.signals).toEqual([]);
    await advance(5_000);
    expect(child.signals).toEqual(['SIGKILL']);
    child.exit(null, 'SIGKILL');
    expect(h.supervisor.status()).toMatchObject({ state: 'restarting', lastError: expect.stringContaining('stopped answering') });
  });

  it('keeps a healthy engine running', async () => {
    const h = harness();
    const child = await startReady(h);
    await advance(60_000);
    expect(h.healthCalls.length).toBe(12);
    expect(child.signals).toEqual([]);
    expect(h.supervisor.status().state).toBe('ready');
  });

  it('ignores events from a retired engine', async () => {
    const h = harness();
    const first = await startReady(h);
    first.exit(1);
    await advance(1000);
    h.child().ready(52900);
    await flush();
    first.exit(0);
    first.ready(1);
    await flush();
    expect(h.supervisor.status()).toMatchObject({ state: 'ready', pid: 1001, restarts: 1 });
  });

  it('a manual restart clears a failed state', async () => {
    const h = harness({ options: { maxAttempts: 1 } });
    h.supervisor.start();
    await flush();
    h.child().exit(1);
    expect(h.supervisor.status().state).toBe('failed');
    const status = await h.supervisor.restart();
    expect(status).toEqual({ state: 'starting', restarts: 0 });
    expect(h.children).toHaveLength(2);
  });
});

describe('stopping', () => {
  it('closes stdin and resolves when the engine exits', async () => {
    const h = harness();
    const child = await startReady(h);
    const stopped = h.supervisor.stop();
    expect(h.supervisor.status().state).toBe('stopping');
    await flush();
    expect(child.stdinEnded).toBe(true);
    child.exit(0);
    await stopped;
    expect(child.signals).toEqual([]);
    expect(h.supervisor.status()).toEqual({ state: 'stopped', restarts: 0 });
    await advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it('escalates to SIGTERM, then SIGKILL', async () => {
    const h = harness();
    const child = await startReady(h);
    const stopped = h.supervisor.stop();
    await advance(5_000);
    expect(child.signals).toEqual(['SIGTERM']);
    await advance(3_000);
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
    child.exit(null, 'SIGKILL');
    await stopped;
    expect(h.supervisor.status().state).toBe('stopped');
  });

  it('never hangs, even if the engine does not exit after SIGKILL', async () => {
    const h = harness();
    await startReady(h);
    const stopped = h.supervisor.stop();
    await advance(5_000 + 3_000 + 3_000);
    await stopped;
    expect(h.supervisor.status().state).toBe('stopped');
  });

  it('cancels a pending restart', async () => {
    const h = harness();
    const child = await startReady(h);
    child.exit(1);
    expect(h.supervisor.status().state).toBe('restarting');
    await h.supervisor.stop();
    await advance(120_000);
    expect(h.children).toHaveLength(1);
    expect(h.supervisor.status().state).toBe('stopped');
  });
});

describe('logs', () => {
  it('writes engine output to engine.log with the tokens masked', async () => {
    const h = harness();
    const child = await startReady(h);
    const { app, presence } = child.tokens();
    child.stderr.write(`INFO ael.serve: request with ${app}\n`);
    child.stdout.write(`extra ${presence}\n`);
    await flush();
    const text = h.engineLog();
    expect(text).toContain('[stderr] INFO ael.serve: request with [redacted]');
    expect(text).toContain('[stdout] extra [redacted]');
    expect(text).not.toContain(app);
    expect(text).not.toContain(presence);
  });

  it('records starts, readiness and restarts in the app log', async () => {
    const h = harness();
    const child = await startReady(h);
    child.exit(3);
    const text = h.appLog();
    expect(text).toContain('[engine] starting (override): /engine/python -m ael serve --data-dir /data --tokens-stdin');
    expect(text).toContain('[engine] ready: pid 1000, version 0.7.0, ael-ir/1, port 52817');
    expect(text).toContain('The engine exited unexpectedly (code 3). Restarting in 1000 ms (attempt 2 of 5)');
  });
});

describe('helpers', () => {
  it('backoffDelay doubles up to the maximum', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelay(n, 1000, 30_000))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('newTokens makes three distinct 256-bit tokens', () => {
    const tokens = newTokens();
    expect(new Set(Object.values(tokens)).size).toBe(3);
    for (const token of Object.values(tokens)) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('newTokens refuses a broken random source', () => {
    expect(() => newTokens(() => Buffer.alloc(32))).toThrow(/duplicates/);
  });

  it('childEnv drops Electron variables, NODE_OPTIONS and AEL_ENGINE_COMMAND', () => {
    expect(childEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1', NODE_OPTIONS: '-r x', AEL_ENGINE_COMMAND: '[]', LANG: 'C', EMPTY: undefined })).toEqual({
      PATH: '/bin',
      LANG: 'C',
    });
  });
});
