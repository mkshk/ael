// Computer use in the app (docs/decisions/0012): the helper command and protocol, the scope check, the
// sessions, the job service, the screenshot store, the manager and the approval hook. The helper itself is
// tested in the engine (tests/test_hands.py) and on a real X11 desktop in tests/e2e/computer.spec.ts.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { HandsHelper, HelperError, helperCommand, resolveHelperCommand, type HelperAnswer } from '../../src/main/computer/helper';
import { ComputerManager } from '../../src/main/computer/manager';
import { frameRects } from '../../src/main/computer/overlay';
import { checkScope, ComputerJobSchema, displayAt, displaysOf, imageSize, type ComputerJob, type HelperDisplay, type Scope } from '../../src/main/computer/protocol';
import { ComputerService, narrow } from '../../src/main/computer/service';
import { SessionStore } from '../../src/main/computer/sessions';
import { cropRect, ShotStore, type Frame, type StoredImage } from '../../src/main/computer/shots';
import { engineHandlers, RunWatches } from '../../src/main/engine/api';
import { EngineClient, type FetchLike } from '../../src/main/engine/client';
import { toApprovals } from '../../src/main/engine/views';
import { RotatingLog } from '../../src/main/log';
import { PresenceGate } from '../../src/main/presence';
import { ApprovalSchema } from '../../src/shared/views';

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-computer-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

const SCOPE: Scope = { apps: ['gedit'], deny_apps: ['1password', 'keepass'], deny_titles: ['linkedin', 'bank'] };

describe('helperCommand', () => {
  it('runs ael.hands with the engine interpreter, isolated', () => {
    expect(helperCommand({ command: '/repo/.venv/bin/python', args: ['-m', 'ael'], source: 'dev-venv' })).toEqual({
      command: '/repo/.venv/bin/python',
      args: ['-I', '-m', 'ael.hands'],
    });
    expect(helperCommand({ command: '/app/engine/python/bin/python3', args: ['-I', '-B', '-m', 'ael'], source: 'bundle' }).args).toEqual(['-I', '-B', '-m', 'ael.hands']);
  });

  it('takes AEL_HANDS_COMMAND in development only', () => {
    const engine = () => ({ command: '/py', args: ['-m', 'ael'], source: 'dev-venv' as const });
    const env = { AEL_HANDS_COMMAND: '["/other/python", "-I", "-m", "ael.hands"]' };
    expect(resolveHelperCommand({ packaged: false, env, engine })).toEqual({ command: '/other/python', args: ['-I', '-m', 'ael.hands'] });
    expect(resolveHelperCommand({ packaged: true, env, engine })).toEqual({ command: '/py', args: ['-I', '-m', 'ael.hands'] });
    expect(() => resolveHelperCommand({ packaged: false, env: { AEL_HANDS_COMMAND: 'python' }, engine })).toThrow(/JSON array/);
  });

  it('refuses an engine command that is not python -m ael', () => {
    expect(() => helperCommand({ command: 'ael', args: ['serve'], source: 'override' })).toThrow(/python -m ael/);
  });
});

describe('checkScope', () => {
  const target = (app: string | null, name: string | null, title: string | null) => ({ app, name, title });

  it('lets a granted app through', () => {
    expect(checkScope(target('gedit', 'Text Editor', 'notes.txt'), SCOPE)).toBeNull();
    expect(checkScope(target('Gedit', null, null), SCOPE)).toBeNull();
  });

  it('refuses denied apps by part of their name, and titles by the start of a word', () => {
    expect(checkScope(target('1Password7', null, null), { ...SCOPE, apps: ['*'] })).toMatchObject({ code: 'denied' });
    expect(checkScope(target('firefox', 'Firefox', 'Feed | LinkedIn'), { ...SCOPE, apps: ['*'] })).toMatchObject({ code: 'denied' });
    expect(checkScope(target('firefox', 'Firefox', 'My Bank'), { ...SCOPE, apps: ['*'] })).toMatchObject({ code: 'denied' });
    expect(checkScope(target('firefox', 'Firefox', 'Embankment walks'), { ...SCOPE, apps: ['*'] })).toBeNull();
  });

  it('refuses an app outside the grant, unless the grant is any app', () => {
    expect(checkScope(target('firefox', 'Firefox', 'x'), SCOPE)).toMatchObject({ code: 'outside' });
    expect(checkScope(target('firefox', 'Firefox', 'x'), { ...SCOPE, apps: ['*'] })).toBeNull();
    expect(checkScope(target(null, null, null), SCOPE)).toMatchObject({ code: 'outside' });
  });
});

describe('imageSize', () => {
  it('fits the longest side and, for pixel coordinates, the 28-pixel grid', () => {
    expect(imageSize(2560, 1600, 1288, 1)).toEqual({ width: 1288, height: 805 });
    expect(imageSize(2560, 1600, 1288, 28)).toEqual({ width: 1288, height: 812 });
    expect(imageSize(800, 600, 1288, 1)).toEqual({ width: 800, height: 600 });
  });
});

