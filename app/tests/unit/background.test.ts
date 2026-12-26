// AEL in the background while automations are on (main/background.ts): the tray icon and its menu,
// closing the window hides it only while an automation is on, notifications for runs that wait or fail,
// and starting at login (login items on macOS and Windows, an XDG autostart entry on Linux).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { autostartEntry, Background, BACKGROUND_ARG, findOnPath, loginItem, type MenuItemSpec } from '../../src/main/background';
import { NATIVE_MENU, PresenceGate } from '../../src/main/presence';
import type { AutomationsInfo, TriggerSummary } from '../../src/shared/automations';
import { tempDir } from './setup/helpers';

function trigger(name: string, over: Partial<TriggerSummary> = {}): TriggerSummary {
  return {
    name,
    kind: 'schedule',
    on: true,
    workflow: '/w/a.ael',
    entry: null,
    inputs: {},
    input: null,
    schedule: '0 8 * * *',
    folder: null,
    pattern: null,
    recursive: false,
    mail: null,
    url: null,
    fired: 0,
    lastFired: null,
    lastRun: null,
    skipped: [],
    missed: [],
    problem: null,
    changed: false,
    next: null,
    ...over,
  };
}

const info = (triggers: TriggerSummary[], over: Partial<AutomationsInfo> = {}): AutomationsInfo => ({ paused: false, webhookPort: 47100, webhooksListening: false, triggers, mailAccounts: [], openAtLogin: false, ...over });

function rig(platform: NodeJS.Platform = 'linux') {
  const events: string[] = [];
  const notes: { title: string; body: string; click?: () => void }[] = [];
  const trays: { tip: string; menu: MenuItemSpec[]; destroyed: boolean; onClick: () => void }[] = [];
  let told = false;
  let current = info([]);
  const pauses: boolean[] = [];
  const background = new Background({
    createTray: (onClick) => {
      const tray = { tip: '', menu: [] as MenuItemSpec[], destroyed: false, onClick };
      trays.push(tray);
      return { setToolTip: (t) => (tray.tip = t), setMenu: (m) => (tray.menu = m), destroy: () => (tray.destroyed = true) };
    },
    showWindow: () => events.push('show'),
    notify: (title, body, click) => notes.push({ title, body, ...(click ? { click } : {}) }),
    info: async () => current,
    pause: async (paused) => {
      pauses.push(paused);
      current = { ...current, paused };
    },
    quit: () => events.push('quit'),
    openRun: (id) => events.push(`run ${id}`),
    told: { get: () => told, set: () => (told = true) },
    log: { info: () => {}, warn: (_, m) => events.push(`warn ${m}`) },
    platform,
  });
  return { background, events, notes, trays, pauses, setInfo: (i: AutomationsInfo) => (current = i) };
}

const item = (menu: MenuItemSpec[], label: string): MenuItemSpec => menu.find((m) => m.label === label)!;

describe('the tray', () => {
  it('shows while an automation is on, and goes when none is', () => {
    const r = rig();
    r.background.update(info([trigger('a', { on: false })]));
    expect(r.trays).toHaveLength(0);
    expect(r.background.active).toBe(false);
    r.background.update(info([trigger('a'), trigger('b')]));
    expect(r.trays).toHaveLength(1);
    expect(r.trays[0]?.tip).toBe('AEL: 2 automations on');
    expect(r.trays[0]?.menu.map((m) => m.label ?? m.type)).toEqual(['Open AEL', 'separator', 'Pause automations', 'separator', 'Quit AEL']);
    r.background.update(info([trigger('a')], { paused: true }));
    expect(r.trays).toHaveLength(1);
    expect(r.trays[0]?.tip).toBe('AEL: automations paused');
    expect(item(r.trays[0]!.menu, 'Pause automations').checked).toBe(true);
    r.background.update(info([trigger('a', { on: false })]));
    expect(r.trays[0]?.destroyed).toBe(true);
    expect(r.background.active).toBe(false);
  });

  it('keeps the tray as it is when the engine cannot answer', () => {
    const r = rig();
    r.background.update(info([trigger('a')]));
    r.background.update(info([], { problem: 'the engine is not running' }));
    expect(r.trays[0]?.destroyed).toBe(false);
  });

  it('opens the window, pauses and resumes, and quits from its menu', async () => {
    const r = rig();
    r.setInfo(info([trigger('a')]));
    r.background.update(info([trigger('a')]));
    r.trays[0]!.onClick();
    item(r.trays[0]!.menu, 'Open AEL').click!();
    item(r.trays[0]!.menu, 'Pause automations').click!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.pauses).toEqual([true]);
    expect(item(r.trays[0]!.menu, 'Pause automations').checked).toBe(true);
    item(r.trays[0]!.menu, 'Pause automations').click!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.pauses).toEqual([true, false]);
    item(r.trays[0]!.menu, 'Quit AEL').click!();
    expect(r.background.quitting).toBe(true);
    expect(r.events).toEqual(['show', 'show', 'quit']);
  });
});

describe('closing the window', () => {
  it('hides it while an automation is on, and says so once', () => {
    const r = rig('darwin');
    expect(r.background.hideOnClose()).toBe(false);
    r.background.update(info([trigger('a')]));
    expect(r.background.hideOnClose()).toBe(true);
    expect(r.background.hideOnClose()).toBe(true);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]?.body).toContain('the menu bar');
    r.background.quit();
    expect(r.background.hideOnClose()).toBe(false);
  });
});

