// One open document (/docs/$docId, decision 0025), edited live with the tasks that write in it: the editor,
// comments, the tasks' history with undo, and export through the system's save dialog. Undoing a task's
// edits and deleting count as the person's click (presence), so they happen only from these buttons.
// Loaded on demand from the router: Plate and Yjs are most of its size.
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { Bot, Download, FileText, History, LoaderCircle, MessageSquare, Trash2, Undo2, X } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { DOC_FORMATS, type DocFormat, type DocInfo } from '../../../shared/docs';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { DocRequestPreview } from '../components/doc-preview';
import { DocEditor } from '../docs/editor';
import { LiveDoc, type LiveState } from '../docs/live';
import { t, tn } from '../i18n';
import { cn } from '../lib/cn';
import { useApprovals, useDecide } from '../lib/api';
import { useDocExport, useDocHistory, useDocRename, useDocUndo } from '../lib/docs';
import { timeAgo } from '../lib/format';
import { Author, DeleteDocument, message, Problem } from './docs';

const docRoute = getRouteApi('/docs/$docId');

function useLiveDoc(id: string): { live: LiveDoc; state: LiveState } {
  const live = useMemo(() => new LiveDoc(window.ael.docs, id), [id]);
  useEffect(() => {
    void live.open();
    return () => void live.close();
  }, [live]);
  const state = useSyncExternalStore(
    (listener) => live.subscribe(listener),
    () => live.state,
  );
  return { live, state };
}

interface Comment {
  id: string;
  block: string;
  text: string;
  by: string;
  at: string;
  resolved: boolean;
}

function useComments(live: LiveDoc): Comment[] {
  const [comments, setComments] = useState<Comment[]>([]);
  useEffect(() => {
    const map = live.comments;
    const read = (): void => {
      const out: Comment[] = [];
      map.forEach((value, key) => {
        if (typeof value !== 'object' || value === null) return;
        const v = value as Record<string, unknown>;
        if (typeof v.text !== 'string' || typeof v.block !== 'string') return;
        out.push({ id: key, block: v.block, text: v.text, by: typeof v.by === 'string' ? v.by : 'you', at: typeof v.at === 'string' ? v.at : '', resolved: v.resolved === true });
      });
      setComments(out.sort((a, b) => a.at.localeCompare(b.at)));
    };
    read();
    map.observe(read);
    return () => map.unobserve(read);
  }, [live]);
  return comments;
}

function newCommentId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  let id = 'c';
  while (id.length < 11) for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 252 && id.length < 11) id += alphabet[b % 36];
  return id;
}

