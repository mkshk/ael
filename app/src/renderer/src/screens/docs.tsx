// Documents (decision 0025): AEL's own documents, kept in the profile. This is the list (/docs); one open
// document is ./doc.tsx, loaded only when one is opened (the editor is most of its size). Import goes
// through the system's dialog. Deleting a document counts as the person's click (presence), so it
// happens only from these buttons.
import { Link, useNavigate } from '@tanstack/react-router';
import { Bot, FilePlus2, FileText, FileUp, LoaderCircle, Search, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import type { DocInfo } from '../../../shared/docs';
import { Page } from '../components/page';
import { EmptyState, QueryView } from '../components/states';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { t, tn } from '../i18n';
import { useDocCreate, useDocDelete, useDocImport, useDocs } from '../lib/docs';
import { bytes, timeAgo } from '../lib/format';

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function Problem({ error }: { error: unknown }): React.JSX.Element | null {
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-danger">
      {message(error)}
    </p>
  );
}

export function Author({ doc }: { doc: DocInfo }): React.JSX.Element {
  if (doc.createdBy === 'you') return <span>{t('docs.by.you')}</span>;
  return doc.run ? (
    <Link to="/runs/$runId" params={{ runId: doc.run }} className="inline-flex items-center gap-1 hover:underline" onClick={(e) => e.stopPropagation()}>
      <Bot aria-hidden="true" className="size-3.5" />
      {t('docs.by.task')}
    </Link>
  ) : (
    <span>{t('docs.by.task')}</span>
  );
}

function NewDocument({ onClose }: { onClose(): void }): React.JSX.Element {
  const create = useDocCreate();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const titleId = useId();
  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="w-[28rem]">
      <form
        className="flex flex-col gap-3 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate({ title: title.trim() }, { onSuccess: (doc) => void navigate({ to: '/docs/$docId', params: { docId: doc.id } }) });
        }}
      >
        <h2 id={titleId} className="text-lg font-semibold">
          {t('docs.new.title')}
        </h2>
        <Input data-autofocus aria-label={t('docs.new.name')} placeholder={t('docs.new.placeholder')} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
        <Problem error={create.error} />
        <div className="flex justify-end gap-2">
          <Button type="button" onClick={onClose}>
            {t('action.cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={create.isPending || !title.trim()}>
            {create.isPending && <LoaderCircle aria-hidden="true" className="animate-spin" />}
            {t('docs.new.create')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function DeleteDocument({ doc, onClose, onDeleted }: { doc: DocInfo; onClose(): void; onDeleted(): void }): React.JSX.Element {
  const remove = useDocDelete();
  const titleId = useId();
  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="w-[30rem]">
      <div className="flex flex-col gap-3 p-5">
        <h2 id={titleId} className="text-lg font-semibold">
          {t('docs.delete.title', { title: doc.title })}
        </h2>
        <p className="text-sm text-fg-muted">{t('docs.delete.body')}</p>
        <Problem error={remove.error} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('action.cancel')}</Button>
          <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(doc.id, { onSuccess: onDeleted })} data-testid="doc-delete-confirm">
            {remove.isPending && <LoaderCircle aria-hidden="true" className="animate-spin" />}
            {t('docs.delete.action')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the list

export function DocsScreen(): React.JSX.Element {
  const [query, setQuery] = useState('');
  const docs = useDocs(query);
  const importer = useDocImport();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<DocInfo | null>(null);
  const open = (id: string): void => void navigate({ to: '/docs/$docId', params: { docId: id } });
  return (
    <Page
      title={t('docs.title')}
      description={docs.data ? tn('docs.count', docs.data.length) : undefined}
      actions={
        <>
          <Button disabled={importer.isPending} onClick={() => importer.mutate(undefined, { onSuccess: (doc) => doc && open(doc.id) })}>
            {importer.isPending ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <FileUp aria-hidden="true" />}
            {t('docs.import')}
          </Button>
          <Button variant="primary" onClick={() => setCreating(true)}>
            <FilePlus2 aria-hidden="true" />
            {t('docs.new.action')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 px-6 py-4">
        <Problem error={importer.error} />
        <label className="relative max-w-sm">
          <span className="sr-only">{t('docs.search')}</span>
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input className="pl-8" placeholder={t('docs.search')} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <QueryView query={docs}>
          {(list) =>
            list.length === 0 ? (
              query.trim() ? (
                <p className="py-6 text-center text-fg-muted">{t('docs.noMatch')}</p>
              ) : (
                <EmptyState icon={FileText} title={t('docs.empty.title')}>
                  {t('docs.empty.body')}
                </EmptyState>
              )
            ) : (
              <table className="w-full text-sm" data-testid="docs-list">
                <thead className="text-left text-fg-muted">
                  <tr className="border-b border-line">
                    <th className="py-2 pr-4 font-medium">{t('docs.column.title')}</th>
                    <th className="py-2 pr-4 font-medium">{t('docs.column.by')}</th>
                    <th className="py-2 pr-4 font-medium">{t('docs.column.changed')}</th>
                    <th className="py-2 pr-4 font-medium">{t('docs.column.size')}</th>
                    <th className="py-2">
                      <span className="sr-only">{t('docs.column.actions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((doc) => (
                    <tr key={doc.id} className="cursor-pointer border-b border-line hover:bg-hover" onClick={() => open(doc.id)} data-testid="doc-row">
                      <td className="py-2 pr-4">
                        <Link to="/docs/$docId" params={{ docId: doc.id }} className="inline-flex items-center gap-2 font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                          <FileText aria-hidden="true" className="size-4 shrink-0 text-fg-muted" />
                          {doc.title}
                        </Link>
                      </td>
                      <td className="py-2 pr-4 text-fg-muted">
                        <Author doc={doc} />
                      </td>
                      <td className="py-2 pr-4 text-fg-muted">{timeAgo(doc.updated)}</td>
                      <td className="py-2 pr-4 text-fg-muted">{bytes(doc.size)}</td>
                      <td className="py-2 text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t('docs.delete.named', { title: doc.title })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleting(doc);
                          }}
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          }
        </QueryView>
      </div>
      {creating && <NewDocument onClose={() => setCreating(false)} />}
      {deleting && <DeleteDocument doc={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
    </Page>
  );
}
