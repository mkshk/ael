// The backend half of the AEL service (../common/ael-protocol.ts): the engine over HTTP with
// the editor token, which the main process hands over through the IPC link. Free of Theia
// imports, so it can be tested alone; ./ael-service.ts binds it to the link.
import { MAX_SOURCE_BYTES, type AelDiagnostic, type AelService, type CheckResult, type DryRunResult } from '../common/ael-protocol.js';
import type { EngineAccess, OpenTarget } from '../common/host-protocol.js';

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

const FINISHED = new Set(['succeeded', 'failed', 'cancelled', 'waiting']);

function diagnostics(value: unknown): AelDiagnostic[] {
  if (!Array.isArray(value)) return [];
  return value.filter((d): d is AelDiagnostic => !!d && typeof d === 'object' && typeof (d as AelDiagnostic).message === 'string');
}

function errorMessage(body: unknown, status: number): string {
  const e = (body as { error?: { message?: unknown } } | null)?.error;
  return typeof e?.message === 'string' ? e.message : `the engine answered ${status}`;
}

export class AelServiceCore implements AelService {
  constructor(
    private readonly engine: () => EngineAccess | null,
    private readonly fetch: Fetch,
    private readonly open: (target: OpenTarget) => void,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const engine = this.engine();
    if (!engine) throw Object.assign(new Error('The AEL engine is not running.'), { reason: 'no-engine' as const });
    const response = await this.fetch(`${engine.url}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${engine.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  }

  async check(source: string): Promise<CheckResult> {
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
      return { ok: false, reason: 'engine-error', message: 'This file is too large to check (over 1 MB).' };
    }
    try {
      const { status, body } = await this.call('POST', '/check', { source });
      if (status !== 200) return { ok: false, reason: 'engine-error', message: errorMessage(body, status) };
      const b = body as { ok?: unknown; diagnostics?: unknown };
      return { ok: true, valid: b.ok === true, diagnostics: diagnostics(b.diagnostics) };
    } catch (error) {
      return this.failure(error);
    }
  }

  async dryRun(source: string): Promise<DryRunResult> {
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
      return { ok: false, reason: 'invalid', message: 'This file is too large to run (over 1 MB).' };
    }
    try {
      const started = await this.call('POST', '/runs', { source, mode: 'dry_run' });
      if (started.status === 422) {
        const b = started.body as { diagnostics?: unknown };
        return { ok: false, reason: 'invalid', message: errorMessage(started.body, 422), diagnostics: diagnostics(b?.diagnostics) };
      }
      if (started.status !== 202) return { ok: false, reason: 'engine-error', message: errorMessage(started.body, started.status) };
      const runId = String((started.body as { run_id?: unknown }).run_id ?? '');
      if (!/^[0-9a-f]{12}$/.test(runId)) return { ok: false, reason: 'engine-error', message: 'the engine gave no run id' };
      for (let i = 0; i < 300; i++) {
        const { status, body } = await this.call('GET', `/runs/${runId}`);
        if (status !== 200) return { ok: false, reason: 'engine-error', message: errorMessage(body, status) };
        const run = (body as { run?: { status?: unknown; outputs?: unknown; error?: unknown } }).run ?? {};
        const state = String(run.status ?? '');
        if (FINISHED.has(state)) {
          const error = run.error && typeof run.error === 'object' ? String((run.error as { message?: unknown }).message ?? '') : null;
          return { ok: true, runId, status: state, outputs: run.outputs ?? null, error: error || null };
        }
        await this.sleep(200);
      }
      return { ok: false, reason: 'timeout', message: 'The dry run did not finish within a minute.' };
    } catch (error) {
      return this.failure(error);
    }
  }

  async openInApp(target: OpenTarget): Promise<void> {
    if (target.target === 'approvals') this.open({ target: 'approvals' });
    else if (target.target === 'workflow' && typeof target.path === 'string' && target.path.length <= 4096) this.open({ target: 'workflow', path: target.path });
  }

  private failure(error: unknown): { ok: false; reason: 'no-engine' | 'engine-error'; message: string } {
    const reason = (error as { reason?: string })?.reason === 'no-engine' ? 'no-engine' : 'engine-error';
    return { ok: false, reason, message: error instanceof Error ? error.message : String(error) };
  }
}
