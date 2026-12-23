// The process's IPC channel to the desktop app's main process, as a Theia singleton
// (./host-link-core.ts holds the logic).
import { injectable } from '@theia/core/shared/inversify';
import { HostLinkCore } from './host-link-core.js';

/** The process-wide link, bound as a singleton in the backend module. */
@injectable()
export class HostLink extends HostLinkCore {
  constructor() {
    super({
      send: typeof process.send === 'function' ? (message) => process.send?.(message) : undefined,
      on: (event, listener) => process.on(event, listener),
    });
    // The app keeps the channel open for as long as it wants the server; when it closes (the
    // app quit, or crashed), the server goes too, with its terminals.
    process.on('disconnect', () => process.exit(0));
  }
}
