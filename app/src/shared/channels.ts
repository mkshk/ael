// IPC channel names, shared by the main process, the preload script and the tests.
// Kept free of imports so the sandboxed preload bundle stays tiny.

/** Request and response channels: the renderer calls them with `ipcRenderer.invoke`. */
export const Invoke = {
  appInfo: 'app:info',
  openLogs: 'app:open-logs',
  openDataFolder: 'app:open-data-folder',
  engineStatus: 'engine:status',
  engineRestart: 'engine:restart',
  runsList: 'runs:list',
  runsGet: 'runs:get',
  runsCancel: 'runs:cancel',
  runsResume: 'runs:resume',
  runsReplay: 'runs:replay',
  runsWatch: 'runs:watch',
  runsUnwatch: 'runs:unwatch',
  approvalsList: 'approvals:list',
  approvalsDecide: 'approvals:decide',
  capabilitiesList: 'capabilities:list',
  modelsList: 'models:list',
  policyGet: 'policy:get',
  runsStart: 'runs:start',
  editorList: 'editor:list',
  editorNew: 'editor:new',
  editorOpen: 'editor:open',
  editorRead: 'editor:read',
  editorDraft: 'editor:draft',
  editorSave: 'editor:save',
  editorSaveAs: 'editor:save-as',
  editorClose: 'editor:close',
  editorChooseWorkdir: 'editor:choose-workdir',
  editorClearWorkdir: 'editor:clear-workdir',
  editorCheck: 'editor:check',
  editorCompile: 'editor:compile',
  setupView: 'setup:view',
  setupProposal: 'setup:proposal',
  setupPlan: 'setup:plan',
  setupChooseModelsDir: 'setup:choose-models-dir',
  setupInstall: 'setup:install',
  setupPause: 'setup:pause',
  setupResume: 'setup:resume',
  setupCancel: 'setup:cancel',
  setupSkip: 'setup:skip',
  setupApplyPolicy: 'setup:apply-policy',
  setupReset: 'setup:reset',
} as const;

/** Channels the main process pushes to the renderer with `webContents.send`. */
export const Events = {
  engineStatus: 'engine:status-changed',
  runStream: 'runs:stream',
  setupProgress: 'setup:progress',
} as const;

export type InvokeChannel = (typeof Invoke)[keyof typeof Invoke];
