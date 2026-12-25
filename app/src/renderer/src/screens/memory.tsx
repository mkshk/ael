// Memory (plan section 7.1): everything the agents remember and every indexed document. Search,
// view, edit, delete and export a collection; add the folders AEL keeps indexed. Adding or
// removing a folder changes the policy, so those buttons count as the person's click (presence).
import { getRouteApi } from '@tanstack/react-router';
import { Bot, BrainCircuit, DatabaseZap, Download, FolderOpen, FolderPlus, LoaderCircle, Pencil, Search, Trash2, X } from 'lucide-react';
import { useId, useState } from 'react';
import { MEMORY_PAGE, type MemoryCollection, type MemoryHit, type MemoryItem, type MemoryWatch } from '../../../shared/memory';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { t, tn } from '../i18n';
import { cn } from '../lib/cn';
import { timeAgo } from '../lib/format';
import {
  useAddWatch,
  useMemoryDelete,
  useMemoryDrop,
  useMemoryEdit,
  useMemoryExport,
  useMemoryItems,
  useMemorySearch,
  useMemoryView,
  useRemoveWatch,
} from '../lib/memory';

const route = getRouteApi('/memory');

const ago = (ms: number): string => timeAgo(new Date(ms).toISOString());
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function Problem({ error }: { error: unknown }): React.JSX.Element | null {
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-danger">
      {message(error)}
    </p>
  );
}

// ---------------------------------------------------------------- watched folders

