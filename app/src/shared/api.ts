// The API the preload script exposes to the renderer as `window.ael`.
// It is the renderer's only way to reach the main process.
import type { AppInfo, EngineStatus } from './ipc';

export interface AelApi {
  app: {
    info(): Promise<AppInfo>;
    /** Opens the app's log folder in the system file manager. */
    openLogs(): Promise<void>;
  };
  engine: {
    status(): Promise<EngineStatus>;
    /** Stops the engine and starts it again; clears a "failed" state. */
    restart(): Promise<EngineStatus>;
    /** Calls `listener` on every status change. Returns a function that unsubscribes. */
    onStatus(listener: (status: EngineStatus) => void): () => void;
  };
}
