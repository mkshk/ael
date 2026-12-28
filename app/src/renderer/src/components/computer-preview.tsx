// What a computer-use approval shows (docs/decisions/0012): for a session, the apps and how long; for an
// action, the app and element it targets, what it does, why it may not be undone, and the part of the
// screen it targets, cut from the screenshot the app kept (it never leaves this computer).
import { AppWindow, Clipboard, Keyboard, Monitor, MousePointerClick, ScanEye, TriangleAlert } from 'lucide-react';
import type { ComputerPreview, ComputerSessionPreview } from '../../../shared/views';
import { t } from '../i18n';
import { useShot } from '../lib/computer';

function Shot({ shot }: { shot: NonNullable<ComputerPreview['shot']> }): React.JSX.Element | null {
  const view = useShot(shot);
  if (!view.data) return view.isSuccess ? <p className="text-sm text-fg-subtle">{t('approvals.computer.shotGone')}</p> : null;
  const { url, width, height, mark } = view.data;
  return (
    <figure className="flex flex-col gap-1" data-testid="computer-shot">
      <div className="relative w-fit max-w-full overflow-hidden rounded-md border border-line">
        <img src={url} width={width} height={height} alt={t('approvals.computer.shotAlt')} className="block h-auto max-w-full" />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute rounded-sm outline-2 outline-offset-1 outline-danger"
          style={{ left: `${(mark.x / width) * 100}%`, top: `${(mark.y / height) * 100}%`, width: `${(mark.width / width) * 100}%`, height: `${(mark.height / height) * 100}%` }}
        />
      </div>
      <figcaption className="text-xs text-fg-subtle">{t('approvals.computer.shotNote')}</figcaption>
    </figure>
  );
}

function what(p: ComputerPreview): string {
  const target = p.element ?? p.description ?? t('approvals.computer.unnamed');
  switch (p.action) {
    case 'click':
      return t(p.count && p.count > 1 ? 'approvals.computer.clickMany' : 'approvals.computer.click', { button: p.button ?? 'left', count: String(p.count ?? 1), target });
    case 'type':
      return t('approvals.computer.type', { field: p.element ?? t('approvals.computer.unknownField') });
    case 'key':
      return t('approvals.computer.key', { keys: (p.keys ?? []).join(' + ') });
    case 'scroll':
      return t('approvals.computer.scroll', { dy: String(p.scroll?.dy ?? 0), dx: String(p.scroll?.dx ?? 0), target });
    case 'look':
      return t('approvals.computer.look');
    case 'open':
      return t('approvals.computer.open', { app: p.app ?? t('approvals.computer.unknownApp') });
    case 'clipboard_read':
      return t('approvals.computer.clipboardRead');
    case 'clipboard_write':
      return t('approvals.computer.clipboardWrite', { count: String(p.characters ?? p.text?.length ?? 0) });
    default:
      return t('approvals.computer.observe');
  }
}

export function ComputerActionPreview({ preview }: { preview: ComputerPreview }): React.JSX.Element {
  const clipboard = preview.action.startsWith('clipboard_');
  const Icon =
    preview.action === 'type' || preview.action === 'key'
      ? Keyboard
      : preview.action === 'observe' || preview.action === 'look'
        ? ScanEye
        : preview.action === 'open'
          ? AppWindow
          : clipboard
            ? Clipboard
            : MousePointerClick;
  const cut = preview.action === 'clipboard_write' && preview.text !== null && (preview.characters ?? 0) > preview.text.length;
  return (
    <div className="flex flex-col gap-3" data-testid="computer-preview" data-action={preview.action}>
      {preview.irreversible && (
        <p role="note" className="flex items-start gap-2 rounded-md border border-danger bg-danger-subtle px-3 py-2 text-danger" data-testid="computer-irreversible">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {preview.irreversible}
        </p>
      )}
      {preview.unknownFocus && (
        <p role="note" className="flex items-start gap-2 rounded-md border border-warning bg-warning-subtle px-3 py-2 text-warning">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('approvals.computer.unknownFocus')}
        </p>
      )}
      <p className="flex items-center gap-2 font-medium">
        <Icon aria-hidden="true" className="size-4 text-fg-muted" />
        {what(preview)}
      </p>
      {preview.action === 'clipboard_read' && <p className="text-sm text-fg-muted">{t('approvals.computer.clipboardReadNote')}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {!clipboard && (
          <>
            <dt className="text-fg-muted">{t('approvals.computer.app')}</dt>
            <dd>
              {preview.app ?? t('approvals.computer.unknownApp')}
              {preview.title && <span className="text-fg-muted"> · {preview.title}</span>}
            </dd>
          </>
        )}
        {preview.via === 'vision' && preview.description && (
          <>
            <dt className="text-fg-muted">{t('approvals.computer.found')}</dt>
            <dd>{t('approvals.computer.foundBy', { description: preview.description })}</dd>
          </>
        )}
        {preview.text !== null && (
          <>
            <dt className="text-fg-muted">{t('approvals.computer.text')}</dt>
            <dd>
              {cut && <span className="block text-fg-muted">{t('approvals.computer.clipboardFirst', { count: String(preview.characters) })}</span>}
              <code className="whitespace-pre-wrap break-words rounded bg-panel px-1">{preview.text}</code>
            </dd>
          </>
        )}
        {preview.question && (
          <>
            <dt className="text-fg-muted">{t('approvals.computer.question')}</dt>
            <dd>{preview.question}</dd>
          </>
        )}
      </dl>
      {preview.shot && <Shot shot={preview.shot} />}
    </div>
  );
}

export function ComputerSessionCard({ preview }: { preview: ComputerSessionPreview }): React.JSX.Element {
  const any = preview.apps.includes('*');
  return (
    <div className="flex flex-col gap-3" data-testid="computer-session">
      <p className="flex items-start gap-2 font-medium">
        <Monitor aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-muted" />
        {any ? t('approvals.session.any', { minutes: String(preview.minutes) }) : t('approvals.session.apps', { apps: preview.apps.join(', '), minutes: String(preview.minutes) })}
      </p>
      <ul className="list-disc pl-6 text-sm text-fg-muted">
        <li>{t('approvals.session.overlay')}</li>
        <li>{t('approvals.session.asks')}</li>
        <li>{t('approvals.session.never')}</li>
        <li>{t('approvals.session.local')}</li>
      </ul>
    </div>
  );
}
