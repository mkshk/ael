// A document tool's request (decision 0025): a task asks to change a document it did not create and that was
// not attached to its request. Shows the change block by block, and what approving lets it do in this run.
import { Link } from '@tanstack/react-router';
import { FileText } from 'lucide-react';
import type { DocPreview } from '../../../shared/views';
import { t, tn } from '../i18n';

function Block({ text, tone }: { text: string; tone: 'added' | 'removed' | 'plain' }): React.JSX.Element {
  const styles = {
    added: 'border-success bg-success-subtle',
    removed: 'border-danger bg-danger-subtle line-through decoration-danger/60',
    plain: 'border-line bg-panel',
  } as const;
  return <pre className={`max-h-48 overflow-auto rounded-md border-l-2 px-3 py-2 font-sans text-sm whitespace-pre-wrap ${styles[tone]}`}>{text}</pre>;
}

export function DocRequestPreview({ preview, compact = false }: { preview: DocPreview; compact?: boolean }): React.JSX.Element {
  const title = preview.title ?? t('docs.preview.untitled');
  const changes = compact ? preview.changes.slice(0, 3) : preview.changes;
  const writes = preview.grants.write.length > 0;
  return (
    <div className="flex flex-col gap-3" data-testid="doc-preview">
      {preview.document && !compact && (
        <p className="flex items-center gap-2">
          <FileText aria-hidden="true" className="size-4 text-fg-muted" />
          <Link to="/docs/$docId" params={{ docId: preview.document }} className="font-medium text-accent-text hover:underline">
            {title}
          </Link>
        </p>
      )}
      {preview.rename && (
        <p>
          {t('docs.preview.rename', { before: preview.rename.before, after: preview.rename.after })}
        </p>
      )}
      {preview.deleted && (
        <>
          <p>{tn('docs.preview.delete', preview.deleted.blocks)}</p>
          {preview.deleted.start && <Block text={preview.deleted.start} tone="removed" />}
        </>
      )}
      {preview.comment && (
        <>
          <p>{t('docs.preview.comment')}</p>
          <Block text={preview.comment.text} tone="plain" />
        </>
      )}
      {preview.moved.length > 0 && <p>{tn('docs.preview.moved', preview.moved.length)}</p>}
      {!preview.comment && changes.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t('docs.preview.changes')}>
          {changes.map((c, i) => (
            <li key={`${c.block}-${i}`} className="flex flex-col gap-1">
              {c.before === null ? (
                <>
                  <span className="text-xs text-success">{t('docs.preview.added')}</span>
                  <Block text={c.after ?? ''} tone="added" />
                </>
              ) : c.after === null ? (
                <>
                  <span className="text-xs text-danger">{t('docs.preview.removed')}</span>
                  <Block text={c.before} tone="removed" />
                </>
              ) : (
                <>
                  <span className="text-xs text-fg-muted">{t('docs.preview.changed')}</span>
                  <Block text={c.before} tone="removed" />
                  <Block text={c.after} tone="added" />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {preview.total > changes.length && !preview.comment && <p className="text-sm text-fg-muted">{tn('docs.preview.more', preview.total - changes.length)}</p>}
      {(writes || preview.grants.read.length > 0) && (
        <p className="text-sm text-fg-muted">{writes ? t('docs.preview.grantsWrite', { title }) : t('docs.preview.grantsRead', { title })}</p>
      )}
    </div>
  );
}
