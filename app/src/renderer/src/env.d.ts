import type { AelApi } from '../../shared/api';

declare global {
  interface Window {
    /** The preload bridge: the renderer's only way to reach the main process. */
    readonly ael: AelApi;
  }
}

export {};
