import fs from 'node:fs';
import path from 'node:path';
import type { BaseWindow } from 'electron';
import { describe, expect, it } from 'vitest';
import type { Placement, PreviewAction, PreviewTab, WorkspaceInfo } from '../../../src/shared/workspace';
import { EditorSetupError, type EditorBundle } from '../../../src/main/workspace/bundle';
import { toWindowBounds } from '../../../src/main/workspace/handlers';
import { WorkspaceError, WorkspaceManager, workspaceDir } from '../../../src/main/workspace/manager';
import { EditorStartError, PortTakenError, type LaunchOptions, type ServerState } from '../../../src/main/workspace/server';
import type { Killer, Listener, ProcessInfo, SystemProbe } from '../../../src/main/workspace/servers';
import { tempDir } from '../setup/helpers';

class FakeServer {
  access: { port: number; token: string } | null = null;
  state: ServerState = 'stopped';
  readonly starts: LaunchOptions[] = [];
  stops = 0;
  engineChanges = 0;
  /** Errors for the next starts to throw, in order. */
  failures: Error[] = [];

  async start(options: LaunchOptions) {
    this.starts.push(options);
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.access = { port: options.port, token: `token-${this.starts.length}` };
    this.state = 'ready';
    return this.access;
  }

  async stop() {
    this.stops++;
    this.access = null;
    this.state = 'stopped';
  }

  engineChanged() {
    this.engineChanges++;
  }

  processesList: { terminalId: number; pid: number }[] = [];
  readonly revealed: number[] = [];

  async processes() {
    return this.processesList;
  }

  revealTerminal(terminalId: number) {
    this.revealed.push(terminalId);
  }
}

class FakeView {
  isOpen = false;
  /** The person answers "Keep editing" to the unsaved-changes question. */
  keepEditing = false;
  readonly opens: { profile: string; access: { port: number; token: string }; folder: string }[] = [];
  readonly closes: { force?: boolean }[] = [];
  readonly placements: Placement[] = [];

  async open(_window: BaseWindow, profile: string, access: { port: number; token: string }, folder: string) {
    this.opens.push({ profile, access, folder });
    this.isOpen = true;
  }

  async close(options: { force?: boolean } = {}) {
    this.closes.push(options);
    if (this.isOpen && this.keepEditing && !options.force) return false;
    this.isOpen = false;
    return true;
  }

  place(placement: Placement) {
    this.placements.push(placement);
  }

  focus() {}
}

class FakePreviews {
  tabs: PreviewTab[] = [];
  readonly shown: [string | null, Placement][] = [];
  readonly actions: [string, PreviewAction][] = [];
  private next = 1;

  list() {
    return this.tabs.map((t) => ({ ...t }));
  }
  has(id: string) {
    return this.tabs.some((t) => t.id === id);
  }
  open(_window: BaseWindow, _profile: string, url: string) {
    if (this.tabs.length >= 2) throw new Error('at most 2 previews can be open');
    const id = `p${this.next++}`;
    this.tabs.push({ id, url, title: new URL(url).host, loading: false, canGoBack: false, canGoForward: false });
    return id;
  }
  navigate(id: string, url: string) {
    this.tabs.find((t) => t.id === id)!.url = url;
  }
  act(id: string, action: PreviewAction) {
    this.actions.push([id, action]);
  }
  show(id: string | null, bounds: Placement) {
    this.shown.push([id, bounds]);
  }
  focus() {}
  close(id: string) {
    this.tabs = this.tabs.filter((t) => t.id !== id);
  }
  closeAll() {
    this.tabs = [];
  }
}

class FakeProbe implements SystemProbe {
  procs: ProcessInfo[] = [];
  socks: Listener[] = [];
  async processes() {
    return this.procs;
  }
  async listeners(pids: ReadonlySet<number>) {
    return this.socks.filter((l) => pids.has(l.pid));
  }
}

const bundle: EditorBundle = { node: 'node', root: '/b', main: '/b/lib/backend/main.js', plugins: '/b/plugins', source: 'dev-checkout' };

