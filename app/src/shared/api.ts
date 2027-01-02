// The API the preload script exposes to the renderer as `window.ael`.
// It is the renderer's only way to reach the main process.
import type { AuthView, SitePage } from './auth';
import type { CloudInfo, CloudKey, CloudProvider, CloudUse } from './cloud';
import type { SearchInfo, SearchKey, SearchKeyProvider, SearchUse } from './search';
import type { AccountSave, AccountsInfo, FolderChoice, MailSettings } from './accounts';
import type { ApiKeySave, CatalogAdd, Effect, IntegrationsInfo, McpCheck, McpServerSave } from './integrations';
import type { ConnectorPage, ConnectorSave, ConnectorsInfo, ConnectorTest } from './connectors';
import type { AutomationsInfo, TriggerSave, TriggerSaved, WorkflowFile } from './automations';
import type { PackChoose, PackGrant, PackInspection, PackRun, PacksInfo, PackTestResults, RowSave, TablePage, TableSummary, TrustKey } from './packs';
import type { ToolPlan, ToolSave, ToolVersion, ToolVersions } from './assistant';
import type { PickFiles, PlanClarify, PlanCloud, PlanRef, TaskAnswer, TaskAsk, TaskCreate, TaskCredential, TaskEdit, TaskMessage, TaskProcess, TaskRequest, TasksInfo, TaskStart, Thread } from './tasks';
import type { Diagnostic } from './editor';
import type { LinkedInInfo } from './linkedin';
import type { ModuleInstall, ModuleLicence, ModulesInfo } from './modules';
import type { UpdatesInfo } from './updates';
import type { BackupExport, BackupRef, BackupsInfo, BackupSummary } from './backups';
import type { ComputerInfo, PermissionPane, Retention, ShotRequest, ShotView, StopKey } from './computer';
import type { BarAction, BarState, BrowserChoice, BrowsingInfo } from './browsing';
import type { MemoryDelete, MemoryEdit, MemoryExported, MemoryHit, MemoryItem, MemoryItems, MemoryItemsRequest, MemorySearch, MemoryView } from './memory';
import type { DocCreate, DocExport, DocExported, DocInfo, DocListRequest, DocLiveMessage, DocRename, DocRun, DocUndo, DocUndone, DocUpdate } from './docs';
import type { CheckResult, CompileResult, DocumentContent, Draft, EditorDocument, StartedRun, StartRun } from './editor';
import type { AppInfo, EngineStatus, IpcResult } from './ipc';
import type {
  AgentInfo,
  Navigate,
  Placement,
  PreviewAction,
  RuntimeId,
  RuntimesView,
  ThemeChoice,
  WorkspaceInfo,
  WorkspaceServer,
  WorkspaceTab,
} from './workspace';
import type { InstallRequest, Plan, Progress, Proposal, ResetResult, SetupView } from './setup';
import type {
  Approval,
  Capability,
  Decision,
  DecisionResult,
  Models,
  Policy,
  ReplayReport,
  RunDetail,
  RunStatus,
  RunStreamMessage,
  RunSummary,
  ToolSearch,
  ToolSearchQuery,
} from './views';

