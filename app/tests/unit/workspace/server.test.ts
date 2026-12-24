import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { EditorBundle } from '../../../src/main/workspace/bundle';
import type { HostMessage } from '../../../src/main/workspace/protocol';
import { EditorServer, EditorStartError, PortTakenError, type ServerState } from '../../../src/main/workspace/server';

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  connected = true;
  readonly sent: HostMessage[] = [];
  readonly kills: (NodeJS.Signals | undefined)[] = [];
  disconnects = 0;
  /** A server that ignores the closed channel (only SIGKILL stops it). */
  stubborn = false;

  send(message: HostMessage): boolean {
    this.sent.push(message);
    return true;
  }

  disconnect(): void {
    this.disconnects++;
    this.connected = false;
    if (!this.stubborn) setImmediate(() => this.emit('exit', 0, null));
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.kills.push(signal);
    setImmediate(() => this.emit('exit', null, signal ?? 'SIGTERM'));
    return true;
  }

  /** What the editor server sends over its IPC channel. */
  says(message: unknown): void {
    this.emit('message', message);
  }
}

function fakeLog() {
  const lines: string[] = [];
  const secrets = new Set<string>();
  const write = (level: string) => (scope: string, message: string) => void lines.push(`${level} ${scope}: ${message}`);
  return {
    lines,
    secrets,
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    addSecret: (secret: string) => void secrets.add(secret),
    removeSecret: (secret: string) => void secrets.delete(secret),
  };
}