function WatchRow({ watch }: { watch: MemoryWatch }): React.JSX.Element {
  const remove = useRemoveWatch();
  const [open, setOpen] = useState(false);
  const { indexed, failed, skipped } = watch.files;
  return (
    <li className="flex flex-col gap-1.5 py-3" data-testid="memory-watch">
      <div className="flex items-center gap-3">
        <FolderOpen aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-sm" title={watch.folder}>
            {watch.folder}
          </p>
          <p className="text-sm text-fg-muted">
            {t('memory.watch.into', { collection: watch.collection })} · {tn('memory.watch.indexed', indexed)}
            {failed > 0 && ` · ${tn('memory.watch.failed', failed)}`}
            {skipped > 0 && ` · ${tn('memory.watch.skipped', skipped)}`}
            {watch.pending > 0 && ` · ${tn('memory.watch.pending', watch.pending)}`}
          </p>
        </div>
        <Badge tone={watch.state === 'error' ? 'danger' : watch.state === 'watching' ? 'success' : 'neutral'}>{t(`memory.watch.state.${watch.state}`)}</Badge>
        <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(watch.key)}>
          {t('memory.watch.remove')}
        </Button>
      </div>
      {watch.error && <p className="pl-7 text-sm text-danger">{watch.error}</p>}
      {watch.problems.length > 0 && (
        <div className="pl-7 text-sm">
          <button type="button" className="text-fg-muted underline-offset-2 hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t('memory.watch.hideProblems') : t('memory.watch.showProblems')}
          </button>
          {open && (
            <ul className="mt-1 flex flex-col gap-0.5">
              {watch.problems.map((p) => (
                <li key={p.file}>
                  <code>{p.file}</code>: <span className="text-fg-muted">{p.error}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="pl-7">
        <Problem error={remove.error} />
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- items

function EditDialog({ collection, item, onClose }: { collection: string; item: MemoryItem; onClose(): void }): React.JSX.Element {
  const edit = useMemoryEdit();
  const [text, setText] = useState(item.text);
  const titleId = useId();
  return (
    <Modal open onClose={onClose} labelledBy={titleId} dismissible={false}>
      <form
        className="flex flex-col gap-3 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          edit.mutate({ collection, id: item.id, text }, { onSuccess: onClose });
        }}
      >
        <h2 id={titleId} className="text-lg font-semibold">
          {t('memory.edit.title')}
        </h2>
        <p className="text-sm text-fg-muted">{t('memory.edit.body')}</p>
        <textarea
          data-autofocus
          aria-label={t('memory.edit.text')}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={10}
          className="w-full resize-y rounded-md border border-control-line bg-canvas p-2.5 font-mono text-sm focus-visible:border-focus focus-visible:outline-1"
        />
        <Problem error={edit.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('action.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={edit.isPending || !text.trim() || text === item.text}>
            {edit.isPending && <LoaderCircle aria-hidden="true" className="animate-spin" />}
            {t('memory.edit.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Confirm({ title, body, action, onConfirm, onClose, pending, error }: { title: string; body: string; action: string; onConfirm(): void; onClose(): void; pending: boolean; error: unknown }): React.JSX.Element {
  const titleId = useId();
  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="w-[30rem]">
      <div className="flex flex-col gap-3 p-5">
        <h2 id={titleId} className="text-lg font-semibold">
          {title}
        </h2>
        <p className="text-sm text-fg-muted">{body}</p>
        <Problem error={error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} data-autofocus>
            {t('action.cancel')}
          </Button>
          <Button variant="danger" disabled={pending} onClick={onConfirm}>
            {action}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function ItemRow({ collection, item, score }: { collection: string; item: MemoryItem | MemoryHit; score?: number }): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const remove = useMemoryDelete();
  const long = item.text.length > 400 || item.text.split('\n').length > 5;
  return (
    <li className="flex flex-col gap-1.5 py-3" data-testid="memory-item">
      <p className={cn('text-sm whitespace-pre-wrap break-words', !expanded && 'line-clamp-5')}>{item.text}</p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-subtle">
        {score !== undefined && <Badge tone="accent">{t('memory.score', { score: score.toFixed(2) })}</Badge>}
        {item.source && (
          <code className="max-w-full truncate" title={item.source}>
            {item.source}
          </code>
        )}
        {'updatedMs' in item && <span>{t('memory.updated', { when: ago(item.updatedMs) })}</span>}
        <span className="ml-auto flex gap-1">
          {long && (
            <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? t('memory.item.less') : t('memory.item.more')}
            </Button>
          )}
          {'updatedMs' in item && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              <Pencil aria-hidden="true" />
              {t('memory.item.edit')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setDeleting(true)}>
            <Trash2 aria-hidden="true" />
            {t('memory.item.delete')}
          </Button>
        </span>
      </div>
      {editing && 'updatedMs' in item && <EditDialog collection={collection} item={item} onClose={() => setEditing(false)} />}
      {deleting && (
        <Confirm
          title={t('memory.item.deleteTitle')}
          body={t('memory.item.deleteBody')}
          action={t('memory.item.delete')}
          pending={remove.isPending}
          error={remove.error}
          onClose={() => setDeleting(false)}
          onConfirm={() => remove.mutate({ collection, ids: [item.id] }, { onSuccess: () => setDeleting(false) })}
        />
      )}
    </li>
  );
}

function SearchResults({ collection, query }: { collection: string; query: string }): React.JSX.Element {
  const search = useMemorySearch(collection, query);
  if (search.isPending) {
    return (
      <p role="status" className="flex items-center gap-2 px-1 py-4 text-sm text-fg-muted">
        <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
        {t('memory.search.running')}
      </p>
    );
  }
  if (search.error) return <Problem error={search.error} />;
  if (!search.data.length) return <EmptyState icon={Search} title={t('memory.search.none')} />;
  return (
    <ul className="flex flex-col divide-y divide-line" aria-label={t('memory.search.results')}>
      {search.data.map((hit) => (
        <ItemRow key={hit.id} collection={collection} item={hit} score={hit.score} />
      ))}
    </ul>
  );
}

function CollectionView({ collection }: { collection: MemoryCollection }): React.JSX.Element {
  const [offset, setOffset] = useState(0);
  const [source, setSource] = useState<string | undefined>(undefined);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [dropping, setDropping] = useState(false);
  const items = useMemoryItems({ collection: collection.name, offset, ...(source ? { source } : {}) });
  const drop = useMemoryDrop();
  const exported = useMemoryExport();
  const sources = items.data?.sources ?? [];
  return (
    <section aria-labelledby="memory-collection-title" className="flex min-w-0 flex-1 flex-col gap-3 p-6" data-testid="memory-collection">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="memory-collection-title" className="truncate text-base font-semibold">
            {collection.agent ? t('memory.agentTitle', { agent: collection.agent }) : collection.name}
          </h2>
          <p className="text-sm text-fg-muted">
            {tn('memory.items', collection.count)} · {t('memory.model', { model: collection.model, dimensions: collection.dimensions })} · {t('memory.updated', { when: ago(collection.updatedMs) })}
          </p>
        </div>
        <Button size="sm" disabled={exported.isPending} onClick={() => exported.mutate(collection.name)}>
          <Download aria-hidden="true" />
          {t('memory.export')}
        </Button>
        <Button size="sm" variant="danger" onClick={() => setDropping(true)}>
          <Trash2 aria-hidden="true" />
          {t('memory.drop')}
        </Button>
      </div>
      {exported.data && (
        <p role="status" className="text-sm text-success">
          {tn('memory.exported', exported.data.count, { path: exported.data.path })}
        </p>
      )}
      <Problem error={exported.error} />
      <form
        role="search"
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(draft.trim());
        }}
      >
        <div className="relative flex-1">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input type="search" aria-label={t('memory.search.label')} placeholder={t('memory.search.placeholder')} value={draft} maxLength={2000} onChange={(e) => setDraft(e.target.value)} className="pl-8" />
        </div>
        <Button type="submit" disabled={!draft.trim()}>
          {t('memory.search.go')}
        </Button>
        {query && (
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setQuery('');
              setDraft('');
            }}
          >
            <X aria-hidden="true" />
            {t('memory.search.clear')}
          </Button>
        )}
      </form>
      {query ? (
        <SearchResults collection={collection.name} query={query} />
      ) : (
        <>
          {sources.length > 1 && (
            <label className="flex items-center gap-2 text-sm text-fg-muted">
              {t('memory.source')}
              <select
                value={source ?? ''}
                onChange={(e) => {
                  setSource(e.target.value || undefined);
                  setOffset(0);
                }}
                className="h-7 max-w-[28rem] truncate rounded-md border border-control-line bg-canvas px-2 text-fg"
              >
                <option value="">{t('memory.source.all')}</option>
                {sources.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          )}
          <QueryView query={items}>
            {(data) =>
              data.items.length === 0 ? (
                <EmptyState icon={BrainCircuit} title={t('memory.empty.items')} />
              ) : (
                <>
                  <ul className="flex flex-col divide-y divide-line">
                    {data.items.map((item) => (
                      <ItemRow key={item.id} collection={collection.name} item={item} />
                    ))}
                  </ul>
                  <div className="flex items-center justify-between text-sm text-fg-muted">
                    <span>{t('memory.page', { from: offset + 1, to: offset + data.items.length })}</span>
                    <span className="flex gap-2">
                      <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - MEMORY_PAGE))}>
                        {t('memory.previous')}
                      </Button>
                      <Button size="sm" disabled={data.items.length < MEMORY_PAGE} onClick={() => setOffset(offset + MEMORY_PAGE)}>
                        {t('memory.next')}
                      </Button>
                    </span>
                  </div>
                </>
              )
            }
          </QueryView>
        </>
      )}
      {dropping && (
        <Confirm
          title={t('memory.dropTitle', { name: collection.name })}
          body={t(collection.agent ? 'memory.dropBody.agent' : 'memory.dropBody', { count: collection.count })}
          action={t('memory.drop')}
          pending={drop.isPending}
          error={drop.error}
          onClose={() => setDropping(false)}
          onConfirm={() => drop.mutate(collection.name, { onSuccess: () => setDropping(false) })}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------- the screen

export function MemoryScreen(): React.JSX.Element {
  const view = useMemoryView();
  const add = useAddWatch();
  const { collection: selected } = route.useSearch();
  const navigate = route.useNavigate();
  const select = (name: string | undefined): void => void navigate({ search: { collection: name }, replace: true });
  const data = view.data;
  return (
    <Page
      title={t('memory.title')}
      description={data?.available ? `${tn('memory.collections', data.collections.length)} · ${t(`memory.backend.${data.backend ?? 'sqlite'}`)}` : undefined}
      actions={
        <Button variant="primary" disabled={add.isPending || data?.available === false} onClick={() => add.mutate()}>
          <FolderPlus aria-hidden="true" />
          {t('memory.watch.add')}
        </Button>
      }
      scroll={false}
    >
      <QueryView query={view}>
        {(memory) =>
          !memory.available ? (
            <EmptyState icon={DatabaseZap} title={t('memory.unavailable.title')}>
              <p>{t('memory.unavailable.body')}</p>
              {memory.error && <p className="mt-2 font-mono text-sm">{memory.error}</p>}
            </EmptyState>
          ) : (
            <div className="flex h-full min-h-0 flex-col">
              <section aria-labelledby="memory-watches" className="shrink-0 border-b border-line px-6 py-3">
                <h2 id="memory-watches" className="text-sm font-semibold text-fg-muted">
                  {t('memory.watch.title')}
                </h2>
                <Problem error={add.error} />
                {memory.watchError && <p className="text-sm text-danger">{memory.watchError}</p>}
                {memory.watches.length === 0 ? (
                  <p className="py-2 text-sm text-fg-muted">{t('memory.watch.none')}</p>
                ) : (
                  <ul className="flex max-h-60 flex-col divide-y divide-line overflow-auto">
                    {memory.watches.map((w) => (
                      <WatchRow key={w.key} watch={w} />
                    ))}
                  </ul>
                )}
              </section>
              {memory.collections.length === 0 ? (
                <EmptyState icon={BrainCircuit} title={t('memory.empty.title')} className="flex-1">
                  {t('memory.empty.body')}
                </EmptyState>
              ) : (
                <div className="flex min-h-0 flex-1">
                  <nav aria-label={t('memory.collectionsLabel')} className="w-64 shrink-0 overflow-auto border-r border-line p-3">
                    <ul className="flex flex-col gap-0.5">
                      {memory.collections.map((c) => {
                        const current = (selected ?? memory.collections[0]?.name) === c.name;
                        return (
                          <li key={c.name}>
                            <button
                              type="button"
                              aria-current={current ? 'true' : undefined}
                              onClick={() => select(c.name)}
                              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-hover aria-[current=true]:bg-accent-subtle aria-[current=true]:text-accent-text"
                            >
                              {c.agent ? <Bot aria-hidden="true" className="size-4 shrink-0" /> : <BrainCircuit aria-hidden="true" className="size-4 shrink-0" />}
                              <span className="min-w-0 flex-1 truncate">{c.agent ? t('memory.agentTitle', { agent: c.agent }) : c.name}</span>
                              <span className="text-xs text-fg-subtle">{c.count}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </nav>
                  <div className="min-w-0 flex-1 overflow-auto">
                    {(() => {
                      const current = memory.collections.find((c) => c.name === selected) ?? memory.collections[0];
                      return current ? <CollectionView key={current.name} collection={current} /> : null;
                    })()}
                  </div>
                </div>
              )}
            </div>
          )
        }
      </QueryView>
    </Page>
  );
}