function setup(options: { profile?: string | null; window?: boolean; taken?: number[]; bundle?: () => EditorBundle } = {}) {
  const dataDir = tempDir('ael-ws-manager-');
  const server = new FakeServer();
  const view = new FakeView();
  const previews = new FakePreviews();
  const probe = new FakeProbe();
  const killed: number[] = [];
  const killer: Killer = {
    kill: (pid) => {
      killed.push(pid);
      probe.socks = probe.socks.filter((l) => l.pid !== pid);
    },
    alive: (pid) => !killed.includes(pid),
  };
  const emitted: WorkspaceInfo[] = [];
  let chosen: string | null = null;
  let profile: string | null = options.profile === undefined ? 'default' : options.profile;
  let nextPort = 42000;
  let clock = 1_000;
  const envs: string[] = [];
  const manager = new WorkspaceManager({
    server,
    view,
    previews,
    probe,
    killer,
    bundle: options.bundle ?? (() => bundle),
    env: (_bundle, configDir) => {
      envs.push(configDir);
      return { THEIA_CONFIG_DIR: configDir };
    },
    dataDir,
    profile: () => profile,
    window: () => (options.window === false ? null : ({} as BaseWindow)),
    chooseFolder: async () => chosen,
    portAvailable: async (port) => !(options.taken ?? []).includes(port),
    freePort: async () => nextPort++,
    emit: (info) => void emitted.push(info),
    log: { info() {}, warn() {}, error() {} },
    now: () => (clock += 1_000),
  });
  const folder = (name: string) => {
    const dir = path.join(dataDir, 'folders', name);
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
  };
  const stateFile = (p = 'default') => JSON.parse(fs.readFileSync(path.join(workspaceDir(dataDir, p), 'state.json'), 'utf8'));
  return {
    manager,
    server,
    view,
    previews,
    probe,
    killed,
    emitted,
    dataDir,
    envs,
    folder,
    stateFile,
    choose: (value: string | null) => void (chosen = value),
    setProfile: (value: string | null) => void (profile = value),
  };
}

