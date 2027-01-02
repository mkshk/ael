// The plan card (decision 0022, item 1): what the planner proposes for a request, before anything runs. Each
// block or step, what it does to the world and the permissions it needs, marked against the policy; the inputs;
// then Start (a real run, after a click), Dry run, Edit as AEL and, for a tool, Save as a tool. When an Anthropic
// key is saved and the task looks large, it offers to run this one task on the cloud model, with a banner. When the
// request could mean two things, the planner's question comes first (decision 0031).
import { Link, useNavigate } from '@tanstack/react-router';
import { useMutation } from '@tanstack/react-query';
import { CircleCheck, CircleHelp, CircleX, ClipboardCopy, CloudUpload, FileCode, Globe, Hand, LoaderCircle, NotebookText, Play, RotateCcw, Save, Square, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ToolNameSchema, toolNameOf, type ToolSave } from '../../../../shared/assistant';
import { ANTHROPIC_MODELS, type CloudModel } from '../../../../shared/cloud';
import type { CompileResult, Need, PlanStep, RunnableWorkflow, StartMode } from '../../../../shared/editor';
import type { PlanEntry, RequestEntry, Thread } from '../../../../shared/tasks';
import { collectInputs, InputFields } from '../../editor/run-dialog';
import { t, tn, type MessageKey } from '../../i18n';
import { ApiError, unwrap } from '../../lib/api';
import { useCloudInfo } from '../../lib/cloud';
import { cn } from '../../lib/cn';
import { useDocumentCache } from '../../lib/editor';
import { useEngineReady } from '../../lib/engine';
import { useClarify, useRedraft, useSetCloud, useStartTask, useStopDraft } from '../../lib/tasks';
import { useCompiled, useSaveTool, useToolPlan } from '../../lib/tools';
import { needText } from '../../lib/scopes';
import { EffectBadge } from '../effect-badge';
import { errorText } from '../settings-parts';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

const NEED_LOOK: Record<NonNullable<Need['granted']>, { icon: typeof CircleCheck; className: string; label: MessageKey }> = {
  granted: { icon: CircleCheck, className: 'text-success', label: 'tasks.need.granted' },
  missing: { icon: CircleX, className: 'text-danger', label: 'tasks.need.missing' },
  depends: { icon: CircleHelp, className: 'text-warning', label: 'tasks.need.depends' },
};

/** Blocks or steps from this many on make a task large enough for the cloud offer. */
export const LARGE_TASK = 3;

