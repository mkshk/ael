// The IPC handlers of the Workspace screen. Each answers an IpcResult, so the renderer gets a
// stable code ("not_a_folder", "not_recent", ...) with the message.
import type { IpcResult } from '../../shared/ipc';
import type { Placement } from '../../shared/workspace';
import type { InvokeContext } from '../ipc';
import { WorkspaceError, type WorkspaceManager } from './manager';

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof WorkspaceError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/** CSS pixels of a page at `zoom` to the window's device-independent pixels. */
export function toWindowBounds(placement: Placement, zoom: number): Placement {
  if (!placement) return null;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return {
    x: Math.round(placement.x * z),
    y: Math.round(placement.y * z),
    width: Math.round(placement.width * z),
    height: Math.round(placement.height * z),
  };
}

export function workspaceHandlers(manager: WorkspaceManager, zoomOf: (context: InvokeContext) => number) {
  return {
    workspaceInfo: () => guard(() => manager.info()),
    workspaceOpenFolder: () => guard(() => manager.openFolder()),
    workspaceOpenRecent: (_: InvokeContext, folder: string) => guard(() => manager.openRecent(folder)),
    workspaceForgetRecent: (_: InvokeContext, folder: string) => guard(() => manager.forgetRecent(folder)),
    workspaceClose: () => guard(() => manager.close()),
    workspaceRestart: () => guard(() => manager.restart()),
    workspacePlace: (context: InvokeContext, placement: Placement) => {
      manager.place(toWindowBounds(placement, zoomOf(context)));
    },
  };
}
