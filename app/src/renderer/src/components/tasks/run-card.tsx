// A run in its thread (decision 0022): live progress per block (what each block last said, its plan checklist,
// the tools it used), the questions and approvals it waits for, then its result. Stop, Pause and Continue; a run
// the engine lost when it stopped is shown as interrupted, and continues from its checkpoints.
import { Link } from '@tanstack/react-router';
import { Circle, CircleCheck, CircleDot, CircleMinus, CloudUpload, ListTree, Pause, Play, Square } from 'lucide-react';
import { useEffect, useId, useMemo, useRef } from 'react';
import { ANTHROPIC_MODELS } from '../../../../shared/cloud';
import type { RunEntry } from '../../../../shared/tasks';
import type { RunDetail } from '../../../../shared/views';
import { t, type MessageKey } from '../../i18n';
import { useRun } from '../../lib/api';
import { useRunControl } from '../../lib/tasks';
import { blocksOf, phaseOf, type BlockProgress, type PlanStatus, type TaskPhase } from '../../run/task-progress';
import { useRunEvents } from '../../run/use-run-events';
import { StateIcon } from '../status-badge';
import { errorText } from '../settings-parts';
import { cn } from '../../lib/cn';
import { ValueView } from '../value-view';
import { Button } from '../ui/button';
import { AnsweredQuestion, ApprovalCard, QuestionCard } from './questions';

const PHASE_KEY: Record<TaskPhase, MessageKey> = {
  running: 'tasks.phase.running',
  asking: 'tasks.phase.asking',
  approving: 'tasks.phase.approving',
  paused: 'tasks.phase.paused',
  interrupted: 'tasks.phase.interrupted',
  succeeded: 'tasks.phase.succeeded',
  failed: 'tasks.phase.failed',
  cancelled: 'tasks.phase.cancelled',
};

const PLAN_ICON: Record<PlanStatus, typeof Circle> = { todo: Circle, doing: CircleDot, done: CircleCheck, dropped: CircleMinus };
const PLAN_KEY: Record<PlanStatus, MessageKey> = { todo: 'tasks.block.todo', doing: 'tasks.block.doing', done: 'tasks.block.done', dropped: 'tasks.block.dropped' };

