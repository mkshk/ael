// The API the preload script exposes to the renderer as `window.ael`.
// It is the renderer's only way to reach the main process.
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