describe('ComputerJobSchema', () => {
  it('takes the engine jobs and refuses malformed ones', () => {
    const ok: unknown[] = [
      { id: 'job_0123456789', op: 'observe', run_id: 'r1', scope: SCOPE, tree: true, image: null },
      { id: 'job_0123456789', op: 'observe', run_id: 'r1', scope: SCOPE, image: { longest: 1288, grid: 28 } },
      { id: 'job_0123456789', op: 'target', run_id: 'r1', scope: SCOPE, x: 10, y: 20 },
      { id: 'job_0123456789', op: 'target', run_id: 'r1', scope: SCOPE, x: null, y: null },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'click', x: 1, y: 2, button: 'left', count: 1 }, expect: { pid: 7 } },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'type', text: 'hi' }, expect: null },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'open', app: 'org.gnome.Calculator.desktop' }, expect: null },
      { id: 'job_0123456789', op: 'apps', run_id: 'r1', scope: SCOPE, query: 'Calculator' },
      { id: 'job_0123456789', op: 'clipboard', run_id: 'r1', scope: SCOPE, action: 'read' },
      { id: 'job_0123456789', op: 'clipboard', run_id: 'r1', action: 'write', text: 'hello' },
      { id: 'job_0123456789', op: 'end', run_id: 'r1' },
    ];
    for (const job of ok) expect(ComputerJobSchema.safeParse(job).success, JSON.stringify(job)).toBe(true);
    const bad: unknown[] = [
      { id: '../x', op: 'end', run_id: 'r1' },
      { id: 'job_0123456789', op: 'launch', run_id: 'r1' },
      { id: 'job_0123456789', op: 'target', run_id: 'r1', x: 1, y: 2 },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'type', text: 'x'.repeat(2001) } },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'click', x: -1, y: 2, button: 'left', count: 1 } },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'drag', x: 1, y: 2 } },
      { id: 'job_0123456789', op: 'act', run_id: 'r1', scope: SCOPE, action: { action: 'open', command: 'rm -rf /' } },
      { id: 'job_0123456789', op: 'apps', run_id: 'r1', scope: SCOPE, query: '' },
      { id: 'job_0123456789', op: 'clipboard', run_id: 'r1', action: 'write', text: 'x'.repeat(100_001) },
      { id: 'job_0123456789', op: 'clipboard', run_id: 'r1', action: 'clear' },
    ];
    for (const job of bad) expect(ComputerJobSchema.safeParse(job).success, JSON.stringify(job)).toBe(false);
  });
});

describe('displays', () => {
  it('come from the helper, else one of its size, and a point picks one', () => {
    const two = displaysOf({ width: 1280, height: 800, displays: [{ id: 1, x: 0, y: 0, width: 1280, height: 800, primary: true }, { id: 2, x: 1280, y: 0, width: 800, height: 600, primary: false }] });
    expect(two.map((d) => d.id)).toEqual([1, 2]);
    expect(displaysOf({ width: 1024, height: 768 })).toEqual([{ id: 1, x: 0, y: 0, width: 1024, height: 768, primary: true }]);
    expect(displaysOf({ width: 0, height: 0, displays: 'x' })).toEqual([]);
    expect(displayAt(two, { x: 1300, y: 10 })?.id).toBe(2);
    expect(displayAt(two, { x: 5000, y: 10 })?.id).toBe(1);
    expect(displayAt(two, null)?.id).toBe(1);
  });
});

describe('narrow', () => {
  it('keeps the engine scope inside the apps the person approved', () => {
    expect(narrow({ ...SCOPE, apps: ['gedit', 'firefox'] }, ['gedit'])).toMatchObject({ apps: ['gedit'] });
    expect(narrow({ ...SCOPE, apps: ['*'] }, ['gedit'])).toMatchObject({ apps: ['gedit'] });
    expect(narrow({ ...SCOPE, apps: ['gedit'] }, ['*'])).toMatchObject({ apps: ['gedit'] });
    expect(narrow(SCOPE, ['GEDIT']).deny_apps).toEqual(SCOPE.deny_apps);
  });
});

describe('SessionStore', () => {
  function store(start = 1_000_000) {
    let now = start;
    const timers: { fn: () => void; at: number }[] = [];
    const s = new SessionStore({ now: () => now, setTimer: (fn, ms) => timers.push({ fn, at: now + ms }), clearTimer: () => {} });
    const advance = (ms: number): void => {
      now += ms;
      for (const t of timers.splice(0)) if (t.at <= now) t.fn();
        else timers.push(t);
    };
    return { s, advance };
  }

  it('is active until its time limit, then expired', () => {
    const { s, advance } = store();
    const changes: string[] = [];
    s.onChange((sessions, why) => changes.push(`${why}:${sessions.length}`));
    s.begin('r1', 'click@session1', ['gedit'], 2);
    expect(s.state('r1')).toMatchObject({ state: 'active', session: { apps: ['gedit'], minutes: 2 } });
    advance(119_000);
    expect(s.state('r1').state).toBe('active');
    advance(2_000);
    expect(s.state('r1').state).toBe('expired');
    expect(changes).toEqual(['began:1', 'expired:0']);
  });

  it('ends with the run, forgets it, and keeps Stop for the next job', () => {
    const { s } = store();
    s.begin('r1', 'a@session1', ['gedit'], 30);
    s.begin('r2', 'b@session1', ['*'], 30);
    expect(s.end('r1', 'ended')).toBe(true);
    expect(s.state('r1').state).toBe('none');
    expect(s.stopAll()).toEqual(['r2']);
    expect(s.state('r2').state).toBe('stopped');
    expect(s.active()).toEqual([]);
    s.begin('r2', 'b@session2', ['*'], 30);
    expect(s.state('r2').state).toBe('active');
  });

  it('takes a session back when the engine did not record the approval', () => {
    const { s } = store();
    const session = s.begin('r1', 'a@session1', ['gedit'], 30);
    s.cancel('r1', session.startedAt + 1);
    expect(s.state('r1').state).toBe('active');
    s.cancel('r1', session.startedAt);
    expect(s.state('r1').state).toBe('none');
  });

  it('caps a session at a day', () => {
    const { s } = store();
    expect(s.begin('r1', 'a@session1', ['gedit'], 10_000).minutes).toBe(24 * 60);
    expect(s.begin('r2', 'a@session1', ['gedit'], 0).minutes).toBe(1);
  });
});

// ---------------------------------------------------------------- the job service

const EDITOR = { pid: 4242, app: 'gedit', name: 'Text Editor', title: 'notes.txt', element: null, focus: { pid: 4242, element: null }, protected: false };

