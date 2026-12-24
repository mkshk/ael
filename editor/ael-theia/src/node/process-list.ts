// The terminals and tasks the editor runs, for the desktop app's Servers panel: the app looks for
// listening ports among their descendants (app/src/main/workspace/servers.ts). Theia's own helper
// processes (extension hosts, watchers) are not in this list, so their ports never show.
import { injectable } from '@theia/core/shared/inversify';
import { ProcessManager } from '@theia/process/lib/node/process-manager';
import type { EditorProcess } from '../common/host-protocol.js';

@injectable()
export class AelProcessManager extends ProcessManager {
  /** Every registered process that has an OS process id, with Theia's id for it. */
  list(): EditorProcess[] {
    const out: EditorProcess[] = [];
    for (const [terminalId, process] of this.processes) {
      let pid = 0;
      try {
        pid = process.pid;
      } catch {
        pid = 0;
      }
      if (Number.isSafeInteger(pid) && pid > 0) out.push({ terminalId, pid });
    }
    return out;
  }
}
