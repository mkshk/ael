// The IPC handlers of the Workspace screen. Each answers an IpcResult, so the renderer gets a
// stable code ("not_a_folder", "not_recent", ...) with the message.
import type { IpcResult } from '../../shared/ipc';
import type { Placement, PreviewAction, RuntimeId, WorkspaceTab } from '../../shared/workspace';
import { EngineRequestError } from '../engine/client';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import { AgentError, type AgentManager } from './agent';
import { WorkspaceError, type WorkspaceManager } from './manager';
import { RuntimeError, type RuntimeManager } from './runtimes';

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof RuntimeError || error instanceof AgentError || error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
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

/** The coding agent's handlers. The two that change the policy need a click just before (presence). */
export function agentHandlers(agent: AgentManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  const clicked = (sender: InvokeContext['sender'], what: string) => {
    const grant = presence.consume(sender.id);
    if (!grant) {
      log.warn('agent', `refused to ${what}: no click or key press in the app just before`);
      throw new EngineRequestError('presence_required', 'Allow it with a click or a key press on the button.');
    }
    return grant;
  };
  return {
    workspaceAgent: () => guard(() => agent.info()),
    workspaceAgentSend: (_: InvokeContext, request: string) => guard(() => agent.send(request)),
    workspaceAgentStop: (_: InvokeContext, turnId: string) => guard(() => agent.stop(turnId)),
    workspaceAgentClear: () => guard(() => agent.clear()),
    workspaceAgentAllowFolder: ({ sender }: InvokeContext) =>
      guard(() => agent.allowFolder(clicked(sender, 'let the agent work in a folder'))),
    workspaceAgentAllowCommand: ({ sender }: InvokeContext, command: string) =>
      guard(() => agent.allowCommand(command, clicked(sender, 'always allow a command'))),
  };
}