function CommentsPanel({ live, block }: { live: LiveDoc; block: string | null }): React.JSX.Element {
  const comments = useComments(live);
  const [text, setText] = useState('');
  const [showResolved, setShowResolved] = useState(false);
  const shown = comments.filter((c) => showResolved || !c.resolved);
  const jump = (id: string): void => document.querySelector(`[data-block-id="${id}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  return (
    <section aria-labelledby="doc-comments" className="flex min-h-0 flex-col gap-3">
      <h2 id="doc-comments" className="text-sm font-semibold text-fg-muted">
        {t('docs.comments.title')}
      </h2>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!block || !text.trim()) return;
          live.comments.set(newCommentId(), { block, text: text.trim().slice(0, 4000), by: 'you', at: new Date().toISOString().replace(/\.\d+Z$/, '+00:00'), resolved: false });
          setText('');
        }}
      >
        <textarea
          aria-label={t('docs.comments.new')}
          placeholder={block ? t('docs.comments.placeholder') : t('docs.comments.pickBlock')}
          disabled={!block}
          value={text}
          maxLength={4000}
          rows={3}
          onChange={(e) => setText(e.target.value)}
          className="w-full resize-y rounded-md border border-control-line bg-canvas p-2 text-sm focus-visible:border-focus focus-visible:outline-1 disabled:opacity-60"
        />
        <Button type="submit" size="sm" disabled={!block || !text.trim()} className="self-end">
          {t('docs.comments.add')}
        </Button>
      </form>
      {shown.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('docs.comments.none')}</p>
      ) : (
        <ul className="flex flex-col gap-2 overflow-auto">
          {shown.map((c) => (
            <li key={c.id} className={cn('rounded-md border border-line p-2.5 text-sm', c.resolved && 'opacity-60')} data-testid="doc-comment">
              <div className="mb-1 flex items-center gap-2 text-xs text-fg-muted">
                {c.by.startsWith('run:') ? (
                  <Link to="/runs/$runId" params={{ runId: c.by.slice(4) }} className="inline-flex items-center gap-1 hover:underline">
                    <Bot aria-hidden="true" className="size-3.5" />
                    {t('docs.by.task')}
                  </Link>
                ) : (
                  <span>{t('docs.by.you')}</span>
                )}
                {c.at && <span>{timeAgo(c.at)}</span>}
                <button type="button" className="ml-auto hover:text-fg hover:underline" onClick={() => jump(c.block)}>
                  {t('docs.comments.show')}
                </button>
              </div>
              <p className="break-words whitespace-pre-wrap">{c.text}</p>
              {!c.resolved && (
                <button
                  type="button"
                  className="mt-1 text-xs text-fg-muted hover:text-fg hover:underline"
                  onClick={() => live.comments.set(c.id, { block: c.block, text: c.text, by: c.by, at: c.at, resolved: true })}
                >
                  {t('docs.comments.resolve')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {comments.some((c) => c.resolved) && (
        <button type="button" className="self-start text-xs text-fg-muted hover:underline" onClick={() => setShowResolved(!showResolved)}>
          {showResolved ? t('docs.comments.hideResolved') : t('docs.comments.showResolved')}
        </button>
      )}
    </section>
  );
}

function HistoryPanel({ id }: { id: string }): React.JSX.Element {
  const history = useDocHistory(id, true);
  const undo = useDocUndo();
  return (
    <section aria-labelledby="doc-history" className="flex flex-col gap-3">
      <h2 id="doc-history" className="text-sm font-semibold text-fg-muted">
        {t('docs.history.title')}
      </h2>
      <p className="text-sm text-fg-muted">{t('docs.history.body')}</p>
      <Problem error={undo.error} />
      <QueryView query={history} loading={<p className="text-sm text-fg-muted">{t('app.loading')}</p>}>
        {(runs) =>
          runs.length === 0 ? (
            <p className="text-sm text-fg-muted">{t('docs.history.none')}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {runs.map((r) => (
                <li key={r.run} className="flex items-center gap-2 rounded-md border border-line p-2.5 text-sm" data-testid="doc-history-run">
                  <div className="min-w-0 flex-1">
                    <Link to="/runs/$runId" params={{ runId: r.run }} className="inline-flex items-center gap-1 font-medium hover:underline">
                      <Bot aria-hidden="true" className="size-3.5" />
                      {t('docs.history.task')}
                    </Link>
                    <p className="text-xs text-fg-muted">
                      {tn('docs.history.blocks', r.blocks)} · {timeAgo(r.last)}
                    </p>
                  </div>
                  <Button size="sm" disabled={undo.isPending} onClick={() => undo.mutate({ id, run: r.run })}>
                    <Undo2 aria-hidden="true" />
                    {t('docs.history.undo')}
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </QueryView>
    </section>
  );
}

/** Tasks asking to change this document (it is not theirs and was not attached): decided here, as it is watched. */
function Requests({ docId }: { docId: string }): React.JSX.Element | null {
  const approvals = useApprovals();
  const decide = useDecide();
  const asking = (approvals.data ?? []).filter(
    (a) => a.preview?.kind === 'document' && (a.preview.document === docId || a.preview.grants.write.includes(docId) || a.preview.grants.read.includes(docId)),
  );
  if (asking.length === 0) return null;
  return (
    <section aria-label={t('docs.request.label')} className="flex max-h-[45%] shrink-0 flex-col gap-3 overflow-auto border-b border-line bg-warning-subtle px-6 py-3">
      {asking.map((a) => (
        <article key={`${a.runId}/${a.node}`} className="flex flex-col gap-2" data-testid="doc-request">
          <div className="flex flex-wrap items-center gap-2">
            <Bot aria-hidden="true" className="size-4 text-warning" />
            <p className="font-medium">{a.capability.startsWith('document.read') || a.capability.startsWith('document.outline') || a.capability.startsWith('document.find') || a.capability.startsWith('document.comments') ? t('docs.request.read') : t('docs.request.write')}</p>
            <Link to="/approvals" search={{ run: a.runId, node: a.node }} className="text-sm text-fg-muted hover:underline">
              {t('docs.request.details')}
            </Link>
            <span className="ml-auto flex gap-2">
              <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ runId: a.runId, node: a.node, decision: 'deny', argsHash: a.argsHash })}>
                {t('approvals.deny')}
              </Button>
              <Button size="sm" variant="primary" disabled={decide.isPending} onClick={() => decide.mutate({ runId: a.runId, node: a.node, decision: 'approve', argsHash: a.argsHash })}>
                {t('approvals.approve')}
              </Button>
            </span>
          </div>
          {a.preview?.kind === 'document' && <DocRequestPreview preview={a.preview} compact />}
        </article>
      ))}
      {decide.error && (
        <p role="alert" className="text-sm text-danger">
          {message(decide.error)}
        </p>
      )}
    </section>
  );
}

function Title({ doc }: { doc: DocInfo }): React.JSX.Element {
  const rename = useDocRename();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(doc.title);
  if (!editing) {
    return (
      <button type="button" className="max-w-full truncate rounded-sm text-left hover:bg-hover" title={t('docs.rename')} onClick={() => (setValue(doc.title), setEditing(true))}>
        {doc.title}
      </button>
    );
  }
  const save = (): void => {
    const title = value.trim();
    if (title && title !== doc.title) rename.mutate({ id: doc.id, title });
    setEditing(false);
  };
  return (
    <input
      autoFocus
      aria-label={t('docs.rename')}
      value={value}
      maxLength={200}
      onChange={(e) => setValue(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter') save();
        if (e.key === 'Escape') setEditing(false);
      }}
      className="w-full rounded-sm border border-control-line bg-canvas px-1 text-lg font-semibold"
    />
  );
}

function ExportMenu({ id }: { id: string }): React.JSX.Element {
  const exporter = useDocExport();
  const [open, setOpen] = useState(false);
  const names: Record<DocFormat, string> = { docx: t('docs.export.docx'), pdf: t('docs.export.pdf'), md: t('docs.export.md'), html: t('docs.export.html') };
  return (
    <div className="relative">
      <Button aria-expanded={open} aria-haspopup="menu" disabled={exporter.isPending} onClick={() => setOpen(!open)}>
        {exporter.isPending ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <Download aria-hidden="true" />}
        {t('docs.export.action')}
      </Button>
      {open && (
        <ul role="menu" className="absolute right-0 z-20 mt-1 w-48 rounded-md border border-line bg-canvas p-1 shadow-md">
          {DOC_FORMATS.map((format) => (
            <li key={format} role="none">
              <button
                type="button"
                role="menuitem"
                className="w-full rounded-sm px-2.5 py-1.5 text-left text-sm hover:bg-hover"
                onClick={() => {
                  setOpen(false);
                  exporter.mutate({ id, format });
                }}
              >
                {names[format]}
              </button>
            </li>
          ))}
        </ul>
      )}
      {exporter.error && (
        <p role="alert" className="absolute right-0 mt-1 w-72 rounded-md border border-line bg-canvas p-2 text-sm text-danger shadow-md">
          {message(exporter.error)}
        </p>
      )}
      {exporter.data && (
        <p role="status" className="sr-only">
          {t('docs.export.done', { path: exporter.data.path })}
        </p>
      )}
    </div>
  );
}

/** How long the badge stays on after a task's edit with no presence to show (presence ends with the run). */
const TASK_EDIT_MS = 4_000;

function LiveBadge({ state }: { state: LiveState }): React.JSX.Element | null {
  // performance.now(), never Date.now(): on the dev box the wall clock moved back about two seconds during one
  // wait, and the badge stayed on for good. After each wait it looks again, in case the wait was cut short.
  const [now, setNow] = useState(() => performance.now());
  const recent = state.taskEditAt !== null && now - state.taskEditAt < TASK_EDIT_MS;
  const writing = state.presence.length > 0 || recent;
  useEffect(() => {
    if (!recent || state.taskEditAt === null) return;
    const timer = setTimeout(() => setNow(performance.now()), TASK_EDIT_MS - (performance.now() - state.taskEditAt) + 50);
    return () => clearTimeout(timer);
  }, [recent, state.taskEditAt, now]);
  if (state.status === 'reconnecting') return <Badge tone="warning">{t('docs.state.reconnecting')}</Badge>;
  if (state.status !== 'ready') return null;
  return writing ? (
    <Badge tone="violet" data-testid="doc-writing">
      <Bot aria-hidden="true" />
      {t('docs.writing')}
    </Badge>
  ) : (
    <Badge tone="success">{t('docs.state.live')}</Badge>
  );
}

export function DocScreen(): React.JSX.Element {
  const { docId } = docRoute.useParams();
  const navigate = useNavigate();
  const { live, state } = useLiveDoc(docId);
  const [panel, setPanel] = useState<'comments' | 'history' | null>(null);
  const [follow, setFollow] = useState(true);
  const [block, setBlock] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const doc = state.document;
  const root = state.status === 'ready' || state.status === 'reconnecting' ? live.root : null;
  return (
    <Page
      title={doc ? <Title key={doc.title} doc={doc} /> : t('app.loading')}
      description={
        doc ? (
          <span className="inline-flex items-center gap-2">
            <Author doc={doc} />
            <span aria-hidden="true">·</span>
            <span>{t('docs.changed', { when: timeAgo(doc.updated) })}</span>
          </span>
        ) : undefined
      }
      actions={
        doc && (
          <>
            <LiveBadge state={state} />
            <label className="inline-flex items-center gap-1.5 text-sm text-fg-muted">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} className="accent-accent" />
              {t('docs.follow')}
            </label>
            <Button variant="ghost" size="icon" aria-label={t('docs.comments.title')} aria-pressed={panel === 'comments'} onClick={() => setPanel(panel === 'comments' ? null : 'comments')}>
              <MessageSquare aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon" aria-label={t('docs.history.title')} aria-pressed={panel === 'history'} onClick={() => setPanel(panel === 'history' ? null : 'history')}>
              <History aria-hidden="true" />
            </Button>
            <ExportMenu id={doc.id} />
            <Button variant="ghost" size="icon" aria-label={t('docs.delete.action')} onClick={() => setDeleting(true)}>
              <Trash2 aria-hidden="true" />
            </Button>
          </>
        )
      }
      scroll={false}
    >
      {state.status === 'deleted' ? (
        <EmptyState icon={FileText} title={t('docs.deleted.title')} action={<Button onClick={() => void navigate({ to: '/docs' })}>{t('docs.back')}</Button>}>
          {t('docs.deleted.body')}
        </EmptyState>
      ) : state.status === 'ended' ? (
        <EmptyState icon={FileText} title={t('docs.ended.title')} action={<Button onClick={() => void navigate({ to: '/docs' })}>{t('docs.back')}</Button>}>
          {state.error === 'not_found' ? t('docs.ended.notFound') : state.error}
        </EmptyState>
      ) : !root ? (
        <p role="status" className="p-6 text-fg-muted">
          {state.status === 'ready' ? t('docs.broken') : t('app.loading')}
        </p>
      ) : (
        <div className="flex h-full min-h-0">
          <div className="flex min-w-0 flex-1 flex-col">
            <Requests docId={docId} />
            <div className="min-h-0 flex-1">
              <DocEditor root={root} presence={state.presence} follow={follow} readOnly={false} onSelectBlock={setBlock} />
            </div>
          </div>
          {panel && (
            <aside aria-label={panel === 'comments' ? t('docs.comments.title') : t('docs.history.title')} className="flex w-80 shrink-0 flex-col gap-3 overflow-auto border-l border-line p-4">
              <button type="button" aria-label={t('action.close')} className="self-end rounded-md p-1 text-fg-muted hover:bg-hover" onClick={() => setPanel(null)}>
                <X aria-hidden="true" className="size-4" />
              </button>
              {panel === 'comments' ? <CommentsPanel live={live} block={block} /> : <HistoryPanel id={docId} />}
            </aside>
          )}
        </div>
      )}
      {state.error && state.status === 'ready' && (
        <p role="alert" className="border-t border-line px-6 py-2 text-sm text-warning">
          {t('docs.unsent', { error: state.error })}
        </p>
      )}
      {deleting && doc && <DeleteDocument doc={doc} onClose={() => setDeleting(false)} onDeleted={() => void navigate({ to: '/docs' })} />}
    </Page>
  );
}
