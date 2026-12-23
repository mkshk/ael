// The setup wizard's IPC handlers. Every one answers an IpcResult; Apply and Reset need a
// presence grant (a click or key press in the app just before, docs/decisions/0004), since one
// changes the policy and the other deletes the person's data.
import type { IpcResult } from '../../shared/ipc';
import type { InstallRequest, ResetResult } from '../../shared/setup';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext, SenderLike } from '../ipc';
import type { RotatingLog } from '../log';
import type { PresenceGate } from '../presence';
import { SetupError, type SetupManager } from './manager';

/** Runs `work`; setup, engine and file errors become a failed result with a code. */
export async function setupResult<T>(work: () => Promise<T> | T): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof SetupError || error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
      return { ok: false, error: { code: 'file_error', message: error instanceof Error ? error.message : String(error) } };
    }
    throw error;
  }
}

export interface SetupHandlerDeps {
  manager: SetupManager;
  presence: PresenceGate;
  log: RotatingLog;
  /** The native folder dialog over the sender's window; null if cancelled. */
  chooseFolder: (sender: SenderLike, start: string) => Promise<string | null>;
  /** Stops the engine and the services, deletes AEL's files, and arranges for AEL to close. */
  reset: () => Promise<ResetResult>;
}

export function setupHandlers({ manager, presence, log, chooseFolder, reset }: SetupHandlerDeps) {
  const needPresence = (sender: SenderLike, what: string): void => {
    if (presence.consume(sender.id)) return;
    log.warn('setup', `refused to ${what}: no click or key press in the app just before`);
    throw new SetupError('presence_required', 'Use a click or a key press on the button.');
  };
  return {
    setupView: () => setupResult(() => manager.view()),
    setupProposal: () => setupResult(() => manager.proposal()),
    setupPlan: (_: InvokeContext, request: InstallRequest) => setupResult(() => manager.plan(request)),
    setupChooseModelsDir: ({ sender }: InvokeContext) =>
      setupResult(async () => {
        const dir = await chooseFolder(sender, manager.modelsDir());
        return dir === null ? null : manager.setModelsDir(dir);
      }),
    setupInstall: (_: InvokeContext, request: InstallRequest) => setupResult(() => manager.install(request)),
    setupPause: () => setupResult(() => manager.pause()),
    setupResume: () => setupResult(() => manager.resume()),
    setupCancel: () => setupResult(() => manager.cancel()),
    setupSkip: () =>
      setupResult(async () => {
        manager.skip();
        return manager.view();
      }),
    setupApplyPolicy: ({ sender }: InvokeContext) =>
      setupResult(async () => {
        const grant = presence.consume(sender.id);
        if (!grant) {
          log.warn('setup', 'refused to change the policy: no click or key press in the app just before');
          throw new SetupError('presence_required', 'Apply with a click or a key press on Apply.');
        }
        await manager.applyPolicy(grant);
        return manager.view();
      }),
    setupReset: ({ sender }: InvokeContext) =>
      setupResult(async () => {
        needPresence(sender, 'reset AEL');
        log.info('setup', 'reset requested in the app');
        return reset();
      }),
  };
}
