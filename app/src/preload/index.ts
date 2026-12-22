// The preload script: runs sandboxed, with context isolation, before the renderer's code.
// It exposes `window.ael` (see ../shared/api.ts) and nothing else: no ipcRenderer, no
// Node.js. The main process validates every call (sender and arguments).
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AelApi } from '../shared/api';
import { Events, Invoke } from '../shared/channels';
import type { EngineStatus } from '../shared/ipc';

const api: AelApi = {
  app: {
    info: () => ipcRenderer.invoke(Invoke.appInfo),
    openLogs: () => ipcRenderer.invoke(Invoke.openLogs),
  },
  engine: {
    status: () => ipcRenderer.invoke(Invoke.engineStatus),
    restart: () => ipcRenderer.invoke(Invoke.engineRestart),
    onStatus: (listener) => {
      const handler = (_event: IpcRendererEvent, status: EngineStatus): void => listener(status);
      ipcRenderer.on(Events.engineStatus, handler);
      return () => {
        ipcRenderer.removeListener(Events.engineStatus, handler);
      };
    },
  },
};

contextBridge.exposeInMainWorld('ael', api);