class FakeHelper {
  calls: { op: string; fields: Record<string, unknown> }[] = [];
  focus: Record<string, unknown> = EDITOR;
  size: Record<string, unknown> = { width: 1280, height: 800 };
  refuse: { code: string; error: string } | null = null;
  hello: Record<string, unknown> | null = null;
  startError = null;
  stopped: string[] = [];
  /** What the helper answers to `begin` and `frame` (Wayland). */
  began: HelperAnswer = { ok: true, stream: 42, width: 800, height: 600 };
  picture: HelperAnswer = { ok: true, png: Buffer.from('\x89PNG fake').toString('base64') };

  async start() {
    return this.hello ?? { backend: 'x11', accessibility: true, platform: 'linux', size: { width: 1280, height: 800 } };
  }

  stop(code = 'stopped') {
    this.stopped.push(code);
  }

  timeouts: (number | undefined)[] = [];

  async request(op: string, fields: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperAnswer> {
    this.calls.push({ op, fields });
    this.timeouts.push(timeoutMs);
    if (this.refuse && op === 'act') return { ok: false, ...this.refuse };
    if (op === 'apps') return { ok: true, apps: [{ id: 'org.gnome.Calculator.desktop', name: 'Calculator', aliases: ['gnome-calculator'], exact: true }] };
    if (op === 'act' && fields.action === 'open') return { ok: true, how: 'launched', app: { id: fields.app, name: 'Calculator' }, target: { ...EDITOR, name: 'Calculator' } };
    if (op === 'size') return { ok: true, ...this.size };
    if (op === 'target') return { ok: true, id: 3, ms: 1, ...this.focus };
    if (op === 'tree') return { ok: true, pid: 4242, elements: [{ role: 'button', name: 'Save', box: [10, 10, 80, 30], focused: false }] };
    if (op === 'act') return { ok: true, target: EDITOR };
    if (op === 'begin') return this.began;
    if (op === 'frame') return this.picture;
    return { ok: false, code: 'bad_request', error: 'unknown op' };
  }
}

function frame(width = 2560, height = 1600): Frame & { sizes: [number, number][] } {
  const sizes: [number, number][] = [];
  return {
    width,
    height,
    sizes,
    jpeg: (w, h) => {
      sizes.push([w, h]);
      return Buffer.from([0xff, 0xd8, 0xff, 0xe0, w & 0xff, h & 0xff]);
    },
  };
}

class FakeClipboard {
  text = '';
  formats: string[] = [];

  async readText() {
    return this.text;
  }

  async writeText(text: string) {
    this.text = text;
    this.formats = [];
  }

