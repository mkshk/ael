// The editor page's side of the AEL service: what the backend asks the page to do for the
// desktop app. Today one thing: show a terminal (the Servers panel's "Show output").
import { inject, injectable } from '@theia/core/shared/inversify';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import type { AelClient } from '../common/ael-protocol.js';

@injectable()
export class AelClientImpl implements AelClient {
  @inject(TerminalService) protected readonly terminals!: TerminalService;

  revealTerminal(terminalId: number): void {
    const widget = this.terminals.getByTerminalId(terminalId);
    if (widget) void this.terminals.open(widget, { mode: 'activate' });
  }
}
