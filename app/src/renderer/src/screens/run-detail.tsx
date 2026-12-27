// Run detail (plan section 7.1): the graph, the steps, the timeline and the inputs and
// outputs, with the node inspector beside them. Resume, replay and cancel in the header.
import { getRouteApi, Link } from '@tanstack/react-router';
import { ArrowLeft, Ban, CircleCheck, CircleX, Hand, History, Play, Radio } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { RunDetail } from '../../../shared/views';
import { Page } from '../components/page';
import { EmptyState, ErrorState, LoadingRows, OfflineState } from '../components/states';
import { StatusBadge } from '../components/status-badge';
import { QuestionCard } from '../components/tasks/questions';
import { ValueTable, ValueView } from '../components/value-view';
import { Button } from '../components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { t, tDynamic, tn } from '../i18n';
import { ApiError, useCancelRun, useCapabilities, useReplayRun, useResumeRun, useRun } from '../lib/api';
import { cn } from '../lib/cn';
import { useEngineReady } from '../lib/engine';
import { dateTime, timeAgo } from '../lib/format';
import { latestProgress } from '../run/events';
import { Inspector } from '../run/inspector';
import { keyForPath, nodesByKey, statusByKey } from '../run/layout';
import { RunGraph } from '../run/run-graph';
import { Steps } from '../run/steps';
import { Timeline } from '../run/timeline';
import { useRunEvents, type StreamState } from '../run/use-run-events';

const route = getRouteApi('/runs/$runId');

function StreamIndicator({ state }: { state: StreamState }): React.JSX.Element | null {
  if (state === 'connecting') return null;
  const label = state === 'live' ? t('run.stream.live') : state === 'reconnecting' ? t('run.stream.reconnecting') : t('run.stream.ended');
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-fg-muted" data-testid="stream-state" data-state={state}>
      <Radio aria-hidden="true" className={cn('size-4', state === 'live' && 'text-success', state === 'reconnecting' && 'text-warning')} />
      {label}
    </span>
  );
}

function Actions({ detail }: { detail: RunDetail }): React.JSX.Element {
  const { run } = detail;
  const cancel = useCancelRun();
  const resume = useResumeRun();
  const replay = useReplayRun();
  // A run that waits is not executing, but the engine can still end it.
  const canCancel = run.active || run.status === 'waiting';
  // A waiting run resumes by itself once its approvals are decided or its questions answered (the cards
  // below); resuming before that would only ask again. What is left is a pause, which Resume continues.
  const canResume =
    !run.active &&
    (run.status === 'failed' ||
      run.status === 'cancelled' ||
      (run.status === 'waiting' && run.pendingApprovals === 0 && run.error?.type !== 'WaitingForAnswer'));
  const canReplay = !run.active && (run.status === 'succeeded' || run.status === 'failed');
  const report = replay.data;
  const error = cancel.error ?? resume.error ?? replay.error;
  return (
    <>
      {canResume && (
        <Button onClick={() => resume.mutate(run.id)} disabled={resume.isPending}>
          <Play aria-hidden="true" />
          {t('run.resume')}
        </Button>
      )}
      {canReplay && (
        <Button onClick={() => replay.mutate(run.id)} disabled={replay.isPending}>
          <History aria-hidden="true" />
          {t('run.replay')}
        </Button>
      )}
      {canCancel && (
        <Button variant="danger" onClick={() => cancel.mutate(run.id)} disabled={cancel.isPending}>
          <Ban aria-hidden="true" />
          {t('run.cancel')}
        </Button>
      )}
      {(report || error) && (
        <span role="status" className="max-w-sm truncate text-sm text-fg-muted" title={error?.message ?? report?.differences.join('\n')}>
          {error ? (
            error.message
          ) : report?.matches ? (
            <span className="inline-flex items-center gap-1 text-success">
              <CircleCheck aria-hidden="true" className="size-4" />
              {t('run.replay.match')}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-danger">
              <CircleX aria-hidden="true" className="size-4" />
              {t('run.replay.diff')} {report?.differences.join('; ')}
            </span>
          )}
        </span>
      )}
    </>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold">{label}</h2>
      {children}
    </section>
  );
}

function InputsOutputs({ detail }: { detail: RunDetail }): React.JSX.Element {
  const inputs = detail.inputs;
  return (
    <div className="flex max-w-4xl flex-col gap-6 p-6">
      <Field label={t('run.inputs')}>
        {inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? (
          <ValueTable values={inputs as Record<string, unknown>} label={t('run.inputs')} />
        ) : (
          <ValueView value={inputs} />
        )}
      </Field>
      <Field label={t('run.outputs')}>
        {detail.outputs === undefined ? <p className="text-fg-muted">{t('run.noOutputs')}</p> : <ValueView value={detail.outputs} />}
      </Field>
      {detail.run.error && detail.run.status !== 'waiting' && (
        <Field label={t('run.error')}>
          <ValueView value={`${detail.run.error.type}: ${detail.run.error.message}`} />
        </Field>
      )}
      {detail.workdir && (
        <Field label={t('run.workdir')}>
          <code className="text-sm break-all">{detail.workdir}</code>
        </Field>
      )}
    </div>
  );
}