  async has(mimetype: string) {
    return this.formats.some((f) => mimetype === `electron application/osclipboard;format="${f}"`);
  }
}

function service(options: { grab?: (display: HelperDisplay, all: readonly HelperDisplay[]) => Promise<Frame>; decode?: (png: Buffer) => Frame | null } = {}) {
  const helper = new FakeHelper();
  const sessions = new SessionStore();
  const posted: { url: string; body: unknown }[] = [];
  const client = {
    request: async (_method: string, url: string, init?: { body?: unknown }) => {
      posted.push({ url, body: init?.body });
      return { ok: true };
    },
    stream: async () => new ReadableStream<Uint8Array>(),
  } as unknown as Pick<EngineClient, 'request' | 'stream'>;
  const grabbed: Frame[] = [];
  const grab = options.grab ?? (async () => {
    const f = frame();
    grabbed.push(f);
    return f;
  });
  const saved: string[] = [];
  const shots = { save: (_f: Frame, _screen: unknown, runId: string) => (saved.push(runId), 'a'.repeat(24)) };
  const holds: string[] = [];
  const presence = { hold: () => (holds.push('hold'), () => void holds.push('release')) };
  const lines: string[] = [];
  const log = { info: () => {}, warn: () => {} };
  const actions = { info: (_area: string, line: string) => void lines.push(line) };
  const clipboard = new FakeClipboard();
  const desktopStops: string[] = [];
  const svc = new ComputerService({
    client,
    helper: helper as unknown as HandsHelper,
    sessions,
    grab,
    decode: options.decode,
    onDesktopStop: () => void desktopStops.push('stop'),
    shots,
    presence,
    log,
    actions,
    clipboard,
  });
  return { svc, helper, sessions, posted, grabbed, saved, holds, lines, clipboard, desktopStops };
}

const job = (op: ComputerJob['op'], extra: Record<string, unknown> = {}): ComputerJob =>
  ComputerJobSchema.parse({ id: 'job_0123456789', op, run_id: 'r1', ...(op === 'end' ? {} : { scope: SCOPE }), ...extra });

describe('ComputerService on Wayland (the desktop shares one window, decision 0024)', () => {
  const WAYLAND = { backend: 'wayland', accessibility: true, platform: 'linux', portal: true };

  it('asks the helper to begin before a session job, then takes the shared window\'s picture from it', async () => {
    const decoded: Buffer[] = [];
    const { svc, sessions, helper, grabbed } = service({ decode: (png) => (decoded.push(png), frame(1600, 1200)) });
    helper.hello = WAYLAND;
    helper.size = { width: 800, height: 600, displays: [{ id: 1, x: 0, y: 0, width: 800, height: 600, primary: true }] };
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    const seen = await svc.run(job('observe', { tree: true, image: { longest: 1288, grid: 1 } }));
    expect(seen).toMatchObject({ screen: { width: 800, height: 600, display: 1 }, shot: { id: 'a'.repeat(24) }, image: { width: 1288, height: 966 } });
    expect(helper.calls.map((c) => c.op)).toEqual(['begin', 'size', 'target', 'tree', 'frame']);
    expect(helper.timeouts[0]).toBeGreaterThanOrEqual(300_000); // the person answers the desktop's dialog
    expect(grabbed).toEqual([]); // never a capture of the whole screen
    expect(decoded[0]!.toString()).toBe('\x89PNG fake');
  });

  it('a share the person declined, or stopped from the desktop, is Stop; another failure is not', async () => {
    const { svc, sessions, helper, desktopStops } = service({ decode: () => frame(800, 600) });
    helper.hello = WAYLAND;
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    helper.began = { ok: false, code: 'stopped', error: 'you did not share a window with AEL' };
    expect(await svc.run(job('observe', { tree: false }))).toMatchObject({ error: { code: 'stopped', message: 'you did not share a window with AEL' } });
    expect(desktopStops).toEqual(['stop']);
    expect(helper.calls.map((c) => c.op)).toEqual(['begin']);
    helper.began = { ok: false, code: 'permission', error: 'share one window, not a whole screen' };
    expect(await svc.run(job('observe', { tree: false }))).toMatchObject({ error: { code: 'permission' } });
    expect(desktopStops).toEqual(['stop']);
  });

  it('fails an observation whose picture cannot be read, and does nothing of this elsewhere', async () => {
    const { svc, sessions, helper } = service({ decode: () => null });
    helper.hello = WAYLAND;
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    expect(await svc.run(job('observe', { tree: false }))).toMatchObject({ error: { code: 'failed', message: expect.stringContaining('shared window') } });
    const x11 = service();
    x11.sessions.begin('r1', 'a@session1', ['gedit'], 30);
    await x11.svc.run(job('observe', { tree: false }));
    expect(x11.helper.calls.map((c) => c.op)).not.toContain('begin');
    expect(x11.grabbed).toHaveLength(1);
  });
});

describe('ComputerService', () => {
  it('refuses every job of a run without a session, and says why', async () => {
    const { svc, sessions, helper } = service();
    expect(await svc.run(job('observe', { tree: true }))).toEqual({ error: { code: 'no_session', message: expect.any(String) } });
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    sessions.stopAll();
    expect(await svc.run(job('target', { x: 1, y: 2 }))).toMatchObject({ error: { code: 'stopped' } });
    expect(helper.calls).toEqual([]);
  });

  it('observes: the focused app, its tree, a saved shot and, when asked, the scaled screenshot', async () => {
    const { svc, sessions, grabbed, saved } = service();
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    const plain = await svc.run(job('observe', { tree: true, image: null }));
    expect(plain).toMatchObject({ screen: { width: 1280, height: 800 }, focus: { pid: 4242, app: 'gedit' }, elements: [{ name: 'Save' }], shot: { id: 'a'.repeat(24) } });
    expect(plain).not.toHaveProperty('image');
    expect(plain!.focus).not.toHaveProperty('ok');
    const seen = await svc.run(job('observe', { tree: false, image: { longest: 1288, grid: 28 } }));
    expect(seen).toMatchObject({ image: { width: 1288, height: 812, data: expect.any(String) } });
    expect((grabbed[1] as ReturnType<typeof frame>).sizes).toContainEqual([1288, 812]);
    expect(saved).toEqual(['r1', 'r1']);
  });

  it('takes no screenshot while AEL, a denied app or an app outside the grant has the keyboard', async () => {
    const { svc, sessions, helper, grabbed } = service();
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    for (const focus of [
      { ...EDITOR, protected: true },
      { ...EDITOR, app: 'keepassxc', name: 'KeePassXC' },
      { ...EDITOR, title: 'Online Banking' },
      { ...EDITOR, app: 'firefox', name: 'Firefox' },
    ]) {
      helper.focus = focus;
      const answer = await svc.run(job('observe', { tree: true, image: { longest: 1288, grid: 1 } }));
      expect(answer).toMatchObject({ elements: [], note: expect.any(String) });
      expect(answer).not.toHaveProperty('shot');
      expect(answer).not.toHaveProperty('image');
    }
    expect(grabbed).toEqual([]);
    expect(helper.calls.filter((c) => c.op === 'tree')).toEqual([]);
  });

  it('acts with the narrowed scope, holds presence meanwhile, and logs no typed text', async () => {
    const { svc, sessions, helper, holds, lines } = service();
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    const answer = await svc.run(job('act', { scope: { ...SCOPE, apps: ['gedit', 'firefox'] }, action: { action: 'type', text: 'secret plan' }, expect: { pid: 4242 } }));
    expect(answer).toMatchObject({ target: { pid: 4242 } });
    const act = helper.calls.find((c) => c.op === 'act')!;
    expect(act.fields).toMatchObject({ action: 'type', text: 'secret plan', expect: { pid: 4242 }, scope: { apps: ['gedit'] } });
    expect(holds).toEqual(['hold', 'release']);
    expect(lines[0]).toContain('type (11 characters) in Text Editor: done');
    expect(lines.join('\n')).not.toContain('secret plan');
  });

  it('passes on the helper refusal, and turns codes it does not know into failed', async () => {
    const { svc, sessions, helper, holds } = service();
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    helper.refuse = { code: 'changed', error: 'another app is at that point now' };
    const click = { action: 'click', x: 5, y: 5, button: 'left', count: 1 };
    expect(await svc.run(job('act', { action: click, expect: { pid: 1 } }))).toEqual({ error: { code: 'changed', message: 'another app is at that point now' } });
    helper.refuse = { code: 'weird', error: 'odd' };
    expect(await svc.run(job('act', { action: click, expect: null }))).toMatchObject({ error: { code: 'failed' } });
    expect(holds).toEqual(['hold', 'release', 'hold', 'release']);
  });

  it('reads and writes the clipboard without a session, but not after Stop, and logs no text', async () => {
    const { svc, sessions, clipboard, lines, helper } = service();
    expect(await svc.run(job('clipboard', { action: 'write', text: 'Order 1042' }))).toEqual({ ok: true });
    expect(clipboard.text).toBe('Order 1042');
    expect(await svc.run(job('clipboard', { action: 'read' }))).toEqual({ text: 'Order 1042', truncated: false });
    clipboard.text = 'x'.repeat(100_005);
    expect(await svc.run(job('clipboard', { action: 'read' }))).toMatchObject({ truncated: true, text: expect.stringMatching(/^x{100000}$/) });
    expect(lines.join('\n')).not.toContain('Order 1042');
    expect(lines[0]).toContain('clipboard written (10 characters)');
    expect(helper.calls).toEqual([]);
    expect(await svc.run(job('clipboard', { action: 'write' }))).toMatchObject({ error: { code: 'bad_request' } });
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    sessions.stopAll();
    expect(await svc.run(job('clipboard', { action: 'read' }))).toMatchObject({ error: { code: 'stopped' } });
  });

  it('refuses to read a clipboard a password manager marked as secret', async () => {
    const { svc, clipboard, lines } = service();
    for (const format of ['org.nspasteboard.ConcealedType', 'x-kde-passwordManagerHint', 'ExcludeClipboardContentFromMonitorProcessing']) {
      clipboard.text = 'hunter2';
      clipboard.formats = [format];
      expect(await svc.run(job('clipboard', { action: 'read' }))).toMatchObject({ error: { code: 'password' } });
    }
    expect(lines.join('\n')).not.toContain('hunter2');
  });

  it('lists apps and opens one within the session, with time for its window', async () => {
    const { svc, sessions, helper, lines } = service();
    expect(await svc.run(job('apps', { query: 'Calculator' }))).toMatchObject({ error: { code: 'no_session' } });
    sessions.begin('r1', 'a@session1', ['Calculator'], 30);
    expect(await svc.run(job('apps', { query: 'Calculator' }))).toMatchObject({ apps: [{ id: 'org.gnome.Calculator.desktop', exact: true }] });
    const opened = await svc.run(job('act', { scope: { ...SCOPE, apps: ['Calculator'] }, action: { action: 'open', app: 'org.gnome.Calculator.desktop' }, expect: null }));
    expect(opened).toMatchObject({ how: 'launched', app: { name: 'Calculator' }, target: { name: 'Calculator' } });
    const act = helper.calls.find((c) => c.op === 'act')!;
    expect(act.fields).toMatchObject({ action: 'open', app: 'org.gnome.Calculator.desktop', scope: { apps: ['Calculator'] } });
    expect(helper.timeouts.at(-1)).toBeGreaterThanOrEqual(30_000);
    expect(lines.at(-1)).toContain('open Calculator: launched');
  });

  it('refuses a screenshot for the vision model when it does not show the display alone', async () => {
    const { svc, sessions } = service({ grab: async () => frame(1280, 800) });
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    const { helper } = { helper: (svc as unknown as { deps: { helper: FakeHelper } }).deps.helper };
    helper.size = { width: 2560, height: 800 };
    expect(await svc.run(job('observe', { image: { longest: 1288, grid: 1 } }))).toMatchObject({ error: { code: 'unsupported' } });
    expect(await svc.run(job('observe', { tree: true }))).toMatchObject({ note: expect.stringContaining('display 1 alone') });
  });

  it('shows one display of several: the one asked for, else the one with the focused element', async () => {
    const grabbed: number[] = [];
    const { svc, sessions, helper, saved } = service({
      grab: async (display, all) => {
        grabbed.push(display.id);
        expect(all).toHaveLength(2);
        return frame(display.width * 2, display.height * 2);
      },
    });
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    helper.size = {
      width: 1280,
      height: 800,
      displays: [
        { id: 1, x: 0, y: 0, width: 1280, height: 800, primary: true },
        { id: 2, x: -1920, y: 0, width: 1920, height: 1080, primary: false },
      ],
    };
    let out = await svc.run(job('observe', { tree: true }));
    expect(out).toMatchObject({ screen: { width: 1280, height: 800, x: 0, y: 0, display: 1 }, displays: [{ id: 1 }, { id: 2 }] });
    helper.focus = { ...EDITOR, focus: { pid: 4242, element: { role: 'textbox', name: 'To', box: [-1000, 300, 200, 30] } } };
    out = await svc.run(job('observe', { tree: true }));
    expect(out).toMatchObject({ screen: { width: 1920, height: 1080, x: -1920, display: 2 } });
    out = await svc.run(job('observe', { tree: true, display: 1 }));
    expect(out).toMatchObject({ screen: { display: 1 } });
    expect(await svc.run(job('observe', { tree: true, display: 3 }))).toMatchObject({ error: { code: 'bad_request', message: expect.stringContaining('has 2') } });
    expect(grabbed).toEqual([1, 2, 1]);
    expect(saved).toHaveLength(3);
  });

  it('ends the session with the run and answers nothing; answers other jobs by POST, in order', async () => {
    const { svc, sessions, posted } = service();
    sessions.begin('r1', 'a@session1', ['gedit'], 30);
    await Promise.all([svc.enqueue(job('target', { x: 1, y: 1 })), svc.enqueue(job('end'))]);
    expect(posted.map((p) => p.url)).toEqual(['/v1/computer/jobs/job_0123456789']);
    expect(sessions.state('r1').state).toBe('none');
  });
});

// ---------------------------------------------------------------- the helper process

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  lines: Record<string, unknown>[] = [];
  answer: (req: Record<string, unknown>) => Record<string, unknown> | null = (req) => ({ id: req.id, ok: true });

