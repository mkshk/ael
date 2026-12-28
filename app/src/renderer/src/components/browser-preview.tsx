// What an approval for a step in AEL's browser shows (docs/decisions/0024): the site, the element as the page names
// it, what the step does, and why it asks (it submits a form, pays, deletes, posts, uploads files). The words of the
// page are the page's: shown as data, never as the app's own.
import { Download, Globe, Keyboard, ListChecks, MousePointerClick, TriangleAlert, Upload } from 'lucide-react';
import type { BrowserPreview } from '../../../shared/views';
import { t } from '../i18n';

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

function what(p: BrowserPreview): string {
  const element = p.element ?? t('approvals.browser.thePage');
  switch (p.action) {
    case 'click':
      return t('approvals.browser.click', { element });
    case 'type':
      return t(p.submit ? 'approvals.browser.typeSubmit' : 'approvals.browser.type', { element });
    case 'fill':
      return t('approvals.browser.fill', { count: String(p.fields?.length ?? 0) });
    case 'select':
      return t('approvals.browser.select', { element, values: (p.values ?? []).join(', ') });
    case 'check':
      return t(p.checked === false ? 'approvals.browser.uncheck' : 'approvals.browser.check', { element });
    case 'press':
      return t('approvals.browser.press', { keys: (p.keys ?? []).join(' + '), element });
    case 'upload':
      return t('approvals.browser.upload', { count: String(p.files?.length ?? 0), element });
    case 'download':
      return t('approvals.browser.download', { element: p.element ?? p.url ?? '' });
    default:
      return t('approvals.browser.other', { action: p.action, element });
  }
}

export function BrowserActionPreview({ preview }: { preview: BrowserPreview }): React.JSX.Element {
  const Icon =
    preview.action === 'type' || preview.action === 'press'
      ? Keyboard
      : preview.action === 'fill'
        ? ListChecks
        : preview.action === 'upload'
          ? Upload
          : preview.action === 'download'
            ? Download
            : MousePointerClick;
  return (
    <div className="flex flex-col gap-3" data-testid="browser-preview" data-action={preview.action}>
      {preview.risk && (
        <p role="note" className="flex items-start gap-2 rounded-md border border-warning bg-warning-subtle px-3 py-2 text-warning" data-testid="browser-risk">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {preview.risk}
        </p>
      )}
      <p className="flex items-center gap-2 font-medium">
        <Icon aria-hidden="true" className="size-4 text-fg-muted" />
        {what(preview)}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('approvals.browser.site')}</dt>
        <dd className="flex min-w-0 items-center gap-1.5">
          <Globe aria-hidden="true" className="size-3.5 shrink-0 text-fg-muted" />
          <span className="font-mono text-xs">{preview.site ?? preview.url ?? '—'}</span>
          {preview.title && <span className="truncate text-fg-muted">· {preview.title}</span>}
        </dd>
        {preview.target && (
          <>
            <dt className="text-fg-muted">{t('approvals.browser.goesTo')}</dt>
            <dd className="font-mono text-xs break-all">{preview.target}</dd>
          </>
        )}
        {preview.text !== null && (
          <>
            <dt className="text-fg-muted">{t('approvals.browser.text')}</dt>
            <dd className="font-mono text-xs break-words whitespace-pre-wrap" data-testid="browser-text">
              {preview.text}
            </dd>
          </>
        )}
        {preview.files && preview.files.length > 0 && (
          <>
            <dt className="text-fg-muted">{t('approvals.browser.files')}</dt>
            <dd className="font-mono text-xs">{preview.files.map(baseName).join(', ')}</dd>
          </>
        )}
        {preview.path && (
          <>
            <dt className="text-fg-muted">{t('approvals.browser.saveTo')}</dt>
            <dd className="font-mono text-xs break-all">{preview.path}</dd>
          </>
        )}
      </dl>
      {preview.fields && preview.fields.length > 0 && (
        <table className="w-full text-sm" data-testid="browser-fields">
          <tbody>
            {preview.fields.map((f, i) => (
              <tr key={i} className="border-t border-line first:border-t-0">
                <th scope="row" className="py-1 pr-4 text-left font-normal text-fg-muted">
                  {f.element}
                </th>
                <td className="py-1 font-mono text-xs break-words">{f.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
