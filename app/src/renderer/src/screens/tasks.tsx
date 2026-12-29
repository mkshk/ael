// The Tasks screen (docs/decisions/0022): chat-style threads in which each request is a task. A request gets a
// plan card; nothing runs until Start. The run's progress, its questions and approvals, the messages sent to it,
// its result and the follow-ups after it stay in the thread, so a task goes from request to result without
// leaving it. The composer writes to whatever the thread is at: a new request, a message to the running task,
// or a question about the one that ended.
import { getRouteApi, Link } from '@tanstack/react-router';
import { CircleDashed, CirclePlay, CircleX, FilePlus, FileText, Folder, FolderPlus, LoaderCircle, MessagesSquare, NotebookText, Paperclip, Plus, Send, Trash2, Wrench, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  lastRun,
  MAX_ATTACHED_DOCS,
  MAX_ATTACHED_FILES,
  MAX_ATTACHED_FOLDERS,
  MAX_REQUEST,
  NO_ATTACHMENTS,
  type AttachedDoc,
  type Attachments,
  type FollowupEntry,
  type MessageEntry,
  type RequestEntry,
  type TaskMode,
  type Thread,
} from '../../../shared/tasks';
import { Page } from '../components/page';
import { errorText } from '../components/settings-parts';
import { EmptyState } from '../components/states';
import { PlanCard } from '../components/tasks/plan-card';
import { RunCard, useDelivered } from '../components/tasks/run-card';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Tooltip } from '../components/ui/tooltip';
import { Modal } from '../components/ui/modal';
import { Segmented } from '../components/ui/segmented';
import { t, type MessageKey } from '../i18n';
import { ApiError, useRun } from '../lib/api';
import { cn } from '../lib/cn';
import { useEngineReady } from '../lib/engine';
import { useDocs } from '../lib/docs';
import { timeAgo } from '../lib/format';
import { useAddRequest, useAskFollowup, useClearThreads, useCreateTask, useOfferDropped, usePickFiles, usePickFolder, useRemoveThread, useSendMessage, useTasksInfo } from '../lib/tasks';
import { hasEnded, phaseOf } from '../run/task-progress';

const route = getRouteApi('/tasks');
const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

// ---------------------------------------------------------------- the thread list

function threadStatus(thread: Thread): 'drafting' | 'ready' | 'failed' | 'ran' {
  let status: 'drafting' | 'ready' | 'failed' | 'ran' = 'ready';
  for (const e of thread.entries) {
    if (e.kind === 'plan') status = e.status;
    if (e.kind === 'run') status = 'ran';
  }
  return status;
}

// A thread that ran shows no outcome here: that is its run's, in the thread.
const STATUS_ICON = { drafting: LoaderCircle, ready: CircleDashed, failed: CircleX, ran: CirclePlay } as const;
const STATUS_KEY: Record<keyof typeof STATUS_ICON, MessageKey> = { drafting: 'tasks.list.drafting', ready: 'tasks.list.ready', failed: 'tasks.list.failed', ran: 'tasks.list.ran' };

