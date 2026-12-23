// The AEL service the editor's frontend calls on its backend (JSON-RPC over Theia's websocket).
// The backend reaches the engine with the editor token, which allows checking, compiling and
// dry runs, never real runs, approvals or policy changes (engine/docs/SERVE.md, "Tokens").
import type { OpenTarget } from './host-protocol.js';

export const AEL_SERVICE_PATH = '/services/ael';
export const AelService = Symbol('AelService');

/** As `ael check --json` gives it: 1-based lines and columns, exclusive end; 0 means "no place". */
export interface AelDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  line: number;
  col: number;
  end_line: number;
  end_col: number;
  hint: string | null;
}

export type CheckResult =
  | { ok: true; valid: boolean; diagnostics: AelDiagnostic[] }
  | { ok: false; reason: 'no-engine' | 'engine-error'; message: string };

export type DryRunResult =
  | { ok: true; runId: string; status: string; outputs: unknown; error: string | null }
  | { ok: false; reason: 'no-engine' | 'invalid' | 'engine-error' | 'timeout'; message: string; diagnostics?: AelDiagnostic[] };

export interface AelService {
  /** Diagnostics for an .ael document's text. */
  check(source: string): Promise<CheckResult>;
  /** Runs the workflow on synthesized results that touch nothing (engine dry run). */
  dryRun(source: string): Promise<DryRunResult>;
  /** Asks the desktop app to show something: the approvals inbox, or a workflow ready to run. */
  openInApp(target: OpenTarget): Promise<void>;
}

/** What the backend calls on the editor page. */
export interface AelClient {
  /** Shows the terminal with this id (the desktop app's Servers panel, "Show output"). */
  revealTerminal(terminalId: number): void;
}

/** Source larger than this is not sent to the engine (its request limit is 4 MiB). */
export const MAX_SOURCE_BYTES = 1024 * 1024;
