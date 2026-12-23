// The AEL extension's backend: the access gate (with the IPv6 loopback), the key store, the login
// shell's PATH, the AEL service and the link to the desktop app (docs/decisions/0002-editor-integration.md).
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { ContainerModule, inject, injectable } from '@theia/core/shared/inversify';
import { ConnectionHandler, RpcConnectionHandler } from '@theia/core/lib/common/messaging';
import { KeyStoreService } from '@theia/core/lib/common/key-store';
import { BackendApplicationContribution, EarlyExpressMiddleware } from '@theia/core/lib/node/backend-application';
import { WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { ShellEnvironmentServerImpl } from '@theia/core/lib/node/shell-environment';
import { AEL_SERVICE_PATH, AelService } from '../common/ael-protocol.js';
import { checkRequest, checkUpgrade } from './access-gate.js';
import { AelServiceImpl } from './ael-service.js';
import { HostLink } from './host-link.js';
import { AelKeyStoreService } from './key-store.js';
import { listenIpv6Loopback } from './loopback.js';
import { AelShellEnvironmentServer } from './shell-environment.js';

type Middleware = (req: IncomingMessage & { path?: string }, res: { status(code: number): { type(t: string): { send(body: string): void } } }, next: () => void) => void;

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? undefined : value;
}

@injectable()
export class AccessGate implements BackendApplicationContribution {
  @inject(HostLink) protected readonly link!: HostLink;
  @inject(EarlyExpressMiddleware) protected readonly early!: EarlyExpressMiddleware;

  initialize(): void {
    const gate: Middleware = (req, res, next) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const decision = checkRequest(this.link.gateConfig(), {
        method: req.method ?? 'GET',
        path,
        host: header(req, 'host'),
        cookie: header(req, 'cookie'),
        origin: header(req, 'origin'),
        secFetchSite: header(req, 'sec-fetch-site'),
      });
      if (decision.allow) {
        next();
        return;
      }
      res.status(decision.status).type('text/plain').send(`${decision.reason}\n`);
    };
    // Runs before Theia's static files and every other route (see EarlyExpressMiddleware).
    (this.early.handlers as unknown[]).unshift(gate);
  }

  async onStart(server: Server): Promise<void> {
    const address = server.address() as AddressInfo | null;
    if (!address || typeof address !== 'object') return;
    const { result } = await listenIpv6Loopback(server, address.port);
    this.link.ready(address.port, result);
  }
}

@injectable()
export class UpgradeGate implements WsRequestValidatorContribution {
  @inject(HostLink) protected readonly link!: HostLink;

  allowWsUpgrade(request: IncomingMessage): boolean {
    return checkUpgrade(this.link.gateConfig(), {
      host: header(request, 'host'),
      cookie: header(request, 'cookie'),
      origin: header(request, 'origin'),
    });
  }
}

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
  bind(HostLink).toSelf().inSingletonScope();
  bind(AccessGate).toSelf().inSingletonScope();
  bind(BackendApplicationContribution).toService(AccessGate);
  bind(UpgradeGate).toSelf().inSingletonScope();
  bind(WsRequestValidatorContribution).toService(UpgradeGate);

  rebind(ShellEnvironmentServerImpl).to(AelShellEnvironmentServer).inSingletonScope();

  bind(AelKeyStoreService).toSelf().inSingletonScope();
  rebind(KeyStoreService).toService(AelKeyStoreService);

  bind(AelServiceImpl).toSelf().inSingletonScope();
  bind(AelService).toService(AelServiceImpl);
  bind(ConnectionHandler)
    .toDynamicValue((ctx) => new RpcConnectionHandler(AEL_SERVICE_PATH, () => ctx.container.get<AelServiceImpl>(AelService)))
    .inSingletonScope();
});
