// The IPC handlers of AEL's browser (./manager.ts): Settings → Browser, and the bar of a task's window.
import type { InvokeContext } from '../ipc';
import type { IpcResult } from '../../shared/ipc';
import type { BarAction, BrowserChoice } from '../../shared/browsing';
import type { PresenceGate } from '../presence';
import type { BrowsingManager } from './manager';

export function browsingHandlers(manager: BrowsingManager, presence: Pick<PresenceGate, 'consume'>) {
  const guard = async <T>(work: () => T | Promise<T>): Promise<IpcResult<T>> => {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      const code: unknown = error instanceof Error ? (error as unknown as { code?: unknown }).code : undefined;
      if (error instanceof Error && typeof code === 'string') return { ok: false, error: { code, message: error.message } };
      throw error;
    }
  };
  const done = (work: () => Promise<void>) => guard(async () => {
    await work();
    return null;
  });
  return {
    browsingInfo: () => guard(() => manager.info()),
    browsingSetChoice: (_: InvokeContext, choice: BrowserChoice) => guard(() => manager.setChoice(choice)),
    browsingClearSite: (_: InvokeContext, host: string) => guard(() => manager.clearSite(host)),
    browsingClearAll: () => guard(() => manager.clearAll()),
    browsingClearProfile: (_: InvokeContext, id: 'chrome' | 'edge') => guard(() => manager.clearProfile(id)),
    browsingShow: (_: InvokeContext, runId: string) => done(() => manager.show(runId)),
    // the bar: each call names no window; the sender is the bar of the window it acts on
    barState: ({ sender }: InvokeContext) => guard(() => manager.barState(sender.id)),
    barTakeOver: ({ sender }: InvokeContext) => done(() => manager.takeOver(sender.id)),
    barHandBack: ({ sender }: InvokeContext, request: { note: string | null }) =>
      done(() => manager.handBack(sender.id, request.note?.trim() || null, presence.consume(sender.id))),
    barStop: ({ sender }: InvokeContext) => done(() => manager.stopTask(sender.id)),
    barAction: ({ sender }: InvokeContext, action: BarAction) => done(() => manager.personGo(sender.id, action)),
  };
}