  constructor() {
    super();
    let buffer = '';
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const req = JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>;
        buffer = buffer.slice(nl + 1);
        this.lines.push(req);
        const out = this.answer(req);
        if (out) this.stdout.write(`${JSON.stringify(out)}\n`);
      }
    });
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emit('exit', null, 'SIGTERM'));
    return true;
  }
}

const HELLO = { backend: 'x11', accessibility: true, size: { width: 1280, height: 800 }, platform: 'linux' };

function helper(answer?: FakeChild['answer'], timeoutMs = 1_000) {
  const children: FakeChild[] = [];
  const h = new HandsHelper({
    command: () => ({ command: 'python', args: ['-I', '-m', 'ael.hands'] }),
    spawn: () => {
      const child = new FakeChild();
      child.answer = (req) => (req.op === 'hello' ? { id: req.id, ok: true, ...HELLO } : answer ? answer(req) : { id: req.id, ok: true });
      children.push(child);
      return child as unknown as ChildProcessWithoutNullStreams;
    },
    env: () => ({}),
    log: { info: () => {}, warn: () => {} },
    protectedPids: () => [100, 101],
    timeoutMs,
  });
  return { h, children };
}

describe('HandsHelper', () => {
  it('says hello with the protected pids, then answers requests by id', async () => {
    const { h, children } = helper((req) => ({ id: req.id, ok: true, echo: req.op }));
    expect(await h.request('size')).toMatchObject({ ok: true, echo: 'size' });
    expect(children).toHaveLength(1);
    expect(children[0]!.lines[0]).toMatchObject({ op: 'hello', protect: [100, 101] });
    expect(h.hello).toMatchObject({ backend: 'x11' });
    h.stop();
  });

  it('passes on a refusal as an answer', async () => {
    const { h } = helper((req) => ({ id: req.id, ok: false, code: 'protected', error: "AEL's own window" }));
    expect(await h.request('act', { action: 'click' })).toEqual({ ok: false, code: 'protected', error: "AEL's own window" });
    h.stop();
  });

  it('fails every request when the helper cannot start (Wayland)', async () => {
    const h = new HandsHelper({
      command: () => ({ command: 'python', args: [] }),
      spawn: () => {
        const child = new FakeChild();
        child.answer = () => null;
        setImmediate(() => child.stdout.write(`${JSON.stringify({ id: null, ok: false, code: 'unsupported', error: 'Wayland is not supported yet' })}\n`));
        return child as unknown as ChildProcessWithoutNullStreams;
      },
      env: () => ({}),
      log: { info: () => {}, warn: () => {} },
      protectedPids: () => [],
    });
    await expect(h.start()).rejects.toMatchObject({ code: 'unsupported', message: 'Wayland is not supported yet' });
    expect(h.startError).toMatchObject({ code: 'unsupported' });
  });

  it('restarts after a request that takes too long, and Stop fails what is waiting', async () => {
    const { h, children } = helper((req) => (req.op === 'tree' ? null : { id: req.id, ok: true }), 50);
    await expect(h.request('tree')).rejects.toMatchObject({ code: 'failed' });
    expect(children[0]!.killed).toBe(true);
    await h.request('size');
    expect(children).toHaveLength(2);
    const waiting = h.request('tree');
    await new Promise((r) => setImmediate(r));
    h.stop();
    await expect(waiting).rejects.toBeInstanceOf(HelperError);
    await expect(waiting).rejects.toMatchObject({ code: 'stopped' });
  });
});

