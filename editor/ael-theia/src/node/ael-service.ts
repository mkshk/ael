// The AEL service (../common/ael-protocol.ts) as a Theia singleton; ./ael-service-core.ts holds
// the logic. It also passes the desktop app's "show this terminal" on to the editor pages.
import { inject, injectable } from '@theia/core/shared/inversify';
import type { AelClient } from '../common/ael-protocol.js';
import { AelServiceCore } from './ael-service-core.js';
import { HostLink } from './host-link.js';

@injectable()
export class AelServiceImpl extends AelServiceCore {
  constructor(@inject(HostLink) link: HostLink) {
    super(
      () => link.engine(),
      (url, init) => fetch(url, init),
      (target) => link.open(target),
    );
    link.onRevealTerminal((terminalId) => {
      for (const client of this.clients) {
        try {
          client.revealTerminal(terminalId);
        } catch {
          // That page has gone.
        }
      }
    });
  }

  private readonly clients = new Set<AelClient>();

  /** An editor page connected; returns what to call when it disconnects. */
  addClient(client: AelClient): () => void {
    this.clients.add(client);
    return () => this.clients.delete(client);
  }
}