describe('notifications for runs', () => {
  it('tell about a run that waits or fails, once, and open it on a click', () => {
    const r = rig();
    r.background.update(info([trigger('a', { lastRun: { id: 'r0', status: 'failed' } })]));
    expect(r.notes).toHaveLength(0);
    r.background.update(info([trigger('a', { lastRun: { id: 'r1', status: 'running' } }), trigger('b', { lastRun: { id: 'r2', status: 'waiting' } })]));
    expect(r.notes.map((n) => n.title)).toEqual(['Automation b waits for your approval']);
    r.background.update(info([trigger('a', { lastRun: { id: 'r1', status: 'failed' } }), trigger('b', { lastRun: { id: 'r2', status: 'waiting' } })]));
    expect(r.notes.map((n) => n.title)).toEqual(['Automation b waits for your approval', 'Automation a failed']);
    r.background.update(info([trigger('a', { lastRun: { id: 'r1', status: 'failed' } }), trigger('b', { lastRun: { id: 'r3', status: 'completed' } })]));
    expect(r.notes).toHaveLength(2);
    r.notes[1]!.click!();
    expect(r.events).toEqual(['show', 'run r1']);
  });
});

describe('starting at login', () => {
  it('uses the login items on macOS and Windows, with the background argument on Windows', () => {
    const calls: unknown[] = [];
    const app = { getLoginItemSettings: () => ({ openAtLogin: true }), setLoginItemSettings: (s: unknown) => calls.push(s) };
    const mac = loginItem({ platform: 'darwin', app, env: {}, home: '/h', execPath: '/x' });
    expect(mac.get()).toBe(true);
    mac.set(true);
    loginItem({ platform: 'win32', app, env: {}, home: 'C:\\h', execPath: 'C:\\x.exe' }).set(false);
    expect(calls).toEqual([{ openAtLogin: true }, { openAtLogin: false, args: [BACKGROUND_ARG] }]);
  });

  it('writes an XDG autostart entry on Linux that starts the AppImage itself', () => {
    const home = tempDir('ael-autostart-');
    const app = { getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: () => {} };
    const item = loginItem({ platform: 'linux', app, env: { APPIMAGE: '/apps/AEL 1.AppImage' }, home, execPath: '/tmp/.mount_x/ael' });
    const file = path.join(home, '.config', 'autostart', 'ael.desktop');
    expect(item.get()).toBe(false);
    item.set(true);
    expect(item.get()).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain('Exec="/apps/AEL 1.AppImage" --background\n');
    item.set(false);
    expect(fs.existsSync(file)).toBe(false);
    const xdg = path.join(home, 'xdg');
    loginItem({ platform: 'linux', app, env: { XDG_CONFIG_HOME: xdg }, home, execPath: '/opt/AEL/ael' }).set(true);
    expect(fs.readFileSync(path.join(xdg, 'autostart', 'ael.desktop'), 'utf8')).toContain('Exec=/opt/AEL/ael --background\n');
  });

  it('quotes what the desktop entry format needs quoted', () => {
    expect(autostartEntry('/a/b')).toContain('Exec=/a/b --background');
    expect(autostartEntry('/a b/$x"y')).toContain('Exec="/a b/\\$x\\"y" --background');
  });

  it('names the program in TryExec, so the entry is skipped once AEL is gone', () => {
    expect(autostartEntry('/home/me/Apps/AEL.AppImage')).toContain('\nTryExec=/home/me/Apps/AEL.AppImage\n');
    expect(autostartEntry('/a b/c\\d')).toContain('\nTryExec=/a b/c\\\\d\n');
  });
});

describe('finding a program on PATH', () => {
  it('finds a file in an absolute folder, with .exe on Windows', () => {
    const dir = tempDir('ael-path-');
    fs.writeFileSync(path.join(dir, 'node'), '');
    fs.mkdirSync(path.join(dir, 'sub', 'node'), { recursive: true });
    // This computer's own PATH rules: Windows paths have a colon, so its list uses ';'.
    const platform = process.platform === 'win32' ? 'win32' : 'linux';
    const pathVar = ['relative', path.join(dir, 'sub'), dir].join(platform === 'win32' ? ';' : ':');
    expect(findOnPath('node', pathVar, platform)).toBe(path.join(dir, 'node'));
    expect(findOnPath('nope', dir, platform)).toBeNull();
    fs.writeFileSync(path.join(dir, 'tool.exe'), '');
    expect(findOnPath('tool', dir, 'win32')).toBe(path.join(dir, 'tool.exe'));
  });
});

describe('the native menu’s presence grant', () => {
  it('is given for a click on the app’s own menu, never while computer use acts', () => {
    let now = 1_000;
    const gate = new PresenceGate({ now: () => now, windowMs: 1_500 });
    expect(gate.nativeMenuClick()?.senderId).toBe(NATIVE_MENU);
    const release = gate.hold();
    expect(gate.nativeMenuClick()).toBeNull();
    release();
    expect(gate.nativeMenuClick()).toBeNull();
    now += 1_501;
    expect(gate.nativeMenuClick()).not.toBeNull();
  });
});
