// IPC channel names, shared by the main process, the preload script and the tests.
// Kept free of imports so the sandboxed preload bundle stays tiny.

/** Request and response channels: the renderer calls them with `ipcRenderer.invoke`. */
export const Invoke = {
  appInfo: 'app:info',
  openLogs: 'app:open-logs',
  engineStatus: 'engine:status',
  engineRestart: 'engine:restart',
} as const;

/** Channels the main process pushes to the renderer with `webContents.send`. */
export const Events = {
  engineStatus: 'engine:status-changed',
} as const;

export type InvokeChannel = (typeof Invoke)[keyof typeof Invoke];
