import { describe, expect, it } from 'vitest';
import type { OpenTarget } from '../src/common/host-protocol.js';
import { AelServiceCore, type Fetch } from '../src/node/ael-service-core.js';

const engine = { url: 'http://127.0.0.1:7000', token: 'e'.repeat(43) };

function service(answers: { status: number; body: unknown }[], access: typeof engine | null = engine) {
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const opened: OpenTarget[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const answer = answers.shift() ?? { status: 500, body: null };
    return { status: answer.status, json: async () => answer.body };
  };
  const svc = new AelServiceCore(() => access, fetch, (t) => void opened.push(t), async () => {});
  return { svc, calls, opened };
}

const diagnostic = { code: 'E0301', severity: 'error', message: 'unknown tool', line: 3, col: 7, end_line: 3, end_col: 22, hint: null };

describe('the AEL service (the engine, with the editor token)', () => {
  it('checks a document', async () => {
    const t = service([{ status: 200, body: { ok: false, diagnostics: [diagnostic, { junk: true }] } }]);
    expect(await t.svc.check('workflow x {}')).toEqual({ ok: true, valid: false, diagnostics: [diagnostic] });
    expect(t.calls).toEqual([
      {
        url: 'http://127.0.0.1:7000/v1/check',
        method: 'POST',
        headers: { authorization: `Bearer ${engine.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'workflow x {}' }),
      },
    ]);
  });

  it('says when the engine is not running or answers an error', async () => {
    expect(await service([], null).svc.check('x')).toEqual({ ok: false, reason: 'no-engine', message: 'The AEL engine is not running.' });
    expect(await service([{ status: 401, body: { error: { message: 'bad token' } } }]).svc.check('x')).toEqual({
      ok: false,
      reason: 'engine-error',
      message: 'bad token',
    });
    expect(await service([{ status: 500, body: null }]).svc.check('x')).toMatchObject({ message: 'the engine answered 500' });
  });

  it('does not send a document over 1 MB', async () => {
    const t = service([]);
    expect(await t.svc.check('x'.repeat(1024 * 1024 + 1))).toMatchObject({ ok: false, message: /too large/ });
    expect(await t.svc.dryRun('x'.repeat(1024 * 1024 + 1))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(t.calls).toEqual([]);
  });

  it('dry-runs a workflow and waits for it to finish', async () => {
    const t = service([
      { status: 202, body: { run_id: '0123456789ab' } },
      { status: 200, body: { run: { status: 'running' } } },
      { status: 200, body: { run: { status: 'succeeded', outputs: { total: 3 } } } },
    ]);
    expect(await t.svc.dryRun('workflow x {}')).toEqual({ ok: true, runId: '0123456789ab', status: 'succeeded', outputs: { total: 3 }, error: null });
    expect(t.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://127.0.0.1:7000/v1/runs',
      'GET http://127.0.0.1:7000/v1/runs/0123456789ab',
      'GET http://127.0.0.1:7000/v1/runs/0123456789ab',
    ]);
    expect(JSON.parse(t.calls[0]!.body!)).toEqual({ source: 'workflow x {}', mode: 'dry_run' });
  });

  it('reports an invalid workflow, and an engine that gives no proper run id', async () => {
    expect(await service([{ status: 422, body: { error: { message: 'invalid' }, diagnostics: [diagnostic] } }]).svc.dryRun('x')).toEqual({
      ok: false,
      reason: 'invalid',
      message: 'invalid',
      diagnostics: [diagnostic],
    });
    const t = service([{ status: 202, body: { run_id: '../../v1/policy' } }]);
    expect(await t.svc.dryRun('x')).toMatchObject({ ok: false, message: 'the engine gave no run id' });
    expect(t.calls).toHaveLength(1);
  });

  it('asks the app to open only the two known places', async () => {
    const t = service([]);
    await t.svc.openInApp({ target: 'approvals' });
    await t.svc.openInApp({ target: 'workflow', path: '/w/a.ael' });
    await t.svc.openInApp({ target: 'settings' } as unknown as OpenTarget);
    await t.svc.openInApp({ target: 'workflow', path: 'x'.repeat(5000) });
    expect(t.opened).toEqual([{ target: 'approvals' }, { target: 'workflow', path: '/w/a.ael' }]);
  });
});
