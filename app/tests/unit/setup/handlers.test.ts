// The setup IPC handlers: errors become coded results, and Apply and Reset need a click.
import { describe, expect, it, vi } from 'vitest';
import { EngineRequestError } from '../../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../../src/main/presence';
import { setupHandlers, setupResult } from '../../../src/main/setup/handlers';
import { SetupError, type SetupManager } from '../../../src/main/setup/manager';
import { readLog, tempLog } from './helpers';

const sender: SenderLike = { id: 7, send: () => undefined, isDestroyed: () => false, once: () => undefined };
const context: InvokeContext = { sender };
const click = { type: 'mouseUp', button: 'left' } as const;

function rig() {
  let now = 1_000;
  const presence = new PresenceGate({ now: () => now });
  const log = tempLog();
  const view = { status: 'ready' };
  const manager = {
    view: vi.fn(async () => view),
    applyPolicy: vi.fn(async (_grant: PresenceGrant) => undefined),
    modelsDir: vi.fn(() => '/data/models'),
    setModelsDir: vi.fn((dir: string) => dir),
    skip: vi.fn(),
    install: vi.fn(async () => {
      throw new SetupError('busy', 'Setup is already running.');
    }),
  };
  const reset = vi.fn(async () => ({ removed: ['/data/bin'], kept: [] }));
  const chooseFolder = vi.fn(async (): Promise<string | null> => '/elsewhere/models');
  const handlers = setupHandlers({ manager: manager as unknown as SetupManager, presence, log, chooseFolder, reset });
  return { handlers, manager, presence, log, reset, chooseFolder, view, later: (ms: number) => (now += ms) };
}

describe('setupResult', () => {
  it('turns setup, engine and file errors into coded results, and rethrows the rest', async () => {
    expect(await setupResult(() => 3)).toEqual({ ok: true, value: 3 });
    expect(await setupResult(() => Promise.reject(new SetupError('disk_full', 'full')))).toEqual({ ok: false, error: { code: 'disk_full', message: 'full' } });
    expect(await setupResult(() => Promise.reject(new EngineRequestError('unauthorized', 'no', 401)))).toEqual({ ok: false, error: { code: 'unauthorized', message: 'no' } });
    const enoent = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    expect(await setupResult(() => Promise.reject(enoent))).toEqual({ ok: false, error: { code: 'file_error', message: 'EACCES: permission denied' } });
    await expect(setupResult(() => Promise.reject(new TypeError('a bug')))).rejects.toThrow('a bug');
  });
});

describe('setupHandlers', () => {
  it('applies the model settings only right after a click in the app', async () => {
    const r = rig();
    expect(await r.handlers.setupApplyPolicy(context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(r.manager.applyPolicy).not.toHaveBeenCalled();
    expect(readLog(r.log)).toContain('refused to change the policy');

    r.presence.noteInput(sender.id, click);
    r.later(2_000); // too long ago
    expect(await r.handlers.setupApplyPolicy(context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });

    r.presence.noteInput(sender.id, click);
    expect(await r.handlers.setupApplyPolicy(context)).toEqual({ ok: true, value: r.view });
    expect(r.manager.applyPolicy).toHaveBeenCalledTimes(1);
    expect(r.manager.applyPolicy.mock.calls[0]![0]).toBeInstanceOf(PresenceGrant);
    // A click is used once.
    expect(await r.handlers.setupApplyPolicy(context)).toMatchObject({ ok: false });
  });

  it('resets only right after a click in the app', async () => {
    const r = rig();
    expect(await r.handlers.setupReset(context)).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(r.reset).not.toHaveBeenCalled();
    expect(readLog(r.log)).toContain('refused to reset AEL');
    r.presence.noteInput(sender.id, { type: 'rawKeyDown', key: 'Enter' });
    expect(await r.handlers.setupReset(context)).toEqual({ ok: true, value: { removed: ['/data/bin'], kept: [] } });
    expect(readLog(r.log)).toContain('reset requested in the app');
  });

  it('chooses the models folder through the dialog, and reports setup errors with their code', async () => {
    const r = rig();
    expect(await r.handlers.setupChooseModelsDir(context)).toEqual({ ok: true, value: '/elsewhere/models' });
    expect(r.chooseFolder).toHaveBeenCalledWith(sender, '/data/models');
    r.chooseFolder.mockResolvedValueOnce(null);
    expect(await r.handlers.setupChooseModelsDir(context)).toEqual({ ok: true, value: null });
    expect(r.manager.setModelsDir).toHaveBeenCalledTimes(1);
    expect(await r.handlers.setupInstall(context, { choice: 'minimal', ollama: 'managed' })).toEqual({ ok: false, error: { code: 'busy', message: 'Setup is already running.' } });
    expect(await r.handlers.setupSkip()).toEqual({ ok: true, value: r.view });
    expect(r.manager.skip).toHaveBeenCalled();
  });
});
