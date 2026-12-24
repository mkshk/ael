// The coding agent's steps, from its run's events (engine/docs/EVENTS.md): each tool call the
// agent made, its state, a command's streamed output, and a preview it asked for. Pure, so unit
// tests run in Node.
//
// A resumed run executes again and repeats the earlier events (restored steps finish at once),
// so steps are keyed by their node and the latest event wins.
import type { RunEvent } from '../../../shared/views';

export type StepState = 'running' | 'waiting' | 'done' | 'failed' | 'denied' | 'cancelled';

export interface AgentStep {
  kind: 'call';
  /** The step's node, e.g. work/tool3. */
  node: string;
  turn: number;
  tool: string;
  /** The arguments, with long strings shortened by the engine. */
  args: Record<string, unknown>;
  state: StepState;
  /** A command's output as it streamed (the last OUTPUT_CHARS characters). */
  output: string;
  error?: string;
  /** The address a preview.open call asked for. */
  preview?: string;
}

export interface AgentNote {
  kind: 'rejected';
  turn: number;
  problem: string;
}

export type AgentItem = AgentStep | AgentNote;

export const OUTPUT_CHARS = 20_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The items of the agent at `agentNode` (the workflow's step), in turn order. */
export function agentItems(events: readonly RunEvent[], agentNode = 'work'): AgentItem[] {
  const steps = new Map<string, AgentStep>();
  const notes = new Map<number, AgentNote>();
  const prefix = `${agentNode}/tool`;
  for (const { event, data } of events) {
    const node = str(data.node);
    if (event === 'agent_turn') {
      if (node !== agentNode || typeof data.turn !== 'number') continue;
      const tool = str(data.tool);
      const problem = str(data.problem);
      if (problem) notes.set(data.turn, { kind: 'rejected', turn: data.turn, problem });
      else if (tool) {
        const key = `${prefix}${data.turn}`;
        const before = steps.get(key);
        steps.set(key, { kind: 'call', node: key, turn: data.turn, tool, args: isRecord(data.args) ? data.args : {}, state: before?.state ?? 'running', output: before?.output ?? '' });
        notes.delete(data.turn);
      }
      continue;
    }
    if (!node?.startsWith(prefix)) continue;
    const step = steps.get(node);
    if (!step) continue;
    switch (event) {
      case 'node_started':
      case 'approval_granted':
        step.state = 'running';
        delete step.error;
        break;
      case 'approval_requested':
      case 'approval_pending':
        step.state = 'waiting';
        break;
      case 'approval_denied':
        step.state = 'denied';
        break;
      case 'node_succeeded':
        step.state = 'done';
        break;
      case 'node_failed': {
        const error = isRecord(data.error) ? data.error : {};
        if (error.type === 'ApprovalDenied') step.state = 'denied';
        else {
          step.state = 'failed';
          step.error = str(error.message) ?? '';
        }
        break;
      }
      case 'node_cancelled':
        step.state = 'cancelled';
        break;
      case 'capability_log': {
        const output = str(data.output);
        if (data.message === 'output' && output !== undefined) {
          const joined = step.output + output;
          step.output = joined.length > OUTPUT_CHARS ? joined.slice(joined.length - OUTPUT_CHARS) : joined;
        } else if (data.message === 'preview requested' && str(data.url)) {
          step.preview = str(data.url);
        }
        break;
      }
    }
  }
  return [...steps.values(), ...notes.values()].sort((a, b) => a.turn - b.turn);
}

/** The argument that says what a call is about, for its one-line label. */
export function keyArgument(tool: string, args: Record<string, unknown>): string | undefined {
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = args[name];
      if (typeof value === 'string' && value) return value;
    }
    return undefined;
  };
  switch (tool) {
    case 'terminal.run':
      return pick('command');
    case 'workspace.search':
      return pick('query');
    case 'git.commit':
      return pick('message');
    case 'preview.open':
    case 'web.fetch':
      return pick('url');
    case 'git.diff':
      return pick('path');
    default:
      return pick('path', 'folder');
  }
}