describe('WorkspaceManager', () => {
  it('opens a chosen folder: starts the server, shows the editor and remembers the folder', async () => {
    const t = setup();
    const project = t.folder('project');
    t.choose(project);
    const info = await t.manager.openFolder();
    expect(info).toMatchObject({ state: 'ready', folder: project, name: 'project', recent: [{ path: project, name: 'project' }] });
    expect(t.server.starts).toHaveLength(1);
    expect(t.server.starts[0]!.port).toBe(42000);
    expect(t.envs).toEqual([path.join(t.dataDir, 'profiles', 'default', 'workspace', 'theia')]);
    expect(fs.statSync(t.envs[0]!).isDirectory()).toBe(true);
    expect(t.view.opens).toEqual([{ profile: 'default', access: { port: 42000, token: 'token-1' }, folder: project }]);
    expect(t.emitted.map((i) => i.state)).toEqual(['starting', 'ready']);
    expect(t.stateFile()).toMatchObject({ version: 1, port: 42000 });
  });

  it('does nothing when the person cancels the folder dialog', async () => {
    const t = setup();
    expect(await t.manager.openFolder()).toBeNull();
    expect(t.server.starts).toEqual([]);
  });

  it('needs a profile, a folder and the window', async () => {
    await expect(setup({ profile: null }).manager.openFolder()).rejects.toMatchObject({ code: 'no_profile' });
    const t = setup();
    const file = path.join(t.dataDir, 'file.txt');
    fs.writeFileSync(file, 'x');
    t.choose(file);
    await expect(t.manager.openFolder()).rejects.toMatchObject({ code: 'not_a_folder' });
    t.choose(path.join(t.dataDir, 'missing'));
    await expect(t.manager.openFolder()).rejects.toBeInstanceOf(WorkspaceError);
    const noWindow = setup({ window: false });
    noWindow.choose(noWindow.folder('p'));
    await expect(noWindow.manager.openFolder()).rejects.toMatchObject({ code: 'no_window' });
  });

  it('keeps the recent folders newest first, without repeats, at most 12', async () => {
    const t = setup();
    const a = t.folder('a');
    const b = t.folder('b');
    t.choose(a);
    await t.manager.openFolder();
    t.choose(b);
    await t.manager.openFolder();
    t.choose(a);
    const info = await t.manager.openFolder();
    expect(info!.recent.map((r) => r.name)).toEqual(['a', 'b']);
    for (let i = 0; i < 14; i++) {
      t.choose(t.folder(`f${i}`));
      await t.manager.openFolder();
    }
    const recent = t.manager.info().recent;
    expect(recent).toHaveLength(12);
    expect(recent[0]!.name).toBe('f13');
    // One server serves every folder of the profile.
    expect(t.server.starts).toHaveLength(1);
  });

  it('opens only folders from the recent list by name, and forgets them on request', async () => {
    const t = setup();
    const a = t.folder('a');
    await expect(t.manager.openRecent(a)).rejects.toMatchObject({ code: 'not_recent' });
    t.choose(a);
    await t.manager.openFolder();
    await t.manager.close();
    expect((await t.manager.openRecent(a)).state).toBe('ready');
    expect((await t.manager.forgetRecent(a)).recent).toEqual([]);
  });

  it('starts again on the profile’s port when it is free, or on another', async () => {
    const t = setup();
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    await t.manager.close();
    t.choose(t.folder('b'));
    await t.manager.openFolder();
    expect(t.server.starts.map((s) => s.port)).toEqual([42000, 42000]);

    const taken = setup({ taken: [42000] });
    taken.choose(taken.folder('a'));
    await taken.manager.openFolder();
    await taken.manager.close();
    taken.choose(taken.folder('b'));
    await taken.manager.openFolder();
    expect(taken.server.starts.map((s) => s.port)).toEqual([42000, 42001]);
    expect(taken.stateFile().port).toBe(42001);
  });

  it('tries other ports when the port is taken over IPv6, three times at most', async () => {
    const t = setup();
    t.server.failures = [new PortTakenError('taken'), new PortTakenError('taken')];
    t.choose(t.folder('a'));
    expect((await t.manager.openFolder())!.state).toBe('ready');
    expect(t.server.starts.map((s) => s.port)).toEqual([42000, 42001, 42002]);
    expect(t.stateFile().port).toBe(42002);

    const busy = setup();
    busy.server.failures = [new PortTakenError('taken'), new PortTakenError('taken'), new PortTakenError('still taken')];
    busy.choose(busy.folder('a'));
    expect(await busy.manager.openFolder()).toMatchObject({ state: 'failed', error: 'The editor did not start: still taken' });
  });

  it('shows why the editor did not start, and hides any half-open page', async () => {
    const t = setup();
    t.server.failures = [new EditorStartError('the editor server did not start within 60 s')];
    t.choose(t.folder('a'));
    expect(await t.manager.openFolder()).toMatchObject({ state: 'failed', error: 'The editor did not start: the editor server did not start within 60 s' });
    expect(t.view.closes.at(-1)).toEqual({ force: true });
    expect(t.manager.info().recent).toEqual([]);

    const broken = setup({
      bundle: () => {
        throw new EditorSetupError('The editor is missing from this installation. Reinstall AEL.');
      },
    });
    broken.choose(broken.folder('a'));
    expect((await broken.manager.openFolder())!.error).toBe('The editor is missing from this installation. Reinstall AEL.');
  });

  it('keeps everything as it is when the person chooses to keep editing', async () => {
    const t = setup();
    const a = t.folder('a');
    t.choose(a);
    await t.manager.openFolder();
    t.view.keepEditing = true;
    expect(await t.manager.close()).toMatchObject({ state: 'ready', folder: a });
    t.choose(t.folder('b'));
    expect(await t.manager.openFolder()).toMatchObject({ state: 'ready', folder: a });
    expect(await t.manager.confirmClose()).toBe(false);
    expect(t.server.stops).toBe(1); // only the one before the first start
    t.view.keepEditing = false;
    expect(await t.manager.confirmClose()).toBe(true);
    expect(t.manager.info().state).toBe('closed');
    expect(await t.manager.confirmClose()).toBe(true);
  });

  it('closes the folder and stops the server', async () => {
    const t = setup();
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    const info = await t.manager.close();
    expect(info).toMatchObject({ state: 'closed', folder: null, name: null });
    expect(info.recent).toHaveLength(1);
    expect(t.server.access).toBeNull();
  });

  it('restarts the server and reopens the folder', async () => {
    const t = setup();
    const a = t.folder('a');
    t.choose(a);
    await t.manager.openFolder();
    expect(await t.manager.restart()).toMatchObject({ state: 'ready', folder: a });
    expect(t.server.starts).toHaveLength(2);
    expect(t.view.opens.at(-1)!.access.token).toBe('token-2');
  });

  it('closes without asking when the profile changes, and starts a new server for the next one', async () => {
    const t = setup();
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    t.view.keepEditing = true;
    await t.manager.profileChanged();
    expect(t.manager.info()).toMatchObject({ state: 'closed', folder: null });
    expect(t.view.closes.at(-1)).toEqual({ force: true });
    t.setProfile('0b5f8d2e-1111-4222-8333-944455556666');
    expect(t.manager.info().recent).toEqual([]);
    t.view.keepEditing = false;
    t.choose(t.folder('b'));
    await t.manager.openFolder();
    expect(t.view.opens.at(-1)!.profile).toBe('0b5f8d2e-1111-4222-8333-944455556666');
    expect(t.server.starts).toHaveLength(2);
  });

  it('reports a server that stopped on its own only while the editor is showing', async () => {
    const t = setup();
    t.manager.serverFailed('gone');
    expect(t.manager.info().state).toBe('closed');
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    t.manager.serverFailed('the editor server stopped unexpectedly');
    expect(t.manager.info()).toMatchObject({ state: 'failed', error: 'the editor server stopped unexpectedly' });
  });

  it('ignores a damaged state file', async () => {
    const t = setup();
    const file = path.join(workspaceDir(t.dataDir, 'default'), 'state.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":1,"port":80,"recent":[]}');
    expect(t.manager.info().recent).toEqual([]);
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    expect(t.server.starts[0]!.port).toBe(42000);
  });

  it('passes placement and engine changes through', () => {
    const t = setup();
    t.manager.place({ x: 1, y: 2, width: 3, height: 4 });
    t.manager.place(null);
    t.manager.engineChanged();
    expect(t.view.placements).toEqual([{ x: 1, y: 2, width: 3, height: 4 }, null]);
    expect(t.server.engineChanges).toBe(1);
  });
});

