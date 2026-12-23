// The editor (plan milestone M2c): AEL workflows with highlighting, checks as you type,
// a Problems panel, and Run and Dry run. Documents are files the person opened or saved
// through native dialogs; unsaved text is kept as a draft by the main process.
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { CircleCheck, CircleX, FileCode, FilePlus, FlaskConical, FolderOpen, Play, Save, TriangleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Diagnostic, Draft, EditorDocument, StartMode } from '../../../shared/editor';
import { Page } from '../components/page';
import { EmptyState, ErrorState, LoadingRows } from '../components/states';
import { Button } from '../components/ui/button';
import { Modal } from '../components/ui/modal';
import { Tooltip } from '../components/ui/tooltip';
import { CodeEditor, type CheckOutcome, type CodeEditorHandle } from '../editor/code-editor';
import { RunDialog } from '../editor/run-dialog';
import { t, tn } from '../i18n';
import { unwrap, useCapabilities } from '../lib/api';
import { cn } from '../lib/cn';
import { errorMessage, useDocumentCache, useDocuments, useEditorNotice, useOpenDocuments } from '../lib/editor';
import { useEngineReady } from '../lib/engine';
import { modKey } from '../components/ui/kbd';

const route = getRouteApi('/editor');

/** How long typing pauses before the draft is written. */
const DRAFT_DELAY_MS = 400;

type Check = CheckOutcome | { state: 'checking' } | null;

const isMac = (): boolean => navigator.userAgent.includes('Mac');

