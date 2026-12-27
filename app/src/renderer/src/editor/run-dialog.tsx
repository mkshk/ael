// The run dialog: the engine compiles the editor's text, and the person picks the workflow,
// fills its inputs and starts a dry run or a real run. A real run works in the document's
// working folder, which the main process holds; the page can only ask to change it, and the
// change happens in a native folder dialog.
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { CircleX, FolderOpen, TriangleAlert, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { CompileResult, EditorDocument, RunnableWorkflow, StartMode } from '../../../shared/editor';
import { coerceInput } from '../../../shared/inputs';
import { EffectBadge } from '../components/effect-badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { Segmented } from '../components/ui/segmented';
import { t } from '../i18n';
import { ApiError, unwrap } from '../lib/api';
import { cn } from '../lib/cn';
import { useDocumentCache } from '../lib/editor';

export interface RunDialogProps {
  open: boolean;
  onClose(): void;
  document: EditorDocument;
  /** The editor's text when the dialog opened. */
  source: string;
  mode: StartMode;
  onMode(mode: StartMode): void;
}

/** A text or path input's default as one would type it: "out/a.txt" shows as out/a.txt. */
function placeholderOf(input: RunnableWorkflow['inputs'][number]): string {
  if (input.default === undefined) return '';
  if ((input.kind === 'text' || input.kind === 'path') && /^".*"$/s.test(input.default)) {
    try {
      const text: unknown = JSON.parse(input.default);
      if (typeof text === 'string') return text;
    } catch {
      // An AEL string with ${...} or escapes JSON does not read: show it as written.
    }
  }
  return input.default;
}

function startError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'bad_workdir') return t('runForm.error.workdir');
    if (error.code === 'engine_unavailable') return t('runForm.error.offline');
  }
  return error instanceof Error ? error.message : String(error);
}

export function RunDialog({ open, onClose, document, source, mode, onMode }: RunDialogProps): React.JSX.Element {
  const titleId = useId();
  const compile = useMutation({ mutationFn: (text: string) => unwrap(window.ael.editor.compile(text)) });
  const { mutate: runCompile, reset: resetCompile } = compile;
  useEffect(() => {
    if (open) runCompile(source);
    else resetCompile();
  }, [open, source, runCompile, resetCompile]);

  const result = compile.data;
  const workflows = result?.ok ? result.workflows : [];
  const [chosen, setChosen] = useState<string | null>(null);
  const workflow = workflows.find((w) => w.name === chosen) ?? workflows[0];

  return (
    <Modal open={open} onClose={onClose} labelledBy={titleId} dismissible={false} className="w-[min(720px,calc(100vw-48px))]">
      <div className="flex max-h-[85vh] flex-col">
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 id={titleId} className="truncate text-md font-semibold">
            {workflow ? t('runForm.title', { workflow: workflow.name }) : t('runForm.titleNone')}
          </h2>
          <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </header>
        {compile.isPending && (
          <p role="status" className="px-5 py-8 text-center text-fg-muted">
            {t('runForm.checking')}
          </p>
        )}
        {compile.error && (
          <div className="px-5 py-6">
            <p role="alert" className="text-danger">
              {startError(compile.error)}
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button onClick={onClose}>{t('editor.cancel')}</Button>
              <Button onClick={() => runCompile(source)}>{t('action.retry')}</Button>
            </div>
          </div>
        )}
        {result && !result.ok && <CompileErrors result={result} onClose={onClose} />}
        {result?.ok && workflows.length === 0 && <p className="px-5 py-8 text-center text-fg-muted">{t('runForm.noWorkflow')}</p>}
        {result?.ok && workflow && (
          <RunForm
            key={workflow.name}
            document={document}
            source={source}
            workflows={workflows}
            workflow={workflow}
            onWorkflow={setChosen}
            mode={mode}
            onMode={onMode}
            onClose={onClose}
          />
        )}
      </div>
    </Modal>
  );
}