describe('WorkspaceManager: previews and servers', () => {
  async function opened() {
    const t = setup();
    t.choose(t.folder('a'));
    await t.manager.openFolder();
    return t;
  }

  it('opens local addresses only, in a tab that shows where the editor was', async () => {
    const t = await opened();
    t.manager.place({ x: 0, y: 40, width: 800, height: 600 });
    const info = t.manager.openPreview('5173');
    expect(info.active).toBe('p1');
    expect(info.previews.map((p) => p.url)).toEqual(['http://localhost:5173/']);
    expect(t.view.placements.at(-1)).toBeNull();
    expect(t.previews.shown.at(-1)).toEqual(['p1', { x: 0, y: 40, width: 800, height: 600 }]);
    for (const address of ['https://example.com', 'file:///etc/passwd', 'http://192.168.1.4:3000', 'javascript:alert(1)']) {
      expect(() => t.manager.openPreview(address), address).toThrow(expect.objectContaining({ code: 'not_local' }));
    }
    expect(() => t.manager.navigatePreview('p1', 'https://example.com')).toThrow(expect.objectContaining({ code: 'not_local' }));
    t.manager.navigatePreview('p1', 'localhost:5173/about');
    expect(t.previews.tabs[0]!.url).toBe('http://localhost:5173/about');
  });

  it('switches between the editor and previews, and falls back to the editor when the last closes', async () => {
    const t = await opened();
    t.manager.place({ x: 0, y: 0, width: 10, height: 10 });
    t.manager.openPreview('3000');
    t.manager.openPreview('8000');
    expect(() => t.manager.openPreview('9000')).toThrow(expect.objectContaining({ code: 'too_many' }));
    expect(t.manager.select('editor').active).toBe('editor');
    expect(t.view.placements.at(-1)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
    expect(t.previews.shown.at(-1)).toEqual([null, null]);
    t.manager.select('p1');
    expect(t.manager.closePreview('p1').active).toBe('p2');
    expect(t.manager.closePreview('p2').active).toBe('editor');
    expect(() => t.manager.select('p9')).toThrow(expect.objectContaining({ code: 'no_preview' }));
    expect(() => t.manager.previewAction('p9', 'reload')).toThrow(expect.objectContaining({ code: 'no_preview' }));
  });

  it('needs an open folder for previews, and closes them with the folder', async () => {
    const idle = setup();
    expect(() => idle.manager.openPreview('3000')).toThrow(expect.objectContaining({ code: 'not_open' }));
    const t = await opened();
    t.manager.openPreview('3000');
    await t.manager.close();
    expect(t.manager.info()).toMatchObject({ previews: [], active: 'editor' });
    t.choose(t.folder('b'));
    await t.manager.openFolder();
    t.manager.openPreview('3000');
    t.choose(t.folder('c'));
    await t.manager.openFolder();
    expect(t.manager.info().previews).toEqual([]);
    t.manager.openPreview('3000');
    await t.manager.profileChanged();
    expect(t.manager.info().previews).toEqual([]);
  });

  it('lists the ports of programs started in the terminals, and stops only those', async () => {
    const t = await opened();
    t.server.processesList = [{ terminalId: 1, pid: 100 }];
    t.probe.procs = [
      { pid: 1, ppid: 0, name: 'init' },
      { pid: 100, ppid: 1, name: 'bash' },
      { pid: 101, ppid: 100, name: 'npm' },
      { pid: 102, ppid: 101, name: 'node' },
      { pid: 200, ppid: 1, name: 'postgres' },
    ];
    t.probe.socks = [
      { pid: 102, port: 5173, address: '127.0.0.1' },
      { pid: 102, port: 5173, address: '::1' },
      { pid: 200, port: 5432, address: '127.0.0.1' },
      { pid: 102, port: 42000, address: '127.0.0.1' },
    ];
    expect(await t.manager.servers()).toEqual([{ port: 5173, pid: 102, name: 'node', terminalId: 1, url: 'http://localhost:5173/' }]);
    await expect(t.manager.stopServer(200)).rejects.toMatchObject({ code: 'not_a_server' });
    expect(await t.manager.stopServer(102)).toEqual([]);
    expect(t.killed).toEqual([102]);
  });

  it('shows the terminal a server runs in', async () => {
    const t = await opened();
    t.manager.openPreview('3000');
    expect(t.manager.showServerOutput(4).active).toBe('editor');
    expect(t.server.revealed).toEqual([4]);
  });

  it('lists nothing while no folder is open', async () => {
    expect(await setup().manager.servers()).toEqual([]);
  });
});

describe('toWindowBounds', () => {
  it('scales the page’s CSS pixels by its zoom', () => {
    expect(toWindowBounds({ x: 10, y: 20, width: 301, height: 400 }, 1.5)).toEqual({ x: 15, y: 30, width: 452, height: 600 });
    expect(toWindowBounds({ x: 10, y: 20, width: 30, height: 40 }, Number.NaN)).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    expect(toWindowBounds(null, 2)).toBeNull();
  });
});
