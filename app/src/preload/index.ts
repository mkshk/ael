// The preload script: runs sandboxed, with context isolation, before the renderer's code.
// It exposes `window.ael` (see ../shared/api.ts) and nothing else: no ipcRenderer, no
// Node.js. The main process validates every call (sender and arguments).
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { AelApi } from '../shared/api';
import type { AuthView } from '../shared/auth';
import type { CloudInfo } from '../shared/cloud';
import type { SearchInfo } from '../shared/search';
import type { AccountsInfo } from '../shared/accounts';
import type { ComputerInfo } from '../shared/computer';
import type { BarState, BrowsingInfo } from '../shared/browsing';
import type { IntegrationsInfo } from '../shared/integrations';
import type { AutomationsInfo } from '../shared/automations';
import type { PacksInfo } from '../shared/packs';
import type { TasksInfo } from '../shared/tasks';
import type { LinkedInInfo } from '../shared/linkedin';
import type { ModulesInfo } from '../shared/modules';
import type { UpdatesInfo } from '../shared/updates';
import type { BackupsInfo } from '../shared/backups';
import { Events, Invoke } from '../shared/channels';
import type { EngineStatus } from '../shared/ipc';
import type { Progress } from '../shared/setup';
import type { RunStreamMessage } from '../shared/views';
import type { DocLiveMessage } from '../shared/docs';
import type { AgentInfo, Navigate, RuntimesView, WorkspaceInfo } from '../shared/workspace';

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
    openNotices: () => ipcRenderer.invoke(Invoke.openNotices),
    setTheme: (theme) => ipcRenderer.invoke(Invoke.appSetTheme, theme),
    onNavigate: (listener) => subscribe<Navigate>(Events.navigate, listener),
    copy: (text) => ipcRenderer.invoke(Invoke.appCopy, text),
  },
  packs: {
    info: () => ipcRenderer.invoke(Invoke.packsInfo),
    import: () => ipcRenderer.invoke(Invoke.packsImport),
    inspectBuiltIn: (id) => ipcRenderer.invoke(Invoke.packsInspectBuiltIn, id),
    inspectInstalled: (id) => ipcRenderer.invoke(Invoke.packsInspectInstalled, id),
    choose: (request) => ipcRenderer.invoke(Invoke.packsChoose, request),
    install: (request) => ipcRenderer.invoke(Invoke.packsInstall, request),
    remove: (id) => ipcRenderer.invoke(Invoke.packsRemove, id),
    trustKey: (request) => ipcRenderer.invoke(Invoke.packsTrustKey, request),
    untrustKey: (keyId) => ipcRenderer.invoke(Invoke.packsUntrustKey, keyId),
    run: (request) => ipcRenderer.invoke(Invoke.packsRun, request),
    test: (id) => ipcRenderer.invoke(Invoke.packsTest, id),
    onChange: (listener) => subscribe<PacksInfo>(Events.packsChanged, listener),
  },
  tables: {
    list: () => ipcRenderer.invoke(Invoke.tablesList),
    page: (request) => ipcRenderer.invoke(Invoke.tablesPage, request),
    saveRow: (request) => ipcRenderer.invoke(Invoke.tablesSaveRow, request),
    deleteRow: (request) => ipcRenderer.invoke(Invoke.tablesDeleteRow, request),
    drop: (table) => ipcRenderer.invoke(Invoke.tablesDrop, table),
    export: (table) => ipcRenderer.invoke(Invoke.tablesExport, table),
  },
  tasks: {
    info: () => ipcRenderer.invoke(Invoke.tasksInfo),
    create: (request) => ipcRenderer.invoke(Invoke.tasksCreate, request),
    request: (request) => ipcRenderer.invoke(Invoke.tasksRequest, request),
    edit: (edit) => ipcRenderer.invoke(Invoke.tasksEdit, edit),
    redraft: (ref) => ipcRenderer.invoke(Invoke.tasksRedraft, ref),
    stopDraft: (ref) => ipcRenderer.invoke(Invoke.tasksStopDraft, ref),
    setCloud: (choice) => ipcRenderer.invoke(Invoke.tasksSetCloud, choice),
    start: (start) => ipcRenderer.invoke(Invoke.tasksStart, start),
    message: (request) => ipcRenderer.invoke(Invoke.tasksMessage, request),
    ask: (request) => ipcRenderer.invoke(Invoke.tasksAsk, request),
    answer: (answer) => ipcRenderer.invoke(Invoke.tasksAnswer, answer),
    credential: (card) => ipcRenderer.invoke(Invoke.tasksCredential, card),
    pause: (runId) => ipcRenderer.invoke(Invoke.tasksPause, { runId }),
    continue: (request) => ipcRenderer.invoke(Invoke.tasksContinue, request),
    stop: (runId) => ipcRenderer.invoke(Invoke.tasksStop, { runId }),
    processes: (runId) => ipcRenderer.invoke(Invoke.tasksProcesses, { runId }),
    processOutput: (id) => ipcRenderer.invoke(Invoke.tasksProcessOutput, { id }),
    stopProcess: (id) => ipcRenderer.invoke(Invoke.tasksProcessStop, { id }),
    openLocal: (url) => ipcRenderer.invoke(Invoke.tasksOpenLocal, { url }),
    pickFiles: (options) => ipcRenderer.invoke(Invoke.tasksPickFiles, options),
    pickFolder: () => ipcRenderer.invoke(Invoke.tasksPickFolder),
    // A File the page made itself has no path: only files the person dropped (or picked) reach the main process.
    offerDropped: (files) => ipcRenderer.invoke(Invoke.tasksOffer, files.map((f) => webUtils.getPathForFile(f)).filter((p) => p.length > 0).slice(0, 100)),
    remove: (id) => ipcRenderer.invoke(Invoke.tasksRemove, id),
    clear: () => ipcRenderer.invoke(Invoke.tasksClear),
    onChange: (listener) => subscribe<TasksInfo>(Events.tasksChanged, listener),
  },
  tools: {
    plan: (save) => ipcRenderer.invoke(Invoke.toolsPlan, save),
    save: (request) => ipcRenderer.invoke(Invoke.toolsSave, request),
    versions: (name) => ipcRenderer.invoke(Invoke.toolsVersions, name),
    version: (request) => ipcRenderer.invoke(Invoke.toolsVersion, request),
    restore: (request) => ipcRenderer.invoke(Invoke.toolsRestore, request),
  },
  linkedin: {
    info: () => ipcRenderer.invoke(Invoke.linkedinInfo),
    setClientId: (id) => ipcRenderer.invoke(Invoke.linkedinSetClient, id),
    signIn: () => ipcRenderer.invoke(Invoke.linkedinSignIn),
    cancelSignIn: () => ipcRenderer.invoke(Invoke.linkedinCancelSignIn),
    signOut: () => ipcRenderer.invoke(Invoke.linkedinSignOut),
    onChange: (listener) => subscribe<LinkedInInfo>(Events.linkedinChanged, listener),
  },
  modules: {
    info: (refresh) => ipcRenderer.invoke(Invoke.modulesInfo, refresh === true),
    install: (request) => ipcRenderer.invoke(Invoke.modulesInstall, request),
    remove: (id) => ipcRenderer.invoke(Invoke.modulesRemove, id),
    cancel: (id) => ipcRenderer.invoke(Invoke.modulesCancel, id),
    stop: (id) => ipcRenderer.invoke(Invoke.modulesStop, id),
    openLicence: (licence) => ipcRenderer.invoke(Invoke.modulesOpenLicence, licence),
    onChange: (listener) => subscribe<ModulesInfo>(Events.modulesChanged, listener),
  },
  updates: {
    info: () => ipcRenderer.invoke(Invoke.updatesInfo),
    check: () => ipcRenderer.invoke(Invoke.updatesCheck),
    setAutomatic: (on) => ipcRenderer.invoke(Invoke.updatesSetAutomatic, on === true),
    download: () => ipcRenderer.invoke(Invoke.updatesDownload),
    install: () => ipcRenderer.invoke(Invoke.updatesInstall),
    openRelease: () => ipcRenderer.invoke(Invoke.updatesOpenRelease),
    onChange: (listener) => subscribe<UpdatesInfo>(Events.updatesChanged, listener),
  },
  backups: {
    info: () => ipcRenderer.invoke(Invoke.backupsInfo),
    now: () => ipcRenderer.invoke(Invoke.backupsNow),
    export: () => ipcRenderer.invoke(Invoke.backupsExport),
    inspect: (ref) => ipcRenderer.invoke(Invoke.backupsInspect, ref),
    choose: () => ipcRenderer.invoke(Invoke.backupsChoose),
    restore: (ref) => ipcRenderer.invoke(Invoke.backupsRestore, ref),
    openFolder: () => ipcRenderer.invoke(Invoke.backupsOpenFolder),
    onChange: (listener) => subscribe<BackupsInfo>(Events.backupsChanged, listener),
  },
  workspace: {
    info: () => ipcRenderer.invoke(Invoke.workspaceInfo),
    openFolder: () => ipcRenderer.invoke(Invoke.workspaceOpenFolder),
    openRecent: (folder) => ipcRenderer.invoke(Invoke.workspaceOpenRecent, folder),
    forgetRecent: (folder) => ipcRenderer.invoke(Invoke.workspaceForgetRecent, folder),
    close: () => ipcRenderer.invoke(Invoke.workspaceClose),
    restart: () => ipcRenderer.invoke(Invoke.workspaceRestart),
    place: (placement) => ipcRenderer.invoke(Invoke.workspacePlace, placement),
    select: (tab) => ipcRenderer.invoke(Invoke.workspaceSelect, tab),
    openPreview: (address) => ipcRenderer.invoke(Invoke.workspacePreviewOpen, address),
    navigatePreview: (id, address) => ipcRenderer.invoke(Invoke.workspacePreviewNavigate, id, address),
    previewAction: (id, action) => ipcRenderer.invoke(Invoke.workspacePreviewAction, id, action),
    closePreview: (id) => ipcRenderer.invoke(Invoke.workspacePreviewClose, id),
    servers: () => ipcRenderer.invoke(Invoke.workspaceServers),
    stopServer: (pid) => ipcRenderer.invoke(Invoke.workspaceStopServer, pid),
    showServerOutput: (terminalId) => ipcRenderer.invoke(Invoke.workspaceShowServerOutput, terminalId),
    runtimes: (refreshGit) => ipcRenderer.invoke(Invoke.workspaceRuntimes, refreshGit),
    installRuntime: (id) => ipcRenderer.invoke(Invoke.workspaceInstallRuntime, id),
    cancelRuntime: (id) => ipcRenderer.invoke(Invoke.workspaceCancelRuntime, id),
    removeRuntime: (id) => ipcRenderer.invoke(Invoke.workspaceRemoveRuntime, id),
    getGit: () => ipcRenderer.invoke(Invoke.workspaceGetGit),
    onChange: (listener) => subscribe<WorkspaceInfo>(Events.workspaceChanged, listener),
    onRuntimes: (listener) => subscribe<RuntimesView>(Events.workspaceRuntimesChanged, listener),
    agent: {
      info: () => ipcRenderer.invoke(Invoke.workspaceAgent),
      send: (request) => ipcRenderer.invoke(Invoke.workspaceAgentSend, request),
      stop: (turnId) => ipcRenderer.invoke(Invoke.workspaceAgentStop, turnId),
      clear: () => ipcRenderer.invoke(Invoke.workspaceAgentClear),
      allowFolder: () => ipcRenderer.invoke(Invoke.workspaceAgentAllowFolder),
      allowCommand: (command) => ipcRenderer.invoke(Invoke.workspaceAgentAllowCommand, command),
      onChange: (listener) => subscribe<AgentInfo>(Events.workspaceAgentChanged, listener),
    },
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
    start: (request) => ipcRenderer.invoke(Invoke.runsStart, request),
  },
  editor: {
    list: () => ipcRenderer.invoke(Invoke.editorList),
    create: () => ipcRenderer.invoke(Invoke.editorNew),
    open: () => ipcRenderer.invoke(Invoke.editorOpen),
    read: (id) => ipcRenderer.invoke(Invoke.editorRead, id),
    draft: (draft) => ipcRenderer.invoke(Invoke.editorDraft, draft),
    save: (draft) => ipcRenderer.invoke(Invoke.editorSave, draft),
    saveAs: (draft) => ipcRenderer.invoke(Invoke.editorSaveAs, draft),
    close: (id) => ipcRenderer.invoke(Invoke.editorClose, id),
    chooseWorkdir: (id) => ipcRenderer.invoke(Invoke.editorChooseWorkdir, id),
    clearWorkdir: (id) => ipcRenderer.invoke(Invoke.editorClearWorkdir, id),
    check: (source) => ipcRenderer.invoke(Invoke.editorCheck, source),
    compile: (source) => ipcRenderer.invoke(Invoke.editorCompile, source),
  },
  approvals: {
    list: () => ipcRenderer.invoke(Invoke.approvalsList),
    decide: (decision) => ipcRenderer.invoke(Invoke.approvalsDecide, decision),
  },
  capabilities: {
    list: () => ipcRenderer.invoke(Invoke.capabilitiesList),
    search: (query) => ipcRenderer.invoke(Invoke.capabilitiesSearch, query),
  },
  models: {
    list: () => ipcRenderer.invoke(Invoke.modelsList),
  },
  policy: {
    get: () => ipcRenderer.invoke(Invoke.policyGet),
  },
  memory: {
    view: () => ipcRenderer.invoke(Invoke.memoryView),
    items: (request) => ipcRenderer.invoke(Invoke.memoryItems, request),
    search: (request) => ipcRenderer.invoke(Invoke.memorySearch, request),
    edit: (request) => ipcRenderer.invoke(Invoke.memoryEdit, request),
    remove: (request) => ipcRenderer.invoke(Invoke.memoryDelete, request),
    drop: (collection) => ipcRenderer.invoke(Invoke.memoryDrop, collection),
    export: (collection) => ipcRenderer.invoke(Invoke.memoryExport, collection),
    addWatch: () => ipcRenderer.invoke(Invoke.memoryAddWatch),
    removeWatch: (key) => ipcRenderer.invoke(Invoke.memoryRemoveWatch, key),
  },
  docs: {
    list: (request) => ipcRenderer.invoke(Invoke.docsList, request),
    create: (request) => ipcRenderer.invoke(Invoke.docsCreate, request),
    rename: (request) => ipcRenderer.invoke(Invoke.docsRename, request),
    remove: (id) => ipcRenderer.invoke(Invoke.docsDelete, id),
    import: () => ipcRenderer.invoke(Invoke.docsImport),
    export: (request) => ipcRenderer.invoke(Invoke.docsExport, request),
    history: (id) => ipcRenderer.invoke(Invoke.docsHistory, id),
    undo: (request) => ipcRenderer.invoke(Invoke.docsUndo, request),
    update: (request) => ipcRenderer.invoke(Invoke.docsUpdate, request),
    watch: (id) => ipcRenderer.invoke(Invoke.docsWatch, id),
    unwatch: (watchId) => ipcRenderer.invoke(Invoke.docsUnwatch, watchId),
    onLive: (listener) => subscribe<DocLiveMessage>(Events.docsLive, listener),
  },
  cloud: {
    info: () => ipcRenderer.invoke(Invoke.cloudInfo),
    setKey: (request) => ipcRenderer.invoke(Invoke.cloudSetKey, request),
    removeKey: (provider) => ipcRenderer.invoke(Invoke.cloudRemoveKey, provider),
    useRole: (request) => ipcRenderer.invoke(Invoke.cloudUseRole, request),
    onChange: (listener) => subscribe<CloudInfo>(Events.cloudChanged, listener),
  },
  search: {
    info: () => ipcRenderer.invoke(Invoke.searchInfo),
    setKey: (request) => ipcRenderer.invoke(Invoke.searchSetKey, request),
    removeKey: (provider) => ipcRenderer.invoke(Invoke.searchRemoveKey, provider),
    use: (request) => ipcRenderer.invoke(Invoke.searchUse, request),
    onChange: (listener) => subscribe<SearchInfo>(Events.searchChanged, listener),
  },
  accounts: {
    info: () => ipcRenderer.invoke(Invoke.accountsInfo),
    save: (account) => ipcRenderer.invoke(Invoke.accountsSave, account),
    remove: (name) => ipcRenderer.invoke(Invoke.accountsRemove, name),
    signIn: (name) => ipcRenderer.invoke(Invoke.accountsSignIn, name),
    cancelSignIn: () => ipcRenderer.invoke(Invoke.accountsCancelSignIn),
    signOut: (name) => ipcRenderer.invoke(Invoke.accountsSignOut, name),
    chooseFolder: (what) => ipcRenderer.invoke(Invoke.accountsChooseFolder, what),
    setMail: (settings) => ipcRenderer.invoke(Invoke.mailSettings, settings),
    unsuppress: (address) => ipcRenderer.invoke(Invoke.mailUnsuppress, address),
    onChange: (listener) => subscribe<AccountsInfo>(Events.accountsChanged, listener),
  },
  integrations: {
    info: () => ipcRenderer.invoke(Invoke.integrationsInfo),
    saveKey: (save) => ipcRenderer.invoke(Invoke.apiKeySave, save),
    removeKey: (name) => ipcRenderer.invoke(Invoke.apiKeyRemove, name),
    saveServer: (save) => ipcRenderer.invoke(Invoke.mcpSave, save),
    removeServer: (name) => ipcRenderer.invoke(Invoke.mcpRemove, name),
    setEffects: (request) => ipcRenderer.invoke(Invoke.mcpEffects, request),
    check: (name) => ipcRenderer.invoke(Invoke.mcpCheck, name),
    sync: (name) => ipcRenderer.invoke(Invoke.mcpSync, name),
    addFromCatalog: (add) => ipcRenderer.invoke(Invoke.mcpAddFromCatalog, add),
    chooseFolder: () => ipcRenderer.invoke(Invoke.mcpChooseFolder),
    signIn: (name) => ipcRenderer.invoke(Invoke.mcpSignIn, name),
    cancelSignIn: () => ipcRenderer.invoke(Invoke.mcpCancelSignIn),
    signOut: (name) => ipcRenderer.invoke(Invoke.mcpSignOut, name),
    onChange: (listener) => subscribe<IntegrationsInfo>(Events.integrationsChanged, listener),
  },
  automations: {
    info: () => ipcRenderer.invoke(Invoke.automationsInfo),
    inspect: (file) => ipcRenderer.invoke(Invoke.automationsInspect, file),
    chooseWorkflow: () => ipcRenderer.invoke(Invoke.automationsChooseWorkflow),
    chooseFolder: () => ipcRenderer.invoke(Invoke.automationsChooseFolder),
    save: (request) => ipcRenderer.invoke(Invoke.automationsSave, request),
    remove: (name) => ipcRenderer.invoke(Invoke.automationsRemove, name),
    update: (request) => ipcRenderer.invoke(Invoke.automationsUpdate, request),
    runNow: (name) => ipcRenderer.invoke(Invoke.automationsRunNow, name),
    pause: (paused) => ipcRenderer.invoke(Invoke.automationsPause, paused),
    setOpenAtLogin: (on) => ipcRenderer.invoke(Invoke.automationsOpenAtLogin, on),
    onChange: (listener) => subscribe<AutomationsInfo>(Events.automationsChanged, listener),
  },
  computer: {
    info: () => ipcRenderer.invoke(Invoke.computerInfo),
    stop: () => ipcRenderer.invoke(Invoke.computerStop),
    shot: (request) => ipcRenderer.invoke(Invoke.computerShot, request),
    setRetention: (days) => ipcRenderer.invoke(Invoke.computerSetRetention, days),
    setStopKey: (key) => ipcRenderer.invoke(Invoke.computerSetStopKey, key),
    openPermission: (pane) => ipcRenderer.invoke(Invoke.computerOpenPermission, pane),
    addModel: () => ipcRenderer.invoke(Invoke.computerAddModel),
    onChange: (listener) => subscribe<ComputerInfo>(Events.computerChanged, listener),
  },
  browsing: {
    info: () => ipcRenderer.invoke(Invoke.browsingInfo),
    setChoice: (choice) => ipcRenderer.invoke(Invoke.browsingSetChoice, choice),
    clearSite: (host) => ipcRenderer.invoke(Invoke.browsingClearSite, host),
    clearAll: () => ipcRenderer.invoke(Invoke.browsingClearAll),
    clearProfile: (id) => ipcRenderer.invoke(Invoke.browsingClearProfile, id),
    show: (runId) => ipcRenderer.invoke(Invoke.browsingShow, runId),
    onChange: (listener) => subscribe<BrowsingInfo>(Events.browsingChanged, listener),
  },
  bar: {
    state: () => ipcRenderer.invoke(Invoke.barState),
    takeOver: () => ipcRenderer.invoke(Invoke.barTakeOver),
    handBack: (request) => ipcRenderer.invoke(Invoke.barHandBack, request),
    stop: () => ipcRenderer.invoke(Invoke.barStop),
    action: (action) => ipcRenderer.invoke(Invoke.barAction, action),
    onChange: (listener) => subscribe<BarState>(Events.barChanged, listener),
  },
  setup: {
    view: () => ipcRenderer.invoke(Invoke.setupView),
    proposal: () => ipcRenderer.invoke(Invoke.setupProposal),
    plan: (request) => ipcRenderer.invoke(Invoke.setupPlan, request),
    chooseModelsDir: () => ipcRenderer.invoke(Invoke.setupChooseModelsDir),
    install: (request) => ipcRenderer.invoke(Invoke.setupInstall, request),
    pause: () => ipcRenderer.invoke(Invoke.setupPause),
    resume: () => ipcRenderer.invoke(Invoke.setupResume),
    cancel: () => ipcRenderer.invoke(Invoke.setupCancel),
    skip: () => ipcRenderer.invoke(Invoke.setupSkip),
    applyPolicy: () => ipcRenderer.invoke(Invoke.setupApplyPolicy),
    reset: () => ipcRenderer.invoke(Invoke.setupReset),
    onProgress: (listener) => subscribe<Progress>(Events.setupProgress, listener),
  },
  auth: {
    view: () => ipcRenderer.invoke(Invoke.authView),
    sendLink: (email) => ipcRenderer.invoke(Invoke.authSendLink, email),
    verifyCode: (code) => ipcRenderer.invoke(Invoke.authVerifyCode, code),
    cancel: () => ipcRenderer.invoke(Invoke.authCancel),
    check: () => ipcRenderer.invoke(Invoke.authCheck),
    signOut: () => ipcRenderer.invoke(Invoke.authSignOut),
    deleteAccount: () => ipcRenderer.invoke(Invoke.authDeleteAccount),
    openSite: (page) => ipcRenderer.invoke(Invoke.authOpenSite, page),
    onChange: (listener) => subscribe<AuthView>(Events.authChanged, listener),
  },
};

contextBridge.exposeInMainWorld('ael', api);