// ---------------------------------------------------------------- screenshots

function fakeImage(width: number, height: number, crops: unknown[]): StoredImage {
  return {
    width,
    height,
    crop: (rect) => (crops.push(rect), fakeImage(rect.width, rect.height, crops)),
    resize: (w, h) => fakeImage(w, h, crops),
    toJPEG: () => Buffer.from('jpeg'),
  };
}

describe('ShotStore', () => {
  it('crops around the target in the shot own pixels, inside the shot', () => {
    const meta = { width: 2560, height: 1600, screen: { width: 1280, height: 800 } };
    expect(cropRect(meta, [600, 400, 80, 30])).toEqual({ x: 960, y: 640, width: 640, height: 380 });
    expect(cropRect(meta, [0, 0, 10, 10])).toMatchObject({ x: 0, y: 0 });
    const edge = cropRect(meta, [1270, 790, 10, 10]);
    expect(edge.x + edge.width).toBeLessThanOrEqual(2560);
    expect(edge.y + edge.height).toBeLessThanOrEqual(1600);
    // a display left of the primary one: boxes are in the helper's coordinates, from its top left
    expect(cropRect({ ...meta, screen: { width: 1280, height: 800, x: -1280, y: 0 } }, [-680, 400, 80, 30])).toEqual({ x: 960, y: 640, width: 640, height: 380 });
  });

  it('saves, crops with a mark, refuses bad ids, and deletes old shots', () => {
    const dir = tempDir();
    let now = Date.parse('2026-12-24T12:00:00Z');
    const crops: unknown[] = [];
    const store = new ShotStore(dir, () => fakeImage(2560, 1600, crops), () => now);
    const id = store.save(frame(), { width: 1280, height: 800 }, 'r1');
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, `${id}.jpg`)).mode & 0o777).toBe(0o600); // Windows has no POSIX modes
    const shot = store.crop(id, [600, 400, 80, 30]);
    expect(shot).toMatchObject({ url: 'data:image/jpeg;base64,anBlZw==', width: 640, height: 380, mark: { x: 240, y: 160, width: 160, height: 60 } });
    expect(store.crop('../../etc/passwd', [0, 0, 1, 1])).toBeNull();
    expect(store.crop('f'.repeat(24), [0, 0, 1, 1])).toBeNull();
    const old = new Date(now - 8 * 86_400_000);
    for (const ext of ['jpg', 'json']) fs.utimesSync(path.join(dir, `${id}.${ext}`), old, old);
    const fresh = store.save(frame(), { width: 1280, height: 800 }, 'r1');
    now += 1;
    expect(store.cleanup(7)).toBe(1);
    expect(store.meta(id)).toBeNull();
    expect(store.meta(fresh)).not.toBeNull();
    expect(store.clear()).toBe(1);
  });
});

describe('frameRects', () => {
  it('draws four edges inside the display', () => {
    const rects = frameRects({ x: 0, y: 0, width: 1280, height: 800 }, 4);
    expect(rects).toEqual([
      { x: 0, y: 0, width: 1280, height: 4 },
      { x: 0, y: 796, width: 1280, height: 4 },
      { x: 0, y: 4, width: 4, height: 792 },
      { x: 1276, y: 4, width: 4, height: 792 },
    ]);
  });
});

