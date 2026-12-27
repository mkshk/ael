// What a mail.send approval shows (docs/decisions/0013): the message exactly as it would go: the account
// and sender, every recipient (Bcc included), the subject and the whole text with its footer, and how
// many recipients the account has left today. And what a calendar.create approval shows: the event.
import { CalendarPlus, Mail, Megaphone, Reply } from 'lucide-react';
import type { EventPreview, MailPreview } from '../../../shared/views';
import { t } from '../i18n';

function Addresses({ label, list, testid }: { label: string; list: string[]; testid: string }): React.JSX.Element | null {
  if (list.length === 0) return null;
  return (
    <>
      <dt className="text-fg-muted">{label}</dt>
      <dd className="break-words" data-testid={testid}>
        {list.join(', ')}
      </dd>
    </>
  );
}

export function MailSendPreview({ preview }: { preview: MailPreview }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-3" data-testid="mail-preview" data-marketing={preview.marketing}>
      <p className="flex items-center gap-2 font-medium">
        {preview.reply ? <Reply aria-hidden="true" className="size-4 text-fg-muted" /> : <Mail aria-hidden="true" className="size-4 text-fg-muted" />}
        {t(preview.reply ? 'approvals.mail.reply' : 'approvals.mail.send', { account: preview.account })}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('approvals.mail.from')}</dt>
        <dd>{preview.from}</dd>
        <Addresses label={t('approvals.mail.to')} list={preview.to} testid="mail-to" />
        <Addresses label={t('approvals.mail.cc')} list={preview.cc} testid="mail-cc" />
        <Addresses label={t('approvals.mail.bcc')} list={preview.bcc} testid="mail-bcc" />
        <dt className="text-fg-muted">{t('approvals.mail.subject')}</dt>
        <dd className="font-medium" data-testid="mail-subject">
          {preview.subject}
        </dd>
      </dl>
      <pre tabIndex={0} className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-panel px-3 py-2 font-sans text-sm" data-testid="mail-text">
        {preview.text.trimEnd()}
      </pre>
      {preview.marketing && (
        <p className="flex items-start gap-2 text-sm text-fg-muted">
          <Megaphone aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('approvals.mail.marketing')}
        </p>
      )}
      <p className="text-sm text-fg-subtle" data-testid="mail-left">
        {t('approvals.mail.left', { left: String(preview.leftToday), limit: String(preview.dailyLimit) })}
      </p>
    </div>
  );
}

export function EventCreatePreview({ preview }: { preview: EventPreview }): React.JSX.Element {
  const when = preview.allDay ? (preview.start === preview.end ? preview.start : `${preview.start} → ${preview.end}`) : `${preview.start.replace('T', ' ')} → ${preview.end.replace('T', ' ')}`;
  return (
    <div className="flex flex-col gap-2" data-testid="event-preview">
      <p className="flex items-center gap-2 font-medium">
        <CalendarPlus aria-hidden="true" className="size-4 text-fg-muted" />
        {preview.title}
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-fg-muted">{t('approvals.event.when')}</dt>
        <dd>
          {when}
          {preview.allDay && <span className="text-fg-muted"> · {t('approvals.event.allDay')}</span>}
        </dd>
        {preview.location && (
          <>
            <dt className="text-fg-muted">{t('approvals.event.where')}</dt>
            <dd>{preview.location}</dd>
          </>
        )}
        <dt className="text-fg-muted">{t('approvals.event.calendar')}</dt>
        <dd>{preview.calendar ? `${preview.account} · ${preview.calendar}` : preview.account}</dd>
      </dl>
    </div>
  );
}