function CompileErrors({ result, onClose }: { result: Extract<CompileResult, { ok: false }>; onClose(): void }): React.JSX.Element {
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  return (
    <div className="min-h-0 overflow-auto px-5 py-4">
      <p role="alert" className="font-medium">
        {t('runForm.hasErrors')}
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {errors.map((d, i) => (
          <li key={i} className="flex gap-2">
            <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
            <span>
              {d.message}
              <span className="ml-2 text-sm text-fg-subtle">{t('editor.problems.at', { line: d.line, col: d.col })}</span>
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-4 flex justify-end">
        <Button onClick={onClose}>{t('action.close')}</Button>
      </div>
    </div>
  );
}

/**
 * Turns the typed values into the inputs a run gets, the way `ael run -i` reads them; a problem per input
 * that does not read. A dry run makes up a sample for a required input left empty; a real run cannot.
 */
export function collectInputs(inputs: RunnableWorkflow['inputs'], values: Record<string, string>, mode: StartMode, filled: ReadonlySet<string> = new Set()): { inputs: Record<string, unknown>; problems: Record<string, string> } {
  const out: Record<string, unknown> = {};
  const problems: Record<string, string> = {};
  for (const input of inputs) {
    const coerced = coerceInput(values[input.name] ?? '', input.kind, input.optional);
    if (!coerced.ok) problems[input.name] = coerced.message;
    else if (coerced.value !== undefined) out[input.name] = coerced.value;
    else if (input.required && mode === 'run' && !filled.has(input.name)) problems[input.name] = t('runForm.missing');
  }
  return { inputs: out, problems };
}

export interface InputFieldsProps {
  inputs: RunnableWorkflow['inputs'];
  mode: StartMode;
  values: Record<string, string>;
  onValues(update: (values: Record<string, string>) => Record<string, string>): void;
  errors: Record<string, string>;
  /** A note under an input in place of its default (a pack's prompt, for example). */
  notes?: Record<string, string>;
  /** In a dialog the first field takes the focus; on a plan card in a thread it does not. */
  autoFocusFirst?: boolean;
}

/** The fields for a workflow's inputs: the run dialog's, the plan card's and the Packs screen's. */
export function InputFields({ inputs, mode, values, onValues, errors, notes, autoFocusFirst = true }: InputFieldsProps): React.JSX.Element {
  const ids = useId();
  return (
    <fieldset className="mt-5">
      <legend className="mb-2 text-sm font-semibold">{t('runForm.inputs')}</legend>
      {inputs.length === 0 && <p className="text-fg-muted">{t('runForm.noInputs')}</p>}
      <div className="grid gap-3">
        {inputs.map((input, index) => {
          const id = `${ids}-${input.name}`;
          // The form appears once the engine has compiled the text, in an open dialog.
          const first = index === 0 && autoFocusFirst;
          const error = errors[input.name];
          const note = notes?.[input.name] ?? (input.default !== undefined ? t('runForm.default', { value: input.default }) : input.required && mode === 'dry_run' ? t('runForm.sample') : '');
          const help = [note, input.kind === 'path' && mode === 'run' ? t('runForm.pathHelp') : ''].filter(Boolean).join(' · ');
          const set = (text: string): void => onValues((v) => ({ ...v, [input.name]: text }));
          return (
            <div key={input.name} className="grid gap-1">
              <label htmlFor={id} className="flex items-baseline gap-2">
                <span className="font-mono text-sm font-medium">{input.name}</span>
                <span className="font-mono text-xs text-fg-subtle">{input.type}</span>
                <span className="text-xs text-fg-subtle">{input.required ? t('runForm.required') : t('runForm.optional')}</span>
              </label>
              {input.kind === 'bool' ? (
                <select
                  id={id}
                  autoFocus={first}
                  value={values[input.name] ?? ''}
                  onChange={(e) => set(e.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={`${id}-help ${id}-error`}
                  className="h-control w-40 rounded-md border border-control-line bg-canvas px-2 text-base"
                >
                  <option value="">{t('runForm.bool.unset')}</option>
                  <option value="true">{t('runForm.bool.true')}</option>
                  <option value="false">{t('runForm.bool.false')}</option>
                </select>
              ) : (
                <Input
                  id={id}
                  autoFocus={first}
                  value={values[input.name] ?? ''}
                  onChange={(e) => set(e.target.value)}
                  placeholder={placeholderOf(input)}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={`${id}-help ${id}-error`}
                  className={cn('font-mono text-sm', error && 'border-danger')}
                />
              )}
              <p id={`${id}-help`} className="text-xs text-fg-subtle">
                {help}
              </p>
              <p id={`${id}-error`} className="text-sm text-danger" role={error ? 'alert' : undefined}>
                {error}
              </p>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

interface RunFormProps {
  document: EditorDocument;
  source: string;
  workflows: RunnableWorkflow[];
  workflow: RunnableWorkflow;
  onWorkflow(name: string): void;
  mode: StartMode;
  onMode(mode: StartMode): void;
  onClose(): void;
}

function RunForm({ document, source, workflows, workflow, onWorkflow, mode, onMode, onClose }: RunFormProps): React.JSX.Element {
  const navigate = useNavigate();
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const start = useMutation({
    mutationFn: (inputs: Record<string, unknown>) =>
      unwrap(window.ael.runs.start({ source, workflow: workflow.name, inputs, mode, documentId: document.id })),
    onSuccess: (started) => {
      onClose();
      void navigate({ to: '/runs/$runId', params: { runId: started.runId } });
    },
  });

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    const { inputs, problems } = collectInputs(workflow.inputs, values, mode);
    setErrors(problems);
    if (Object.keys(problems).length === 0) start.mutate(inputs);
  };

  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          {workflows.length > 1 && (
            <label className="flex items-center gap-2 text-sm">
              <span className="text-fg-muted">{t('runForm.workflow')}</span>
              <select
                value={workflow.name}
                onChange={(e) => onWorkflow(e.target.value)}
                className="h-control rounded-md border border-control-line bg-canvas px-2 text-base"
              >
                {workflows.map((w) => (
                  <option key={w.name} value={w.name}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Segmented
            label={t('runForm.mode')}
            value={mode}
            options={[
              { value: 'dry_run', label: t('runForm.mode.dry_run') },
              { value: 'run', label: t('runForm.mode.run') },
            ]}
            onChange={onMode}
          />
          <span className="flex items-center gap-2 text-sm text-fg-muted">
            {t('runForm.effect')}
            <EffectBadge effect={workflow.effect} />
          </span>
        </div>
        <p className="mt-2 text-sm text-fg-muted" data-testid="run-mode-help">
          {t(mode === 'run' ? 'runForm.mode.run.help' : 'runForm.mode.dry_run.help')}
        </p>
        {workflow.description && <p className="mt-3">{workflow.description}</p>}

        <InputFields inputs={workflow.inputs} mode={mode} values={values} onValues={setValues} errors={errors} />

        {mode === 'run' && <WorkingFolder document={document} />}

        <details className="mt-5 rounded-md border border-line">
          <summary className="cursor-default px-3 py-2 text-sm font-semibold">{t('runForm.plan')}</summary>
          <p className="px-3 text-sm text-fg-muted">{t('runForm.plan.help')}</p>
          <pre tabIndex={0} data-testid="run-plan" className="m-3 max-h-64 overflow-auto rounded-md bg-panel p-3 font-mono text-xs whitespace-pre">
            {workflow.plan}
          </pre>
        </details>
      </div>
      <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
        {start.error && (
          <p role="alert" className="mr-auto flex items-center gap-1.5 text-sm text-danger">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
            {startError(start.error)}
          </p>
        )}
        <Button onClick={onClose}>{t('editor.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={start.isPending} autoFocus={workflow.inputs.length === 0}>
          {start.isPending ? t('runForm.starting') : t(mode === 'run' ? 'runForm.start.run' : 'runForm.start.dry_run')}
        </Button>
      </footer>
    </form>
  );
}

function WorkingFolder({ document }: { document: EditorDocument }): React.JSX.Element {
  const cache = useDocumentCache();
  const [error, setError] = useState<string | null>(null);
  const change = async (work: () => Promise<EditorDocument | null>): Promise<void> => {
    try {
      setError(null);
      const doc = await work();
      if (doc) cache.put(doc);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <section className="mt-5" aria-labelledby="workdir-heading">
      <h3 id="workdir-heading" className="mb-1 text-sm font-semibold">
        {t('runForm.workdir')}
      </h3>
      {document.workdir ? (
        <div className="flex flex-wrap items-center gap-2">
          <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-fg-subtle" />
          <code data-testid="run-workdir" className="min-w-0 truncate font-mono text-sm" title={document.workdir}>
            {document.workdir}
          </code>
          <span className="text-sm text-fg-muted">{document.workdirChosen ? t('runForm.workdir.chosen') : t('runForm.workdir.file')}</span>
        </div>
      ) : (
        <p className="text-sm text-fg-muted">{t('runForm.workdir.untitled')}</p>
      )}
      <div className="mt-2 flex gap-2">
        <Button size="sm" onClick={() => void change(() => unwrap(window.ael.editor.chooseWorkdir(document.id)))}>
          {t('runForm.workdir.change')}
        </Button>
        {document.workdirChosen && (
          <Button size="sm" variant="ghost" onClick={() => void change(() => unwrap(window.ael.editor.clearWorkdir(document.id)))}>
            {t(document.untitled ? 'runForm.workdir.resetUntitled' : 'runForm.workdir.reset')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-1 text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
