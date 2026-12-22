// The preload script: runs sandboxed, with context isolation, before the renderer's code.
// It exposes `window.ael` (see ../shared/api.ts) and nothing else: no ipcRenderer, no
// Node.js. The main process validates every call (sender and arguments).
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AelApi } from '../shared/api';
import { Events, Invoke } from '../shared/channels';
import type { EngineStatus } from '../shared/ipc';
import type { RunStreamMessage } from '../shared/views';

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T): void => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: AelApi = {
  app: {
    info: () => ipcRenderer.invoke(Invoke.appInfo),
    openLogs: () => ipcRenderer.invoke(Invoke.openLogs),
    openDataFolder: () => ipcRenderer.invoke(Invoke.openDataFolder),
  },
  engine: {
    status: () => ipcRenderer.invoke(Invoke.engineStatus),
    restart: () => ipcRenderer.invoke(Invoke.engineRestart),
    onStatus: (listener) => subscribe<EngineStatus>(Events.engineStatus, listener),
  },
  runs: {
    list: () => ipcRenderer.invoke(Invoke.runsList),
    get: (runId) => ipcRenderer.invoke(Invoke.runsGet, runId),
    cancel: (runId) => ipcRenderer.invoke(Invoke.runsCancel, runId),
    resume: (runId) => ipcRenderer.invoke(Invoke.runsResume, runId),
    replay: (runId) => ipcRenderer.invoke(Invoke.runsReplay, runId),
    watch: (runId) => ipcRenderer.invoke(Invoke.runsWatch, runId),
    unwatch: (watchId) => ipcRenderer.invoke(Invoke.runsUnwatch, watchId),
    onStream: (listener) => subscribe<RunStreamMessage>(Events.runStream, listener),
  },
  approvals: {
    list: () => ipcRenderer.invoke(Invoke.approvalsList),
    decide: (decision) => ipcRenderer.invoke(Invoke.approvalsDecide, decision),
  },
  capabilities: {
    list: () => ipcRenderer.invoke(Invoke.capabilitiesList),
  },
  models: {
    list: () => ipcRenderer.invoke(Invoke.modelsList),
  },
  policy: {
    get: () => ipcRenderer.invoke(Invoke.policyGet),
  },
};

contextBridge.exposeInMainWorld('ael', api);
