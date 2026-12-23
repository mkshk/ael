// The editor server's end of the IPC channel to the desktop app's main process
// (../common/host-protocol.ts). Free of Theia imports, so it can be tested alone; ./host-link.ts
// binds it to the process. Without the channel (the server started by hand) the server
// stays locked: the access gate refuses every request until a configuration arrives.
import {
  parseHostMessage,
  SECRETS_TIMEOUT_MS,
  MAX_PROCESSES,
  type EditorMessage,
  type EditorProcess,
  type EngineAccess,
  type HostMessage,
  type OpenTarget,
  type SecretsOp,
} from '../common/host-protocol.js';
import type { GateConfig } from './access-gate.js';
import type { Ipv6Loopback } from './loopback.js';

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

/** What the link needs from the process (injectable for tests). */
export interface Channel {
  send?: (message: EditorMessage) => void;
  on(event: 'message', listener: (raw: unknown) => void): void;
}

export class HostLinkCore {
  private gate: GateConfig | null = null;
  private engineAccess: EngineAccess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly engineListeners = new Set<(engine: EngineAccess | null) => void>();
  private readonly revealListeners = new Set<(terminalId: number) => void>();
  private processList: () => EditorProcess[] = () => [];

  constructor(private readonly channel: Channel) {
    channel.on('message', (raw) => this.receive(raw));
  }

  get connected(): boolean {
    return typeof this.channel.send === 'function';
  }

  /** The gate's configuration, once the main process has sent it. */
  gateConfig(): GateConfig | null {
    return this.gate;
  }

  engine(): EngineAccess | null {
    return this.engineAccess;
  }

  onEngine(listener: (engine: EngineAccess | null) => void): () => void {
    this.engineListeners.add(listener);
    return () => this.engineListeners.delete(listener);
  }

  /** What to answer when the app asks which terminals and tasks run. */
  provideProcesses(list: () => EditorProcess[]): void {
    this.processList = list;
  }

  onRevealTerminal(listener: (terminalId: number) => void): () => void {
    this.revealListeners.add(listener);
    return () => this.revealListeners.delete(listener);
  }

  ready(port: number, ipv6: Ipv6Loopback): void {
    this.post({ type: 'ael:ready', port, ipv6 });
  }

  open(target: OpenTarget): void {
    this.post({ type: 'ael:open', ...target });
  }

  secrets(op: SecretsOp): Promise<unknown> {
    if (!this.connected) return Promise.reject(new Error('the desktop app holds the key store, and it is not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('the desktop app did not answer the key store request'));
      }, SECRETS_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.post({ type: 'ael:secrets', id, ...op });
    });
  }

  private post(message: EditorMessage): void {
    try {
      this.channel.send?.(message);
    } catch {
      // The main process is gone; the server exits with it (it closes the channel).
    }
  }

  private receive(raw: unknown): void {
    const message: HostMessage | null = parseHostMessage(raw);
    if (!message) return;
    switch (message.type) {
      case 'ael:config':
        this.gate = { token: message.token, port: message.port };
        this.setEngine(message.engine);
        break;
      case 'ael:engine':
        this.setEngine(message.engine);
        break;
      case 'ael:secrets-reply': {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.value);
        else entry.reject(new Error(message.error));
        break;
      }
      case 'ael:processes': {
        let processes: EditorProcess[] = [];
        try {
          processes = this.processList().slice(0, MAX_PROCESSES);
        } catch {
          processes = [];
        }
        this.post({ type: 'ael:processes-reply', id: message.id, processes });
        break;
      }
      case 'ael:reveal-terminal':
        for (const listener of this.revealListeners) listener(message.terminalId);
        break;
    }
  }

  private setEngine(engine: EngineAccess | null): void {
    this.engineAccess = engine;
    for (const listener of this.engineListeners) listener(engine);
  }
}
