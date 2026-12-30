// A task's progress per block, from its run's events (renderer/src/run/task-progress.ts), how the run stands for
// the person, and a form's answer as the engine checks it (run/task-answers.ts).
import { describe, expect, it } from 'vitest';
import { fieldsOf, formAnswer } from '../../src/renderer/src/run/task-answers';
import { blocksOf, hasEnded, phaseOf } from '../../src/renderer/src/run/task-progress';
import type { GraphNode, NodeRow, RunEvent } from '../../src/shared/views';

const graph: GraphNode[] = [
  { id: 'statements', kind: 'step', call: { type: 'agent', name: 'find_statements' }, deps: [], description: 'Find the statements' },
  { id: 'totals', kind: 'step', call: { type: 'agent', name: 'total_by_month' }, deps: [{ node: 'statements', kind: 'data' }] },
];
const rows: NodeRow[] = [
  { path: 'statements', kind: 'step', state: 'succeeded', attempts: 1 },
  { path: 'statements/tool1', kind: 'step', state: 'succeeded', attempts: 1 },
  { path: 'totals', kind: 'step', state: 'running', attempts: 1 },
];
let seq = 0;
const ev = (event: string, data: Record<string, unknown>): RunEvent => ({ id: `1.${seq++}`, event, data });

describe('blocksOf', () => {
  it('shows each block in the workflow’s order with its state, last line, plan, tools and revised objective', () => {
    const events = [
      ev('agent_turn', { node: 'statements', turn: 1, action: 'call', say: 'Looking in Downloads', calls: [{ tool: 'filesystem.list' }, { tool: 'filesystem.read' }] }),
      ev('agent_plan', { node: 'statements', turn: 1, steps: [{ step: 'list the folder', status: 'done' }, { step: 'read each PDF', status: 'doing' }, { step: 'x', status: 'weird' }] }),
      ev('agent_turn', { node: 'statements', turn: 2, action: 'finish', say: '  Found 3 statements  ', calls: [{ tool: 'filesystem.read' }] }),
      ev('plan_revised', { node: 'totals', objective: 'Total by month, in EUR', why: 'all statements are in EUR' }),
      ev('agent_turn', { node: 'totals', turn: 1, action: 'call', tool: 'table.sum' }),
      ev('agent_turn', { node: 'elsewhere', turn: 1, say: 'ignored' }),
    ];
    const [a, b] = blocksOf(graph, rows, events);
    expect(a).toEqual({ node: 'statements', title: 'Find the statements', state: 'succeeded', say: 'Found 3 statements', plan: [{ step: 'list the folder', status: 'done' }, { step: 'read each PDF', status: 'doing' }], tools: ['filesystem.list', 'filesystem.read'], turns: 2, revised: null, attempt: 1, retryWhy: null, checked: null, error: null, unreviewed: { count: 0, projects: [] } });
    expect(b).toMatchObject({ node: 'totals', title: 'totals', state: 'running', say: null, tools: ['table.sum'], turns: 1, revised: 'Total by month, in EUR' });
  });

  it('titles a block with its agent’s objective, and shows the block a waiting run waits in as waiting', () => {
    const agents: GraphNode[] = graph.map((n) => ({ ...n, description: undefined, objective: `Do ${n.id}` }));
    const cancelled: NodeRow[] = [
      { path: 'statements', kind: 'step', state: 'cancelled', attempts: 1 },
      { path: 'statements/turn1/human.ask', kind: 'step', state: 'waiting', attempts: 1 },
      { path: 'totals', kind: 'step', state: 'cancelled', attempts: 0 },
    ];
    expect(blocksOf(agents, cancelled, [], 'statements/turn1/human.ask').map((b) => [b.title, b.state])).toEqual([['Do statements', 'waiting'], ['Do totals', 'pending']]);
    expect(blocksOf(agents, cancelled, []).map((b) => b.state)).toEqual(['cancelled', 'cancelled']); // a run that was stopped
  });

  it('counts the changes that went in without a click in projects the task created, once each when a run repeats its events', () => {
    const free = (node: string, project: string) => ev('approval_not_needed', { node, capability: 'code.edit@1.0.0', why: 'new_project', project });
    const events = [free('totals/tool2', 'site'), free('totals/tool3', 'site'), free('totals/tool4', 'api'), free('totals/tool2', 'site'), free('nowhere/tool1', 'x')];
    const [a, b] = blocksOf(graph, rows, events);
    expect(a!.unreviewed).toEqual({ count: 0, projects: [] });
    expect(b!.unreviewed).toEqual({ count: 3, projects: ['site', 'api'] });
  });

  it('shows the latest check that sent a finish back, and which try a block is on and why the one before stopped', () => {
    const events = [
      ev('agent_check', { node: 'totals', turn: 2, check: 'files', message: 'the objective names /tmp/out.csv, which is not written yet or empty' }),
      ev('agent_check', { node: 'totals', turn: 3, check: 'review', message: 'a review of your result found: March is missing' }),
      ev('agent_check', { node: 'totals', turn: 3, check: 'other', message: 'ignored' }),
      ev('agent_check', { node: 'statements', turn: 1, check: 'paths', message: 'your result gives /t/shop, which no input or tool gave' }),
      ev('agent_check', { node: 'statements', turn: 1, check: 'tools', message: 'you are finishing without having called any of your tools' }),
    ];
    expect(blocksOf(graph, rows, events)[1]).toMatchObject({ attempt: 1, retryWhy: null, checked: { check: 'review', message: 'a review of your result found: March is missing' } });
    expect(blocksOf(graph, rows, events)[0]!.checked).toEqual({ check: 'tools', message: 'you are finishing without having called any of your tools' });
    expect(blocksOf(graph, rows, events.slice(0, 4))[0]!.checked).toEqual({ check: 'paths', message: 'your result gives /t/shop, which no input or tool gave' });
    const retried = [...events, ev('agent_retry', { node: 'totals', attempt: 2, why: 'it used its 12 turns', asked: false }), ev('agent_turn', { node: 'totals', turn: 4, attempt: 2, action: 'call', tool: 'table.sum' })];
    expect(blocksOf(graph, rows, retried)[1]).toMatchObject({ attempt: 2, retryWhy: 'it used its 12 turns', checked: null, turns: 4 });
    expect(blocksOf(graph, rows, [...retried, ev('agent_retry', { node: 'totals', attempt: 2, why: 'again' })])[1]!.retryWhy).toBe('it used its 12 turns'); // a repeated event
  });

  it('falls back to the top-level rows without a graph, and marks blocks not started as pending', () => {
    expect(blocksOf([], rows, []).map((b) => [b.node, b.state])).toEqual([['statements', 'succeeded'], ['totals', 'running']]);
    expect(blocksOf(graph, [], []).map((b) => b.state)).toEqual(['pending', 'pending']);
    expect(blocksOf(graph, [{ path: 'totals', kind: 'step', state: 'failed', attempts: 1, error: { type: 'X', message: 'no files' } }], [])[1]!.error).toBe('no files');
  });
});

