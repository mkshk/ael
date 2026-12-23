// The API the preload script exposes to the renderer as `window.ael`.
// It is the renderer's only way to reach the main process.
import type { CheckResult, CompileResult, DocumentContent, Draft, EditorDocument, StartedRun, StartRun } from './editor';
import type { AppInfo, EngineStatus, IpcResult } from './ipc';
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
} from './views';

export interface AelApi {
  app: {
    info(): Promise<AppInfo>;
    /** Opens the app's log folder in the system file manager. */
    openLogs(): Promise<void>;
    /** Opens the data folder (profiles, runs, logs) in the system file manager. */
    openDataFolder(): Promise<void>;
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
  };
  models: {
    /** The profile's model roles, each checked against its model server. */
    list(): Promise<IpcResult<Models>>;
  };
  policy: {
    get(): Promise<IpcResult<Policy>>;
  };
}
