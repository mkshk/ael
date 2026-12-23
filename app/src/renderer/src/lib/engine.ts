// The engine's status, pushed by the main process, in a small store the whole UI reads.
import { create } from 'zustand';
import type { EngineStatus } from '../../../shared/ipc';

interface EngineStore {
  status: EngineStatus | null;
  /** The engine has been ready at least once since the app started. */
  wasReady: boolean;
  set(status: EngineStatus): void;
}

export const useEngineStore = create<EngineStore>((set) => ({
  status: null,
  wasReady: false,
  set: (status) => set((s) => ({ status, wasReady: s.wasReady || status.state === 'ready' })),
}));

export const useEngineStatus = (): EngineStatus | null => useEngineStore((s) => s.status);
export const useEngineReady = (): boolean => useEngineStore((s) => s.status?.state === 'ready');

/** Starts following the engine's status. Call once, at startup. */
export function followEngineStatus(onReady: () => void): () => void {
  const { set } = useEngineStore.getState();
  let pushed = false;
  let last: string | undefined;
  const apply = (status: EngineStatus): void => {
    set(status);
    if (status.state === 'ready' && last !== 'ready') onReady();
    last = status.state;
  };
  const off = window.ael.engine.onStatus((status) => {
    pushed = true;
    apply(status);
  });
  void window.ael.engine.status().then((first) => {
    if (!pushed) apply(first);
  });
  return off;
}
