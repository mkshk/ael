// The link between the Workspace editor's backend and the AEL desktop app's main process.
//
// The main process starts the editor server (the Theia backend, on the bundled Node.js) as a
// child process with a Node IPC channel. Everything secret travels over that channel, never in
// the environment or on the command line: the editor server's environment is inherited by
// every terminal and task it starts, and other local programs can read process arguments.
//
// Both sides treat the other's messages as untrusted input and check their shape. The
// desktop app keeps its own copy of these definitions (app/src/main/workspace/protocol.ts).

/** The engine, as the editor may use it: its URL and the editor token (check, compile, dry runs). */
export interface EngineAccess {
  url: string;
  token: string;
}

/** main -> editor server. */
export type HostMessage =
  | {
      type: 'ael:config';
      /** The access token the editor's pages present in the `ael-workspace` cookie. */
      token: string;
      /** The port the server listens on; requests must name `localhost:<port>`. */
      port: number;
      engine: EngineAccess | null;
    }
  | { type: 'ael:engine'; engine: EngineAccess | null }
  | { type: 'ael:secrets-reply'; id: number; ok: true; value: unknown }
  | { type: 'ael:secrets-reply'; id: number; ok: false; error: string }
  /** Which terminals and tasks run, so the app can find the servers they started. */
  | { type: 'ael:processes'; id: number }
  /** Show this terminal in the editor (the Servers panel's "Show output"). */
  | { type: 'ael:reveal-terminal'; terminalId: number };

/** A terminal or task the editor runs: Theia's id for it (a terminal widget's terminalId) and its OS process id. */
export interface EditorProcess {
  terminalId: number;
  pid: number;
}

/** At most this many in one reply. */
export const MAX_PROCESSES = 256;

/** What the editor's key store asks the main process to do (Theia's KeyStoreService). */
export type SecretsOp =
  | { op: 'set'; service: string; account: string; password: string }
  | { op: 'get'; service: string; account: string }
  | { op: 'delete'; service: string; account: string }
  | { op: 'find'; service: string }
  | { op: 'credentials'; service: string }
  | { op: 'keys'; service: string };

/** Where an AEL command asks the desktop app to take the person. */
export type OpenTarget =
  | { target: 'approvals' }
  /** Open an .ael file of the workspace in the app's AEL editor, where Run is a click in the app. */
  | { target: 'workflow'; path: string };

/** editor server -> main. */
export type EditorMessage =
  /** ipv6: whether the server also took [::1]:<port> (see node/loopback.ts). */
  | { type: 'ael:ready'; port: number; ipv6: 'bound' | 'none' | 'in-use' }
  | ({ type: 'ael:secrets'; id: number } & SecretsOp)
  | ({ type: 'ael:open' } & OpenTarget)
  | { type: 'ael:processes-reply'; id: number; processes: EditorProcess[] };

export const COOKIE_NAME = 'ael-workspace';

/** How long secret requests wait for the main process. */
export const SECRETS_TIMEOUT_MS = 10_000;

const isString = (v: unknown, max = 4096): v is string => typeof v === 'string' && v.length <= max;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function isEngine(v: unknown): v is EngineAccess | null {
  if (v === null) return true;
  if (typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return isString(e.url, 256) && /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(e.url) && isString(e.token, 512) && e.token.length >= 32;
}

/** A message from the main process, or null if it is not one we know. */
export function parseHostMessage(raw: unknown): HostMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  switch (m.type) {
    case 'ael:config':
      if (!isString(m.token, 512) || m.token.length < 32) return null;
      if (typeof m.port !== 'number' || !Number.isInteger(m.port) || m.port < 1024 || m.port > 65535) return null;
      if (!isEngine(m.engine)) return null;
      return { type: 'ael:config', token: m.token, port: m.port, engine: m.engine };
    case 'ael:engine':
      return isEngine(m.engine) ? { type: 'ael:engine', engine: m.engine } : null;
    case 'ael:secrets-reply':
      if (typeof m.id !== 'number' || !Number.isInteger(m.id)) return null;
      if (m.ok === true) return { type: 'ael:secrets-reply', id: m.id, ok: true, value: m.value };
      if (m.ok === false && isString(m.error)) return { type: 'ael:secrets-reply', id: m.id, ok: false, error: m.error };
      return null;
    case 'ael:processes':
      return isCount(m.id) ? { type: 'ael:processes', id: m.id } : null;
    case 'ael:reveal-terminal':
      return isCount(m.terminalId) ? { type: 'ael:reveal-terminal', terminalId: m.terminalId } : null;
    default:
      return null;
  }
}