describe('phaseOf', () => {
  const detail = (status: string, active: boolean, questions: string[] = [], approvals: string[] = []) => ({ run: { status, active }, questions: questions.map((s) => ({ status: s })), approvals: approvals.map((s) => ({ status: s })) });
  it('tells running, asking, approving, paused and interrupted apart, and which have ended', () => {
    expect(phaseOf(detail('running', true))).toBe('running');
    expect(phaseOf(detail('running', false))).toBe('interrupted'); // the engine stopped while it ran
    expect(phaseOf(detail('waiting', false, ['pending']))).toBe('asking');
    expect(phaseOf(detail('waiting', false, ['answered'], ['pending']))).toBe('approving');
    expect(phaseOf(detail('waiting', false, ['answered']))).toBe('paused');
    expect(phaseOf(detail('succeeded', false))).toBe('succeeded');
    expect(phaseOf(detail('nonsense', false))).toBe('failed');
    expect(['running', 'asking', 'paused', 'interrupted'].map((p) => hasEnded(p as never))).toEqual([false, false, false, false]);
    expect(['succeeded', 'failed', 'cancelled'].map((p) => hasEnded(p as never))).toEqual([true, true, true]);
  });
});

describe('formAnswer', () => {
  it('sends numbers as numbers, yes or no as true or false, empty optional fields as null, and names what is missing', () => {
    const fields = [
      { name: 'total', kind: 'number', label: 'Total', required: true, choices: [] },
      { name: 'paid', kind: 'yes_no', label: 'Paid', required: true, choices: [] },
      { name: 'note', kind: 'long_text', label: 'Note', required: false, choices: [] },
      { name: 'due', kind: 'date', label: 'Due', required: true, choices: [] },
    ];
    expect(formAnswer(fields, { total: ' 12.5 ', paid: 'no', due: '2026-12-31' })).toEqual({ answer: { total: 12.5, paid: false, note: null, due: '2026-12-31' }, problems: [] });
    expect(formAnswer(fields, { total: 'twelve', paid: 'yes' }).problems).toEqual(['Total', 'Due']);
    expect(fieldsOf([{ name: 'a', kind: 'choice', choices: ['x', 2, 'y'] }, { label: 'no name' }, 'odd', { name: 'b', required: false }])).toEqual([
      { name: 'a', kind: 'choice', label: 'a', required: true, choices: ['x', 'y'] },
      { name: 'b', kind: 'text', label: 'b', required: false, choices: [] },
    ]);
  });
});
