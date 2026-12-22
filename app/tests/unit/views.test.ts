import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as views from '../../src/main/engine/views';
import { invokeContract } from '../../src/shared/ipc';

const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'engine', name), 'utf8'));
const ok = <T>(value: T) => ({ ok: true as const, value });

describe('engine views (from real engine answers)', () => {
  it('maps the run list', () => {
    const runs = views.toRunList(fixture('runs.json'));
    expect(runs[0]).toMatchObject({ workflow: 'triage_invoices', status: 'waiting', mode: 'run', creator: 'app', pendingApprovals: 1, active: false });
    expect(runs[0]!.error).toEqual({ type: 'WaitingForApproval', message: 'waiting for approval of flagged', step: 'flagged' });
    expect(invokeContract['runs:list'].result.parse(ok(runs))).toBeTruthy();
  });

  it('maps a waiting run with its graph, node states and approval', () => {
    const detail = views.toRunDetail(fixture('run-waiting.json'));
    expect(detail.run.pendingApprovals).toBe(1);
    expect(detail.nodes.map((n) => [n.path, n.state])).toEqual([
      ['text', 'succeeded'],
      ['data', 'succeeded'],
      ['if#1', 'cancelled'],
      ['flagged', 'waiting'],
      ['filed', 'skipped'],
    ]);
    expect(detail.approvals[0]).toMatchObject({ node: 'flagged', capability: 'filesystem.copy@1.0.0', effect: 'write', args: { to: 'out/reviewed/ACME-acme-2026-11.txt' } });
    const graph = detail.graph!;
    expect(graph.inputs).toEqual([
      { name: 'invoice', type: 'Path', required: true },
      { name: 'threshold', type: 'Float', required: false, default: '1000' },
    ]);
    expect(graph.outputs[0]).toEqual({ name: 'needs_review', type: 'Bool', expr: 'data.total > input.threshold' });
    const [text, data, cond] = graph.nodes;
    expect(text).toMatchObject({ id: 'text', call: { type: 'capability', name: 'document.extract_text', version: '1.0.0' }, effect: 'read', args: { path: 'input.invoice', max_pages: '200' } });
    expect(data!.verify).toEqual([{ expect: 'data.total >= 0', message: 'an invoice total cannot be negative' }]);
    expect(cond).toMatchObject({ kind: 'if', expr: 'data.total > input.threshold and data.currency == "USD"' });
    expect(cond!.branches!.map((b) => [b.label, b.nodes.map((n) => n.id)])).toEqual([
      ['then', ['flagged']],
      ['else', ['filed']],
    ]);
    expect(invokeContract['runs:get'].result.parse(ok(detail))).toBeTruthy();
  });

  it('maps a dry run with a loop', () => {
    const detail = views.toRunDetail(fixture('run-dry.json'));
    expect(detail.run.mode).toBe('dry_run');
    const loop = detail.graph!.nodes.find((n) => n.kind === 'foreach')!;
    expect(loop.branches).toEqual([{ label: 'body', nodes: [expect.objectContaining({ id: 'text' })] }]);
    expect(loop.var).toBeTruthy();
    expect(invokeContract['runs:get'].result.parse(ok(detail))).toBeTruthy();
  });

  it('maps a finished run with outputs', () => {
    const detail = views.toRunDetail(fixture('run-done.json'));
    expect(detail.run.status).toBe('succeeded');
    expect(detail.outputs).toEqual({ needs_review: true });
    expect(detail.graph).toBeUndefined(); // fetched without ?ir=1
  });

  it('maps approvals, capabilities and the policy', () => {
    expect(views.toApprovals(fixture('approvals.json'))[0]).toMatchObject({ node: 'flagged', status: 'pending' });
    const caps = views.toCapabilities(fixture('capabilities.json'));
    expect(caps).toHaveLength(19);
    expect(caps.find((c) => c.name === 'filesystem.copy')).toMatchObject({
      displayName: 'Copy file',
      category: 'files',
      icon: 'copy',
      effect: 'write',
      scopes: ['filesystem.read', 'filesystem.write'],
      tool: false,
    });
    expect(caps.find((c) => c.name === 'llm.generate')!.modules).toEqual(['models']);
    expect(invokeContract['capabilities:list'].result.parse(ok(caps))).toBeTruthy();
    const policy = views.toPolicy(fixture('policy.json'));
    expect(policy.describe).toContain('approval required for: filesystem.copy, filesystem.write');
    expect(policy.problem).toBeUndefined();
  });

  it('maps model roles and their problems', () => {
    const models = views.toModels({
      roles: [
        { name: 'default', model: 'qwen3:8b', provider: 'ollama', url: 'http://127.0.0.1:11434', describe: 'x', available: true },
        { name: 'big', model: 'llama', provider: 'ollama', url: 'http://127.0.0.1:1', available: false, problem: { type: 'ModelUnavailable', message: 'connection refused' } },
      ],
      allow_remote: false,
    });
    expect(models.roles[1]).toMatchObject({ available: false, problem: 'ModelUnavailable: connection refused' });
    expect(invokeContract['models:list'].result.parse(ok(models))).toBeTruthy();
  });

  it('turns a malformed answer into bad_response, and an unknown effect into the most guarded one', () => {
    expect(() => views.toRunList({ runs: [{ run_id: 1 }] })).toThrow(expect.objectContaining({ code: 'bad_response' }));
    const [approval] = views.toApprovals({
      approvals: [{ run_id: 'r', path: 'p', capability: 'x@1', effect: 'teleport', args_hash: 'a'.repeat(64), status: 'pending', requested_at: 'now' }],
    });
    expect(approval!.effect).toBe('irreversible');
  });
});
