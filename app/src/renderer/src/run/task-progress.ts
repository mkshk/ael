// A task's progress per block, from its run's events (engine docs/EVENTS.md, TASKS.md): what each loop agent
// last said to the person, its plan checklist, the tools it used, and a revised objective. Pure, so unit tests
// run in Node. A resumed run repeats earlier events, so the latest event of each kind wins.
import type { GraphNode, NodeRow, NodeState, RunEvent } from '../../../shared/views';

export type PlanStatus = 'todo' | 'doing' | 'done' | 'dropped';

export interface BlockProgress {
  /** The block's step, as the workflow names it. */
  node: string;
  /** What it is for: the step's description, or its objective once replanning revised it. */
  title: string;
  state: NodeState;
  /** Its latest line for the person (a loop agent's `say`). */
  say: string | null;
  plan: { step: string; status: PlanStatus }[];
  /** The tools it called, in the order first used. */
  tools: string[];
  turns: number;
  /** The objective replanning gave it, if any. */
  revised: string | null;
  /** Which try it is on (decision 0028): 1, or 2 once a try ended without a result and it was tried again. */
  attempt: number;
  /** Why the try before stopped, when it is on another. */
  retryWhy: string | null;
  /** The latest check that sent a finish back to be fixed: the files its objective names, the paths in its result, its links, its tools left uncalled, or a review. */
  checked: { check: 'files' | 'paths' | 'links' | 'tools' | 'review'; message: string } | null;
  error: string | null;
  /** Changes that went in without a click, in projects the task created (decision 0023): their projects and count. */
  unreviewed: { count: number; projects: string[] };
}

const PLAN_STATUS = new Set<PlanStatus>(['todo', 'doing', 'done', 'dropped']);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The blocks of a run in the workflow's order, with each one's state and what its events say. `waitingAt` is the
 * step a waiting run waits at (its error's step): the engine marks the steps it had not finished as cancelled
 * when a run stops to wait, so the block holding that step shows as waiting and the others as not started.
 */
export function blocksOf(graph: readonly GraphNode[], rows: readonly NodeRow[], events: readonly RunEvent[], waitingAt?: string): BlockProgress[] {
  const top = graph.length
    ? graph.filter((n) => n.call || n.kind === 'step').map((n) => ({ node: n.id, title: n.description ?? n.objective ?? n.id }))
    : rows.filter((r) => !r.path.includes('/') && !r.path.includes('#')).map((r) => ({ node: r.path, title: r.path }));
  const byNode = new Map<string, BlockProgress>();
  for (const { node, title } of top) {
    const row = rows.find((r) => r.path === node);
    let state: NodeState = row?.state ?? 'pending';
    if (waitingAt !== undefined && state === 'cancelled') state = waitingAt === node || waitingAt.startsWith(`${node}/`) ? 'waiting' : 'pending';
    byNode.set(node, { node, title, state, say: null, plan: [], tools: [], turns: 0, revised: null, attempt: 1, retryWhy: null, checked: null, error: row?.error?.message ?? null, unreviewed: { count: 0, projects: [] } });
  }
  const freed = new Set<string>();
  for (const { event, data } of events) {
    if (event === 'approval_not_needed') {
      // a resumed run repeats its events: each step counts once
      const node = str(data.node) ?? '';
      const block = byNode.get(node.split('/')[0] ?? '');
      const project = str(data.project);
      if (block && !freed.has(node)) {
        freed.add(node);
        block.unreviewed.count += 1;
        if (project && !block.unreviewed.projects.includes(project)) block.unreviewed.projects.push(project);
      }
      continue;
    }
    const block = byNode.get(str(data.node) ?? '');
    if (!block) continue;
    if (event === 'agent_turn') {
      if (typeof data.turn === 'number') block.turns = Math.max(block.turns, data.turn);
      const say = str(data.say);
      if (say?.trim()) block.say = say.trim().slice(0, 2000);
      const calls = Array.isArray(data.calls) ? data.calls.filter(isRecord).map((c) => str(c.tool)) : [str(data.tool)];
      for (const tool of calls) if (tool && !block.tools.includes(tool)) block.tools.push(tool);
    } else if (event === 'agent_plan' && Array.isArray(data.steps)) {
      block.plan = data.steps.filter(isRecord).flatMap((s) => {
        const step = str(s.step);
        const status = str(s.status) as PlanStatus | undefined;
        return step && status && PLAN_STATUS.has(status) ? [{ step: step.slice(0, 300), status }] : [];
      }).slice(0, 30);
    } else if (event === 'plan_revised') {
      const objective = str(data.objective);
      if (objective) block.revised = objective.slice(0, 1000);
    } else if (event === 'agent_retry') {
      if (typeof data.attempt === 'number' && data.attempt > block.attempt) {
        block.attempt = data.attempt;
        block.retryWhy = str(data.why)?.slice(0, 500) ?? null;
        block.checked = null; // a check of the try before
      }
    } else if (event === 'agent_check') {
      const check = str(data.check);
      const message = str(data.message);
      if ((check === 'files' || check === 'paths' || check === 'links' || check === 'tools' || check === 'review') && message) block.checked = { check, message: message.slice(0, 600) };
    }
  }
  return [...byNode.values()];
}

/** How the run stands for the person, from the engine's record. */
export type TaskPhase = 'running' | 'asking' | 'approving' | 'paused' | 'interrupted' | 'succeeded' | 'failed' | 'cancelled';

export function phaseOf(detail: { run: { status: string; active: boolean }; questions: readonly { status: string }[]; approvals: readonly { status: string }[] }): TaskPhase {
  const { status, active } = detail.run;
  if (status === 'running') return active ? 'running' : 'interrupted';
  if (status === 'waiting') {
    if (detail.questions.some((q) => q.status === 'pending')) return 'asking';
    if (detail.approvals.some((a) => a.status === 'pending')) return 'approving';
    return active ? 'running' : 'paused';
  }
  if (status === 'succeeded' || status === 'failed' || status === 'cancelled') return status;
  return 'failed';
}

/** Whether the composer writes to the run (it has not ended) or asks about it (it has). */
export function hasEnded(phase: TaskPhase): boolean {
  return phase === 'succeeded' || phase === 'failed' || phase === 'cancelled';
}