function Detail({ detail, runId }: { detail: RunDetail; runId: string }): React.JSX.Element {
  const { node: selectedParam } = route.useSearch();
  const navigate = route.useNavigate();
  const capabilities = useCapabilities();
  const { events, state } = useRunEvents(runId);
  const progress = useMemo(() => latestProgress(events), [events]);

  const graphNodes = detail.graph?.nodes ?? [];
  const byKey = useMemo(() => nodesByKey(graphNodes), [graphNodes]);
  const statuses = useMemo(() => statusByKey(graphNodes, detail.nodes), [graphNodes, detail.nodes]);
  const icons = useMemo(() => new Map((capabilities.data ?? []).filter((c) => c.icon).map((c) => [c.name, c.icon!])), [capabilities.data]);
  // ?node= holds a graph key, or a node path (links from approvals and the timeline).
  const selected = selectedParam === undefined ? null : byKey.has(selectedParam) ? selectedParam : keyForPath(graphNodes, selectedParam);
  const select = (key: string | null): void => void navigate({ search: { node: key ?? undefined }, replace: true });
  const selectPath = (path: string): void => select(keyForPath(graphNodes, path) ?? path);
  const status = selected ? statuses.get(selected) : undefined;
  const selectedPaths = new Set(status?.rows.map((r) => r.path) ?? []);
  const { run } = detail;

  return (
    <Page
      title={
        <span className="flex items-center gap-3">
          <Link to="/runs" aria-label={t('run.back')} className="text-fg-muted hover:text-fg">
            <ArrowLeft aria-hidden="true" className="size-5" />
          </Link>
          <span className="truncate">{run.workflow}</span>
          <StatusBadge state={run.status} />
        </span>
      }
      description={
        <span className="ml-8 flex items-center gap-3">
          <span className="font-mono">{t('run.id', { id: run.id })}</span>
          <span>{tDynamic(`mode.${run.mode}`, run.mode)}</span>
          <span title={dateTime(run.createdAt)}>{t('run.started', { time: timeAgo(run.createdAt) })}</span>
          {run.parentRunId && (
            <Link to="/runs/$runId" params={{ runId: run.parentRunId }} search={{}} className="hover:underline">
              {t('run.parent', { id: run.parentRunId })}
            </Link>
          )}
        </span>
      }
      actions={
        <>
          <StreamIndicator state={state} />
          <Actions detail={detail} />
        </>
      }
      scroll={false}
    >
      <div className="flex h-full min-h-0 flex-col">
        {run.status === 'waiting' && run.pendingApprovals === 0 && run.error?.type === 'WaitingForAnswer' && (
          <div className="flex max-h-[50%] shrink-0 flex-col gap-3 overflow-auto border-b border-line bg-warning-subtle px-6 py-2.5" data-testid="run-asking">
            <p className="flex items-center gap-3">
              <Hand aria-hidden="true" className="size-4 shrink-0 text-warning" />
              {t('run.asking', { node: run.error.step ?? '?' })}
            </p>
            {detail.questions
              .filter((q) => q.status === 'pending')
              .map((q) => (
                <div key={`${q.node}-${q.argsHash}`} className="max-w-3xl">
                  <QuestionCard question={q} />
                </div>
              ))}
          </div>
        )}
        {run.pendingApprovals > 0 && (
          <div className="flex shrink-0 items-center gap-3 border-b border-line bg-warning-subtle px-6 py-2.5" data-testid="run-waiting">
            <Hand aria-hidden="true" className="size-4 shrink-0 text-warning" />
            <p className="flex-1">{tn('run.waiting', run.pendingApprovals)}</p>
            <Button asChild size="sm" variant="primary">
              <Link to="/approvals" search={{ run: run.id }}>
                {t('home.review')}
              </Link>
            </Button>
          </div>
        )}
        <div className="flex min-h-0 flex-1">
          <Tabs defaultValue="graph" className="flex min-w-0 flex-1 flex-col">
            <TabsList>
              <TabsTrigger value="graph">{t('run.tab.graph')}</TabsTrigger>
              <TabsTrigger value="steps">{t('run.tab.steps')}</TabsTrigger>
              <TabsTrigger value="timeline">{t('run.tab.timeline')}</TabsTrigger>
              <TabsTrigger value="io">{t('run.tab.io')}</TabsTrigger>
            </TabsList>
            <TabsContent value="graph" className="relative">
              {detail.graph ? (
                <RunGraph graph={detail.graph} statuses={statuses} icons={icons} selected={selected} onSelect={select} />
              ) : (
                <EmptyState title={t('run.noGraph')} />
              )}
            </TabsContent>
            <TabsContent value="steps" className="overflow-auto">
              <Steps rows={detail.nodes} selectedPaths={selectedPaths} onSelect={selectPath} progress={progress} />
            </TabsContent>
            <TabsContent value="timeline" className="overflow-auto">
              <Timeline events={events} onSelectNode={selectPath} />
            </TabsContent>
            <TabsContent value="io" className="overflow-auto">
              <InputsOutputs detail={detail} />
            </TabsContent>
          </Tabs>
          <aside aria-label={t('inspector.label')} className="w-[340px] shrink-0 overflow-auto border-l border-line bg-canvas max-[1100px]:w-[280px]">
            <Inspector node={selected ? (byKey.get(selected) ?? null) : null} status={status} approvals={detail.approvals} runId={run.id} />
          </aside>
        </div>
      </div>
    </Page>
  );
}

export function RunDetailScreen(): React.JSX.Element {
  const { runId } = route.useParams();
  const run = useRun(runId);
  const ready = useEngineReady();
  if (run.data) return <Detail detail={run.data} runId={runId} />;
  let body: ReactNode;
  if (run.error instanceof ApiError && run.error.code === 'not_found') {
    body = <EmptyState title={t('run.notFound')} action={<Button asChild><Link to="/runs">{t('run.back')}</Link></Button>} />;
  } else if (!ready) body = <OfflineState />;
  else if (run.error) body = <ErrorState error={run.error} onRetry={() => void run.refetch()} />;
  else body = <LoadingRows rows={6} />;
  return <Page title={t('run.id', { id: runId })}>{body}</Page>;
}
