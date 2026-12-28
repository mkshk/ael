// AEL's browser in the app (docs/decisions/0024): keys, the page outline, the engine's jobs as the app checks them,
// the request rules, and the manager with a fake window: who has the window, Take over and Hand back, a handoff
// answered with the click's presence, and a window the person closed. The engine's side is tested in
// engine/tests/test_browsing.py; the real window, page and sign-in in tests/e2e/browsing.spec.ts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keyEvents, planKeys } from '../../src/main/browsing/keys';
import { BrowsingManager, type RunEvents, type RunLike } from '../../src/main/browsing/manager';
import { BrowsingJobSchema, cookieHost, deniedHost, type BrowsingJob, type Rules } from '../../src/main/browsing/protocol';
import { decide, sendsCookies, type RuleWindow } from '../../src/main/browsing/rules';
import { outline, type AXNode } from '../../src/main/browsing/snapshot';
import { plainUserAgent, safeName, type BarState } from '../../src/main/browsing/window';
import { PresenceGate } from '../../src/main/presence';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const RULES: Rules = {
  gate: 'gate-0123456789abcdef',
  cookie_hosts: [{ host: 'shop.example.com', subdomains: false }, { host: 'example.org', subdomains: true }],
  private_hosts: ['localhost:8000'],
  denied_hosts: ['linkedin.com', 'lnkd.in', 'licdn.com'],
};

describe('keys', () => {
  it('holds the modifiers around the key and types text only without Ctrl, Alt or Meta', () => {
    const select = keyEvents(planKeys(['Control', 'a']));
    expect(select.map((e) => `${e.type}:${e.key}`)).toEqual(['rawKeyDown:Control', 'rawKeyDown:a', 'keyUp:a', 'keyUp:Control']);
    expect(select[1]).not.toHaveProperty('text');
    expect(select[1]!.modifiers).toBe(2);
    const enter = keyEvents(planKeys(['enter']));
    expect(enter[0]).toMatchObject({ type: 'keyDown', key: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
    const shifted = keyEvents(planKeys(['shift', 'b']));
    expect(shifted[1]).toMatchObject({ key: 'B', text: 'B', modifiers: 8 });
    expect(keyEvents(planKeys(['shift'])).map((e) => e.type)).toEqual(['keyDown', 'keyUp'].map((t) => (t === 'keyDown' ? 'rawKeyDown' : t)));
  });

  it('refuses a key it does not know', () => {
    expect(() => planKeys(['hyper'])).toThrow(/unknown key/);
  });
});

describe('outline', () => {
  const nodes: AXNode[] = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shop' }, childIds: ['2', '3', '8', '9'] },
    { nodeId: '2', parentId: '1', role: { value: 'heading' }, name: { value: 'Sign in' }, properties: [{ name: 'level', value: { value: 1 } }] },
    { nodeId: '3', parentId: '1', role: { value: 'form' }, name: { value: 'Sign in' }, childIds: ['4', '5', '6', '7'] },
    { nodeId: '4', parentId: '3', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'me@example.com' }, backendDOMNodeId: 40, properties: [{ name: 'required', value: { value: true } }] },
    { nodeId: '5', parentId: '3', role: { value: 'textbox' }, name: { value: 'Password' }, value: { value: 'hunter2' }, backendDOMNodeId: 50 },
    { nodeId: '6', parentId: '3', role: { value: 'checkbox' }, name: { value: 'Remember me' }, backendDOMNodeId: 60, properties: [{ name: 'checked', value: { value: 'true' } }] },
    { nodeId: '7', parentId: '3', role: { value: 'button' }, name: { value: 'Sign in' }, backendDOMNodeId: 70 },
    { nodeId: '8', parentId: '1', role: { value: 'link' }, name: { value: 'Forgot your password?' }, backendDOMNodeId: 80, properties: [{ name: 'url', value: { value: 'https://shop.example.com/reset?x=1' } }] },
    { nodeId: '9', parentId: '1', role: { value: 'paragraph' }, childIds: ['10', '11'] },
    { nodeId: '10', parentId: '9', role: { value: 'StaticText' }, name: { value: 'New here?' } },
    { nodeId: '11', parentId: '9', role: { value: 'StaticText' }, name: { value: 'Ask us.' } },
  ];
  const refs = new Map<number, string>();
  const refFor = (id: number): string => {
    if (!refs.has(id)) refs.set(id, `e${refs.size + 1}`);
    return refs.get(id)!;
  };

  it('gives each element a ref, never shows a password, and says where links go', () => {
    const out = outline(nodes, { refFor, passwords: new Set([50]), maxChars: 8000 }, 'https://shop.example.com/login');
    expect(out.text.split('\n')).toEqual([
      'heading "Sign in" (level 1)',
      'form "Sign in":',
      '  textbox "Email" [e1] value "me@example.com" required',
      '  textbox "Password" [e2] password: the person enters it',
      '  checkbox "Remember me" [e3] checked',
      '  button "Sign in" [e4]',
      'link "Forgot your password?" [e5] -> /reset?x=1',
      'text: New here? Ask us.',
    ]);
    expect(out.text).not.toContain('hunter2');
    expect(out.elements).toBe(5);
    expect(out.truncated).toBe(false);
  });

  it('keeps only matching lines for browser.find, and stops at the limit', () => {
    expect(outline(nodes, { refFor, passwords: new Set(), maxChars: 8000, filter: 'password' }).text).toBe(
      ['  textbox "Password" [e2] value "hunter2"', 'link "Forgot your password?" [e5] -> https://shop.example.com/reset?x=1'].join('\n'),
    );
    const short = outline(nodes, { refFor, passwords: new Set([50]), maxChars: 60 });
    expect(short.truncated).toBe(true);
    expect(short.text.length).toBeLessThanOrEqual(60);
  });
});

