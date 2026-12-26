// Settings → Backups in the main process (src/main/data/backups.ts): the engine's `ael profile` commands
// with the store on stdin, the daily schedule, pruning, and a restore that needs a click and can be undone.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { BackupManager, backupsHandlers, parseBackupName, type BackupsDeps } from '../../src/main/data/backups';
import { PresenceGate } from '../../src/main/presence';
import type { BackupRef } from '../../src/shared/backups';

const PROFILE = '3f1c2b9e-8d4a-4b6e-9f0a-1c2d3e4f5a6b';
const STORE = 'postgresql://ael_p:s3cr3t-pass@127.0.0.1:5433/ael_p';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Call {
  args: string[];
  stdin: string;
}

/** A fake engine: `ael profile backup` writes a file into the backups folder; restore and inspect answer JSON. */
function rig(options: { ready?: boolean; failRestore?: boolean; now?: () => Date } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-backups-'));
  dirs.push(dataDir);
  const backups = path.join(dataDir, 'profiles', PROFILE, 'backups');
  const calls: Call[] = [];
  const events: string[] = [];
  const secrets: string[] = [];
  let clock = Date.parse('2026-12-26T07:30:00Z');
  const now = options.now ?? (() => new Date(clock));
  const spawn: BackupsDeps['spawn'] = (_command, args) => {
    const child = new EventEmitter() as EventEmitter & { stdin: unknown; stdout: PassThrough; stderr: PassThrough };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let input = '';
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = {
      write: (data: string) => (input += data),
      on: () => undefined,
      end: () =>
        setImmediate(() => {
          const call = { args: args.slice(2), stdin: input };
          calls.push(call);
          const [, action] = call.args;
          let code = 0;
          if (action === 'backup') {
            const out = call.args.includes('--out') ? call.args[call.args.indexOf('--out') + 1]! : null;
            const kind = call.args[call.args.indexOf('--kind') + 1]!;
            const stamp = new Date(clock).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
            const name = `AEL-${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}-${stamp.slice(9, 15)}-${kind}.aelbackup`;
            const file = out ?? path.join(backups, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, 'archive');
            clock += 1000;
            events.push(`backup:${kind}`);
            stdout.write(`${JSON.stringify({ file })}\n`);
          } else if (action === 'inspect') {
            stdout.write(
              `${JSON.stringify({ created: '2026-12-25T07:30:00+00:00', ael_version: '0.7.0', store: 'postgres', profile: PROFILE, size: 7, skipped: ['x (a symlink)'], counts: { runs: { runs: 12 }, memory: { items: 3 } } })}\n`,
            );
          } else if (action === 'restore') {
            events.push('restore');
            stderr.write('ael: restore: unpacking\nael: restore: swapping the profile folders\n');
            if (options.failRestore) {
              stderr.write('ael: the backup needs 900 MB and the disk has 10 MB free\n');
              code = 1;
            } else stdout.write('{"restored": {}}\n');
          }
          stdout.end();
          stderr.end();
          setImmediate(() => child.emit('exit', code));
        }),
    };
    return child as never;
  };
  const deps: BackupsDeps = {
    dataDir,
    profile: () => PROFILE,
    engineCommand: () => ({ command: 'python', args: ['-m', 'ael'], source: 'dev-venv' }),
    spawn,
    env: () => ({}),
    store: () => ({ store: STORE }),
    engineReady: () => options.ready ?? true,
    stopEngine: async () => void events.push('engine:stop'),
    startEngine: () => void events.push('engine:start'),
    beforeRestore: async () => void events.push('workspace:close'),
    afterRestore: (profile) => void events.push(`after:${profile}`),
    log: { info: () => undefined, warn: () => undefined, addSecret: (s) => void secrets.push(s) },
    emit: () => undefined,
    now,
  };
  return { manager: new BackupManager(deps), calls, events, secrets, backups, tick: (ms: number) => (clock += ms) };
}