export interface AelApi {
  app: {
    info(): Promise<AppInfo>;
    /** Opens the app's log folder in the system file manager. */
    openLogs(): Promise<void>;
    /** Opens the data folder (profiles, runs, logs) in the system file manager. */
    openDataFolder(): Promise<void>;
    /** Opens this build's THIRD_PARTY_NOTICES.txt in the system's text viewer. */
    openNotices(): Promise<void>;
    /** The theme choice, for every page of the app (the Workspace editor follows it). */
    setTheme(theme: ThemeChoice): Promise<void>;
    /** The editor's AEL commands asking for a screen (approvals, a workflow in the AEL editor). */
    onNavigate(listener: (target: Navigate) => void): () => void;
    /** Puts text on the clipboard. */
    copy(text: string): Promise<void>;
  };
  /**
   * Packs (engine/docs/PACKS.md): import shows what a pack asks for; install writes the grant the person
   * picked. Install, remove and trusting a key need a click or key press just before.
   */
  packs: {
    info(): Promise<IpcResult<PacksInfo>>;
    /** Asks for a .aelpack file or a pack folder and inspects it; null if the person cancelled. */
    import(): Promise<IpcResult<PackInspection | null>>;
    inspectBuiltIn(id: string): Promise<IpcResult<PackInspection>>;
    /** The installed pack, to grant it again. */
    inspectInstalled(id: string): Promise<IpcResult<PackInspection>>;
    /** The system dialog for a request that asks for a folder or a file; null if cancelled. */
    choose(request: PackChoose): Promise<IpcResult<string | null>>;
    install(request: PackGrant): Promise<IpcResult<PacksInfo>>;
    remove(id: string): Promise<IpcResult<PacksInfo>>;
    trustKey(request: TrustKey): Promise<IpcResult<PackInspection>>;
    untrustKey(keyId: string): Promise<IpcResult<PacksInfo>>;
    run(request: PackRun): Promise<IpcResult<{ runId: string; workflow: string }>>;
    test(id: string): Promise<IpcResult<PackTestResults>>;
    onChange(listener: (info: PacksInfo) => void): () => void;
  };
  /** The local tables of table.* (the packs' CRM). */
  tables: {
    list(): Promise<IpcResult<TableSummary[]>>;
    page(request: { table: string; offset: number; orderBy?: string }): Promise<IpcResult<TablePage>>;
    saveRow(request: RowSave): Promise<IpcResult<null>>;
    deleteRow(request: { table: string; key: string }): Promise<IpcResult<null>>;
    /** Deletes every row. Needs a click or key press just before. */
    drop(table: string): Promise<IpcResult<null>>;
    /** Asks where to save, then writes the table as CSV; null if cancelled. */
    export(table: string): Promise<IpcResult<string | null>>;
  };
  /** The Tasks screen (main/tasks.ts): threads of requests, their plans, runs, messages and follow-ups. */
  tasks: {
    info(): Promise<IpcResult<TasksInfo>>;
    create(request: TaskCreate): Promise<IpcResult<Thread>>;
    request(request: TaskRequest): Promise<IpcResult<Thread>>;
    edit(edit: TaskEdit): Promise<IpcResult<Thread>>;
    /** Needs a click or key press just before when the plan is drafted on the cloud model. */
    redraft(ref: PlanRef): Promise<IpcResult<Thread>>;
    stopDraft(ref: PlanRef): Promise<IpcResult<Thread>>;
    setCloud(choice: PlanCloud): Promise<IpcResult<Thread>>;
    /** Answers the plan's question and drafts it again; a click or key press just before for the cloud model. */
    clarify(choice: PlanClarify): Promise<IpcResult<Thread>>;
    /** A real run needs a click or key press just before. */
    start(start: TaskStart): Promise<IpcResult<Thread>>;
    /** These four need a click or key press just before. */
    message(request: TaskMessage): Promise<IpcResult<Thread>>;
    ask(request: TaskAsk): Promise<IpcResult<Thread>>;
    answer(answer: TaskAnswer): Promise<IpcResult<{ status: string; resumed: boolean }>>;
    credential(card: TaskCredential): Promise<IpcResult<{ status: string; resumed: boolean }>>;
    pause(runId: string): Promise<IpcResult<null>>;
    continue(request: { runId: string; force: boolean }): Promise<IpcResult<null>>;
    stop(runId: string): Promise<IpcResult<null>>;
    /** The processes the run started (dev servers), running or not; their output; Stop. */
    processes(runId: string): Promise<IpcResult<TaskProcess[]>>;
    processOutput(id: string): Promise<IpcResult<TaskProcess>>;
    stopProcess(id: string): Promise<IpcResult<TaskProcess>>;
    /** Opens a page of this computer (localhost, 127.0.0.1, [::1]) in the browser; nothing else. */
    openLocal(url: string): Promise<IpcResult<null>>;
    pickFiles(options: PickFiles): Promise<IpcResult<string[]>>;
    pickFolder(): Promise<IpcResult<string | null>>;
    /** Files and folders dropped on the page: their paths, read in the preload script from the File objects. */
    offerDropped(files: File[]): Promise<IpcResult<{ files: string[]; folders: string[] }>>;
    remove(id: string): Promise<IpcResult<TasksInfo>>;
    clear(): Promise<IpcResult<TasksInfo>>;
    onChange(listener: (info: TasksInfo) => void): () => void;
  };
  /** Saved tools: saving with a version, and their earlier versions. */
  tools: {
    plan(save: ToolSave): Promise<IpcResult<ToolPlan>>;
    save(request: { tool: ToolSave; from?: PlanRef }): Promise<IpcResult<{ name: string; version: string; warnings: Diagnostic[] }>>;
    versions(name: string): Promise<IpcResult<ToolVersions>>;
    version(request: { name: string; version: string }): Promise<IpcResult<ToolVersion>>;
    restore(request: { name: string; version: string }): Promise<IpcResult<{ name: string; version: string }>>;
  };
  /** Settings → LinkedIn. The token never reaches the renderer. */
  linkedin: {
    info(): Promise<IpcResult<LinkedInInfo>>;
    setClientId(id: string | null): Promise<IpcResult<LinkedInInfo>>;
    signIn(): Promise<IpcResult<LinkedInInfo>>;
    cancelSignIn(): Promise<IpcResult<null>>;
    signOut(): Promise<IpcResult<LinkedInInfo>>;
    onChange(listener: (info: LinkedInInfo) => void): () => void;
  };
  /**
   * The Modules screen: optional speech, voice, image, video and OCR modules. Installing (or changing
   * which models are installed) and removing need a click or a key press on the button.
   */
  modules: {
    /** `refresh` probes the machine again first. */
    info(refresh?: boolean): Promise<IpcResult<ModulesInfo>>;
    install(request: ModuleInstall): Promise<IpcResult<ModulesInfo>>;
    remove(id: string): Promise<IpcResult<ModulesInfo>>;
    /** Stops an install; what was downloaded stays for next time. */
    cancel(id: string): Promise<IpcResult<ModulesInfo>>;
    /** Stops the module's server (ComfyUI), to give its memory back. */
    stop(id: string): Promise<IpcResult<ModulesInfo>>;
    /** Opens a model's or a component's licence in the browser. */
    openLicence(licence: ModuleLicence): Promise<IpcResult<null>>;
    onChange(listener: (info: ModulesInfo) => void): () => void;
  };
  /**
   * Settings → Updates: AEL's own new versions, from GitHub Releases. Downloading, installing, opening
   * the release page and turning automatic checks on or off need a click or a key press on the button.
   */
  updates: {
    info(): Promise<IpcResult<UpdatesInfo>>;
    check(): Promise<IpcResult<UpdatesInfo>>;
    setAutomatic(on: boolean): Promise<IpcResult<UpdatesInfo>>;
    download(): Promise<IpcResult<UpdatesInfo>>;
    /** Closes AEL, installs the downloaded version and starts it. */
    install(): Promise<IpcResult<UpdatesInfo>>;
    /** Opens the newer release's page on GitHub in the browser. */
    openRelease(): Promise<IpcResult<null>>;
    onChange(listener: (info: UpdatesInfo) => void): () => void;
  };
  /**
   * Backups of the signed-in profile (docs/backups.md): the daily ones AEL keeps, Back up now, Export to a
   * folder the person chooses, and Restore, which needs a click or a key press on the button.
   */
  backups: {
    info(): Promise<IpcResult<BackupsInfo>>;
    now(): Promise<IpcResult<BackupsInfo>>;
    /** Shows a save dialog; null if cancelled. */
    export(): Promise<IpcResult<BackupExport | null>>;
    inspect(ref: BackupRef): Promise<IpcResult<BackupSummary>>;
    /** Shows an open dialog and checks the file; null if cancelled. */
    choose(): Promise<IpcResult<BackupSummary | null>>;
    restore(ref: BackupRef): Promise<IpcResult<BackupsInfo>>;
    openFolder(): Promise<IpcResult<null>>;
    onChange(listener: (info: BackupsInfo) => void): () => void;
  };
  /**
   * The Workspace: a folder open in the code editor (docs/desktop-app.md, "Workspace"). Folders
   * are chosen in a native dialog the main process shows, or picked from the recent list.
   */
  workspace: {
    info(): Promise<IpcResult<WorkspaceInfo>>;
    /** Asks for a folder and opens it; null if the person cancelled. */
    openFolder(): Promise<IpcResult<WorkspaceInfo | null>>;
    openRecent(folder: string): Promise<IpcResult<WorkspaceInfo>>;
    forgetRecent(folder: string): Promise<IpcResult<WorkspaceInfo>>;
    /** Closes the folder and stops the editor; unchanged if the person keeps unsaved work. */
    close(): Promise<IpcResult<WorkspaceInfo>>;
    restart(): Promise<IpcResult<WorkspaceInfo>>;
    /** Where the editor (or the preview on show) goes in the window (CSS pixels), or null to hide it. */
    place(placement: Placement): Promise<void>;
    /** Shows the editor or a preview tab. */
    select(tab: WorkspaceTab): Promise<IpcResult<WorkspaceInfo>>;
    /** A local address ("5173", "localhost:3000/x") in a new preview tab. */
    openPreview(address: string): Promise<IpcResult<WorkspaceInfo>>;
    navigatePreview(id: string, address: string): Promise<IpcResult<WorkspaceInfo>>;
    previewAction(id: string, action: PreviewAction): Promise<IpcResult<WorkspaceInfo>>;
    closePreview(id: string): Promise<IpcResult<WorkspaceInfo>>;
    /** Ports that programs started in the editor's terminals listen on. */
    servers(): Promise<IpcResult<WorkspaceServer[]>>;
    stopServer(pid: number): Promise<IpcResult<WorkspaceServer[]>>;
    showServerOutput(terminalId: number): Promise<IpcResult<WorkspaceInfo>>;
    runtimes(refreshGit: boolean): Promise<IpcResult<RuntimesView>>;
    installRuntime(id: RuntimeId): Promise<IpcResult<RuntimesView>>;
    cancelRuntime(id: RuntimeId): Promise<IpcResult<RuntimesView>>;
    removeRuntime(id: RuntimeId): Promise<IpcResult<RuntimesView>>;
    /** Opens Git for Windows' download page in the system browser. */
    getGit(): Promise<void>;
    onChange(listener: (info: WorkspaceInfo) => void): () => void;
    onRuntimes(listener: (view: RuntimesView) => void): () => void;
    /**
     * The coding agent for the open folder (docs/desktop-app.md, "Coding agent"). Its edits,
     * commits and commands wait for approval in the engine; the panel decides them like any
     * approval (`approvals.decide`).
     */
    agent: {
      info(): Promise<IpcResult<AgentInfo>>;
      /** Starts a run of the agent for `request` in the open folder. */
      send(request: string): Promise<IpcResult<AgentInfo>>;
      /** Stops the run of a request. */
      stop(turnId: string): Promise<IpcResult<AgentInfo>>;
      /** Forgets this folder's conversation (the runs stay in Runs). */
      clear(): Promise<IpcResult<AgentInfo>>;
      /** Adds the open folder to the policy's [workspace] folders. Needs a click just before. */
      allowFolder(): Promise<IpcResult<AgentInfo>>;
      /** Adds a plain command to the policy's [workspace] allow rules. Needs a click just before. */
      allowCommand(command: string): Promise<IpcResult<AgentInfo>>;
      onChange(listener: (info: AgentInfo) => void): () => void;
    };
  };
  engine: {
    status(): Promise<EngineStatus>;
    /** Stops the engine and starts it again; clears a "failed" state. */
    restart(): Promise<EngineStatus>;
    /** Calls `listener` on every status change. Returns a function that unsubscribes. */
    onStatus(listener: (status: EngineStatus) => void): () => void;
  };
  runs: {
    list(): Promise<IpcResult<RunSummary[]>>;
    get(runId: string): Promise<IpcResult<RunDetail>>;
    cancel(runId: string): Promise<IpcResult<{ status: RunStatus }>>;
    resume(runId: string): Promise<IpcResult<{ runId: string }>>;
    replay(runId: string): Promise<IpcResult<ReplayReport>>;
    /** Starts following a run's events; they arrive through onStream with this watch id. */
    watch(runId: string): Promise<IpcResult<{ watchId: string }>>;
    unwatch(watchId: string): Promise<void>;
    onStream(listener: (message: RunStreamMessage) => void): () => void;
    /** Starts a run or a dry run of AEL source; a real run of a document works in its folder. */
    start(request: StartRun): Promise<IpcResult<StartedRun>>;
  };
  /**
   * The AEL editor's documents. The renderer names them by id only: files are chosen in
   * native dialogs, which the main process shows (docs/desktop-app.md, "The editor").
   */
  editor: {
    list(): Promise<IpcResult<EditorDocument[]>>;
    create(): Promise<IpcResult<DocumentContent>>;
    /** Asks for a file to open; null if the person cancelled. */
    open(): Promise<IpcResult<DocumentContent | null>>;
    read(id: string): Promise<IpcResult<DocumentContent>>;
    /** Keeps unsaved text, so nothing typed is lost in a crash. */
    draft(draft: Draft): Promise<IpcResult<EditorDocument>>;
    /** Writes the file; an untitled document asks where. Null if the person cancelled. */
    save(draft: Draft): Promise<IpcResult<EditorDocument | null>>;
    saveAs(draft: Draft): Promise<IpcResult<EditorDocument | null>>;
    /** Closes the document and drops its unsaved changes. */
    close(id: string): Promise<IpcResult<null>>;
    /** Asks for the folder real runs of this document work in; null if cancelled. */
    chooseWorkdir(id: string): Promise<IpcResult<EditorDocument | null>>;
    clearWorkdir(id: string): Promise<IpcResult<EditorDocument>>;
    /** The engine's checker on this source. */
    check(source: string): Promise<IpcResult<CheckResult>>;
    /** The workflows the source can run, with their inputs and plans, or its errors. */
    compile(source: string): Promise<IpcResult<CompileResult>>;
  };
  approvals: {
    list(): Promise<IpcResult<Approval[]>>;
    /**
     * Approves or denies a request. Accepted only right after a click or key press in the
     * app's window (docs/decisions/0004); otherwise fails with `presence_required`.
     */
    decide(decision: Decision): Promise<IpcResult<DecisionResult>>;
  };
  capabilities: {
    list(): Promise<IpcResult<Capability[]>>;
    /** The tools that fit a request, best first: by words, and by meaning when the profile has an embed model. */
    search(query: ToolSearchQuery): Promise<IpcResult<ToolSearch>>;
  };
  models: {
    /** The profile's model roles, each checked against its model server. */
    list(): Promise<IpcResult<Models>>;
  };
  policy: {
    get(): Promise<IpcResult<Policy>>;
  };
  /** Cloud model providers with the person's own key (docs/desktop-app.md, "Cloud providers"). */
  memory: {
    /** The memory index (open or not, and why), its collections and the watched folders. */
    view(): Promise<IpcResult<MemoryView>>;
    items(request: MemoryItemsRequest): Promise<IpcResult<MemoryItems>>;
    search(request: MemorySearch): Promise<IpcResult<MemoryHit[]>>;
    edit(request: MemoryEdit): Promise<IpcResult<MemoryItem>>;
    /** How many items were deleted. */
    remove(request: MemoryDelete): Promise<IpcResult<number>>;
    drop(collection: string): Promise<IpcResult<null>>;
    /** Saves the collection's items as JSON Lines where the person picks; null if they cancel. */
    export(collection: string): Promise<IpcResult<MemoryExported | null>>;
    /** The folder dialog, then the folder is kept indexed. Needs a click just before; null if cancelled. */
    addWatch(): Promise<IpcResult<MemoryView | null>>;
    /** Stops keeping a folder indexed (its collection stays). Needs a click just before. */
    removeWatch(key: string): Promise<IpcResult<MemoryView>>;
  };
  /** AEL's documents (the Documents screen, decision 0025), named by id; files only on import and export. */
  docs: {
    /** Newest first; `query` matches titles. */
    list(request: DocListRequest): Promise<IpcResult<DocInfo[]>>;
    create(request: DocCreate): Promise<IpcResult<DocInfo>>;
    rename(request: DocRename): Promise<IpcResult<DocInfo>>;
    /** Deletes the document. Needs a click just before. */
    remove(id: string): Promise<IpcResult<null>>;
    /** The open dialog, then the file becomes a new document; null if the person cancels. */
    import(): Promise<IpcResult<DocInfo | null>>;
    /** The save dialog, then the document is written there as Word, PDF, Markdown or HTML; null if cancelled. */
    export(request: DocExport): Promise<IpcResult<DocExported | null>>;
    /** The tasks that changed the document, newest first. */
    history(id: string): Promise<IpcResult<DocRun[]>>;
    /** Puts back what a task changed. Needs a click just before. */
    undo(request: DocUndo): Promise<IpcResult<DocUndone>>;
    /** The person's edit, a Yjs update in base64. */
    update(request: DocUpdate): Promise<IpcResult<null>>;
    /** Follows a document live: messages arrive through onLive with the returned watchId. */
    watch(id: string): Promise<IpcResult<{ watchId: string }>>;
    unwatch(watchId: string): Promise<void>;
    onLive(listener: (message: DocLiveMessage) => void): () => void;
  };
  cloud: {
    /** Which keys are saved (never the keys), the roles, and which of them send data off this machine. */
    info(): Promise<IpcResult<CloudInfo>>;
    /** Saves a key with the OS keychain and restarts the engine with it. */
    setKey(request: CloudKey): Promise<IpcResult<CloudInfo>>;
    removeKey(provider: CloudProvider): Promise<IpcResult<CloudInfo>>;
    /** Switches a role to a cloud model, or back to this computer. Needs a click just before. */
    useRole(request: CloudUse): Promise<IpcResult<CloudInfo>>;
    onChange(listener: (info: CloudInfo) => void): () => void;
  };
  /** Web search for workflows (Settings → Web search): the provider, and the person's own keys. */
  search: {
    /** Which keys are saved (never the keys), the provider the policy names, and whether workflows may use it. */
    info(): Promise<IpcResult<SearchInfo>>;
    /** Saves a key with the OS keychain and restarts the engine with it. */
    setKey(request: SearchKey): Promise<IpcResult<SearchInfo>>;
    removeKey(provider: SearchKeyProvider): Promise<IpcResult<SearchInfo>>;
    /** Chooses the provider workflows search with, or none. Needs a click just before. */
    use(request: SearchUse): Promise<IpcResult<SearchInfo>>;
    onChange(listener: (info: SearchInfo) => void): () => void;
  };
  /** Computer use (Settings → Computer use, the overlay, the approval card; docs/decisions/0012). */
  /** Mail, calendars, contacts and notes in the person's accounts (Settings → Accounts and Email). */
  accounts: {
    info(): Promise<IpcResult<AccountsInfo>>;
    /** Adds or changes an account and its grants. Needs a click just before. */
    save(account: AccountSave): Promise<IpcResult<AccountsInfo>>;
    /** Removes an account, its grants and its saved password or sign-in. Needs a click just before. */
    remove(name: string): Promise<IpcResult<AccountsInfo>>;
    /** Google and Microsoft: signs in in the system browser and waits for it. */
    signIn(name: string): Promise<IpcResult<AccountsInfo>>;
    cancelSignIn(): Promise<IpcResult<null>>;
    signOut(name: string): Promise<IpcResult<AccountsInfo>>;
    /** The system's folder (or file) dialog; null when cancelled. */
    chooseFolder(what: FolderChoice): Promise<IpcResult<string | null>>;
    /** The daily cap and the postal address. Needs a click just before. */
    setMail(settings: MailSettings): Promise<IpcResult<AccountsInfo>>;
    /** Takes an address off the suppression list. Needs a click just before. */
    unsuppress(address: string): Promise<IpcResult<AccountsInfo>>;
    onChange(listener: (info: AccountsInfo) => void): () => void;
  };
  integrations: {
    /** API keys (never their values), MCP servers with their tools, and AEL's list of servers. */
    info(): Promise<IpcResult<IntegrationsInfo>>;
    /** Adds or changes an API key; the value goes to the key store only. Needs a click just before. */
    saveKey(save: ApiKeySave): Promise<IpcResult<IntegrationsInfo>>;
    removeKey(name: string): Promise<IpcResult<IntegrationsInfo>>;
    /** Adds or changes an MCP server and its grant. Needs a click just before. */
    saveServer(save: McpServerSave): Promise<IpcResult<IntegrationsInfo>>;
    removeServer(name: string): Promise<IpcResult<IntegrationsInfo>>;
    /** What each tool does (read, write, external, irreversible); syncs the tools again. Needs a click just before. */
    setEffects(request: { name: string; effects: Record<string, Effect> }): Promise<IpcResult<IntegrationsInfo>>;
    /** Connects and compares the server's tools with the synced ones. */
    check(name: string): Promise<IpcResult<McpCheck>>;
    /** Accepts the server's tools as they are now. Needs a click just before. */
    sync(name: string): Promise<IpcResult<IntegrationsInfo>>;
    /** Adds a server from AEL's list (a local one is installed first). Needs a click just before. */
    addFromCatalog(add: CatalogAdd): Promise<IpcResult<IntegrationsInfo>>;
    chooseFolder(): Promise<IpcResult<string | null>>;
    /** Signs in to an MCP server in the system browser and waits for it. Needs a click just before. */
    signIn(name: string): Promise<IpcResult<IntegrationsInfo>>;
    cancelSignIn(): Promise<IpcResult<null>>;
    signOut(name: string): Promise<IpcResult<IntegrationsInfo>>;
    onChange(listener: (info: IntegrationsInfo) => void): () => void;
  };
  connectors: {
    /** The services AEL has connectors for, and the accounts connected (never a secret: only whether each is saved). */
    info(): Promise<IpcResult<ConnectorsInfo>>;
    /** Adds or changes an account; secrets go to the key store and the running engine. Needs a click just before. */
    save(save: ConnectorSave): Promise<IpcResult<ConnectorsInfo>>;
    remove(name: string): Promise<IpcResult<ConnectorsInfo>>;
    /** Runs the service's check with the account. Needs a click just before. */
    test(name: string): Promise<IpcResult<ConnectorTest>>;
    /** Signs the account in with the person's developer app, in the system browser. Needs a click just before. */
    signIn(name: string): Promise<IpcResult<ConnectorsInfo>>;
    cancelSignIn(): Promise<IpcResult<null>>;
    /** Opens the service's API documentation, or where a developer app is registered, in the system browser. */
    open(service: string, page: ConnectorPage): Promise<IpcResult<null>>;
    onChange(listener: (info: ConnectorsInfo) => void): () => void;
  };
  automations: {
    info(): Promise<IpcResult<AutomationsInfo>>;
    /** Compiles a workflow file: its workflows and their inputs, and its SHA-256. */
    inspect(file: string): Promise<IpcResult<WorkflowFile>>;
    chooseWorkflow(): Promise<IpcResult<string | null>>;
    chooseFolder(): Promise<IpcResult<string | null>>;
    /** Adds or changes an automation; a new webhook's token comes back once. Needs a click just before. */
    save(request: { trigger: TriggerSave; newToken?: boolean }): Promise<IpcResult<TriggerSaved>>;
    remove(name: string): Promise<IpcResult<AutomationsInfo>>;
    /** Turns one on or off, or confirms its workflow again after an edit. Needs a click just before. */
    update(request: { name: string; on?: boolean; confirm?: boolean }): Promise<IpcResult<AutomationsInfo>>;
    runNow(name: string): Promise<IpcResult<{ runId: string }>>;
    pause(paused: boolean): Promise<IpcResult<AutomationsInfo>>;
    setOpenAtLogin(on: boolean): Promise<IpcResult<AutomationsInfo>>;
    onChange(listener: (info: AutomationsInfo) => void): () => void;
  };
  computer: {
    /** The helper's backend and permissions, the active sessions, the stop key and the model. */
    info(): Promise<IpcResult<ComputerInfo>>;
    /** Ends every session, stops the helper and cancels the runs. Needs no click first. */
    stop(): Promise<IpcResult<null>>;
    /** The part of a saved screenshot an approval targets; null when it has been deleted. */
    shot(request: ShotRequest): Promise<IpcResult<ShotView | null>>;
    /** How many days screenshots are kept. */
    setRetention(days: Retention): Promise<IpcResult<ComputerInfo>>;
    /** The key that stops computer use in any app (one of STOP_KEYS). */
    setStopKey(key: StopKey): Promise<IpcResult<ComputerInfo>>;
    /** macOS: opens the System Settings pane for a permission. */
    openPermission(pane: PermissionPane): Promise<IpcResult<null>>;
    /** Downloads the offered model for the computer role (setup's steps; then Apply in Setup). */
    addModel(): Promise<IpcResult<Progress>>;
    onChange(listener: (info: ComputerInfo) => void): () => void;
  };
  /** AEL's browser (docs/decisions/0024): Settings → Browser, and the Tasks screen's "Show the window". */
  browsing: {
    /** The browser new task windows open in, Chrome and Edge as installed, the signed-in sites, the open windows. */
    info(): Promise<IpcResult<BrowsingInfo>>;
    setChoice(choice: BrowserChoice): Promise<IpcResult<BrowsingInfo>>;
    /** Forgets a site: its cookies and what its pages stored in AEL's browser. */
    clearSite(host: string): Promise<IpcResult<BrowsingInfo>>;
    /** Forgets everything AEL's browser kept. */
    clearAll(): Promise<IpcResult<BrowsingInfo>>;
    /** Deletes AEL's profile of Chrome or Edge: every sign-in made there. Refused while a task's window uses it. */
    clearProfile(id: 'chrome' | 'edge'): Promise<IpcResult<BrowsingInfo>>;
    /** Brings a task's window forward. */
    show(runId: string): Promise<IpcResult<null>>;
    onChange(listener: (info: BrowsingInfo) => void): () => void;
  };
  /** The bar of a task's browser window (browser-bar.html): refused from any other page. */
  bar: {
    state(): Promise<IpcResult<BarState>>;
    /** The person takes the window; the task pauses at its next step. */
    takeOver(): Promise<IpcResult<null>>;
    /** Gives the window back: answers the task's question (a click on Hand back just before), or resumes it. */
    handBack(request: { note: string | null }): Promise<IpcResult<null>>;
    /** Cancels the task. */
    stop(): Promise<IpcResult<null>>;
    /** While the person has the window: open an address, go back, reload, or show another tab. */
    action(action: BarAction): Promise<IpcResult<null>>;
    onChange(listener: (state: BarState) => void): () => void;
  };
  /** First-run setup: models, Ollama and PostgreSQL (docs/desktop-app.md, "Setup"). */
  setup: {
    /** What is installed and running, and the [models] change waiting for Apply. */
    view(): Promise<IpcResult<SetupView>>;
    /** Scans the computer (the engine's doctor) and proposes plans for it. */
    proposal(): Promise<IpcResult<Proposal>>;
    /** A plan's items and sizes, given what is already installed. */
    plan(request: InstallRequest): Promise<IpcResult<Plan>>;
    /** Asks for a folder for the models; null if the person cancelled. */
    chooseModelsDir(): Promise<IpcResult<string | null>>;
    /** Starts installing; progress arrives through onProgress. */
    install(request: InstallRequest): Promise<IpcResult<Progress>>;
    pause(): Promise<IpcResult<Progress>>;
    resume(): Promise<IpcResult<Progress>>;
    cancel(): Promise<IpcResult<Progress>>;
    /** The person chose to set up later. */
    skip(): Promise<IpcResult<SetupView>>;
    /**
     * Writes the proposed [models] section into the policy. Accepted only right after a click
     * or key press in the app's window; otherwise fails with `presence_required`.
     */
    applyPolicy(): Promise<IpcResult<SetupView>>;
    /**
     * Deletes everything AEL put on this computer, then AEL closes. Needs a click or key press
     * in the app's window, like applyPolicy.
     */
    reset(): Promise<IpcResult<ResetResult>>;
    onProgress(listener: (progress: Progress) => void): () => void;
  };
  /** Sign-in (docs/desktop-app.md, "Accounts"). No token ever reaches the renderer. */
  auth: {
    view(): Promise<IpcResult<AuthView>>;
    /** Emails a sign-in link and code to `email`; AEL listens for the link meanwhile. */
    sendLink(email: string): Promise<IpcResult<AuthView>>;
    /** The code from the sign-in email. */
    verifyCode(code: string): Promise<IpcResult<AuthView>>;
    /** Stops waiting for the link. */
    cancel(): Promise<IpcResult<AuthView>>;
    /** Asks the sign-in service to confirm the session now. */
    check(): Promise<IpcResult<AuthView>>;
    /** Signs out on this computer; local data stays. */
    signOut(): Promise<IpcResult<AuthView>>;
    /**
     * Deletes the account on the sign-in service; local data stays. Needs a click or key press
     * in the app's window, like setup.reset.
     */
    deleteAccount(): Promise<IpcResult<AuthView>>;
    /** Opens a page of the website in the browser. */
    openSite(page: SitePage): Promise<IpcResult<null>>;
    onChange(listener: (view: AuthView) => void): () => void;
  };
}