describe('jobs and rules', () => {
  const job = (extra: Record<string, unknown>) => ({ id: 'j1', run_id: 'r_1', rules: RULES, ...extra });

  it('takes the jobs the engine sends and refuses others', () => {
    expect(BrowsingJobSchema.safeParse(job({ op: 'navigate', url: 'https://shop.example.com/', new_tab: false })).success).toBe(true);
    expect(BrowsingJobSchema.safeParse(job({ op: 'act', action: 'click', ref: 'e3', expect: 'fp' })).success).toBe(true);
    expect(BrowsingJobSchema.safeParse(job({ op: 'act', action: 'click', ref: 'button', expect: null })).success).toBe(false);
    expect(BrowsingJobSchema.safeParse(job({ op: 'act', action: 'eval', ref: null, expect: null })).success).toBe(false);
    expect(BrowsingJobSchema.safeParse(job({ op: 'handoff', node: 'sign_in', args_hash: 'h', reason: 'Sign in', url: null })).success).toBe(true);
    expect(BrowsingJobSchema.safeParse({ id: 'j2', run_id: 'r_1', op: 'end' }).success).toBe(true);
    expect(BrowsingJobSchema.safeParse(job({ op: 'navigate', url: 'x', new_tab: false, rules: { ...RULES, gate: 'short' } })).success).toBe(false);
  });

  it('sends cookies only to the run’s sites, and never to LinkedIn', () => {
    expect(cookieHost('shop.example.com', RULES)).toBe(true);
    expect(cookieHost('evil.shop.example.com', RULES)).toBe(false);
    expect(cookieHost('www.example.org', RULES)).toBe(true);
    expect(cookieHost('example.com', RULES)).toBe(false);
    expect(deniedHost('www.linkedin.com', [])).toBe(true);
    expect(deniedHost('linkedin.com.example.org', [])).toBe(false);
  });

  const win = (mode: 'agent' | 'person'): RuleWindow => ({ mode, rules: RULES, blocked: null, privateChecked: new Map() });
  const deps = (addresses: Record<string, string[]>, gated: string[] = []) => ({
    gate: (_rules: Rules, url: string) => {
      gated.push(url);
      return Promise.resolve(url.includes('shop.example.com') ? null : 'not one of the sites');
    },
    resolveHost: (host: string) => Promise.resolve(addresses[host] ?? ['93.184.216.34']),
  });

  it('asks the engine for a page, lets sub-resources come from public hosts, and refuses private ones', async () => {
    const gated: string[] = [];
    const d = deps({ 'intranet.example.net': ['10.0.0.5'] }, gated);
    expect(await decide(win('agent'), 'https://shop.example.com/', 'GET', 'mainFrame', d)).toBeNull();
    expect(await decide(win('agent'), 'https://elsewhere.example.net/', 'GET', 'mainFrame', d)).toBe('not one of the sites');
    expect(gated).toEqual(['https://shop.example.com/', 'https://elsewhere.example.net/']);
    expect(await decide(win('agent'), 'https://cdn.example.net/app.js', 'GET', 'script', d)).toBeNull();
    expect(await decide(win('agent'), 'https://intranet.example.net/x', 'GET', 'xhr', d)).toMatch(/private address/);
    expect(await decide(win('agent'), 'http://127.0.0.1:9000/', 'GET', 'image', d)).toMatch(/private address/);
    expect(await decide(win('agent'), 'http://localhost:8000/app.js', 'GET', 'script', d)).toBeNull();
    expect(await decide(win('agent'), 'file:///etc/passwd', 'GET', 'mainFrame', d)).toMatch(/not opened here/);
    expect(await decide(win('agent'), 'https://www.linkedin.com/', 'GET', 'image', d)).toMatch(/LinkedIn/);
  });

  it('lets the person browse where they like, but never to LinkedIn, and keeps their cookies', async () => {
    const d = deps({});
    expect(await decide(win('person'), 'https://accounts.example.net/signin', 'GET', 'mainFrame', d)).toBeNull();
    expect(await decide(win('person'), 'https://linkedin.com/', 'GET', 'mainFrame', d)).toMatch(/LinkedIn/);
    expect(sendsCookies(win('person'), 'https://accounts.example.net/')).toBe(true);
    expect(sendsCookies(win('agent'), 'https://accounts.example.net/')).toBe(false);
    expect(sendsCookies(win('agent'), 'https://shop.example.com/cart')).toBe(true);
  });

  it('strips the Electron and app tokens from the user agent, and saves under a plain name', () => {
    expect(plainUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ael-desktop/0.1.0 Chrome/140.0.0.0 Electron/45.8.2 Safari/537.36')).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    );
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\Users\\x\\invoice <1>.pdf')).toBe('invoice _1_.pdf');
    expect(safeName('...')).toBe('download');
  });
});

// ---------------------------------------------------------------- the manager

class FakeRun implements RunLike {
  mode: 'agent' | 'person' = 'agent';
  reason: string | null = null;
  handoff: { node: string; argsHash?: string } | null = null;
  blocked: string | null = null;
  status = 'Starting';
  closed = false;
  shown = 0;
  navigated: string[] = [];
  readonly bar = { webContents: { id: 0, isDestroyed: () => false } as unknown as Electron.WebContents };
  private tabs: string[] = [];

  constructor(
    readonly runId: string,
    public label: string,
    public rules: Rules,
    private readonly events: RunEvents,
    barId: number,
  ) {
    (this.bar.webContents as unknown as { id: number }).id = barId;
  }

  setStatus(status: string): void {
    this.status = status;
  }
  setLabel(label: string): void {
    this.label = label;
  }
  setMode(mode: 'agent' | 'person', reason: string | null = null): void {
    this.mode = mode;
    this.reason = reason;
    this.events.changed(this);
  }
  show(): void {
    this.shown += 1;
  }
  tabInfos() {
    return this.tabs.map((tab) => ({ tab, url: 'https://shop.example.com/', title: 'Shop', active: true }));
  }
  tab(): never {
    return this.fakeTab() as never;
  }
  fakeTab() {
    return {
      id: 't1',
      url: () => this.navigated.at(-1) ?? 'about:blank',
      title: () => 'Shop',
      takeDialogs: () => [],
      navigate: (url: string) => {
        this.navigated.push(url);
        return Promise.resolve({ status: 200 });
      },
      read: () => Promise.resolve({ text: 'Welcome', truncated: false }),
    };
  }
  hasTab(id: string): boolean {
    return this.tabs.includes(id);
  }
  openTab(): Promise<never> {
    this.tabs.push('t1');
    return Promise.resolve(this.fakeTab() as never);
  }
  switchTo(): void {}
  closeTab(): void {}
  close(): void {
    this.closed = true;
  }
  /** The person closes it with the window's own button. */
  closeByPerson(): void {
    this.closed = true;
    this.events.closed(this);
  }
  expectDownload(): never {
    throw new Error('no downloads here');
  }
  startDownload(): Promise<void> {
    return Promise.resolve();
  }
  state(browser: string): BarState {
    return { runId: this.runId, label: this.label, mode: this.mode, reason: this.reason, handoff: this.handoff !== null, status: this.status, url: '', title: '', tabs: [], browser };
  }
  barOwns(id: number): boolean {
    return !this.closed && this.bar.webContents.id === id;
  }
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-browsing-'));
  dirs.push(dir);
  const requests: Array<{ method: string; path: string; body?: unknown; presence?: unknown }> = [];
  const runs: FakeRun[] = [];
  const bars: BarState[] = [];
  const client = {
    request: (method: string, p: string, options: { body?: unknown; presence?: unknown } = {}) => {
      requests.push({ method, path: p, body: options.body, presence: options.presence });
      return Promise.resolve({});
    },
    stream: () => Promise.reject(new Error('no stream in tests')),
  };
  const manager = new BrowsingManager({
    client: client as never,
    log: { info: () => {}, warn: () => {} },
    window: {} as never,
    session: () => ({}) as never,
    labelOf: (runId) => (runId === 'r_1' ? 'Update my address' : null),
    sendBar: (_contents, state) => bars.push(state),
    broadcast: () => {},
    settingsFile: path.join(dir, 'browsing.json'),
    makeRun: (runId, label, rules, events) => {
      const run = new FakeRun(runId, label, rules, events, 100 + runs.length);
      runs.push(run);
      return run;
    },
  });
  const answers = () => requests.filter((r) => r.path.startsWith('/v1/browsing/jobs/')).map((r) => r.body as Record<string, unknown>);
  return { manager, requests, runs, bars, answers };
}

const job = (extra: Record<string, unknown>): BrowsingJob => BrowsingJobSchema.parse({ id: `j${Math.random().toString(16).slice(2, 10)}`, run_id: 'r_1', rules: RULES, ...extra });
const NAVIGATE = { op: 'navigate', url: 'https://shop.example.com/', new_tab: false };

describe('BrowsingManager', () => {
  it('opens a window labelled with its task and answers each job', async () => {
    const { manager, runs, answers } = setup();
    await manager.handle(job(NAVIGATE));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.label).toBe('Update my address');
    expect(runs[0]!.navigated).toEqual(['https://shop.example.com/']);
    expect(answers()[0]).toMatchObject({ tab: 't1', url: 'https://shop.example.com/', status: 200 });
    await manager.handle(job({ op: 'read', ref: null, max_chars: 1000 }));
    expect(answers()[1]).toMatchObject({ text: 'Welcome' });
  });

  it('refuses the agent’s steps while the person has the window, and resumes the run on Hand back', async () => {
    const { manager, runs, requests, answers } = setup();
    await manager.handle(job(NAVIGATE));
    const bar = runs[0]!.bar.webContents.id;
    await manager.takeOver(bar);
    expect(runs[0]!.mode).toBe('person');
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/runs/r_1/pause' });
    await manager.handle(job({ op: 'read', ref: null, max_chars: 1000 }));
    expect(answers().at(-1)).toEqual({ error: { code: 'taken_over', message: expect.stringContaining('the person has the window') } });
    await manager.handBack(bar, null, null);
    expect(runs[0]!.mode).toBe('agent');
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/runs/r_1/resume' });
  });

  it('hands the window over for human.handoff and answers it only with the click’s presence', async () => {
    const { manager, runs, requests } = setup();
    await manager.handle(job({ op: 'handoff', node: 'agent/sign_in', args_hash: 'hash-1', reason: 'Sign in to the shop', url: 'https://shop.example.com/login' }));
    const run = runs[0]!;
    expect(run.mode).toBe('person');
    expect(run.reason).toBe('Sign in to the shop');
    expect(run.navigated).toEqual(['https://shop.example.com/login']);
    const bar = run.bar.webContents.id;
    await expect(manager.handBack(bar, null, null)).rejects.toMatchObject({ code: 'presence_required' });
    const gate = new PresenceGate();
    gate.noteInput(bar, { type: 'mouseUp', button: 'left' } as never);
    await manager.handBack(bar, 'signed in', gate.consume(bar));
    const answer = requests.at(-1)!;
    expect(answer.path).toBe('/v1/runs/r_1/questions/agent/sign_in');
    expect(answer.body).toEqual({ answer: { done: true, note: 'signed in' }, args_hash: 'hash-1' });
    expect(answer.presence).toBeDefined();
    expect(run.mode).toBe('agent');
  });

  it('gives the window back to the agent when the handoff was answered elsewhere', async () => {
    const { manager, runs } = setup();
    await manager.handle(job({ op: 'handoff', node: 'h', args_hash: 'x', reason: 'Pay', url: null }));
    expect(runs[0]!.mode).toBe('person');
    await manager.handle(job({ op: 'read', ref: null, max_chars: 1000 })); // declined on the Tasks screen: the run goes on
    expect(runs[0]!.mode).toBe('agent');
    expect(runs[0]!.handoff).toBeNull();
  });

  it('takes the bar’s calls only from the bar of a run’s window', async () => {
    const { manager } = setup();
    await manager.handle(job(NAVIGATE));
    await expect(manager.takeOver(999)).rejects.toMatchObject({ code: 'no_window' });
    await expect(manager.stopTask(999)).rejects.toMatchObject({ code: 'no_window' });
    expect(() => manager.barState(999)).toThrow();
  });

  it('keeps a window the person closed closed until the run hands it over again, and closes it at the end', async () => {
    const { manager, runs, answers } = setup();
    await manager.handle(job(NAVIGATE));
    runs[0]!.closeByPerson();
    await manager.handle(job(NAVIGATE));
    expect(answers().at(-1)).toMatchObject({ error: { code: 'closed' } });
    expect(runs).toHaveLength(1);
    await manager.handle(job({ op: 'handoff', node: 'h', args_hash: 'x', reason: 'Open it again', url: null }));
    expect(runs).toHaveLength(2);
    manager.end('r_1');
    expect(runs[1]!.closed).toBe(true);
  });

  it('runs one job at a time per run', async () => {
    const { manager, runs, answers } = setup();
    const order: string[] = [];
    await manager.handle(job(NAVIGATE));
    const tab = runs[0]!.fakeTab();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    tab.read = async () => {
      order.push('read starts');
      await slow;
      order.push('read ends');
      return { text: 'slow', truncated: false };
    };
    runs[0]!.tab = (() => tab) as never;
    const first = manager.handle(job({ op: 'read', ref: null, max_chars: 1000 }));
    const second = manager.handle(job({ op: 'tabs' })).then(() => order.push('tabs'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['read starts']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['read starts', 'read ends', 'tabs']);
    expect(answers()).toHaveLength(3);
  });
});