function ThreadList({ threads, selected, onSelect, onNew }: { threads: Thread[]; selected: string | undefined; onSelect(id: string): void; onNew(): void }): React.JSX.Element {
  const remove = useRemoveThread();
  const clear = useClearThreads();
  const [confirm, setConfirm] = useState(false);
  return (
    <nav aria-label={t('tasks.list')} className="flex w-72 shrink-0 flex-col border-r border-line max-[960px]:w-56" data-testid="tasks-list">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 className="text-sm font-semibold text-fg-muted">{t('tasks.list')}</h2>
        <Button size="sm" onClick={onNew} data-testid="tasks-new">
          <Plus aria-hidden="true" />
          {t('tasks.new')}
        </Button>
      </div>
      {threads.length === 0 ? (
        <p className="px-3 py-2 text-sm text-fg-muted">{t('tasks.listEmpty')}</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-auto px-2">
          {threads.map((thread) => {
            const status = threadStatus(thread);
            const Icon = STATUS_ICON[status];
            const tool = thread.entries.some((e) => e.kind === 'request' && e.mode === 'tool');
            return (
              <li key={thread.id} className="group flex items-center" data-testid="tasks-thread" data-status={status} data-id={thread.id}>
                <button
                  type="button"
                  onClick={() => onSelect(thread.id)}
                  aria-current={selected === thread.id ? 'true' : undefined}
                  className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg-muted hover:bg-hover aria-[current=true]:bg-active aria-[current=true]:text-fg"
                >
                  <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', status === 'drafting' && 'animate-spin', status === 'failed' && 'text-danger', status === 'ran' && 'text-accent-text')} />
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2">{thread.title || t('tasks.untitled')}</span>
                    <span className="flex items-center gap-1 text-xs text-fg-subtle">
                      <span className="sr-only">{t(STATUS_KEY[status])}, </span>
                      {tool && <Wrench aria-hidden="true" className="size-3" />}
                      {timeAgo(thread.updated)}
                    </span>
                  </span>
                </button>
                <Button size="sm" variant="ghost" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={() => remove.mutate(thread.id)} aria-label={t('tasks.remove', { title: thread.title })} data-testid="tasks-remove">
                  <Trash2 aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {threads.length > 0 && (
        <div className="border-t border-line px-3 py-2">
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} data-testid="tasks-clear">
            {t('tasks.clear')}
          </Button>
        </div>
      )}
      <Modal open={confirm} onClose={() => setConfirm(false)} label={t('tasks.clear')} className="w-[min(440px,calc(100vw-48px))]">
        <div className="flex flex-col gap-3 p-5">
          <h2 className="font-semibold">{t('tasks.clear')}</h2>
          <p className="text-sm">{t('tasks.clearHelp')}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(false)}>{t('action.cancel')}</Button>
            <Button variant="danger" onClick={() => clear.mutate(undefined, { onSettled: () => setConfirm(false) })} data-testid="tasks-clear-yes">
              {t('tasks.clearYes')}
            </Button>
          </div>
        </div>
      </Modal>
    </nav>
  );
}

// ---------------------------------------------------------------- entries

function AttachmentChips({ attachments }: { attachments: Attachments }): React.JSX.Element | null {
  const documents = attachments.documents ?? [];
  if (attachments.files.length + attachments.folders.length + documents.length === 0) return null;
  return (
    <ul aria-label={t('tasks.attached')} className="flex flex-wrap gap-1.5 text-xs" data-testid="request-attachments">
      {documents.map((d) => (
        <li key={d.id}>
          <Link to="/docs/$docId" params={{ docId: d.id }} className="flex items-center gap-1 rounded border border-line bg-canvas px-1.5 py-0.5 hover:underline" data-testid="request-document">
            <NotebookText aria-hidden="true" className="size-3.5" />
            {d.title || t('docs.untitled')}
          </Link>
        </li>
      ))}
      {attachments.files.map((f) => (
        <li key={f} title={f} className="flex items-center gap-1 rounded border border-line bg-canvas px-1.5 py-0.5">
          <FileText aria-hidden="true" className="size-3.5" />
          {baseName(f)}
        </li>
      ))}
      {attachments.folders.map((f) => (
        <li key={f.path} title={f.path} className="flex items-center gap-1 rounded border border-line bg-canvas px-1.5 py-0.5">
          <Folder aria-hidden="true" className="size-3.5" />
          {baseName(f.path)}
          <span className="text-fg-muted">· {t(f.code ? 'tasks.folder.code' : f.write ? 'tasks.folder.write' : 'tasks.folder.read')}</span>
        </li>
      ))}
    </ul>
  );
}

/** What the person wrote, on the right. */
function Mine({ label, at, children, testId }: { label: string; at: string; children: React.ReactNode; testId: string }): React.JSX.Element {
  return (
    <div className="flex justify-end" data-testid={testId}>
      <div className="flex max-w-[85%] flex-col gap-1.5 rounded-lg bg-accent-subtle px-4 py-2.5">
        <p className="text-xs text-fg-muted">
          {label} · {timeAgo(at)}
        </p>
        {children}
      </div>
    </div>
  );
}

function RequestBubble({ entry }: { entry: RequestEntry }): React.JSX.Element {
  return (
    <Mine label={t(entry.mode === 'tool' ? 'tasks.you.tool' : 'tasks.you.request')} at={entry.at} testId="request-entry">
      <p className="whitespace-pre-wrap">{entry.text}</p>
      <AttachmentChips attachments={entry.attachments} />
    </Mine>
  );
}

function MessageBubble({ entry }: { entry: MessageEntry }): React.JSX.Element {
  const { delivered, block, turn } = useDelivered(entry.runId, entry.seq);
  return (
    <Mine label={t('tasks.you.message')} at={entry.at} testId="message-entry">
      <p className="whitespace-pre-wrap">{entry.text}</p>
      <p className="text-xs text-fg-muted" data-testid="message-status" data-delivered={delivered}>
        {!delivered ? t('tasks.message.queued') : turn !== null ? t('tasks.message.deliveredAt', { block: block ?? '', turn }) : t('tasks.message.delivered')}
      </p>
    </Mine>
  );
}

function FollowupBubbles({ entry }: { entry: FollowupEntry }): React.JSX.Element {
  return (
    <>
      <Mine label={t('tasks.you.followup')} at={entry.at} testId="followup-question">
        <p className="whitespace-pre-wrap">{entry.question}</p>
      </Mine>
      <div className="flex max-w-[85%] flex-col gap-1 rounded-lg border border-line px-4 py-2.5" data-testid="followup-answer" data-status={entry.status} data-route={entry.route ?? ''}>
        {entry.status === 'asking' && (
          <p className="flex items-center gap-2 text-sm text-fg-muted">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            {t('tasks.followup.asking')}
          </p>
        )}
        {entry.status === 'failed' && <p className="text-sm text-danger">{entry.error ?? t('tasks.followup.failed')}</p>}
        {entry.status === 'answered' && entry.route === 'answer' && (
          <>
            <p className="text-xs text-fg-muted">{entry.model ? t('tasks.followup.fromRecordModel', { model: entry.model }) : t('tasks.followup.fromRecord')}</p>
            <p className="whitespace-pre-wrap">{entry.answer}</p>
          </>
        )}
        {entry.status === 'answered' && entry.route === 'new_task' && <p className="text-sm">{t('tasks.followup.newTask', { objective: entry.answer ?? '' })}</p>}
      </div>
    </>
  );
}

function ThreadView({ thread, announce }: { thread: Thread; announce(text: string): void }): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null);
  const count = thread.entries.length;
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight; // a new entry: show it
  }, [count]);
  const requests = useMemo(() => new Map(thread.entries.filter((e): e is RequestEntry => e.kind === 'request').map((e) => [e.id, e])), [thread.entries]);
  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-auto" data-testid="tasks-thread-view" data-thread={thread.id}>
      <h2 className="sr-only">{thread.title}</h2>
      <ol aria-label={t('tasks.thread')} className="mx-auto flex max-w-3xl flex-col gap-4 p-6">
        {thread.entries.map((entry) => (
          <li key={entry.id} className="flex flex-col">
            {entry.kind === 'request' && <RequestBubble entry={entry} />}
            {entry.kind === 'plan' && requests.get(entry.request) && <PlanCard thread={thread} plan={entry} request={requests.get(entry.request)!} />}
            {entry.kind === 'run' && <RunCard entry={entry} announce={announce} />}
            {entry.kind === 'message' && <MessageBubble entry={entry} />}
            {entry.kind === 'followup' && <FollowupBubbles entry={entry} />}
          </li>
        ))}
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------- the composer

type Target = 'new' | 'request' | 'message' | 'followup';

/** What the composer writes to: the thread's running task, a question about the one that ended, or a new request. */
function useTarget(thread: Thread | null): { target: Target; runId: string | null } {
  const run = thread ? lastRun(thread) : undefined;
  const detail = useRun(run?.runId ?? '', !!run);
  if (!thread) return { target: 'new', runId: null };
  if (!run) return { target: 'request', runId: null };
  if (!detail.data) return { target: 'followup', runId: run.runId };
  return { target: hasEnded(phaseOf(detail.data)) ? 'followup' : 'message', runId: run.runId };
}

const LABEL: Record<Target, MessageKey> = { new: 'tasks.composer.new', request: 'tasks.composer.request', message: 'tasks.composer.message', followup: 'tasks.composer.followup' };
const SEND: Record<Target, MessageKey> = { new: 'tasks.send.plan', request: 'tasks.send.plan', message: 'tasks.send.message', followup: 'tasks.send.ask' };

function sendError(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof ApiError && error.code === 'presence_required') return t('tasks.composer.presence');
  return errorText(error);
}