describe('BackupManager', () => {
  it('names backups by time and kind', () => {
    expect(parseBackupName('AEL-2026-12-26-073000-daily.aelbackup')).toEqual({ createdAt: '2026-12-26T07:30:00Z', kind: 'daily' });
    expect(parseBackupName('../AEL-2026-12-26-073000-daily.aelbackup')).toBeNull();
    expect(parseBackupName('notes.txt')).toBeNull();
  });

  it('backs up through the engine, with the store on stdin and never in the arguments', async () => {
    const r = rig();
    const entry = await r.manager.backupNow('manual');
    expect(entry.kind).toBe('manual');
    const call = r.calls[0]!;
    expect(call.args.slice(0, 2)).toEqual(['profile', 'backup']);
    expect(call.args).toEqual(expect.arrayContaining(['--profile', PROFILE, '--store-stdin', '--kind', 'manual']));
    expect(call.args.join(' ')).not.toContain('s3cr3t');
    expect(JSON.parse(call.stdin)).toEqual({ store: STORE });
    expect(r.secrets).toEqual(expect.arrayContaining([STORE, 's3cr3t-pass']));
    expect(r.manager.info().backups.map((b) => b.name)).toEqual([entry.name]);
  });

  it('keeps the newest seven', async () => {
    const r = rig();
    for (let i = 0; i < 9; i++) await r.manager.backupNow('manual');
    const names = r.manager.info().backups.map((b) => b.name);
    expect(names).toHaveLength(7);
    expect(names[0]! > names[6]!).toBe(true);
  });

  it('makes the daily backup once a day, and only while the engine runs', async () => {
    const stopped = rig({ ready: false });
    expect(await stopped.manager.backupIfDue()).toBeNull();
    const r = rig();
    expect((await r.manager.backupIfDue())?.kind).toBe('daily');
    expect(await r.manager.backupIfDue()).toBeNull();
    r.tick(23 * 3600_000);
    expect(await r.manager.backupIfDue()).toBeNull();
    r.tick(2 * 3600_000);
    expect((await r.manager.backupIfDue())?.kind).toBe('daily');
    expect(r.manager.info().lastAutomatic).not.toBeNull();
  });

  it('restores: the current state first, then the engine stops, the profile is swapped and everything starts again', async () => {
    const r = rig();
    const made = await r.manager.backupNow('manual');
    // seven older backups: the one being restored is the oldest, and must not be pruned before it is read
    for (let i = 0; i < 6; i++) await r.manager.backupNow('daily');
    const oldest = r.manager.info().backups.at(-1)!;
    expect(oldest.name).toBe(made.name);
    r.events.length = 0;
    const info = await r.manager.restore(`list:${made.name}` as BackupRef);
    expect(r.events).toEqual(['backup:before-restore', 'workspace:close', 'engine:stop', 'restore', 'engine:start', `after:${PROFILE}`]);
    const restore = r.calls.find((c) => c.args[1] === 'restore')!;
    expect(restore.args.at(-1)).toBe(path.join(r.backups, made.name));
    expect(JSON.parse(restore.stdin)).toEqual({ store: STORE });
    expect(info.restored?.from).toBe(made.name);
    expect(info.backups).toHaveLength(7);
    expect(info.backups[0]!.kind).toBe('before-restore');
  });

  it('starts the engine again when a restore fails, and says why', async () => {
    const r = rig({ failRestore: true });
    const made = await r.manager.backupNow('manual');
    await expect(r.manager.restore(`list:${made.name}` as BackupRef)).rejects.toThrow('the restore failed: the backup needs 900 MB and the disk has 10 MB free');
    expect(r.events.slice(-2)).toEqual(['restore', 'engine:start']);
    expect(r.manager.info().error).toContain('900 MB');
    expect(r.manager.info().busy).toBeNull();
  });

  it('restores only backups in the list, or files chosen in the dialog', async () => {
    const r = rig();
    await expect(r.manager.restore('list:AEL-2026-01-01-000000-daily.aelbackup' as BackupRef)).rejects.toThrow('no longer in the list');
    await expect(r.manager.inspect('file:0123456789abcdef' as BackupRef)).rejects.toThrow('Choose the backup file again');
    const summary = await r.manager.choose('/somewhere/AEL backup.aelbackup');
    expect(summary).toMatchObject({ runs: 12, memoryItems: 3, store: 'postgres', skipped: 1, sameProfile: true, label: 'AEL backup.aelbackup' });
    expect(summary.ref).toMatch(/^file:[a-f0-9]{16}$/);
    // inspecting needs no store
    expect(JSON.parse(r.calls.at(-1)!.stdin)).toEqual({});
  });
});

describe('backupsHandlers', () => {
  it('needs a click to restore; backing up and exporting need only the dialog', async () => {
    const r = rig();
    const gate = new PresenceGate();
    const saved: string[] = [];
    const ipc = backupsHandlers(
      r.manager,
      gate,
      { saveAs: async (suggested) => (saved.push(suggested), path.join(r.backups, '..', 'mine')), open: async () => null, showFolder: async () => undefined },
      { warn: () => undefined },
    );
    const sender = { id: 1, send: () => undefined, isDestroyed: () => false, once: () => undefined };
    const now = await ipc.backupsNow({ sender });
    expect(now.ok && now.value.backups).toHaveLength(1);
    const exported = await ipc.backupsExport({ sender });
    expect(exported).toMatchObject({ ok: true, value: { file: path.join(r.backups, '..', 'mine.aelbackup') } });
    expect(saved[0]).toMatch(/^AEL backup \d{4}-\d{2}-\d{2}\.aelbackup$/);
    expect(await ipc.backupsChoose({ sender })).toEqual({ ok: true, value: null });
    const name = r.manager.info().backups[0]!.name;
    const refused = await ipc.backupsRestore({ sender }, `list:${name}` as BackupRef);
    expect(refused).toEqual({ ok: false, error: { code: 'presence_required', message: 'Restore with a click or a key press on the button.' } });
    expect(r.events).not.toContain('restore');
    gate.noteInput(1, { type: 'mouseUp', button: 'left' });
    expect(await ipc.backupsRestore({ sender }, `list:${name}` as BackupRef)).toMatchObject({ ok: true });
    expect(r.events).toContain('restore');
  });
});