describe('PresenceGate.hold', () => {
  it('counts no input while computer use acts, nor for a moment after', () => {
    let now = 0;
    const gate = new PresenceGate({ now: () => now });
    const release = gate.hold();
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(gate.consume(1)).toBeNull();
    now = 100;
    release();
    release();
    now = 1_000;
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(gate.consume(1)).toBeNull();
    now = 1_700;
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(gate.consume(1)).not.toBeNull();
  });
});

// ---------------------------------------------------------------- approvals

const RAW = {
  run_id: 'r1',
  args_hash: 'c'.repeat(64),
  status: 'pending',
  requested_at: '2026-12-24T12:00:00Z',
  effect: 'external',
};

describe('computer previews in approvals', () => {
  it('shows an action: app, element, what it does, why it may not be undone, and the shot', () => {
    const [a] = toApprovals({
      approvals: [
        {
          ...RAW,
          path: 'send',
          capability: 'computer.click@1',
          args: { target: 'e3' },
          preview: {
            action: 'click',
            app: { pid: 4242, app: 'thunderbird', name: 'Thunderbird', title: 'Write: hello' },
            element: { role: 'button', name: 'Send', box: [10, 10, 80, 30], focused: false, password: false },
            via: 'tree',
            irreversible: 'the button is named "Send"',
            shot: { id: 'b'.repeat(24), box: [10, 10, 80, 30] },
            expect: { pid: 4242 },
            point: [50, 25],
            button: 'left',
            count: 1,
            extra: 'dropped',
          },
        },
      ],
    });
    expect(a!.preview).toEqual({
      kind: 'computer',
      action: 'click',
      app: 'Thunderbird',
      title: 'Write: hello',
      element: "button 'Send'",
      irreversible: 'the button is named "Send"',
      unknownFocus: false,
      via: 'tree',
      description: null,
      text: null,
      keys: null,
      button: 'left',
      count: 1,
      scroll: null,
      question: null,
      characters: null,
      shot: { id: 'b'.repeat(24), box: [10, 10, 80, 30] },
    });
    expect(ApprovalSchema.safeParse(a).success).toBe(true);
  });

  it('shows an app to open, and a clipboard write with its size', () => {
    const list = toApprovals({
      approvals: [
        { ...RAW, path: 'open', capability: 'computer.open_app@1', args: { app: 'Calculator' }, preview: { action: 'open', app: { pid: null, app: 'org.gnome.Calculator.desktop', name: 'Calculator', title: null }, element: null, via: 'apps', irreversible: null, shot: null, open: 'org.gnome.Calculator.desktop', running: false } },
        { ...RAW, path: 'copy', capability: 'computer.clipboard_write@1', args: { text: 'y' }, preview: { action: 'clipboard_write', text: 'y'.repeat(2000), characters: 5000 } },
        { ...RAW, path: 'paste', capability: 'computer.clipboard_read@1', args: {}, preview: { action: 'clipboard_read' } },
      ],
    });
    expect(list.map((a) => a.preview)).toMatchObject([
      { kind: 'computer', action: 'open', app: 'Calculator', element: null, characters: null },
      { kind: 'computer', action: 'clipboard_write', app: null, text: 'y'.repeat(2000), characters: 5000 },
      { kind: 'computer', action: 'clipboard_read', app: null, text: null, characters: null },
    ]);
    for (const a of list) expect(ApprovalSchema.safeParse(a).success).toBe(true);
  });

  it('shows a session: the apps and the time; and ignores a computer-shaped preview of another capability', () => {
    const list = toApprovals({
      approvals: [
        { ...RAW, path: 'type@session1', capability: 'computer.session', args: { apps: ['gedit'], minutes: 30 }, preview: { session: { apps: ['gedit'], minutes: 30, first: 'computer.type@1', more: 1 } } },
        { ...RAW, path: 'x', capability: 'web.fetch@1', args: {}, preview: { action: 'click', app: { name: 'Bank' } } },
        { ...RAW, path: 'y', capability: 'computer.type@1', args: {}, preview: { action: 'type', text: 'hi', unknown_focus: true, shot: { id: 'not-an-id', box: [0, 0, 1, 1] } } },
      ],
    });
    expect(list[0]!.preview).toEqual({ kind: 'computer-session', apps: ['gedit'], minutes: 30, first: 'computer.type@1' });
    expect(list[1]!.preview).toBeUndefined();
    expect(list[2]!.preview).toBeUndefined();
    for (const a of list) expect(ApprovalSchema.safeParse(a).success).toBe(true);
  });
});

// ---------------------------------------------------------------- the manager and the approval hook

function manager(approvals: unknown[] = [], hello: Record<string, unknown> | null = null) {
  const sessions = new SessionStore();
  const calls: string[] = [];
  const client = {
    request: async (method: string, url: string) => {
      calls.push(`${method} ${url}`);
      if (url === '/v1/approvals') return { approvals };
      if (url === '/v1/models') return { roles: [{ name: 'vision', model: 'qwen3.5:9b-q4_K_M', provider: 'ollama' }] };
      return { ok: true };
    },
  };
  const shown: string[] = [];
  const keys: string[] = [];
  const stops: string[] = [];
  const m = new ComputerManager({
    client: client as unknown as Pick<EngineClient, 'request'>,
    helper: { start: async () => ({ ...HELLO }), stop: (code?: string) => void stops.push(code ?? 'stopped'), protect: async () => {}, hello, startError: null, running: false } as never,
    sessions,
    service: { start: () => {}, stop: () => {} },
    shots: { crop: () => null, cleanup: () => 0 },
    overlay: { show: () => void shown.push('show'), hide: () => void shown.push('hide') },
    hotkey: { register: (a) => (keys.push(`+${a}`), true), unregister: (a) => void keys.push(`-${a}`) },
    settingsFile: path.join(tempDir(), 'computer.json'),
    broadcast: () => {},
    log: { info: () => {}, warn: () => {} },
    platform: 'linux',
    openExternal: async () => {},
    addRole: async () => ({ status: 'running' }) as never,
    modelSize: () => 6_200_000_000,
  });
  return { m, sessions, calls, shown, keys, stops };
}