export function EditorScreen(): React.JSX.Element {
  const { doc: wanted } = route.useSearch();
  const navigate = useNavigate();
  const documents = useDocuments();
  const cache = useDocumentCache();
  const files = useOpenDocuments();
  const notice = useEditorNotice((s) => s.notice);
  const showNotice = useEditorNotice((s) => s.show);
  const capabilities = useCapabilities();
  const ready = useEngineReady();

  const list = useMemo(() => documents.data ?? [], [documents.data]);
  const active = list.find((d) => d.id === wanted) ?? list[0];
  const activeId = active?.id;

  const editor = useRef<CodeEditorHandle>(null);
  const [content, setContent] = useState<{ id: string; source: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [check, setCheck] = useState<Check>(null);
  const [closing, setClosing] = useState<EditorDocument | null>(null);
  const [run, setRun] = useState<{ source: string } | null>(null);
  const [mode, setMode] = useState<StartMode>('dry_run');

  // -- drafts: written shortly after each pause in typing, and before anything else -------
  const pending = useRef<Draft | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const flush = useCallback(async (): Promise<void> => {
    window.clearTimeout(timer.current);
    const draft = pending.current;
    pending.current = null;
    if (!draft) return;
    try {
      cache.put(await unwrap(window.ael.editor.draft(draft)));
    } catch (error) {
      showNotice({ tone: 'danger', message: errorMessage(error) });
    }
  }, [cache, showNotice]);
  const flushRef = useRef(flush);
  flushRef.current = flush;
  useEffect(() => () => void flushRef.current(), []);

  // -- the active document's text --------------------------------------------------------
  useEffect(() => {
    if (!activeId) {
      setContent(null);
      return;
    }
    let cancelled = false;
    setLoadError(null);
    void (async () => {
      await flushRef.current();
      try {
        const loaded = await unwrap(window.ael.editor.read(activeId));
        if (cancelled) return;
        cache.put(loaded.document);
        setCheck({ state: 'checking' });
        setContent({ id: activeId, source: loaded.source });
      } catch (error) {
        if (cancelled) return;
        setContent(null);
        setLoadError(errorMessage(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, cache]);

  // A check that found the engine away is repeated once it is back.
  useEffect(() => {
    if (ready) editor.current?.recheck();
  }, [ready]);

  // A save message fades; a problem stays until dismissed or replaced.
  useEffect(() => {
    if (notice?.tone !== 'success') return;
    const id = window.setTimeout(() => showNotice(null), 4_000);
    return () => window.clearTimeout(id);
  }, [notice, showNotice]);

  const onChange = (source: string): void => {
    if (!content) return;
    pending.current = { id: content.id, source };
    setCheck({ state: 'checking' });
    if (active && active.id === content.id && !active.dirty) cache.put({ ...active, dirty: true });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flushRef.current(), DRAFT_DELAY_MS);
  };

  const save = async (as: boolean): Promise<void> => {
    if (!content || !editor.current) return;
    const source = editor.current.source();
    // The draft is on disk before the dialog opens, so a cancelled Save as loses nothing.
    pending.current = { id: content.id, source };
    await flush();
    try {
      const draft = { id: content.id, source };
      const doc = await unwrap(as ? window.ael.editor.saveAs(draft) : window.ael.editor.save(draft));
      if (!doc) return;
      cache.put(doc);
      showNotice({ tone: 'success', message: t('editor.savedFile', { name: doc.name }) });
    } catch (error) {
      showNotice({ tone: 'danger', message: errorMessage(error) });
    }
  };

  const close = async (doc: EditorDocument): Promise<void> => {
    if (doc.id === content?.id) {
      window.clearTimeout(timer.current);
      pending.current = null;
    }
    try {
      await unwrap(window.ael.editor.close(doc.id));
      cache.remove(doc.id);
      if (doc.id === activeId) {
        const next = list.find((d) => d.id !== doc.id);
        void navigate({ to: '/editor', search: { doc: next?.id }, replace: true });
      }
    } catch (error) {
      showNotice({ tone: 'danger', message: errorMessage(error) });
    }
  };
  const requestClose = (doc: EditorDocument): void => {
    if (doc.dirty) setClosing(doc);
    else void close(doc);
  };

  const openRun = (next: StartMode): void => {
    if (!content || !editor.current) return;
    setMode(next);
    setRun({ source: editor.current.source() });
  };

  // -- shortcuts: Ctrl or Cmd + S, Shift+S, O, N and Enter ---------------------------------
  const keys = useRef({ save, openRun, files, mode });
  keys.current = { save, openRun, files, mode };
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = isMac() ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || document.querySelector('dialog[open]')) return;
      const key = event.key.toLowerCase();
      const k = keys.current;
      let action: (() => unknown) | null = null;
      if (key === 's') action = () => k.save(event.shiftKey);
      else if (key === 'o' && !event.shiftKey) action = () => k.files.open();
      else if (key === 'n' && !event.shiftKey) action = () => k.files.create();
      else if (key === 'enter' && !event.shiftKey) action = () => k.openRun(k.mode);
      if (!action) return;
      // Before the editor sees it (Ctrl+Enter would insert a line there).
      event.preventDefault();
      event.stopPropagation();
      void action();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const tools = useMemo(
    () => (capabilities.data ?? []).map((c) => ({ name: c.name, detail: c.displayName, info: c.summary ?? c.description })),
    [capabilities.data],
  );

  const shortcut = (key: string): string => `${modKey()}+${key}`;
  const editing = active && content?.id === active.id;
  return (
    <Page
      title={active ? active.name : t('editor.title')}
      description={active ? (active.folder ?? t('editor.notSavedYet')) : undefined}
      scroll={false}
      actions={
        editing && (
          <>
            <span data-testid="save-state" data-dirty={active.dirty} className="mr-1 flex items-center gap-1.5 text-sm text-fg-muted">
              {active.dirty ? (
                <>
                  <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
                  {t('editor.unsaved')}
                </>
              ) : (
                t('editor.saved')
              )}
            </span>
            <Tooltip content={shortcut('S')}>
              <Button size="sm" onClick={() => void save(false)}>
                <Save aria-hidden="true" />
                {t('editor.save')}
              </Button>
            </Tooltip>
            <Tooltip content={shortcut('Shift+S')}>
              <Button size="sm" variant="ghost" onClick={() => void save(true)}>
                {t('editor.saveAs')}
              </Button>
            </Tooltip>
            <Tooltip content={t('runForm.mode.dry_run.help')}>
              <Button size="sm" onClick={() => openRun('dry_run')}>
                <FlaskConical aria-hidden="true" />
                {t('editor.dryRun')}
              </Button>
            </Tooltip>
            <Tooltip content={shortcut('Enter')}>
              <Button size="sm" variant="primary" onClick={() => openRun('run')}>
                <Play aria-hidden="true" />
                {t('editor.run')}
              </Button>
            </Tooltip>
          </>
        )
      }
    >
      <div className="flex h-full min-h-0">
        <nav aria-label={t('editor.documents')} className="flex w-56 shrink-0 flex-col border-r border-line bg-panel max-[960px]:w-44">
          <div className="flex gap-1 p-2">
            <Tooltip content={shortcut('N')}>
              <Button size="sm" variant="ghost" onClick={() => void files.create()}>
                <FilePlus aria-hidden="true" />
                {t('editor.new')}
              </Button>
            </Tooltip>
            <Tooltip content={shortcut('O')}>
              <Button size="sm" variant="ghost" onClick={() => void files.open()}>
                <FolderOpen aria-hidden="true" />
                {t('editor.open')}
              </Button>
            </Tooltip>
          </div>
          <ul className="min-h-0 flex-1 overflow-auto px-2 pb-2" data-testid="documents">
            {list.map((doc) => (
              <li
                key={doc.id}
                data-active={doc.id === activeId}
                className="group flex items-center rounded-md hover:bg-hover data-[active=true]:bg-active"
              >
                <Link
                  to="/editor"
                  search={{ doc: doc.id }}
                  aria-current={doc.id === activeId ? 'page' : undefined}
                  title={doc.folder}
                  className="flex h-8 min-w-0 flex-1 items-center gap-2 pl-2 text-sm compact:h-7"
                >
                  {doc.missing ? (
                    <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
                  ) : (
                    <FileCode aria-hidden="true" className="size-4 shrink-0 text-fg-subtle" />
                  )}
                  <span className={cn('truncate', doc.id === activeId && 'font-medium')}>{doc.name}</span>
                  {doc.dirty && (
                    <span className="ml-auto flex shrink-0 items-center">
                      <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
                      <span className="sr-only">{t('editor.unsaved')}</span>
                    </span>
                  )}
                </Link>
                <button
                  type="button"
                  onClick={() => requestClose(doc)}
                  aria-label={t('editor.close', { name: doc.name })}
                  className="mx-0.5 grid size-6 shrink-0 place-items-center rounded-sm text-fg-subtle opacity-60 group-hover:opacity-100 hover:bg-active hover:text-fg focus-visible:opacity-100"
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          {notice && (
            <div
              role={notice.tone === 'danger' ? 'alert' : 'status'}
              data-testid="editor-notice"
              className={cn(
                'flex items-center gap-2 border-b border-line px-4 py-2 text-sm',
                notice.tone === 'danger' ? 'bg-danger-subtle text-danger' : 'bg-success-subtle text-success',
              )}
            >
              {notice.tone === 'danger' ? <CircleX aria-hidden="true" className="size-4 shrink-0" /> : <CircleCheck aria-hidden="true" className="size-4 shrink-0" />}
              <span className="min-w-0 flex-1">{notice.message}</span>
              <button type="button" onClick={() => showNotice(null)} aria-label={t('action.close')} className="grid size-6 place-items-center rounded-sm hover:bg-hover">
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          )}
          {editing && active.missing && (
            <p className="flex items-center gap-2 border-b border-line bg-warning-subtle px-4 py-2 text-sm text-warning">
              <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
              {t('editor.missing')}
            </p>
          )}
          {documents.isPending ? (
            <LoadingRows />
          ) : documents.error ? (
            <ErrorState error={documents.error} onRetry={() => void documents.refetch()} />
          ) : !active ? (
            <EmptyState
              icon={FileCode}
              title={t('editor.empty.title')}
              className="h-full"
              action={
                <div className="flex gap-2">
                  <Button variant="primary" onClick={() => void files.create()}>
                    <FilePlus aria-hidden="true" />
                    {t('palette.newWorkflow')}
                  </Button>
                  <Button onClick={() => void files.open()}>
                    <FolderOpen aria-hidden="true" />
                    {t('palette.openWorkflow')}
                  </Button>
                </div>
              }
            >
              {t('editor.empty.body')}
            </EmptyState>
          ) : loadError ? (
            <ErrorState error={t('editor.loadError', { message: loadError })} />
          ) : !editing ? (
            <LoadingRows />
          ) : (
            <>
              <div className="min-h-0 flex-1">
                <CodeEditor
                  ref={editor}
                  docKey={content.id}
                  initial={content.source}
                  label={t('editor.label', { name: active.name })}
                  onChange={onChange}
                  check={(source) => unwrap(window.ael.editor.check(source))}
                  onChecked={setCheck}
                  tools={tools}
                />
              </div>
              <Problems check={check} onGo={(d) => editor.current?.goTo(d.line, d.col)} />
            </>
          )}
        </div>
      </div>

      <Modal
        open={closing !== null}
        onClose={() => setClosing(null)}
        labelledBy="discard-title"
        describedBy="discard-body"
        className="w-[min(440px,calc(100vw-48px))]"
      >
        {closing && (
          <div className="p-5">
            <h2 id="discard-title" className="text-md font-semibold">
              {t('editor.discard.title', { name: closing.name })}
            </h2>
            <p id="discard-body" className="mt-2 text-fg-muted">
              {t('editor.discard.body')}
            </p>
            <div className="mt-5 flex justify-end gap-2">
              <Button data-autofocus onClick={() => setClosing(null)}>
                {t('editor.cancel')}
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const doc = closing;
                  setClosing(null);
                  void close(doc);
                }}
              >
                {t('editor.discard.confirm')}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {editing && (
        <RunDialog
          open={run !== null}
          onClose={() => {
            setRun(null);
            editor.current?.focus();
          }}
          document={active}
          source={run?.source ?? ''}
          mode={mode}
          onMode={setMode}
        />
      )}
    </Page>
  );
}

function Problems({ check, onGo }: { check: Check; onGo(d: Diagnostic): void }): React.JSX.Element {
  const diagnostics = check?.state === 'checked' ? check.diagnostics : [];
  const status =
    check === null || check.state === 'checking'
      ? t('editor.problems.checking')
      : check.state === 'offline'
        ? t('editor.problems.offline')
        : check.state === 'failed'
          ? t('editor.problems.failed', { message: check.message })
          : check.state === 'too_large'
            ? t('editor.problems.tooLarge')
            : diagnostics.length > 0
              ? tn('editor.problems.count', diagnostics.length)
              : t('editor.problems.none');
  return (
    <section aria-labelledby="problems-heading" data-testid="problems" className="flex max-h-52 min-h-0 shrink-0 flex-col border-t border-line bg-panel">
      <header className="flex h-9 shrink-0 items-center gap-3 px-4">
        <h2 id="problems-heading" className="text-sm font-semibold">
          {t('editor.problems')}
        </h2>
        <span role="status" data-testid="problems-status" data-state={check?.state ?? 'checking'} className="flex items-center gap-1.5 text-sm text-fg-muted">
          {check?.state === 'checked' && diagnostics.length === 0 && <CircleCheck aria-hidden="true" className="size-4 text-success" />}
          {status}
        </span>
      </header>
      {diagnostics.length > 0 && (
        <ul className="min-h-0 overflow-auto pb-1">
          {diagnostics.map((d, i) => (
            <li key={`${d.code}-${d.line}-${d.col}-${i}`}>
              <button
                type="button"
                data-testid="problem"
                data-code={d.code}
                onClick={() => onGo(d)}
                className="flex w-full items-start gap-2 px-4 py-1.5 text-left hover:bg-hover"
              >
                {d.severity === 'error' ? (
                  <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
                ) : (
                  <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                )}
                <span className="min-w-0 flex-1">
                  <span className="sr-only">{d.severity === 'error' ? t('editor.problems.error') : t('editor.problems.warning')}: </span>
                  {d.message}
                  {d.hint && <span className="block text-sm text-fg-muted">{d.hint}</span>}
                </span>
                <span className="shrink-0 font-mono text-xs text-fg-subtle">{d.code}</span>
                {d.line > 0 && <span className="w-32 shrink-0 text-right text-xs text-fg-subtle">{t('editor.problems.at', { line: d.line, col: d.col })}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
