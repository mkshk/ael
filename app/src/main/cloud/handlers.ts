// The IPC handlers of Settings → Models → "Cloud providers". Switching a role needs a click or a
// key press on the button just before (the presence token), like every policy change the app makes.
import type { CloudKey, CloudProvider, CloudUse } from '../../shared/cloud';
import type { IpcResult } from '../../shared/ipc';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import { CloudError, type CloudManager } from './cloud';

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof CloudError || error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

export function cloudHandlers(cloud: CloudManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  return {
    cloudInfo: () => guard(() => cloud.info()),
    cloudSetKey: (_: InvokeContext, request: CloudKey) => guard(() => cloud.setKey(request.provider, request.key)),
    cloudRemoveKey: (_: InvokeContext, provider: CloudProvider) => guard(() => cloud.removeKey(provider)),
    cloudUseRole: ({ sender }: InvokeContext, request: CloudUse) =>
      guard(() => {
        const grant = presence.consume(sender.id);
        if (!grant) {
          log.warn('cloud', `refused to switch role ${request.role}: no click or key press in the app just before`);
          throw new EngineRequestError('presence_required', 'Switch it with a click or a key press on the button.');
        }
        return cloud.useRole(request, grant);
      }),
  };
}