function StepRow({ step, index, attached }: { step: PlanStep; index: number; attached: boolean }): React.JSX.Element {
  return (
    <li className="flex gap-3 border-t border-line px-4 py-3 first:border-t-0" data-testid="plan-step" data-step={step.id}>
      <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-panel text-xs font-medium text-fg-muted">
        {index + 1}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{step.description ?? step.objective ?? step.id}</span>
          {step.effect && <EffectBadge effect={step.effect} />}
          {step.approval && (
            <Badge tone="warning" data-testid="plan-step-approval">
              <Hand aria-hidden="true" />
              {t('tasks.step.approval')}
            </Badge>
          )}
        </p>
        {step.call && (
          <p className="font-mono text-xs text-fg-subtle">
            {step.kind === 'agent' ? t('tasks.plan.agentCall', { name: step.call }) : step.call}
          </p>
        )}
        {step.needs.length > 0 && (
          <ul className="mt-1 flex flex-col gap-0.5 text-sm">
            {step.needs.map((need, i) => {
              // A scope the policy leaves out may still be granted by the person: attached, or asked for while it runs.
              const granted = need.granted === 'missing' && attached ? 'depends' : need.granted;
              const look = granted ? NEED_LOOK[granted] : null;
              const Icon = look?.icon ?? CircleHelp;
              return (
                <li key={i} className="flex items-start gap-1.5" data-testid="plan-need" data-scope={need.scope} data-granted={granted ?? 'unknown'}>
                  <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', look?.className ?? 'text-fg-subtle')} />
                  <span>
                    {needText(need)} <span className="text-fg-muted">· {look ? t(look.label) : t('tasks.need.unknown')}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </li>
  );
}

const CHANGE_KEY: Record<'new' | 'given' | 'major' | 'minor' | 'patch' | 'same', MessageKey> = {
  new: 'tasks.tool.change.new',
  given: 'tasks.tool.change.given',
  major: 'tasks.tool.change.major',
  minor: 'tasks.tool.change.minor',
  patch: 'tasks.tool.change.patch',
  same: 'tasks.tool.change.same',
};

function SaveTool({ thread, plan, workflow }: { thread: Thread; plan: PlanEntry; workflow: RunnableWorkflow }): React.JSX.Element {
  const [name, setName] = useState(() => plan.tool ?? toolNameOf(workflow.name));
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState(workflow.description ?? '');
  const [asked, setAsked] = useState<ToolSave | null>(null);
  const save = useSaveTool();
  const valid = ToolNameSchema.safeParse(name).success;
  const request: ToolSave | null = valid && plan.source ? { name, source: plan.source, ...(title.trim() ? { title: title.trim() } : {}), ...(summary.trim() ? { summary: summary.trim().slice(0, 160) } : {}) } : null;
  useEffect(() => {
    const timer = setTimeout(() => setAsked(request), 400);
    return () => clearTimeout(timer);
  }, [name, title, summary, plan.source]);
  const version = useToolPlan(asked);
  const id = useId();
  return (
    <form
      aria-labelledby={`${id}-title`}
      className="flex flex-col gap-3 border-t border-line px-4 py-3"
      data-testid="save-tool"
      onSubmit={(event) => {
        event.preventDefault();
        if (request) save.mutate({ tool: request, from: { thread: thread.id, plan: plan.id } });
      }}
    >
      <h3 id={`${id}-title`} className="font-medium">
        {t('tasks.tool.title')}
      </h3>
      <p className="text-sm text-fg-muted">{t('tasks.tool.help')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-name`} className="flex flex-col gap-1 text-sm">
          {t('tasks.tool.name')}
          <Input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} className="font-mono" aria-invalid={!valid || undefined} data-testid="save-tool-name" />
        </label>
        <label htmlFor={`${id}-display`} className="flex flex-col gap-1 text-sm">
          {t('tasks.tool.displayName')}
          <Input id={`${id}-display`} value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} data-testid="save-tool-title" />
        </label>
      </div>
      <label htmlFor={`${id}-summary`} className="flex flex-col gap-1 text-sm">
        {t('tasks.tool.summary')}
        <Input id={`${id}-summary`} value={summary} maxLength={160} onChange={(e) => setSummary(e.target.value)} data-testid="save-tool-summary" />
      </label>
      {!valid && <p className="text-sm text-danger">{t('tasks.tool.badName')}</p>}
      {version.data && (
        <p className="text-sm" role="status" data-testid="save-tool-version" data-change={version.data.change}>
          {t(CHANGE_KEY[version.data.change], { version: version.data.version, previous: version.data.previous ?? '' })}
        </p>
      )}
      {version.error && <p className="text-sm text-danger">{errorText(version.error)}</p>}
      {save.data && (
        <p className="flex flex-wrap items-center gap-1.5 text-sm text-success" role="status" data-testid="save-tool-saved">
          <CircleCheck aria-hidden="true" className="size-4" />
          {t('tasks.tool.saved', { name: save.data.name, version: save.data.version })}
          <Link to="/tools" search={{ q: save.data.name }} className="text-accent-text underline underline-offset-2">
            {t('tasks.tool.open')}
          </Link>
        </p>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-danger">
          {errorText(save.error)}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" variant="primary" disabled={!request || save.isPending || version.data?.change === 'same'} data-testid="save-tool-save">
          <Save aria-hidden="true" />
          {t('tasks.tool.save')}
        </Button>
      </div>
    </form>
  );
}

/** The planner's question (decision 0031): a file the request names after "in" that is there already, to read or to
 * write to. The plan shown is drafted as the planner read it; an answer drafts it again. */
function PlanQuestionBox({ thread, plan }: { thread: Thread; plan: PlanEntry }): React.JSX.Element | null {
  const clarify = useClarify();
  const id = useId();
  const question = plan.question;
  if (!question) return null;
  const ran = thread.entries.some((e) => e.kind === 'run' && e.plan === plan.id);
  const chosen = question.chosen != null ? question.options[question.chosen] : undefined;
  return (
    <div role="group" aria-labelledby={id} className="flex flex-col gap-2 border-b border-line bg-warning-subtle px-4 py-3 text-sm" data-testid="plan-question" data-chosen={question.chosen ?? ''}>
      <p id={id} className="flex items-start gap-1.5 font-medium">
        <CircleHelp aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
        <span>{question.text}</span>
      </p>
      <p className="text-fg-muted">{chosen ? t('tasks.question.chosen', { label: chosen.label }) : t('tasks.question.help')}</p>
      {!ran && (
        <div className="flex flex-wrap gap-2">
          {question.options.map((o, i) =>
            i === question.chosen ? null : (
              <Button key={i} size="sm" variant={chosen ? 'ghost' : 'secondary'} onClick={() => clarify.mutate({ thread: thread.id, plan: plan.id, option: i })} disabled={clarify.isPending || plan.status === 'drafting'} data-testid="plan-question-option" data-option={i}>
                {o.label}
              </Button>
            ),
          )}
        </div>
      )}
      {clarify.error && (
        <p role="alert" className="text-danger">
          {errorText(clarify.error)}
        </p>
      )}
    </div>
  );
}

/** The plan card's cloud offer, or the banner while this task is on the cloud model. */
function CloudOffer({ thread, plan, large }: { thread: Thread; plan: PlanEntry; large: boolean }): React.JSX.Element | null {
  const cloud = useCloudInfo();
  const set = useSetCloud();
  const redraft = useRedraft();
  const [model, setModel] = useState<CloudModel>('claude-opus-5-5');
  const id = useId();
  const label = (m: string): string => ANTHROPIC_MODELS.find((x) => x.id === m)?.label ?? m;
  if (plan.cloud) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-3 border-t border-line bg-info-subtle px-4 py-2 text-sm" data-testid="plan-cloud-banner" data-model={plan.cloud}>
        <CloudUpload aria-hidden="true" className="size-5 shrink-0 text-info" />
        <p className="min-w-0 flex-1">{t('tasks.cloud.on', { model: label(plan.cloud) })}</p>
        <Button size="sm" variant="ghost" onClick={() => set.mutate({ thread: thread.id, plan: plan.id, cloud: null })} data-testid="plan-cloud-off">
          {t('tasks.cloud.off')}
        </Button>
      </div>
    );
  }
  if (!cloud.data?.keys.anthropic || !large) return null;
  const choose = (): void =>
    set.mutate(
      { thread: thread.id, plan: plan.id, cloud: model },
      // A plan that could not be drafted locally is drafted again on the cloud model, with this click.
      { onSuccess: () => plan.status === 'failed' && redraft.mutate({ thread: thread.id, plan: plan.id }) },
    );
  return (
    <div className="flex flex-col gap-2 border-t border-line px-4 py-3 text-sm" data-testid="plan-cloud-offer">
      <p className="flex items-start gap-1.5">
        <CloudUpload aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-info" />
        <span>{t(plan.status === 'failed' ? 'tasks.cloud.offerFailed' : 'tasks.cloud.offer')}</span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="sr-only">
          {t('tasks.cloud.model')}
        </label>
        <select id={id} value={model} onChange={(e) => setModel(e.target.value as CloudModel)} className="h-control rounded-md border border-control-line bg-canvas px-2" data-testid="plan-cloud-model">
          {ANTHROPIC_MODELS.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <Button size="sm" onClick={choose} disabled={set.isPending || redraft.isPending} data-testid="plan-cloud-on">
          {t(plan.status === 'failed' ? 'tasks.cloud.planWith' : 'tasks.cloud.use')}
        </Button>
      </div>
      <p className="text-fg-muted">{t('tasks.cloud.help')}</p>
      {(set.error ?? redraft.error) && (
        <p role="alert" className="text-danger">
          {errorText(set.error ?? redraft.error)}
        </p>
      )}
    </div>
  );
}

function startError(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof ApiError && error.code === 'presence_required') return t('tasks.start.presence');
  if (error instanceof ApiError && error.code === 'no_cloud_key') return t('tasks.cloud.noKey');
  return errorText(error);
}

function ReadyPlan({ thread, plan, request, compiled }: { thread: Thread; plan: PlanEntry; request: RequestEntry; compiled: Extract<CompileResult, { ok: true }> }): React.JSX.Element {
  const [chosen, setChosen] = useState<string | null>(null);
  const workflow = compiled.workflows.find((w) => w.name === chosen) ?? compiled.workflows[0];
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState(false);
  const start = useStartTask();
  const navigate = useNavigate();
  const cache = useDocumentCache();
  const ran = thread.entries.some((e) => e.kind === 'run' && e.plan === plan.id && e.mode === 'run');
  const attached = request.attachments.files.length + request.attachments.folders.length > 0;
  const editInEditor = useMutation({
    mutationFn: async () => {
      const content = await unwrap(window.ael.editor.create());
      return unwrap(window.ael.editor.draft({ id: content.document.id, source: plan.source ?? '' }));
    },
    onSuccess: (doc) => {
      cache.put(doc);
      void navigate({ to: '/editor', search: { doc: doc.id } });
    },
  });
  if (!workflow) return <p className="px-4 py-3 text-sm text-fg-muted">{t('tasks.plan.none')}</p>;
  const steps = workflow.steps ?? [];
  const missing = steps.some((s) => s.needs.some((n) => n.granted === 'missing')) && !attached;
  // Documents (decision 0025): the attached ones, and a word on the rest when a step works in documents.
  const documents = request.attachments.documents ?? [];
  const inDocuments = documents.length > 0 || steps.some((s) => s.needs.some((n) => n.scope.startsWith('document.')));
  const warnings = compiled.diagnostics.filter((d) => d.severity === 'warning');
  const go = (mode: StartMode): void => {
    const collected = collectInputs(workflow.inputs, values, mode);
    setErrors(collected.problems);
    if (Object.keys(collected.problems).length === 0) start.mutate({ thread: thread.id, plan: plan.id, workflow: workflow.name, inputs: collected.inputs, mode });
  };
  return (
    <>
      {workflow.description && <p className="px-4 pt-3 text-sm">{workflow.description}</p>}
      {compiled.workflows.length > 1 && (
        <label className="flex items-center gap-2 px-4 pt-3 text-sm">
          {t('runForm.workflow')}
          <select value={workflow.name} onChange={(e) => setChosen(e.target.value)} className="h-control rounded-md border border-control-line bg-canvas px-2">
            {compiled.workflows.map((w) => (
              <option key={w.name} value={w.name}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="px-4 pt-2 text-sm text-fg-muted">{t(plan.blocks ? 'tasks.plan.helpBlocks' : 'tasks.plan.help')}</p>
      {steps.length === 0 ? (
        <pre tabIndex={0} className="m-4 max-h-64 overflow-auto rounded-md bg-panel p-3 font-mono text-xs whitespace-pre">{workflow.plan}</pre>
      ) : (
        <ol className="mt-2" aria-label={t(plan.blocks ? 'tasks.plan.blocks' : 'tasks.plan.steps')}>
          {steps.map((step, i) => (
            <StepRow key={step.id} step={step} index={i} attached={attached} />
          ))}
        </ol>
      )}
      {(workflow.sites?.length ?? 0) > 0 && (
        <div className="border-t border-line px-4 py-3 text-sm" data-testid="plan-sites">
          <p className="flex items-center gap-1.5 font-medium">
            <Globe aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
            {t('tasks.plan.sites')}
          </p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label={t('tasks.plan.sites')}>
            {workflow.sites!.map((site) => (
              <li key={site} className="rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-xs" data-testid="plan-site">
                {site}
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-fg-muted">{t('tasks.plan.sitesHelp')}</p>
        </div>
      )}
      {inDocuments && (
        <div className="border-t border-line px-4 py-3 text-sm" data-testid="plan-documents">
          {documents.length > 0 && (
            <>
              <p className="flex items-center gap-1.5 font-medium">
                <NotebookText aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
                {t('tasks.plan.documents')}
              </p>
              <ul className="mt-1.5 mb-1.5 flex flex-wrap gap-1.5" aria-label={t('tasks.plan.documents')}>
                {documents.map((d) => (
                  <li key={d.id}>
                    <Link to="/docs/$docId" params={{ docId: d.id }} className="block rounded-md border border-line bg-panel px-2 py-0.5 text-xs hover:underline" data-testid="plan-document">
                      {d.title || t('docs.untitled')}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="text-fg-muted">{t(documents.length > 0 ? 'tasks.plan.documentsHelp' : 'tasks.plan.documentsOwn')}</p>
        </div>
      )}
      {missing && (
        <p className="flex items-start gap-1.5 border-t border-line px-4 py-3 text-sm text-warning" data-testid="plan-missing">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            {t('tasks.plan.missing')}{' '}
            <Link to="/settings" hash="policy" className="text-accent-text underline underline-offset-2">
              {t('tasks.plan.missingLink')}
            </Link>
          </span>
        </p>
      )}
      {warnings.length > 0 && (
        <ul className="flex flex-col gap-1 border-t border-line px-4 py-3 text-sm text-fg-muted" data-testid="plan-warnings">
          {warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-1.5">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
              {w.line > 0 ? t('tasks.warningAt', { line: w.line, message: w.message }) : w.message}
            </li>
          ))}
        </ul>
      )}
      {workflow.inputs.length > 0 && (
        <div className="border-t border-line px-4 pb-3">
          <InputFields inputs={workflow.inputs} mode="run" values={values} onValues={setValues} errors={errors} autoFocusFirst={false} />
        </div>
      )}
      {request.mode === 'task' && <CloudOffer thread={thread} plan={plan} large={steps.length >= LARGE_TASK} />}
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
        <Button variant="primary" onClick={() => go('run')} disabled={start.isPending} data-testid="plan-start">
          <Play aria-hidden="true" />
          {t(ran ? 'tasks.plan.startAgain' : 'tasks.plan.start')}
        </Button>
        <Button onClick={() => go('dry_run')} disabled={start.isPending} data-testid="plan-dry-run">
          {t('tasks.plan.dryRun')}
        </Button>
        <Button variant="ghost" onClick={() => editInEditor.mutate()} disabled={editInEditor.isPending} data-testid="plan-edit">
          <FileCode aria-hidden="true" />
          {t('tasks.plan.edit')}
        </Button>
        <Button variant="ghost" onClick={() => void window.ael.app.copy(plan.source ?? '').then(() => setCopied(true))} data-testid="plan-copy">
          {copied ? <CircleCheck aria-hidden="true" /> : <ClipboardCopy aria-hidden="true" />}
          {copied ? t('tasks.plan.copied') : t('tasks.plan.copy')}
        </Button>
      </div>
      {(startError(start.error) ?? errorText(editInEditor.error)) && (
        <p role="alert" className="px-4 pb-3 text-sm text-danger" data-testid="plan-start-error">
          {startError(start.error) ?? errorText(editInEditor.error)}
        </p>
      )}
      <p className="px-4 pb-3 text-xs text-fg-subtle">{t('tasks.plan.startHelp')}</p>
      {request.mode === 'tool' && <SaveTool key={`${plan.id}-${workflow.name}`} thread={thread} plan={plan} workflow={workflow} />}
      <details className="border-t border-line" data-testid="plan-source">
        <summary className="cursor-default px-4 py-2 text-sm font-medium">{t('tasks.plan.source')}</summary>
        <pre tabIndex={0} className="max-h-96 overflow-auto border-t border-line px-4 py-3 font-mono text-xs whitespace-pre">{plan.source}</pre>
      </details>
    </>
  );
}

export function PlanCard({ thread, plan, request }: { thread: Thread; plan: PlanEntry; request: RequestEntry }): React.JSX.Element {
  const id = useId();
  const compiled = useCompiled(plan.status === 'ready' ? plan.source : null);
  const stop = useStopDraft();
  const redraft = useRedraft();
  const ready = useEngineReady();
  const result = compiled.data;
  const name = result?.ok ? result.workflows[0]?.name : undefined;
  return (
    <article aria-labelledby={id} className="rounded-lg border border-line bg-canvas" data-testid="plan-card" data-status={plan.status} data-workflow={name ?? ''}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <h3 id={id} className="font-semibold">
          {name ? t('tasks.plan.title', { name }) : t(request.mode === 'tool' ? 'tasks.plan.titleTool' : 'tasks.plan.titleTask')}
        </h3>
        {result?.ok && result.workflows[0] && <EffectBadge effect={result.workflows[0].effect} />}
      </header>
      {plan.status !== 'drafting' && <PlanQuestionBox thread={thread} plan={plan} />}
      {plan.status === 'drafting' && (
        <div className="flex flex-col gap-2 px-4 py-3 text-sm" data-testid="plan-drafting">
          <p className="flex items-center gap-2 font-medium">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            {plan.model ? t('tasks.plan.drafting', { model: plan.model }) : t('tasks.plan.draftingNoModel')}
          </p>
          {plan.attempts.length > 0 && (
            <ol className="flex flex-col gap-0.5 text-fg-muted">
              {plan.attempts.map((a, i) => (
                <li key={i} data-testid="plan-attempt">
                  {t('tasks.plan.attempt', { round: a.round + 1, seconds: a.seconds.toFixed(1) })} · {a.errors === 0 ? t('tasks.plan.attemptOk') : tn('tasks.plan.attemptErrors', a.errors)}
                </li>
              ))}
            </ol>
          )}
          <div>
            <Button size="sm" onClick={() => stop.mutate({ thread: thread.id, plan: plan.id })} disabled={stop.isPending} data-testid="plan-stop">
              <Square aria-hidden="true" />
              {t('tasks.plan.stop')}
            </Button>
          </div>
        </div>
      )}
      {plan.status === 'failed' && (
        <>
          <div className="flex flex-col gap-2 px-4 py-3 text-sm">
            <p className="flex items-start gap-1.5 text-danger" data-testid="plan-error">
              <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {plan.error ?? t('tasks.plan.failed')}
            </p>
            <div>
              <Button size="sm" onClick={() => redraft.mutate({ thread: thread.id, plan: plan.id })} disabled={!ready || redraft.isPending} data-testid="plan-redraft">
                <RotateCcw aria-hidden="true" />
                {t('tasks.plan.redraft')}
              </Button>
            </div>
            {redraft.error && (
              <p role="alert" className="text-danger">
                {errorText(redraft.error)}
              </p>
            )}
          </div>
          {request.mode === 'task' && <CloudOffer thread={thread} plan={plan} large />}
        </>
      )}
      {plan.status === 'ready' && (
        <>
          {compiled.isPending && <p className="px-4 py-3 text-sm text-fg-muted">{t('tasks.plan.checking')}</p>}
          {compiled.error && (
            <p role="alert" className="px-4 py-3 text-sm text-danger">
              {errorText(compiled.error)}
            </p>
          )}
          {result && !result.ok && (
            <div role="alert" className="m-4 rounded-md border border-danger bg-danger-subtle px-4 py-3 text-sm" data-testid="plan-errors">
              <p className="font-medium">{t('tasks.plan.doesNotCheck')}</p>
              <ul className="mt-1">
                {result.diagnostics
                  .filter((d) => d.severity === 'error')
                  .slice(0, 8)
                  .map((d, i) => (
                    <li key={i}>{d.line > 0 ? t('tasks.warningAt', { line: d.line, message: d.message }) : d.message}</li>
                  ))}
              </ul>
            </div>
          )}
          {result?.ok && <ReadyPlan thread={thread} plan={plan} request={request} compiled={result} />}
        </>
      )}
    </article>
  );
}
