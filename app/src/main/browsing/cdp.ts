// One page's Chrome DevTools Protocol connection (decision 0024): Electron's `webContents.debugger` for AEL's own
// browser, or a session on the pipe to Chrome or Edge (./chrome.ts). The tab (./tab.ts) speaks only this.
import type { WebContents } from 'electron';

export type CdpListener = (method: string, params: Record<string, unknown>) => void;

export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Every event of the page; returns a function that stops listening. */
  on(listener: CdpListener): () => void;
  detach(): void;
}

export class CdpError extends Error {
  constructor(
    readonly method: string,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

/** The protocol over Electron's debugger for these contents; attaches now. */
export function electronCdp(contents: Pick<WebContents, 'debugger'>): Cdp {
  const dbg = contents.debugger;
  if (!dbg.isAttached()) dbg.attach('1.3');
  const listeners = new Set<CdpListener>();
  const onMessage = (_event: unknown, method: string, params: unknown): void => {
    for (const l of listeners) l(method, (params ?? {}) as Record<string, unknown>);
  };
  dbg.on('message', onMessage);
  return {
    async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      try {
        return (await dbg.sendCommand(method, params)) as T;
      } catch (error) {
        throw new CdpError(method, error instanceof Error ? error.message : String(error));
      }
    },
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    detach() {
      listeners.clear();
      dbg.removeListener('message', onMessage);
      try {
        if (dbg.isAttached()) dbg.detach();
      } catch {
        // the contents are gone
      }
    },
  };
}
