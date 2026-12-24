// The coding agent's steps from its run's events (renderer/src/run/agent-steps.ts).
import { describe, expect, it } from 'vitest';
import { agentItems, keyArgument, OUTPUT_CHARS } from '../../src/renderer/src/run/agent-steps';
import type { RunEvent } from '../../src/shared/views';

let seq = 0;
const ev = (event: string, data: Record<string, unknown>): RunEvent => ({ id: `1.${seq++}`, event, data: data as RunEvent['data'] });

describe('agentItems', () => {
  it('follows each tool call: running, waiting for approval, approved, done; output streams in', () => {
    const events = [
      ev('agent_started', { node: 'work', tools: ['terminal.run'] }),
      ev('agent_turn', { node: 'work', turn: 1, action: 'call', tool: 'workspace.read', args: { path: 'a.ts' } }),
      ev('node_started', { node: 'work/tool1', call: 'workspace.read@1' }),
      ev('node_succeeded', { node: 'work/tool1' }),
      ev('agent_turn', { node: 'work', turn: 2, action: 'invalid', problem: 'it was not JSON' }),
      ev('agent_turn', { node: 'work', turn: 3, action: 'call', tool: 'terminal.run', args: { command: 'npm test' } }),
      ev('node_started', { node: 'work/tool3' }),
      ev('approval_requested', { node: 'work/tool3' }),
    ];
    let items = agentItems(events);
    expect(items.map((i) => (i.kind === 'call' ? [i.turn, i.tool, i.state] : [i.turn, 'rejected', i.problem]))).toEqual([
      [1, 'workspace.read', 'done'],
      [2, 'rejected', 'it was not JSON'],
      [3, 'terminal.run', 'waiting'],
    ]);
    events.push(
      ev('approval_granted', { node: 'work/tool3' }),
      ev('capability_log', { node: 'work/tool3', message: 'running on this computer' }),
      ev('capability_log', { node: 'work/tool3', message: 'output', output: 'PASS a\n' }),
      ev('capability_log', { node: 'work/tool3', message: 'output', output: 'PASS b\n' }),
      ev('node_succeeded', { node: 'work/tool3' }),
    );
    items = agentItems(events);
    expect(items[2]).toMatchObject({ kind: 'call', state: 'done', output: 'PASS a\nPASS b\n', args: { command: 'npm test' } });
  });

  it('marks denied and failed steps, and keeps a preview address', () => {
    const items = agentItems([
      ev('agent_turn', { node: 'work', turn: 1, action: 'call', tool: 'workspace.edit', args: { path: 'a' } }),
      ev('approval_denied', { node: 'work/tool1' }),
      ev('node_failed', { node: 'work/tool1', error: { type: 'ApprovalDenied', message: 'denied' } }),
      ev('agent_turn', { node: 'work', turn: 2, action: 'call', tool: 'git.commit', args: {} }),
      ev('node_failed', { node: 'work/tool2', error: { type: 'CapabilityError', message: 'nothing to commit' } }),
      ev('agent_turn', { node: 'work', turn: 3, action: 'call', tool: 'preview.open', args: { url: 'http://localhost:5173/' } }),
      ev('capability_log', { node: 'work/tool3', message: 'preview requested', url: 'http://localhost:5173/' }),
      ev('node_succeeded', { node: 'work/tool3' }),
    ]);
    expect(items).toMatchObject([
      { state: 'denied' },
      { state: 'failed', error: 'nothing to commit' },
      { state: 'done', preview: 'http://localhost:5173/' },
    ]);
  });

  it('takes a resumed run as one: repeated events update the same steps', () => {
    const first = [
      ev('agent_turn', { node: 'work', turn: 1, action: 'call', tool: 'workspace.edit', args: { path: 'a' } }),
      ev('node_started', { node: 'work/tool1' }),
      ev('approval_requested', { node: 'work/tool1' }),
      ev('run_finished', { status: 'waiting' }),
    ];
    const resumed = [
      ev('agent_turn', { node: 'work', turn: 1, action: 'call', tool: 'workspace.edit', args: { path: 'a' } }),
      ev('node_started', { node: 'work/tool1' }),
      ev('approval_granted', { node: 'work/tool1', stored: true }),
      ev('node_succeeded', { node: 'work/tool1' }),
    ];
    const items = agentItems([...first, ...resumed]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ state: 'done' });
  });

  it("ignores other agents' and other steps' events, and keeps only the end of long output", () => {
    const big = 'x'.repeat(OUTPUT_CHARS);
    const items = agentItems([
      ev('agent_turn', { node: 'other', turn: 1, action: 'call', tool: 'web.fetch', args: {} }),
      ev('agent_turn', { node: 'work', turn: 1, action: 'call', tool: 'terminal.run', args: { command: 'yes' } }),
      ev('capability_log', { node: 'work/turn1', message: 'model call' }),
      ev('capability_log', { node: 'work/tool1', message: 'output', output: big }),
      ev('capability_log', { node: 'work/tool1', message: 'output', output: 'END' }),
      ev('node_succeeded', { node: 'work/tool9' }),
    ]);
    expect(items).toHaveLength(1);
    const step = items[0]!;
    expect(step.kind === 'call' && step.output.length).toBe(OUTPUT_CHARS);
    expect(step.kind === 'call' && step.output.endsWith('END')).toBe(true);
  });
});

describe('keyArgument', () => {
  it('picks what each tool call is about', () => {
    expect(keyArgument('terminal.run', { command: 'npm test', cwd: '/p' })).toBe('npm test');
    expect(keyArgument('workspace.search', { query: 'parseDate', path: 'src' })).toBe('parseDate');
    expect(keyArgument('workspace.read', { path: 'src/a.ts' })).toBe('src/a.ts');
    expect(keyArgument('git.commit', { message: 'Fix it' })).toBe('Fix it');
    expect(keyArgument('preview.open', { url: 'http://localhost:3000/' })).toBe('http://localhost:3000/');
    expect(keyArgument('git.status', {})).toBeUndefined();
  });
});
