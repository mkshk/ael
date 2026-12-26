// The Assistant (docs/decisions/0015, items 1, 12 and 13): describe what you want done, and the planner
// drafts a workflow. The plan card shows each step, what it does to the world and the permissions it
// needs, marked against the policy, before anything runs. Then a dry run, a real run (checked by the
// engine call by call, with approvals as usual), the editor, or, in "Build a tool" mode, "Save as a tool".
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { useMutation } from '@tanstack/react-query';
import {
  BotMessageSquare,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  CircleX,
  ClipboardCopy,
  FileCode,
  Hand,
  ListTree,
  LoaderCircle,
  Play,
  Plus,
  Save,
  Square,
  Trash2,
  TriangleAlert,
  Wand2,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { MAX_OBJECTIVE, ToolNameSchema, toolNameOf, type AssistantItem, type AssistantMode, type ToolSave } from '../../../shared/assistant';
import type { CompileResult, Need, PlanStep, RunnableWorkflow, StartMode } from '../../../shared/editor';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { errorText } from '../components/settings-parts';
import { EmptyState } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { Segmented } from '../components/ui/segmented';
import { collectInputs, InputFields } from '../editor/run-dialog';
import { t, tn, type MessageKey } from '../i18n';
import { unwrap } from '../lib/api';
import { useClearHistory, useCompiled, useDraft, useRemoveObjective, useSaveObjective, useSaveTool, useStopDraft, useToolPlan, useAssistantInfo } from '../lib/assistant';
import { cn } from '../lib/cn';
import { useDocumentCache } from '../lib/editor';
import { useEngineReady } from '../lib/engine';
import { timeAgo } from '../lib/format';
import { needText } from '../lib/scopes';

const route = getRouteApi('/assistant');

const STATUS_ICON: Record<AssistantItem['status'], typeof CircleCheck> = { editing: CircleDashed, drafting: LoaderCircle, ready: CircleCheck, failed: CircleX };

// ---------------------------------------------------------------- the plan card

const NEED_LOOK: Record<NonNullable<Need['granted']>, { icon: typeof CircleCheck; className: string; label: MessageKey }> = {
  granted: { icon: CircleCheck, className: 'text-success', label: 'assistant.need.granted' },
  missing: { icon: CircleX, className: 'text-danger', label: 'assistant.need.missing' },
  depends: { icon: CircleHelp, className: 'text-warning', label: 'assistant.need.depends' },
};

function StepRow({ step, index }: { step: PlanStep; index: number }): React.JSX.Element {
  return (
    <li className="flex gap-3 border-t border-line px-4 py-3 first:border-t-0" data-testid="plan-step" data-step={step.id}>
      <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full bg-panel text-xs font-medium text-fg-muted">
        {index + 1}
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{step.description ?? step.id}</span>
          {step.effect && <EffectBadge effect={step.effect} />}
          {step.approval && (
            <Badge tone="warning" data-testid="plan-step-approval">
              <Hand aria-hidden="true" />
              {t('assistant.step.approval')}
            </Badge>
          )}
        </p>
        {step.call && <p className="font-mono text-xs text-fg-subtle">{step.call}</p>}
        {step.needs.length > 0 && (
          <ul className="mt-1 flex flex-col gap-0.5 text-sm">
            {step.needs.map((need, i) => {
              const look = need.granted ? NEED_LOOK[need.granted] : null;
              const Icon = look?.icon ?? CircleHelp;
              return (
                <li key={i} className="flex items-start gap-1.5" data-testid="plan-need" data-scope={need.scope} data-granted={need.granted ?? 'unknown'}>
                  <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', look?.className ?? 'text-fg-subtle')} />
                  <span>
                    {needText(need)} <span className="text-fg-muted">· {look ? t(look.label) : t('assistant.need.unknown')}</span>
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

function PlanCard({ workflow, compiled }: { workflow: RunnableWorkflow; compiled: Extract<CompileResult, { ok: true }> }): React.JSX.Element {
  const steps = workflow.steps ?? [];
  const missing = steps.some((s) => s.needs.some((n) => n.granted === 'missing'));
  const warnings = compiled.diagnostics.filter((d) => d.severity === 'warning');
  return (
    <Card aria-labelledby="plan-title" data-testid="plan-card" data-workflow={workflow.name}>
      <CardHeader id="plan-title" title={t('assistant.plan', { name: workflow.name })} actions={<EffectBadge effect={workflow.effect} />} />
      {workflow.description && <p className="px-4 pt-3 text-sm">{workflow.description}</p>}
      <p className="px-4 pt-2 text-sm text-fg-muted">{t('assistant.planHelp')}</p>
      {steps.length === 0 ? (
        <pre tabIndex={0} className="m-4 max-h-64 overflow-auto rounded-md bg-panel p-3 font-mono text-xs whitespace-pre">{workflow.plan}</pre>
      ) : (
        <ol className="mt-2">
          {steps.map((step, i) => (
            <StepRow key={step.id} step={step} index={i} />
          ))}
        </ol>
      )}
      {missing && (
        <p className="flex items-start gap-1.5 border-t border-line px-4 py-3 text-sm text-warning" data-testid="plan-missing">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            {t('assistant.missing')}{' '}
            <Link to="/settings" hash="policy" className="text-accent-text underline underline-offset-2">
              {t('assistant.missingLink')}
            </Link>
          </span>
        </p>
      )}
      {warnings.length > 0 && (
        <ul className="flex flex-col gap-1 border-t border-line px-4 py-3 text-sm text-fg-muted" data-testid="plan-warnings">
          {warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-1.5">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
              {w.line > 0 ? t('assistant.warningAt', { line: w.line, message: w.message }) : w.message}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- running a draft

function RunDraftDialog({ item, workflow, initialMode, onClose }: { item: AssistantItem; workflow: RunnableWorkflow; initialMode: StartMode; onClose(): void }): React.JSX.Element {
  const titleId = useId();
  const navigate = useNavigate();
  const [mode, setMode] = useState<StartMode>(initialMode);
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const start = useMutation({
    mutationFn: async (inputs: Record<string, unknown>) => {
      const started = await unwrap(window.ael.runs.start({ source: item.source ?? '', workflow: workflow.name, inputs, mode }));
      await unwrap(window.ael.assistant.addRun({ id: item.id, runId: started.runId, mode }));
      return started;
    },
    onSuccess: (started) => {
      onClose();
      void navigate({ to: '/runs/$runId', params: { runId: started.runId } });
    },
  });
  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    const collected = collectInputs(workflow.inputs, values, mode);
    setErrors(collected.problems);
    if (Object.keys(collected.problems).length === 0) start.mutate(collected.inputs);
  };
  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="flex w-[min(720px,calc(100vw-48px))] flex-col">
      <form onSubmit={submit} noValidate className="flex min-h-0 flex-col" data-testid="assistant-run-dialog">
        <header className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 id={titleId} className="font-semibold">
            {t('assistant.runTitle', { name: workflow.name })}
          </h2>
          <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Segmented<StartMode>
              label={t('runForm.mode')}
              value={mode}
              options={[
                { value: 'dry_run', label: t('runForm.mode.dry_run') },
                { value: 'run', label: t('runForm.mode.run') },
              ]}
              onChange={setMode}
            />
            <span className="flex items-center gap-2 text-sm text-fg-muted">
              {t('runForm.effect')}
              <EffectBadge effect={workflow.effect} />
            </span>
          </div>
          <p className="mt-2 text-sm text-fg-muted">{t(mode === 'run' ? 'assistant.run.help' : 'runForm.mode.dry_run.help')}</p>
          <InputFields inputs={workflow.inputs} mode={mode} values={values} onValues={setValues} errors={errors} />
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          {start.error && (
            <p role="alert" className="mr-auto text-sm text-danger">
              {errorText(start.error)}
            </p>
          )}
          <Button onClick={onClose}>{t('action.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={start.isPending} data-testid="assistant-run-start">
            {start.isPending ? t('runForm.starting') : t(mode === 'run' ? 'runForm.start.run' : 'runForm.start.dry_run')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- save as a tool

const CHANGE_KEY: Record<'new' | 'given' | 'major' | 'minor' | 'patch' | 'same', MessageKey> = {
  new: 'assistant.tool.change.new',
  given: 'assistant.tool.change.given',
  major: 'assistant.tool.change.major',
  minor: 'assistant.tool.change.minor',
  patch: 'assistant.tool.change.patch',
  same: 'assistant.tool.change.same',
};

function SaveToolCard({ item, workflow }: { item: AssistantItem; workflow: RunnableWorkflow }): React.JSX.Element {
  const [name, setName] = useState(() => item.tool ?? toolNameOf(workflow.name));
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState(workflow.description ?? '');
  const [asked, setAsked] = useState<ToolSave | null>(null);
  const save = useSaveTool();
  const valid = ToolNameSchema.safeParse(name).success;
  const request: ToolSave | null = valid && item.source ? { name, source: item.source, ...(title.trim() ? { title: title.trim() } : {}), ...(summary.trim() ? { summary: summary.trim().slice(0, 160) } : {}) } : null;
  // Ask for the version it would get once the fields settle.
  useEffect(() => {
    const timer = setTimeout(() => setAsked(request), 400);
    return () => clearTimeout(timer);
  }, [name, title, summary, item.source]);
  const plan = useToolPlan(asked);
  const id = useId();
  return (
    <Card aria-labelledby="save-tool" data-testid="save-tool">
      <CardHeader id="save-tool" title={t('assistant.tool.title')} />
      <form
        className="flex flex-col gap-3 px-4 py-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (request) save.mutate({ tool: request, from: item.id });
        }}
      >
        <p className="text-sm text-fg-muted">{t('assistant.tool.help')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label htmlFor={`${id}-name`} className="flex flex-col gap-1 text-sm">
            {t('assistant.tool.name')}
            <Input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} className="font-mono" aria-invalid={!valid || undefined} data-testid="save-tool-name" />
          </label>
          <label htmlFor={`${id}-title`} className="flex flex-col gap-1 text-sm">
            {t('assistant.tool.displayName')}
            <Input id={`${id}-title`} value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} data-testid="save-tool-title" />
          </label>
        </div>
        <label htmlFor={`${id}-summary`} className="flex flex-col gap-1 text-sm">
          {t('assistant.tool.summary')}
          <Input id={`${id}-summary`} value={summary} maxLength={160} onChange={(e) => setSummary(e.target.value)} data-testid="save-tool-summary" />
        </label>
        {!valid && <p className="text-sm text-danger">{t('assistant.tool.badName')}</p>}
        {plan.data && (
          <p className="text-sm" role="status" data-testid="save-tool-version" data-change={plan.data.change}>
            {t(CHANGE_KEY[plan.data.change], { version: plan.data.version, previous: plan.data.previous ?? '' })}
          </p>
        )}
        {plan.error && <p className="text-sm text-danger">{errorText(plan.error)}</p>}
        {save.data && (
          <p className="flex flex-wrap items-center gap-1.5 text-sm text-success" role="status" data-testid="save-tool-saved">
            <CircleCheck aria-hidden="true" className="size-4" />
            {t('assistant.tool.saved', { name: save.data.name, version: save.data.version })}
            <Link to="/tools" search={{ q: save.data.name }} className="text-accent-text underline underline-offset-2">
              {t('assistant.tool.open')}
            </Link>
          </p>
        )}
        {save.error && (
          <p role="alert" className="text-sm text-danger">
            {errorText(save.error)}
          </p>
        )}
        <div>
          <Button type="submit" variant="primary" size="sm" disabled={!request || save.isPending || plan.data?.change === 'same'} data-testid="save-tool-save">
            <Save aria-hidden="true" />
            {t('assistant.tool.save')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

// ---------------------------------------------------------------- the composer

function DraftResult({ item }: { item: AssistantItem }): React.JSX.Element | null {
  const compiled = useCompiled(item.source);
  const navigate = useNavigate();
  const cache = useDocumentCache();
  const [chosen, setChosen] = useState<string | null>(null);
  const [running, setRunning] = useState<StartMode | null>(null);
  const [copied, setCopied] = useState(false);
  const editInEditor = useMutation({
    mutationFn: async () => {
      const content = await unwrap(window.ael.editor.create());
      const doc = await unwrap(window.ael.editor.draft({ id: content.document.id, source: item.source ?? '' }));
      return doc;
    },
    onSuccess: (doc) => {
      cache.put(doc);
      void navigate({ to: '/editor', search: { doc: doc.id } });
    },
  });
  if (!item.source) return null;
  const result = compiled.data;
  const workflows = result?.ok ? result.workflows : [];
  const workflow = workflows.find((w) => w.name === chosen) ?? workflows[0];
  return (
    <div className="flex flex-col gap-4">
      {compiled.isPending && <p className="text-sm text-fg-muted">{t('assistant.checking')}</p>}
      {compiled.error && (
        <p role="alert" className="text-sm text-danger">
          {errorText(compiled.error)}
        </p>
      )}
      {result && !result.ok && (
        <div role="alert" className="rounded-md border border-danger bg-danger-subtle px-4 py-3 text-sm" data-testid="draft-errors">
          <p className="font-medium">{t('assistant.doesNotCheck')}</p>
          <ul className="mt-1">
            {result.diagnostics
              .filter((d) => d.severity === 'error')
              .slice(0, 8)
              .map((d, i) => (
                <li key={i}>{d.line > 0 ? t('assistant.warningAt', { line: d.line, message: d.message }) : d.message}</li>
              ))}
          </ul>
        </div>
      )}
      {workflows.length > 1 && (
        <label className="flex items-center gap-2 text-sm">
          {t('runForm.workflow')}
          <select value={workflow?.name} onChange={(e) => setChosen(e.target.value)} className="h-control rounded-md border border-control-line bg-canvas px-2">
            {workflows.map((w) => (
              <option key={w.name} value={w.name}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {result?.ok && workflow && <PlanCard workflow={workflow} compiled={result} />}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setRunning('dry_run')} disabled={!workflow} data-testid="assistant-dry-run">
          {t('assistant.dryRun')}
        </Button>
        <Button variant="primary" onClick={() => setRunning('run')} disabled={!workflow} data-testid="assistant-run">
          <Play aria-hidden="true" />
          {t('assistant.run')}
        </Button>
        <Button onClick={() => editInEditor.mutate()} disabled={editInEditor.isPending} data-testid="assistant-edit">
          <FileCode aria-hidden="true" />
          {t('assistant.edit')}
        </Button>
        <Button variant="ghost" onClick={() => void window.ael.app.copy(item.source ?? '').then(() => setCopied(true))} data-testid="assistant-copy">
          {copied ? <CircleCheck aria-hidden="true" /> : <ClipboardCopy aria-hidden="true" />}
          {copied ? t('assistant.copied') : t('assistant.copy')}
        </Button>
      </div>
      {editInEditor.error && (
        <p role="alert" className="text-sm text-danger">
          {errorText(editInEditor.error)}
        </p>
      )}
      {item.mode === 'tool' && workflow && <SaveToolCard key={`${item.id}-${workflow.name}`} item={item} workflow={workflow} />}
      <details className="rounded-lg border border-line" data-testid="assistant-source">
        <summary className="cursor-default px-4 py-2 font-medium">{t('assistant.source')}</summary>
        <pre tabIndex={0} className="max-h-96 overflow-auto border-t border-line px-4 py-3 font-mono text-xs whitespace-pre">{item.source}</pre>
      </details>
      {running && workflow && <RunDraftDialog item={item} workflow={workflow} initialMode={running} onClose={() => setRunning(null)} />}
    </div>
  );
}

function Composer({ item, onCreated }: { item: AssistantItem | null; onCreated(id: string): void }): React.JSX.Element {
  const [objective, setObjective] = useState(item?.objective ?? '');
  const [mode, setMode] = useState<AssistantMode>(item?.mode ?? 'task');
  const idRef = useRef<string | undefined>(item?.id);
  const saved = useRef({ objective: item?.objective ?? '', mode: item?.mode ?? 'task' });
  const save = useSaveObjective();
  const draft = useDraft();
  const stop = useStopDraft();
  const ready = useEngineReady();
  const drafting = item?.status === 'drafting';
  const id = useId();

  const persist = async (): Promise<string | undefined> => {
    if (saved.current.objective === objective && saved.current.mode === mode && idRef.current) return idRef.current;
    if (!objective.trim() && !idRef.current) return undefined;
    const result = await save.mutateAsync({ ...(idRef.current ? { id: idRef.current } : {}), objective, mode });
    saved.current = { objective, mode };
    if (!idRef.current) {
      idRef.current = result.id;
      onCreated(result.id);
    }
    return result.id;
  };

  // The objective is kept as it is typed, so nothing is lost.
  useEffect(() => {
    if (drafting) return;
    if (saved.current.objective === objective && saved.current.mode === mode) return;
    const timer = setTimeout(() => void persist().catch(() => {}), 600);
    return () => clearTimeout(timer);
  }, [objective, mode, drafting]);

  const start = async (): Promise<void> => {
    const target = await persist();
    if (target) draft.mutate(target);
  };

  const attempts = item?.attempts ?? [];
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-6" data-testid="assistant-composer" data-status={item?.status ?? 'new'}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented
            label={t('assistant.mode')}
            value={mode}
            options={[
              { value: 'task', label: t('assistant.mode.task') },
              { value: 'tool', label: t('assistant.mode.tool') },
            ]}
            onChange={(next) => !drafting && setMode(next)}
          />
          <span className="text-sm text-fg-muted">{t(mode === 'tool' ? 'assistant.mode.tool.help' : 'assistant.mode.task.help')}</span>
        </div>
        <label htmlFor={`${id}-objective`} className="sr-only">
          {t('assistant.objective')}
        </label>
        <textarea
          id={`${id}-objective`}
          value={objective}
          onChange={(e) => setObjective(e.target.value.slice(0, MAX_OBJECTIVE))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void start();
            }
          }}
          rows={5}
          disabled={drafting}
          placeholder={t(mode === 'tool' ? 'assistant.placeholder.tool' : 'assistant.placeholder.task')}
          className="w-full resize-y rounded-md border border-control-line bg-canvas p-3 text-base focus-visible:border-focus focus-visible:outline-1 disabled:opacity-60"
          data-testid="assistant-objective"
        />
        <div className="flex flex-wrap items-center gap-2">
          {drafting ? (
            <Button onClick={() => item && stop.mutate(item.id)} disabled={stop.isPending} data-testid="assistant-stop">
              <Square aria-hidden="true" />
              {t('assistant.stop')}
            </Button>
          ) : (
            <Button type="submit" variant="primary" disabled={!ready || !objective.trim() || draft.isPending || save.isPending} data-testid="assistant-draft">
              <Wand2 aria-hidden="true" />
              {item?.source ? t('assistant.draftAgain') : t('assistant.draft')}
            </Button>
          )}
          <span className="text-xs text-fg-subtle">{t('assistant.shortcut')}</span>
        </div>
        {(errorText(draft.error) ?? errorText(save.error) ?? errorText(stop.error)) && (
          <p role="alert" className="text-sm text-danger">
            {errorText(draft.error) ?? errorText(save.error) ?? errorText(stop.error)}
          </p>
        )}
      </form>

      {item && (drafting || attempts.length > 0) && (
        <div className="flex flex-col gap-1 text-sm" role="status" aria-live="polite" data-testid="assistant-progress">
          {drafting && (
            <p className="flex items-center gap-2 font-medium">
              <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
              {item.model ? t('assistant.drafting', { model: item.model }) : t('assistant.draftingNoModel')}
            </p>
          )}
          {attempts.length > 0 && (
            <ol className="flex flex-col gap-0.5 text-fg-muted">
              {attempts.map((a, i) => (
                <li key={i} data-testid="assistant-attempt">
                  {t('assistant.attempt', { round: a.round + 1, seconds: a.seconds.toFixed(1) })} · {a.errors === 0 ? t('assistant.attemptOk') : tn('assistant.attemptErrors', a.errors)}
                  {a.warnings > 0 && <> · {tn('assistant.attemptWarnings', a.warnings)}</>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {item?.error && (
        <p role="alert" className="flex items-start gap-1.5 text-sm text-danger" data-testid="assistant-error">
          <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {item.error}
        </p>
      )}

      {item && !drafting && item.source && <DraftResult item={item} />}

      {item && item.runs.length > 0 && (
        <Card aria-labelledby="assistant-runs">
          <CardHeader id="assistant-runs" title={t('assistant.runs')} />
          <ul className="flex flex-col px-4 py-2">
            {item.runs.map((r) => (
              <li key={r.runId} className="flex items-center gap-2 py-1 text-sm">
                <ListTree aria-hidden="true" className="size-4 text-fg-subtle" />
                <Link to="/runs/$runId" params={{ runId: r.runId }} className="text-accent-text underline underline-offset-2" data-testid="assistant-run-link">
                  {r.mode === 'run' ? t('assistant.runKind.run') : t('assistant.runKind.dry_run')}
                </Link>
                <span className="text-fg-muted">{timeAgo(r.at)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- history

function History({ items, selected, onSelect, onNew }: { items: AssistantItem[]; selected: string | undefined; onSelect(id: string): void; onNew(): void }): React.JSX.Element {
  const remove = useRemoveObjective();
  const clear = useClearHistory();
  const [confirm, setConfirm] = useState(false);
  return (
    <nav aria-label={t('assistant.history')} className="flex w-72 shrink-0 flex-col border-r border-line max-[960px]:w-56" data-testid="assistant-history">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 className="text-sm font-semibold text-fg-muted">{t('assistant.history')}</h2>
        <Button size="sm" onClick={onNew} data-testid="assistant-new">
          <Plus aria-hidden="true" />
          {t('assistant.new')}
        </Button>
      </div>
      {items.length === 0 ? (
        <p className="px-3 py-2 text-sm text-fg-muted">{t('assistant.historyEmpty')}</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-auto px-2">
          {items.map((item) => {
            const Icon = STATUS_ICON[item.status];
            return (
              <li key={item.id} className="group flex items-center" data-testid="assistant-item" data-status={item.status} data-id={item.id}>
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  aria-current={selected === item.id ? 'true' : undefined}
                  className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg-muted hover:bg-hover aria-[current=true]:bg-active aria-[current=true]:text-fg"
                >
                  <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', item.status === 'drafting' && 'animate-spin', item.status === 'failed' && 'text-danger', item.status === 'ready' && 'text-success')} />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2">{item.objective.trim() || t('assistant.untitled')}</span>
                    <span className="flex items-center gap-1 text-xs text-fg-subtle">
                      {item.mode === 'tool' && <Wrench aria-hidden="true" className="size-3" />}
                      {timeAgo(item.updated)}
                    </span>
                  </span>
                </button>
                <Button size="sm" variant="ghost" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={() => remove.mutate(item.id)} aria-label={t('assistant.remove')} data-testid="assistant-remove">
                  <Trash2 aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {items.length > 0 && (
        <div className="border-t border-line px-3 py-2">
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} data-testid="assistant-clear">
            {t('assistant.clear')}
          </Button>
        </div>
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} label={t('assistant.clear')} className="w-[min(440px,calc(100vw-48px))]">
        <div className="flex flex-col gap-3 p-5">
          <h2 className="font-semibold">{t('assistant.clear')}</h2>
          <p className="text-sm">{t('assistant.clearHelp')}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(false)}>{t('action.cancel')}</Button>
            <Button variant="danger" onClick={() => clear.mutate(undefined, { onSettled: () => setConfirm(false) })} data-testid="assistant-clear-yes">
              {t('assistant.clearYes')}
            </Button>
          </div>
        </div>
      </Modal>
    </nav>
  );
}

export function AssistantScreen(): React.JSX.Element {
  const info = useAssistantInfo();
  const { item: selectedId } = route.useSearch();
  const navigate = route.useNavigate();
  // The composer stays mounted while an objective is first saved; it is replaced when another is chosen.
  const [composerKey, setComposerKey] = useState(() => selectedId ?? 'new-0');
  const items = info.data?.items ?? [];
  const selected = useMemo(() => items.find((i) => i.id === selectedId) ?? null, [items, selectedId]);
  const select = (id: string): void => {
    setComposerKey(id);
    void navigate({ search: { item: id } });
  };
  const fresh = (): void => {
    setComposerKey(`new-${Date.now()}`);
    void navigate({ search: {} });
  };
  return (
    <Page title={t('assistant.title')} description={t('assistant.description')} scroll={false}>
      <div className="flex h-full min-h-0" data-testid="assistant-screen">
        <History items={items} selected={selectedId} onSelect={select} onNew={fresh} />
        <div className="min-w-0 flex-1 overflow-auto">
          {info.error ? (
            <EmptyState icon={BotMessageSquare} title={t('assistant.unavailable')}>
              {errorText(info.error)}
            </EmptyState>
          ) : (
            <Composer key={composerKey} item={selected} onCreated={(id) => void navigate({ search: { item: id }, replace: true })} />
          )}
        </div>
      </div>
    </Page>
  );
}
