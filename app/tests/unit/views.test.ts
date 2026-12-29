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

  it('maps a run that asks the person, with a loop until and a match (ael-ir/2)', () => {
    const detail = views.toRunDetail(fixture('run-asking.json'));
    expect(detail.run).toMatchObject({ status: 'waiting', pendingApprovals: 0, error: { type: 'WaitingForAnswer', step: 'month' } });
    expect(detail.nodes.find((n) => n.path === 'month')?.state).toBe('waiting'); // WAITING_FOR_ANSWER
    const [loop, match, month] = detail.graph!.nodes;
    expect(loop).toMatchObject({ id: 'loop#1', kind: 'loop', expr: 'done' });
    expect(loop!.branches!.map((b) => [b.label, b.nodes.map((n) => n.id)])).toEqual([['body', ['tries', 'done']]]);
    expect(match).toMatchObject({ id: 'match#2', kind: 'match', expr: 'input.kind' });
    expect(match!.branches!.map((b) => [b.label, b.nodes.map((n) => n.id)])).toEqual([
      ['"a"', ['picked']],
      ['"b", "c"', ['other']],
      ['else', ['none']],
    ]);
    expect(month).toMatchObject({ id: 'month', call: { name: 'human.ask' } });
    expect(detail.questions).toEqual([
      {
        runId: 'e9eac2eea6a3',
        node: 'month',
        capability: 'human.ask',
        request: { capability: 'human.ask', kind: 'ask', multiline: false, question: 'Which month, after 3 tries?' },
        argsHash: '935b7ac9f685eb36e9d4e1058ff145fc9a69d86a94a1f1a932f5b12a75b0e69f',
        status: 'pending',
        askedAt: '2026-12-27T14:22:01.151+00:00',
      },
    ]);
    expect(detail.messages).toEqual([]);
    expect(detail.cloud).toBeUndefined();
    expect(invokeContract['runs:get'].result.parse(ok(detail))).toBeTruthy();
  });

  it('maps a task run: its messages, the cloud model and the attachments it started with; drops questions it cannot show', () => {
    const raw = fixture('run-asking.json') as Record<string, unknown> & { questions: Record<string, unknown>[] };
    raw.launch = { ...(raw.launch as object), cloud: { model: 'claude-opus-5-5', roles: ['orchestrator', 'agent'] }, grants: { files: ['/n/a.txt'], folders: [{ path: '/n/out', write: true }] } };
    raw.messages = [{ run_id: 'e9eac2eea6a3', seq: 1, text: 'Use the EU site', sent_to: null, sent_at: '2026-12-27T14:23:00Z', sent_by: 'app-user', delivered_to: 'books', delivered_at: '2026-12-27T14:23:05Z' }];
    raw.questions = [
      { ...raw.questions[0], capability: 'human.request_files@1.0.0', status: 'answered', answer: ['/n/a.txt'], note: null },
      { ...raw.questions[0], path: 'odd', status: 'expired' },
      { ...raw.questions[0], path: 'bad', args_hash: 'nope' },
    ];
    const detail = views.toRunDetail(raw);
    expect(detail.cloud).toBe('claude-opus-5-5');
    expect(detail.grants).toEqual({ files: ['/n/a.txt'], folders: [{ path: '/n/out', write: true }] });
    expect(detail.messages).toEqual([{ seq: 1, text: 'Use the EU site', at: '2026-12-27T14:23:00Z', deliveredTo: 'books', deliveredAt: '2026-12-27T14:23:05Z' }]);
    expect(detail.questions.map((q) => [q.node, q.capability, q.status, q.answer])).toEqual([['month', 'human.request_files', 'answered', ['/n/a.txt']]]);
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

  it("maps each capability's readiness, and anything unexpected to unknown", () => {
    const base = { version: '1.0.0', effect: 'read' };
    const caps = views.toCapabilities({
      capabilities: [
        { ...base, name: 'a.ready', status: { state: 'ready', reasons: [] } },
        { ...base, name: 'b.setup', requirements: { modules: ['search'] }, status: { state: 'needs_setup', reasons: ['no search provider'] } },
        { ...base, name: 'c.elsewhere', status: { state: 'unsupported', reasons: ['runs on macos, not on linux'] } },
        { ...base, name: 'd.older' },
        { ...base, name: 'e.odd', status: { state: 'on_fire', reasons: ['x'] } },
      ],
    });
    expect(caps.map((c) => c.status)).toEqual([
      { state: 'ready', reasons: [] },
      { state: 'needs_setup', reasons: ['no search provider'] },
      { state: 'unsupported', reasons: ['runs on macos, not on linux'] },
      { state: 'unknown', reasons: [] },
      { state: 'unknown', reasons: [] },
    ]);
    expect(invokeContract['capabilities:list'].result.parse(ok(caps))).toBeTruthy();
  });

  it('maps a tool search: names best first, and how they were ranked', () => {
    const found = views.toToolSearch(fixture('tool-search.json'));
    expect(found.mode).toBe('keyword');
    expect(found.results[0]).toEqual({ name: 'filesystem.move', score: expect.any(Number), matched: ['keyword'] });
    expect(found.results).toHaveLength(4);
    expect(invokeContract['capabilities:search'].result.parse(ok(found))).toBeTruthy();
    expect(() => views.toToolSearch({ mode: 'psychic', results: [] })).toThrow();
    expect(() => views.toToolSearch({ mode: 'hybrid', results: [{ name: 'x', score: 'high', matched: [] }] })).toThrow();
    const args = invokeContract['capabilities:search'].args;
    expect(args.safeParse([{ query: 'rename a file', limit: 20 }]).success).toBe(true);
    expect(args.safeParse([{ query: 'x'.repeat(501) }]).success).toBe(false);
    expect(args.safeParse([{ query: 'x', limit: 0 }]).success).toBe(false);
    expect(args.safeParse([{ query: 'x', limit: 101 }]).success).toBe(false);
    expect(args.safeParse([{ query: 'x', extra: true }]).success).toBe(false);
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

  it("keeps a workspace.edit approval's diff preview, and drops a preview it does not understand", () => {
    const base = { run_id: 'r', path: 'work/tool2', capability: 'workspace.edit@1.0.0', effect: 'write', args_hash: 'a'.repeat(64), status: 'pending', requested_at: 'now' };
    const diff = { kind: 'diff', path: 'src/a.ts', created: false, diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n', truncated: false };
    const [withDiff, strange] = views.toApprovals({ approvals: [{ ...base, preview: diff }, { ...base, path: 'work/tool3', preview: { kind: 'image', data: 'x' } }] });
    expect(withDiff!.preview).toEqual(diff);
    expect(strange!.preview).toBeUndefined();
    expect(invokeContract['approvals:list'].result.parse(ok([withDiff, strange]))).toBeTruthy();
  });

  it("keeps a coding command's preview with the changes nobody has reviewed, a new project's and a push's", () => {
    const base = { run_id: 'r', path: 'task/tool4', effect: 'write', args_hash: 'a'.repeat(64), status: 'pending', requested_at: 'now' };
    const command = {
      kind: 'command',
      command: 'npm test',
      cwd: 'site',
      where: 'host',
      rule: 'npm test',
      changes: {
        projects: ['site'],
        files: [
          { path: 'site/public/about.html', status: 'added', size: 12 },
          { path: 'site/logo.png', status: 'modified', size: 900, binary: true },
          { path: 'site/old.txt', status: 'deleted', size: 0 },
        ],
        diff: '--- /dev/null\n+++ b/site/public/about.html\n@@ -0,0 +1 @@\n+<p>About</p>\n',
        truncated: false,
        complete: true,
        digest: 'f'.repeat(64),
      },
    };
    const start = { kind: 'command', command: 'npm run dev', cwd: 'site', where: 'container node:24', keeps_running: true };
    const created = { kind: 'new_project', path: 'site', template: 'static-site', name: 'Static site', needs: 'Node.js', network: false, files: ['package.json', 'public/index.html'] };
    const push = { kind: 'push', remote: 'origin', url: 'git@github.com:me/site.git', branch: 'main', commits: ['abc1234 Add about page'] };
    const [run, dev, project, pushed] = views.toApprovals({
      approvals: [
        { ...base, capability: 'code.test@1.0.0', preview: command },
        { ...base, path: 'task/tool5', capability: 'process.start@1.0.0', preview: start },
        { ...base, path: 'task/tool1', capability: 'code.new_project@1.0.0', preview: created },
        { ...base, path: 'task/tool9', capability: 'git.push@1.0.0', effect: 'external', preview: push },
      ],
    });
    expect(run!.preview).toEqual({
      kind: 'command',
      command: 'npm test',
      cwd: 'site',
      where: 'host',
      rule: 'npm test',
      keys: [],
      keepsRunning: false,
      changes: {
        projects: ['site'],
        files: [
          { path: 'site/public/about.html', status: 'added', shownWhole: true, link: false },
          { path: 'site/logo.png', status: 'modified', shownWhole: false, link: false },
          { path: 'site/old.txt', status: 'deleted', shownWhole: true, link: false },
        ],
        diff: command.changes.diff,
        truncated: false,
        complete: true,
      },
    });
    expect(dev!.preview).toMatchObject({ kind: 'command', keepsRunning: true, changes: null, rule: null, keys: [], where: 'container node:24' });
    // A command that gets saved keys names each key and its variable on the card (decision 0026, item 4).
    const [keyed] = views.toApprovals({
      approvals: [{ ...base, capability: 'terminal.run@1.0.0', effect: 'external', preview: { kind: 'command', command: 'gh pr list', cwd: '.', where: 'host', keys: [{ name: 'github', env: 'GH_TOKEN' }] } }],
    });
    expect(keyed!.preview).toMatchObject({ kind: 'command', rule: null, keys: [{ name: 'github', env: 'GH_TOKEN' }] });
    expect(project!.preview).toEqual(created);
    expect(pushed!.preview).toEqual(push);
    expect(invokeContract['approvals:list'].result.parse(ok([run, dev, project, pushed]))).toBeTruthy();
  });

  it("shows a connector operation's request as it would be sent, without credentials (decision 0026)", () => {
    const base = { run_id: 'r', path: 'merged', capability: 'github.merge_pull_request@1.0.0', effect: 'external', args_hash: 'a'.repeat(64), status: 'pending', requested_at: 'now' };
    const raw = {
      kind: 'connector',
      service: 'github',
      title: 'GitHub',
      account: 'work',
      label: 'Work',
      operation: 'merge_pull_request',
      operation_title: 'Merge a pull request',
      effect: 'external',
      method: 'PUT',
      url: 'https://api.github.com/repos/octo/site/pulls/7/merge',
      body: '{\n  "merge_method": "squash"\n}',
    };
    const [merge, odd] = views.toApprovals({ approvals: [{ ...base, preview: raw }, { ...base, path: 'odd', preview: { ...raw, method: 'TRACE' } }] });
    expect(merge!.preview).toEqual({
      kind: 'connector',
      service: 'github',
      title: 'GitHub',
      account: 'work',
      label: 'Work',
      operation: 'merge_pull_request',
      operationTitle: 'Merge a pull request',
      effect: 'external',
      method: 'PUT',
      url: 'https://api.github.com/repos/octo/site/pulls/7/merge',
      body: raw.body,
      recipients: null,
    });
    expect(odd!.preview).toBeUndefined();
    expect(invokeContract['approvals:list'].result.parse(ok([merge, odd]))).toBeTruthy();
  });

  it("shows a mail.send approval's whole message, and what is left of the day's cap after it", () => {
    const base = { run_id: 'r', path: 'send', capability: 'mail.send@1.0.0', effect: 'external', args_hash: 'a'.repeat(64), status: 'pending', requested_at: 'now' };
    const mail = {
      kind: 'mail',
      account: 'work',
      from: 'Me <me@example.org>',
      to: ['Ada <ada@example.org>'],
      cc: [],
      bcc: ['boss@example.org'],
      subject: 'Hello',
      text: 'Hi Ada,\n\nSee you Friday.',
      marketing: false,
      reply: null,
      recipients: 2,
      left_today: 5,
      daily_limit: 20,
    };
    const event = { kind: 'event', account: 'cal', title: 'Lunch', start: '2026-12-28T12:00:00+00:00', end: '2026-12-28T13:00:00+00:00', all_day: false, location: null, calendar: null };
    const [send, create, odd] = views.toApprovals({
      approvals: [
        { ...base, preview: mail },
        { ...base, path: 'add', capability: 'calendar.create@1.0.0', preview: event },
        { ...base, path: 'odd', preview: { ...mail, to: 'ada@example.org' } },
      ],
    });
    expect(send!.preview).toEqual({
      kind: 'mail',
      account: 'work',
      from: 'Me <me@example.org>',
      to: ['Ada <ada@example.org>'],
      cc: [],
      bcc: ['boss@example.org'],
      subject: 'Hello',
      text: 'Hi Ada,\n\nSee you Friday.',
      marketing: false,
      reply: false,
      leftToday: 3,
      dailyLimit: 20,
    });
    expect(create!.preview).toEqual({ kind: 'event', account: 'cal', title: 'Lunch', start: event.start, end: event.end, allDay: false, location: null, calendar: null });
    expect(odd!.preview).toBeUndefined();
    expect(invokeContract['approvals:list'].result.parse(ok([send, create, odd]))).toBeTruthy();
  });
});

describe('editor views (from real engine answers)', () => {
  const body = (name: string) => (fixture(name) as { body: Record<string, unknown> }).body;

  it('maps a clean check', () => {
    expect(views.toCheckResult(body('check-ok.json'))).toEqual({ ok: true, diagnostics: [] });
  });

  it('maps check problems with where they end', () => {
    const result = views.toCheckResult(body('check-errors.json'));
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        code: 'W0202',
        severity: 'warning',
        message: "the result of read-only step 'flagged' is never used",
        line: 36,
        col: 5,
        endLine: 40,
        endCol: 6,
        hint: 'use it, return it in `output`, or remove the step',
      },
      { code: 'E0301', severity: 'error', message: "unknown capability 'filesystem.cpy'", line: 37, col: 11, endLine: 37, endCol: 25, hint: "did you mean 'filesystem.copy'?" },
    ]);
    expect(invokeContract['editor:check'].result.parse(ok(result))).toBeTruthy();
  });

  it('keeps a span from running backwards, and copes with an engine that sends only the start', () => {
    const [onlyStart, backwards, nowhere] = views.toDiagnostics([
      { code: 'E1', severity: 'error', message: 'm', line: 3, col: 4 },
      { code: 'E2', severity: 'fatal', message: 'm', line: 5, col: 9, end_line: 5, end_col: 2 },
      { code: 'E3', severity: 'error', message: 'm', line: 0, col: 0, end_line: 0, end_col: 0, hint: null },
    ]);
    expect(onlyStart).toMatchObject({ line: 3, col: 4, endLine: 3, endCol: 4 });
    expect(backwards).toMatchObject({ severity: 'error', endLine: 5, endCol: 9 });
    expect(nowhere).toEqual({ code: 'E3', severity: 'error', message: 'm', line: 0, col: 0, endLine: 0, endCol: 0 });
  });

  it('maps a compiled workflow with its inputs and plan', () => {
    const result = views.toCompileResult(body('compile-triage.json'));
    if (!result.ok) throw new Error('expected a compiled workflow');
    expect(result.workflows).toHaveLength(1);
    const [workflow] = result.workflows;
    expect(workflow).toMatchObject({ name: 'triage_invoices', description: 'Flag invoices above a threshold, file the rest', effect: 'write' });
    expect(workflow!.inputs).toEqual([
      { name: 'invoice', type: 'Path', kind: 'path', optional: false, required: true },
      { name: 'threshold', type: 'Float', kind: 'float', optional: false, required: false, default: '1000' },
    ]);
    expect(workflow!.plan).toContain('workflow triage_invoices');
    expect(workflow!.plan).toContain('permissions:');
    expect(invokeContract['editor:compile'].result.parse(ok(result))).toBeTruthy();
  });

  it('maps the plan as data, for the Assistant\'s plan card (a real compile answer)', () => {
    const result = views.toCompileResult(body('compile-steps.json'));
    if (!result.ok) throw new Error('expected a compiled workflow');
    const steps = result.workflows[0]!.steps!;
    expect(steps.map((s) => [s.id, s.call, s.effect, s.approval])).toEqual([
      ['text', 'document.extract_text', 'read', false],
      ['data', 'data.extract', 'read', false],
      ['flagged', 'filesystem.copy', 'write', false],
      ['filed', 'filesystem.copy', 'write', false],
    ]);
    expect(steps[0]!.needs).toEqual([{ scope: 'filesystem.read', target: 'input.invoice', literal: null, granted: 'depends' }]);
    expect(steps[2]!.needs[1]).toMatchObject({ scope: 'filesystem.write', granted: 'depends' });
    expect(invokeContract['editor:compile'].result.parse(ok(result))).toBeTruthy();
  });

  it('keeps the steps it understands and marks what the policy says', () => {
    expect(
      views.toPlanSteps([
        { id: 'send', call: 'mail.send', kind: 'capability', effect: 'irreversible', description: 'Send it', needs: [{ scope: 'mail.send', target: '"work"', literal: 'work', granted: 'missing' }], approval: true },
        { id: 'odd', effect: 'teleport' },
        { nope: true },
        { id: 'broken', needs: [{ scope: 'x', granted: 'maybe' }] },
        { id: 'totals', call: 'totals', kind: 'agent', effect: 'read', description: null, objective: 'Total each month', needs: [], approval: false },
      ]),
    ).toEqual([
      { id: 'send', call: 'mail.send', kind: 'capability', effect: 'irreversible', description: 'Send it', objective: null, needs: [{ scope: 'mail.send', target: '"work"', literal: 'work', granted: 'missing' }], approval: true },
      { id: 'odd', call: null, kind: 'call', effect: null, description: null, objective: null, needs: [], approval: null },
      { id: 'totals', call: 'totals', kind: 'agent', effect: 'read', description: null, objective: 'Total each month', needs: [], approval: false },
    ]);
  });

  it('maps a second workflow with string defaults', () => {
    const result = views.toCompileResult(body('compile-summarize.json'));
    if (!result.ok) throw new Error('expected a compiled workflow');
    expect(result.workflows[0]!.inputs.map((i) => [i.name, i.kind, i.required, i.default])).toEqual([
      ['directory', 'path', true, undefined],
      ['pattern', 'text', false, '"*.txt"'],
      ['report', 'path', false, '"out/report.md"'],
    ]);
  });

  it('maps a compile refused for the source\'s errors to its problems', () => {
    const answer = fixture('compile-errors.json') as { status: number; body: Record<string, unknown> };
    expect(answer.status).toBe(422);
    const { error, ...details } = answer.body;
    expect(error).toMatchObject({ code: 'invalid_source' });
    const result = views.toCompileErrors(details);
    expect(result).toMatchObject({ ok: false });
    expect(result.diagnostics.map((d) => d.code)).toEqual(['W0202', 'E0301']);
    expect(invokeContract['editor:compile'].result.parse(ok(result))).toBeTruthy();
    expect(views.toCompileErrors({})).toEqual({ ok: false, diagnostics: [] });
  });

  it('refuses a plan naming a workflow the IR lacks', () => {
    const answer = structuredClone(body('compile-triage.json')) as { plan: Record<string, string> };
    answer.plan.ghost = 'workflow ghost';
    expect(() => views.toCompileResult(answer)).toThrow(/did not compile \(ghost\)/);
  });

  it('maps a started run', () => {
    expect(views.toStartedRun({ run_id: 'abc', mode: 'dry_run', workflow: 'w' })).toEqual({ runId: 'abc', mode: 'dry_run', workflow: 'w' });
    expect(() => views.toStartedRun({ run_id: 'abc', mode: 'mock', workflow: 'w' })).toThrow();
  });
});