/** AEL's documents to attach to a request: the task may read and change them without asking (decision 0025). */
function PickDocuments({ chosen, onChange, onClose }: { chosen: AttachedDoc[]; onChange(documents: AttachedDoc[]): void; onClose(): void }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const docs = useDocs(query);
  const titleId = useId();
  const helpId = useId();
  const has = (id: string): boolean => chosen.some((d) => d.id === id);
  const list = docs.data ?? [];
  return (
    <Modal open onClose={onClose} labelledBy={titleId} describedBy={helpId} className="w-[32rem]">
      <div className="flex flex-col gap-3 p-5" data-testid="attach-docs">
        <h2 id={titleId} className="text-lg font-semibold">
          {t('tasks.attach.docsTitle')}
        </h2>
        <p id={helpId} className="text-sm text-fg-muted">
          {t('tasks.attach.docsHelp')}
        </p>
        <Input data-autofocus type="search" aria-label={t('docs.search')} placeholder={t('docs.search')} value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} />
        {docs.isPending ? (
          <p className="text-sm text-fg-muted">{t('app.loading')}</p>
        ) : list.length === 0 ? (
          <p className="text-sm text-fg-muted">{t(query.trim() ? 'tasks.attach.docsNone' : 'tasks.attach.docsEmpty')}</p>
        ) : (
          <ul className="flex max-h-72 flex-col overflow-auto rounded-md border border-line" aria-label={t('nav.docs')}>
            {list.map((d) => (
              <li key={d.id} className="border-b border-line last:border-b-0">
                <label className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm hover:bg-panel">
                  <input
                    type="checkbox"
                    checked={has(d.id)}
                    disabled={!has(d.id) && chosen.length >= MAX_ATTACHED_DOCS}
                    onChange={() => onChange(has(d.id) ? chosen.filter((x) => x.id !== d.id) : [...chosen, { id: d.id, title: d.title }])}
                    className="size-4 accent-accent"
                    data-testid="attach-doc"
                  />
                  <NotebookText aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1 truncate">{d.title || t('docs.untitled')}</span>
                  <span className="shrink-0 text-xs text-fg-muted">{timeAgo(d.updated)}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end">
          <Button variant="primary" onClick={onClose} data-testid="attach-docs-done">
            {t('tasks.attach.docsDone')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function Composer({ thread, onCreated }: { thread: Thread | null; onCreated(id: string): void }): React.JSX.Element {
  const id = useId();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<TaskMode>('task');
  const [attachments, setAttachments] = useState<Attachments>(NO_ATTACHMENTS);
  const [dragging, setDragging] = useState(false);
  const [pickingDocs, setPickingDocs] = useState(false);
  const { target, runId } = useTarget(thread);
  const create = useCreateTask();
  const request = useAddRequest();
  const message = useSendMessage();
  const ask = useAskFollowup();
  const pickFiles = usePickFiles();
  const pickFolder = usePickFolder();
  const offer = useOfferDropped();
  const ready = useEngineReady();
  const busy = create.isPending || request.isPending || message.isPending || ask.isPending;
  const attaching = target === 'new' || target === 'request';
  const threadId = thread?.id ?? null;
  // Another thread: start empty. The text box stays mounted, so the focus stays in it.
  useEffect(() => {
    setAttachments(NO_ATTACHMENTS);
    for (const m of [create, request, message, ask]) m.reset();
  }, [threadId]);

  const addFiles = (files: string[]): void =>
    setAttachments((a) => ({ ...a, files: [...new Set([...a.files, ...files])].slice(0, MAX_ATTACHED_FILES) }));
  const addFolders = (folders: string[]): void =>
    setAttachments((a) => ({ ...a, folders: [...a.folders, ...folders.filter((p) => !a.folders.some((f) => f.path === p)).map((path) => ({ path, write: false }))].slice(0, MAX_ATTACHED_FOLDERS) }));

  const send = (): void => {
    const value = text.trim();
    if (!value || busy || !ready) return;
    const done = { onSuccess: () => { setText(''); setAttachments(NO_ATTACHMENTS); } };
    if (target === 'new') create.mutate({ text: value, mode, attachments }, { onSuccess: (t) => { done.onSuccess(); onCreated(t.id); } });
    else if (target === 'request' && thread) request.mutate({ thread: thread.id, text: value, mode, attachments }, done);
    else if (target === 'message' && thread && runId) message.mutate({ thread: thread.id, runId, text: value }, done);
    else if (target === 'followup' && thread && runId) ask.mutate({ thread: thread.id, runId, question: value }, done);
  };
  const error = sendError(create.error ?? request.error ?? message.error ?? ask.error ?? pickFiles.error ?? pickFolder.error ?? offer.error);

  return (
    <form
      className={cn('border-t border-line bg-canvas', dragging && 'outline-2 -outline-offset-2 outline-focus')}
      data-testid="tasks-composer"
      data-target={target}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
      onDragOver={(event) => {
        if (!attaching || !event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        setDragging(false);
        if (!attaching) return;
        event.preventDefault();
        const files = [...event.dataTransfer.files];
        if (files.length) offer.mutate(files, { onSuccess: (got) => { addFiles(got.files); addFolders(got.folders); } });
      }}
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-2 px-6 py-3">
        {attaching && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented<TaskMode>
              label={t('tasks.mode')}
              value={mode}
              options={[
                { value: 'task', label: t('tasks.mode.task') },
                { value: 'tool', label: t('tasks.mode.tool') },
              ]}
              onChange={setMode}
            />
            <span className="text-xs text-fg-muted">{t(mode === 'tool' ? 'tasks.mode.tool.help' : 'tasks.mode.task.help')}</span>
          </div>
        )}
        {attaching && attachments.files.length + attachments.folders.length + (attachments.documents?.length ?? 0) > 0 && (
          <ul aria-label={t('tasks.attached')} className="flex flex-wrap gap-1.5 text-sm" data-testid="composer-attachments">
            {(attachments.documents ?? []).map((d) => (
              <li key={d.id} className="flex items-center gap-1 rounded border border-line bg-panel py-0.5 pr-0.5 pl-2" data-testid="composer-document">
                <NotebookText aria-hidden="true" className="size-3.5" />
                {d.title || t('docs.untitled')}
                <span className="text-xs text-fg-muted">· {t('tasks.document.mayChange')}</span>
                <Button size="icon" variant="ghost" className="size-6" aria-label={t('tasks.detach', { name: d.title || t('docs.untitled') })} onClick={() => setAttachments((a) => ({ ...a, documents: (a.documents ?? []).filter((x) => x.id !== d.id) }))}>
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
            {attachments.files.map((f) => (
              <li key={f} title={f} className="flex items-center gap-1 rounded border border-line bg-panel py-0.5 pr-0.5 pl-2">
                <FileText aria-hidden="true" className="size-3.5" />
                {baseName(f)}
                <Button size="icon" variant="ghost" className="size-6" aria-label={t('tasks.detach', { name: baseName(f) })} onClick={() => setAttachments((a) => ({ ...a, files: a.files.filter((x) => x !== f) }))}>
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
            {attachments.folders.map((f) => (
              <li key={f.path} title={f.path} className="flex items-center gap-1.5 rounded border border-line bg-panel py-0.5 pr-0.5 pl-2">
                <Folder aria-hidden="true" className="size-3.5" />
                {baseName(f.path)}
                <label className={cn('flex items-center gap-1 text-xs text-fg-muted', f.code && 'opacity-60')}>
                  <input type="checkbox" checked={f.write && !f.code} disabled={f.code === true} onChange={(e) => setAttachments((a) => ({ ...a, folders: a.folders.map((x) => (x.path === f.path ? { ...x, write: e.target.checked } : x)) }))} className="size-3.5 accent-accent" data-testid="composer-folder-write" />
                  {t('tasks.folder.mayWrite')}
                </label>
                <Tooltip content={t('tasks.folder.forCodeHelp')}>
                  <label className="flex items-center gap-1 text-xs text-fg-muted">
                    <input type="checkbox" checked={f.code === true} onChange={(e) => setAttachments((a) => ({ ...a, folders: a.folders.map((x) => (x.path === f.path ? { ...x, code: e.target.checked, write: e.target.checked ? false : x.write } : x)) }))} className="size-3.5 accent-accent" data-testid="composer-folder-code" />
                    {t('tasks.folder.forCode')}
                  </label>
                </Tooltip>
                <Button size="icon" variant="ghost" className="size-6" aria-label={t('tasks.detach', { name: baseName(f.path) })} onClick={() => setAttachments((a) => ({ ...a, folders: a.folders.filter((x) => x.path !== f.path) }))}>
                  <X aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <label htmlFor={`${id}-text`} className="text-sm font-medium">
            {t(LABEL[target])}
          </label>
          <span id={`${id}-help`} className="text-xs text-fg-subtle">
            {t(attaching ? 'tasks.composer.helpAttach' : 'tasks.composer.help')}
          </span>
        </div>
        <textarea
          id={`${id}-text`}
          value={text}
          onChange={(e) => setText(e.target.value.slice(0, MAX_REQUEST))}
          onKeyDown={(e) => {
            // Enter sends (it counts as the click that a message or a follow-up needs); Shift+Enter is a new line.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          rows={2}
          placeholder={t(target === 'new' || target === 'request' ? (mode === 'tool' ? 'tasks.placeholder.tool' : 'tasks.placeholder.task') : target === 'message' ? 'tasks.placeholder.message' : 'tasks.placeholder.followup')}
          aria-describedby={`${id}-help`}
          className="w-full resize-y rounded-md border border-control-line bg-canvas p-3 text-base focus-visible:border-focus focus-visible:outline-1"
          data-testid="tasks-input"
        />
        <div className="flex flex-wrap items-center gap-2">
          {attaching && (
            <>
              <Button size="sm" variant="ghost" onClick={() => pickFiles.mutate({ multiple: true }, { onSuccess: addFiles })} disabled={pickFiles.isPending} data-testid="tasks-attach-files">
                <Paperclip aria-hidden="true" />
                {t('tasks.attach.files')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => pickFolder.mutate(undefined, { onSuccess: (p) => p && addFolders([p]) })} disabled={pickFolder.isPending} data-testid="tasks-attach-folder">
                <FolderPlus aria-hidden="true" />
                {t('tasks.attach.folder')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPickingDocs(true)} data-testid="tasks-attach-docs">
                <FilePlus aria-hidden="true" />
                {t('tasks.attach.docs')}
              </Button>
            </>
          )}
          <Button type="submit" className="ml-auto" variant="primary" disabled={!ready || !text.trim() || busy} data-testid="tasks-send">
            <Send aria-hidden="true" />
            {t(SEND[target])}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger" data-testid="tasks-composer-error">
            {error}
          </p>
        )}
      </div>
      {pickingDocs && <PickDocuments chosen={attachments.documents ?? []} onChange={(documents) => setAttachments((a) => ({ ...a, documents }))} onClose={() => setPickingDocs(false)} />}
    </form>
  );
}

// ---------------------------------------------------------------- the screen

export function TasksScreen(): React.JSX.Element {
  const info = useTasksInfo();
  const { thread: selectedId } = route.useSearch();
  const navigate = route.useNavigate();
  const threads = info.data?.threads ?? [];
  const selected = threads.find((th) => th.id === selectedId) ?? null;
  const [announcement, setAnnouncement] = useState('');
  const announce = useCallback((text: string) => {
    setAnnouncement('');
    setTimeout(() => setAnnouncement(text), 50);
  }, []);
  return (
    <Page title={t('tasks.title')} description={t('tasks.description')} scroll={false}>
      <div className="flex h-full min-h-0" data-testid="tasks-screen">
        <ThreadList threads={threads} selected={selectedId} onSelect={(id) => void navigate({ search: { thread: id } })} onNew={() => void navigate({ search: {} })} />
        <div className="flex min-w-0 flex-1 flex-col">
          {info.error ? (
            <EmptyState icon={MessagesSquare} title={t('tasks.unavailable')}>
              {errorText(info.error)}
            </EmptyState>
          ) : selected ? (
            <ThreadView key={selected.id} thread={selected} announce={announce} />
          ) : (
            <div className="min-h-0 flex-1 overflow-auto" data-testid="tasks-welcome">
              <EmptyState icon={MessagesSquare} title={t('tasks.welcome.title')}>
                {t('tasks.welcome.body')}
              </EmptyState>
            </div>
          )}
          <Composer thread={selected} onCreated={(id) => void navigate({ search: { thread: id }, replace: true })} />
        </div>
      </div>
      <div role="status" aria-live="polite" className="sr-only" data-testid="tasks-announcer">
        {announcement}
      </div>
    </Page>
  );
}