function Block({ block, index }: { block: BlockProgress; index: number }): React.JSX.Element {
  return (
    <li className="flex gap-3 border-t border-line px-4 py-3 first:border-t-0" data-testid="run-block" data-node={block.node} data-state={block.state}>
      <span className="mt-0.5 shrink-0">
        <StateIcon state={block.state} className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-2">
          <span className="font-medium">
            <span className="sr-only">{t('tasks.block.number', { n: index + 1 })} </span>
            {block.title}
          </span>
          <span className="text-xs text-fg-muted">{t(`state.${block.state}`)}</span>
          {block.turns > 0 && <span className="text-xs text-fg-subtle">{t('tasks.block.turns', { turns: block.turns })}</span>}
        </p>
        {block.revised && <p className="text-sm text-fg-muted">{t('tasks.block.revised', { objective: block.revised })}</p>}
        {block.say && (
          <p className="mt-1 text-sm whitespace-pre-wrap" data-testid="run-block-say">
            {block.say}
          </p>
        )}
        {block.plan.length > 0 && (
          <ul className="mt-1.5 flex flex-col gap-0.5 text-sm" aria-label={t('tasks.block.plan')} data-testid="run-block-plan">
            {block.plan.map((p, i) => {
              const Icon = PLAN_ICON[p.status];
              return (
                <li key={i} className={p.status === 'dropped' ? 'flex items-start gap-1.5 text-fg-subtle line-through' : 'flex items-start gap-1.5'}>
                  <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-fg-muted" />
                  <span>
                    <span className="sr-only">{t(PLAN_KEY[p.status])}: </span>
                    {p.step}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {block.tools.length > 0 && <p className="mt-1 font-mono text-xs text-fg-subtle">{t('tasks.block.tools', { tools: block.tools.slice(0, 12).join(', ') })}</p>}
        {block.error && <p className="mt-1 text-sm text-danger">{block.error}</p>}
      </div>
    </li>
  );
}

function Controls({ detail, phase }: { detail: RunDetail; phase: TaskPhase }): React.JSX.Element | null {
  const control = useRunControl();
  const runId = detail.run.id;
  const act = (action: 'pause' | 'continue' | 'interrupted' | 'stop'): void => control.mutate({ runId, action });
  const buttons: React.JSX.Element[] = [];
  if (phase === 'running' && detail.run.active)
    buttons.push(
      <Button key="pause" size="sm" onClick={() => act('pause')} disabled={control.isPending} data-testid="run-pause">
        <Pause aria-hidden="true" />
        {t('tasks.run.pause')}
      </Button>,
    );
  if (phase === 'paused' || phase === 'failed' || phase === 'cancelled' || phase === 'interrupted')
    buttons.push(
      <Button key="continue" size="sm" variant={phase === 'paused' || phase === 'interrupted' ? 'primary' : 'secondary'} onClick={() => act(phase === 'interrupted' ? 'interrupted' : 'continue')} disabled={control.isPending} data-testid="run-continue">
        <Play aria-hidden="true" />
        {t(phase === 'failed' || phase === 'cancelled' ? 'tasks.run.retry' : 'tasks.run.continue')}
      </Button>,
    );
  if (phase === 'running' || phase === 'asking' || phase === 'approving' || phase === 'paused')
    buttons.push(
      <Button key="stop" size="sm" variant="danger" onClick={() => act('stop')} disabled={control.isPending} data-testid="run-stop">
        <Square aria-hidden="true" />
        {t('tasks.run.stop')}
      </Button>,
    );
  if (buttons.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-line px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">{buttons}</div>
      {phase === 'interrupted' && <p className="text-sm text-fg-muted">{t('tasks.run.interruptedHelp')}</p>}
      {control.error && (
        <p role="alert" className="text-sm text-danger">
          {errorText(control.error)}
        </p>
      )}
    </div>
  );
}

/** Says what changed for screen readers: a question, an approval, the end. Progress itself is not announced. */
function useAnnounce(phase: TaskPhase | null, announce: (text: string) => void): void {
  const last = useRef<TaskPhase | null>(null);
  useEffect(() => {
    if (!phase || phase === last.current) return;
    const first = last.current === null;
    last.current = phase;
    if (first && phase !== 'asking' && phase !== 'approving') return;
    if (phase !== 'running') announce(t(PHASE_KEY[phase]));
  }, [phase, announce]);
}

export function RunCard({ entry, announce }: { entry: RunEntry; announce(text: string): void }): React.JSX.Element {
  const id = useId();
  const run = useRun(entry.runId);
  const detail = run.data;
  const { events } = useRunEvents(entry.runId);
  const phase = detail ? phaseOf(detail) : null;
  useAnnounce(phase, announce);
  const blocks = useMemo(
    () => (detail ? blocksOf(detail.graph?.nodes ?? [], detail.nodes, events, detail.run.status === 'waiting' ? (detail.run.error?.step ?? '') : undefined) : []),
    [detail, events],
  );
  const pending = detail?.questions.filter((q) => q.status === 'pending') ?? [];
  const answered = detail?.questions.filter((q) => q.status !== 'pending') ?? [];
  const approvals = detail?.approvals.filter((a) => a.status === 'pending') ?? [];
  const cloud = detail?.cloud ?? entry.cloud;
  const cloudLabel = cloud ? (ANTHROPIC_MODELS.find((m) => m.id === cloud)?.label ?? cloud) : null;
  return (
    <article aria-labelledby={id} className="rounded-lg border border-line bg-canvas" data-testid="run-card" data-run={entry.runId} data-phase={phase ?? 'loading'} data-mode={entry.mode}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <h3 id={id} className="flex flex-wrap items-center gap-2 font-semibold">
          {t(entry.mode === 'run' ? 'tasks.run.title' : 'tasks.run.dryTitle', { name: entry.workflow || detail?.run.workflow || '' })}
          {phase && (
            <span className="text-sm font-normal text-fg-muted" data-testid="run-phase">
              · {t(PHASE_KEY[phase])}
            </span>
          )}
        </h3>
        <Link to="/runs/$runId" params={{ runId: entry.runId }} className="flex items-center gap-1 text-sm text-accent-text underline underline-offset-2" data-testid="run-open">
          <ListTree aria-hidden="true" className="size-4" />
          {t('tasks.run.open')}
        </Link>
      </header>
      {cloudLabel && (
        <p role="status" className="flex items-center gap-2 border-b border-line bg-info-subtle px-4 py-2 text-sm" data-testid="run-cloud-banner">
          <CloudUpload aria-hidden="true" className="size-4 shrink-0 text-info" />
          {t('tasks.cloud.running', { model: cloudLabel })}
        </p>
      )}
      {run.error && (
        <p role="alert" className="px-4 py-3 text-sm text-danger">
          {errorText(run.error)}
        </p>
      )}
      {!detail && !run.error && <p className="px-4 py-3 text-sm text-fg-muted">{t('app.loading')}</p>}
      {blocks.length > 0 && (
        <ol aria-label={t('tasks.run.progress')} data-testid="run-blocks">
          {blocks.map((b, i) => (
            <Block key={b.node} block={b} index={i} />
          ))}
        </ol>
      )}
      {(answered.length > 0 || pending.length > 0 || approvals.length > 0) && (
        <div className="flex flex-col gap-3 border-t border-line px-4 py-3">
          {answered.map((q) => (
            <AnsweredQuestion key={q.node} question={q} />
          ))}
          {pending.map((q) => (
            <QuestionCard key={`${q.node}-${q.argsHash}`} question={q} />
          ))}
          {approvals.map((a) => (
            <ApprovalCard key={`${a.node}-${a.argsHash}`} approval={a} />
          ))}
        </div>
      )}
      {detail && phase === 'succeeded' && (
        <section aria-labelledby={`${id}-result`} className="flex flex-col gap-2 border-t border-line px-4 py-3" data-testid="run-result">
          <h4 id={`${id}-result`} className="flex items-center gap-1.5 text-sm font-semibold text-success">
            <CircleCheck aria-hidden="true" className="size-4" />
            {t(entry.mode === 'run' ? 'tasks.run.result' : 'tasks.run.dryResult')}
          </h4>
          <Result outputs={detail.outputs ?? null} />
        </section>
      )}
      {detail && phase === 'failed' && detail.run.error && (
        <p className="border-t border-line px-4 py-3 text-sm text-danger" data-testid="run-error">
          {detail.run.error.step ? t('tasks.run.failedAt', { step: detail.run.error.step, message: detail.run.error.message }) : detail.run.error.message}
        </p>
      )}
      {detail && phase && <Controls detail={detail} phase={phase} />}
    </article>
  );
}

/** A task's result: an output that is text reads as text, under its name when there are several. */
function Result({ outputs }: { outputs: unknown }): React.JSX.Element {
  const entries = outputs && typeof outputs === 'object' && !Array.isArray(outputs) ? Object.entries(outputs as Record<string, unknown>) : null;
  if (!entries || entries.length === 0 || entries.length > 8) return <ValueView value={outputs} />;
  return (
    <dl className="flex flex-col gap-2">
      {entries.map(([name, value]) => (
        <div key={name} className="flex flex-col gap-1">
          <dt className={cn('font-mono text-xs text-fg-subtle', entries.length === 1 && 'sr-only')}>{name}</dt>
          <dd>{typeof value === 'string' ? <p className="whitespace-pre-wrap">{value}</p> : <ValueView value={value} />}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Whether a message reached its agent, from the run's record, and where: the block and its turn. */
export function useDelivered(runId: string, seq: number | null): { delivered: boolean; block: string | null; turn: number | null } {
  const run = useRun(runId);
  const message = run.data?.messages.find((m) => m.seq === seq);
  const at = /^(.+)\/turn(\d+)$/.exec(message?.deliveredTo ?? '');
  return { delivered: !!message?.deliveredAt, block: at ? at[1]! : (message?.deliveredTo ?? null), turn: at ? Number(at[2]) : null };
}
