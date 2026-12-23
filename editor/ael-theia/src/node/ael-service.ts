// The AEL service (../common/ael-protocol.ts) as a Theia singleton; ./ael-service-core.ts holds
// the logic.
import { inject, injectable } from '@theia/core/shared/inversify';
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
  }
}