const bundle: EditorBundle = { node: '/b/node/node', root: '/b', main: '/b/lib/backend/main.js', plugins: '/b/plugins', source: 'bundle' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(overrides: { spawn?: () => FakeChild; readyTimeoutMs?: number; secrets?: (op: unknown) => unknown } = {}) {
  const children: FakeChild[] = [];
  const spawns: { command: string; args: string[]; options: unknown }[] = [];
  const states: [ServerState, string | undefined][] = [];
  const opened: unknown[] = [];
  const log = fakeLog();
  const serverLog = fakeLog();
  let engine: { url: string; token: string } | null = { url: 'http://127.0.0.1:7000', token: 'engine-token' };
  const server = new EditorServer({
    spawn: (command, args, options) => {
      spawns.push({ command, args, options });
      const child = overrides.spawn ? overrides.spawn() : new FakeChild();
      children.push(child);
      return child;
    },
    log,
    serverLog,
    engine: () => engine,
    secrets: (op) => (overrides.secrets ?? ((o) => ({ echo: o })))(op),
    open: (target) => void opened.push(target),
    onState: (state, error) => void states.push([state, error]),
    token: () => 'access-token-1',
    readyTimeoutMs: overrides.readyTimeoutMs ?? 2_000,
    stopTimeoutMs: 30,
  });
  return {
    server,
    children,
    spawns,
    states,
    opened,
    log,
    serverLog,
    setEngine: (value: typeof engine) => void (engine = value),
  };
}

async function started(t: ReturnType<typeof setup>, port = 41000) {
  const start = t.server.start({ bundle, port, env: { PATH: '/usr/bin' } });
  await tick();
  t.children.at(-1)!.says({ type: 'ael:ready', port, ipv6: 'bound' });
  return start;
}

describe('EditorServer', () => {
  it('starts the server on its own Node.js and hands it the config over IPC only', async () => {
    const t = setup();
    expect(await started(t)).toEqual({ port: 41000, token: 'access-token-1' });
    expect(t.spawns).toEqual([
      {
        command: '/b/node/node',
        args: ['/b/lib/backend/main.js', '--hostname=127.0.0.1', '--port=41000', '--plugins=local-dir:/b/plugins'],
        options: { cwd: '/b', env: { PATH: '/usr/bin' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true },
      },
    ]);
    expect(JSON.stringify(t.spawns)).not.toContain('access-token-1');
    expect(t.children[0]!.sent).toEqual([
      { type: 'ael:config', token: 'access-token-1', port: 41000, engine: { url: 'http://127.0.0.1:7000', token: 'engine-token' } },
    ]);
    expect(t.server.state).toBe('ready');
    expect(t.server.access).toEqual({ port: 41000, token: 'access-token-1' });
    expect(t.states.map(([s]) => s)).toEqual(['starting', 'ready']);
    // The token never reaches a log in clear.
    expect(t.log.secrets.has('access-token-1')).toBe(true);
    expect(t.serverLog.secrets.has('access-token-1')).toBe(true);
  });

  it('writes the server’s output to the workspace log, line by line', async () => {
    const t = setup();
    await started(t);
    t.children[0]!.stdout.write('one\ntwo\n');
    t.children[0]!.stderr.write('oops\n');
    await tick();
    expect(t.serverLog.lines).toEqual(['info editor: one', 'info editor: two', 'warn editor: oops']);
  });

  it('refuses a server that listens on another port', async () => {
    const t = setup();
    const start = t.server.start({ bundle, port: 41000, env: {} });
    await tick();
    t.children[0]!.says({ type: 'ael:ready', port: 41001, ipv6: 'bound' });
    await expect(start).rejects.toThrow(EditorStartError);
    expect(t.children[0]!.disconnects).toBe(1);
    expect(t.server.state).toBe('failed');
    expect(t.server.access).toBeNull();
  });

  it('asks for another port when a program holds the port on [::1]', async () => {
    const t = setup();
    const start = t.server.start({ bundle, port: 41000, env: {} });
    await tick();
    t.children[0]!.says({ type: 'ael:ready', port: 41000, ipv6: 'in-use' });
    await expect(start).rejects.toThrow(PortTakenError);
  });

  it('gives up on a server that does not get ready in time, and stops it', async () => {
    const t = setup({ readyTimeoutMs: 20 });
    await expect(t.server.start({ bundle, port: 41000, env: {} })).rejects.toThrow(/did not start within/);
    expect(t.children[0]!.disconnects).toBe(1);
    expect(t.server.state).toBe('failed');
    expect(t.server.error).toMatch(/did not start within/);
  });

  it('reports a server that exits while starting', async () => {
    const t = setup();
    const start = t.server.start({ bundle, port: 41000, env: {} });
    await tick();
    t.children[0]!.emit('exit', 1, null);
    await expect(start).rejects.toThrow(/exited before it was ready \(exit code 1\)/);
    expect(t.server.state).toBe('failed');
  });

  it('reports a spawn that fails', async () => {
    const t = setup({
      spawn: () => {
        throw new Error('ENOENT');
      },
    });
    await expect(t.server.start({ bundle, port: 41000, env: {} })).rejects.toThrow(/did not start: ENOENT/);
    expect(t.states.at(-1)).toEqual(['failed', 'the editor server did not start: ENOENT']);
  });

  it('says so when a ready server stops on its own', async () => {
    const t = setup();
    await started(t);
    t.children[0]!.emit('exit', null, 'SIGSEGV');
    expect(t.states.at(-1)).toEqual(['failed', 'the editor server stopped unexpectedly (signal SIGSEGV); see logs/workspace.log']);
    expect(t.server.access).toBeNull();
  });

  it('answers the editor’s key store requests, and its errors', async () => {
    const t = setup({
      secrets: (op) => {
        if ((op as { service: string }).service === 'bad') throw new Error('the key store is full');
        return 'pw';
      },
    });
    await started(t);
    const child = t.children[0]!;
    child.says({ type: 'ael:secrets', id: 1, op: 'get', service: 'git', account: 'me' });
    child.says({ type: 'ael:secrets', id: 2, op: 'get', service: 'bad', account: 'me' });
    await tick();
    // Replies carry the request's id; their order does not matter.
    expect(child.sent.slice(1).sort((a, b) => ('id' in a && 'id' in b ? a.id - b.id : 0))).toEqual([
      { type: 'ael:secrets-reply', id: 1, ok: true, value: 'pw' },
      { type: 'ael:secrets-reply', id: 2, ok: false, error: 'the key store is full' },
    ]);
  });

  it('passes "open in AEL" on, and ignores messages that are not ours', async () => {
    const t = setup();
    await started(t);
    const child = t.children[0]!;
    child.says({ type: 'ael:open', target: 'approvals' });
    child.says({ type: 'ael:open', target: 'workflow', path: '/w/a.ael' });
    child.says({ type: 'ael:grant', permission: 'everything' });
    child.says('ael:ready');
    expect(t.opened).toEqual([
      { type: 'ael:open', target: 'approvals' },
      { type: 'ael:open', target: 'workflow', path: '/w/a.ael' },
    ]);
    expect(t.log.lines.filter((l) => l.includes('not one of ours'))).toHaveLength(2);
  });

  it('tells the server when the engine changes', async () => {
    const t = setup();
    await started(t);
    t.setEngine(null);
    t.server.engineChanged();
    expect(t.children[0]!.sent.at(-1)).toEqual({ type: 'ael:engine', engine: null });
  });

  it('stops by closing the channel, forgets the token, and kills a server that stays', async () => {
    const t = setup();
    await started(t);
    await t.server.stop();
    expect(t.children[0]!.disconnects).toBe(1);
    expect(t.children[0]!.kills).toEqual([]);
    expect(t.server.state).toBe('stopped');
    expect(t.log.secrets.size).toBe(0);
    expect(t.serverLog.secrets.size).toBe(0);

    const stubborn = new FakeChild();
    stubborn.stubborn = true;
    const t2 = setup({ spawn: () => stubborn });
    await started(t2);
    await t2.server.stop();
    expect(stubborn.kills).toEqual(['SIGKILL']);
    expect(t2.server.state).toBe('stopped');
  });

  it('stops the running server before it starts another', async () => {
    const t = setup();
    await started(t, 41000);
    await started(t, 41002);
    expect(t.children[0]!.disconnects).toBe(1);
    expect(t.server.access?.port).toBe(41002);
  });
});