const SESSION_RECORD = { run_id: 'r1', path: 'type@session1', capability: 'computer.session', args: { apps: ['gedit'], minutes: 20 }, status: 'pending' };

describe('ComputerManager', () => {
  it('begins a session from its pending approval, with the overlay and the stop key', async () => {
    const { m, sessions, shown, keys } = manager([SESSION_RECORD]);
    const settle = await m.beginFromApproval('r1', 'type@session1', 'approve');
    expect(sessions.state('r1')).toMatchObject({ state: 'active', session: { apps: ['gedit'], minutes: 20 } });
    expect(shown).toEqual(['show']);
    expect(keys).toEqual(['+Control+Alt+Shift+Escape']);
    settle(true);
    expect(sessions.state('r1').state).toBe('active');
  });

  it('puts up no overlay on Wayland, where the desktop shows its own sharing indicator', async () => {
    const { m, shown, keys } = manager([SESSION_RECORD], { backend: 'wayland', accessibility: true, platform: 'linux', portal: true });
    await m.beginFromApproval('r1', 'type@session1', 'approve');
    await m.stop('the desktop');
    expect(shown).toEqual(['hide']);
    expect(keys).toEqual(['+Control+Alt+Shift+Escape', '-Control+Alt+Shift+Escape']);
  });

  it('begins nothing for a denial, another node, or a session already decided', async () => {
    const { m, sessions } = manager([SESSION_RECORD, { ...SESSION_RECORD, path: 'b@session1', status: 'approved' }]);
    await m.beginFromApproval('r1', 'type@session1', 'deny');
    await m.beginFromApproval('r1', 'flagged', 'approve');
    await m.beginFromApproval('r1', 'b@session1', 'approve');
    expect(sessions.active()).toEqual([]);
  });

  it('Stop ends every session, stops the helper, releases the key and cancels the runs', async () => {
    const { m, sessions, calls, shown, keys, stops } = manager([SESSION_RECORD]);
    await m.beginFromApproval('r1', 'type@session1', 'approve');
    await m.stop('test');
    expect(sessions.state('r1').state).toBe('stopped');
    expect(calls).toContain('POST /v1/runs/r1/cancel');
    expect(shown).toEqual(['show', 'hide']);
    expect(keys).toEqual(['+Control+Alt+Shift+Escape', '-Control+Alt+Shift+Escape']);
    expect(stops[0]).toBe('stopped');
  });

  it('swaps the stop key at once while a session runs, and keeps it with the retention', async () => {
    const { m, keys } = manager([SESSION_RECORD]);
    expect(m.setStopKey('Control+Alt+Shift+F12').hotkey).toBe('Control+Alt+Shift+F12');
    expect(keys).toEqual([]); // no session yet: held from the next one on
    await m.beginFromApproval('r1', 'type@session1', 'approve');
    m.setStopKey('Alt+Shift+Escape');
    expect(keys).toEqual(['+Control+Alt+Shift+F12', '-Control+Alt+Shift+F12', '+Alt+Shift+Escape']);
    m.setRetention(1);
    expect(m.info()).toMatchObject({ hotkey: 'Alt+Shift+Escape', retentionDays: 1 });
    expect(() => m.setStopKey('Control+Shift+Escape' as never)).toThrow();
  });

  it('reports the helper to the engine and offers the computer model while only vision is set', async () => {
    const { m, calls } = manager();
    await m.engineReady();
    expect(calls).toContain('POST /v1/computer/status');
    expect(m.info()).toMatchObject({ model: { role: 'vision', model: 'qwen3.5:9b-q4_K_M' }, offer: { model: 'qwen3-vl:8b-instruct-q4_K_M', sizeBytes: 6_200_000_000 }, retentionDays: 7 });
    expect(m.setRetention(30).retentionDays).toBe(30);
  });
});

describe('approvalsDecide with computer use', () => {
  function setup(status: number) {
    const sessions = new SessionStore();
    const fetch: FetchLike = async (url) => {
      if (url.endsWith('/v1/approvals')) return new Response(JSON.stringify({ approvals: [SESSION_RECORD] }), { status: 200 });
      if (status !== 200) return new Response(JSON.stringify({ error: { code: 'args_changed', message: 'changed' } }), { status });
      return new Response(JSON.stringify({ decision: 'approved', resumed: true }), { status: 200 });
    };
    const endpoint = { url: 'http://127.0.0.1:4321', appToken: 'A'.repeat(43), presenceToken: 'P'.repeat(43) };
    const client = new EngineClient({ endpoint: () => endpoint, fetch });
    const presence = new PresenceGate();
    const log = new RotatingLog(path.join(tempDir(), 'app.log'));
    const hook = {
      beginFromApproval: async (runId: string, node: string) => {
        const s = sessions.begin(runId, node, ['gedit'], 20);
        return (approved: boolean) => {
          if (!approved) sessions.cancel(runId, s.startedAt);
        };
      },
    };
    const handlers = engineHandlers(client, presence, new RunWatches(client, log), log, () => undefined, hook);
    presence.noteInput(1, { type: 'mouseUp', button: 'left' });
    const sender = { id: 1, send: () => {}, isDestroyed: () => false, once: () => {} };
    return { handlers, sessions, sender };
  }
  const decision = { runId: 'r1', node: 'type@session1', decision: 'approve' as const, argsHash: 'c'.repeat(64) };

  it('keeps the session when the engine records the approval', async () => {
    const { handlers, sessions, sender } = setup(200);
    expect(await handlers.approvalsDecide({ sender }, decision)).toMatchObject({ ok: true });
    expect(sessions.state('r1').state).toBe('active');
  });

  it('takes it back when the engine refuses the decision', async () => {
    const { handlers, sessions, sender } = setup(409);
    expect(await handlers.approvalsDecide({ sender }, decision)).toMatchObject({ ok: false, error: { code: 'args_changed' } });
    expect(sessions.state('r1').state).toBe('none');
  });
});
