// The IPC handlers of the Workspace screen. Each answers an IpcResult, so the renderer gets a
// stable code ("not_a_folder", "not_recent", ...) with the message.
import type { IpcResult } from '../../shared/ipc';
import type { Placement, PreviewAction, RuntimeId, WorkspaceTab } from '../../shared/workspace';
import type { InvokeContext } from '../ipc';
import { WorkspaceError, type WorkspaceManager } from './manager';
import { RuntimeError, type RuntimeManager } from './runtimes';

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof RuntimeError) return { ok: false, error: { code: error.code, message: error.message } };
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

/** Git for Windows' own download page (the Workspace links to it; AEL installs no git). */
export const GIT_FOR_WINDOWS = 'https://git-scm.com/downloads/win';

export function workspaceHandlers(
  manager: WorkspaceManager,
  runtimes: RuntimeManager,
  zoomOf: (context: InvokeContext) => number,
  openExternal: (url: string) => void,
) {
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
    workspaceSelect: (_: InvokeContext, tab: WorkspaceTab) => guard(() => manager.select(tab)),
    workspacePreviewOpen: (_: InvokeContext, address: string) => guard(() => manager.openPreview(address)),
    workspacePreviewNavigate: (_: InvokeContext, id: string, address: string) => guard(() => manager.navigatePreview(id, address)),
    workspacePreviewAction: (_: InvokeContext, id: string, action: PreviewAction) => guard(() => manager.previewAction(id, action)),
    workspacePreviewClose: (_: InvokeContext, id: string) => guard(() => manager.closePreview(id)),
    workspaceServers: () => guard(() => manager.servers()),
    workspaceStopServer: (_: InvokeContext, pid: number) => guard(() => manager.stopServer(pid)),
    workspaceShowServerOutput: (_: InvokeContext, terminalId: number) => guard(() => manager.showServerOutput(terminalId)),
    workspaceRuntimes: (_: InvokeContext, refreshGit: boolean) => guard(() => runtimes.view(refreshGit)),
    workspaceInstallRuntime: (_: InvokeContext, id: RuntimeId) => guard(() => runtimes.install(id)),
    workspaceCancelRuntime: (_: InvokeContext, id: RuntimeId) => guard(() => runtimes.cancel(id)),
    workspaceRemoveRuntime: (_: InvokeContext, id: RuntimeId) => guard(() => runtimes.remove(id)),
    workspaceGetGit: () => {
      openExternal(GIT_FOR_WINDOWS);
    },
  };
}
