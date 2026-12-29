// What an approval for a connector operation shows (docs/decisions/0026-m17-connectors.md, item 1): the service and the
// account, the operation, and the request exactly as AEL would send it. The account's key or sign-in is added only
// when it is sent, so it is never on the card.
import { PlugZap } from 'lucide-react';
import type { ConnectorPreview } from '../../../shared/views';
import { t } from '../i18n';
import { EffectBadge } from './effect-badge';

export function ConnectorRequestPreview({ preview }: { preview: ConnectorPreview }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3" data-testid="connector-preview" data-service={preview.service} data-operation={preview.operation}>
      <p className="flex flex-wrap items-center gap-2 font-medium">
        <PlugZap aria-hidden="true" className="size-4 text-fg-muted" />
        {preview.title}: {preview.operationTitle}
        <EffectBadge effect={preview.effect} />
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('connector.preview.account')}</dt>
        <dd data-testid="connector-preview-account">
          {preview.label !== preview.account ? `${preview.label} (${preview.account})` : preview.account}
        </dd>
        {preview.recipients && preview.recipients.length > 0 && (
          <>
            <dt className="text-fg-muted">{t('connector.preview.to')}</dt>
            <dd className="break-words" data-testid="connector-preview-to">
              {preview.recipients.join(', ')}
            </dd>
          </>
        )}
        <dt className="text-fg-muted">{t('connector.preview.request')}</dt>
        <dd className="min-w-0">
          <code className="break-all" data-testid="connector-preview-request">
            {preview.method} {preview.url}
          </code>
        </dd>
      </dl>
      {preview.body && (
        <section className="flex flex-col gap-1" aria-label={t('connector.preview.body')}>
          <h4 className="text-sm text-fg-muted">{t('connector.preview.body')}</h4>
          <pre tabIndex={0} className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas px-3 py-2 font-mono text-sm" data-testid="connector-preview-body">
            {preview.body}
          </pre>
        </section>
      )}
      <p className="text-xs text-fg-subtle">{t('connector.preview.noCredentials')}</p>
    </div>
  );
}
