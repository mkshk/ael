// The run's events in order, grouped by execution (a resumed run executes again).
import { Fragment } from 'react';
import type { RunEvent } from '../../../shared/views';
import { EmptyState } from '../components/states';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { duration } from '../lib/format';
import { describeEvent, type EventTone } from './events';

const DOT: Record<EventTone, string> = {
  neutral: 'bg-line-strong',
  info: 'bg-info',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
};

export function Timeline({ events, onSelectNode }: { events: RunEvent[]; onSelectNode: (path: string) => void }): React.JSX.Element {
  if (events.length === 0) return <EmptyState title={t('timeline.empty')} />;
  let execution: number | undefined;
  return (
    <ol aria-label={t('timeline.label')} className="px-6 py-3" data-testid="timeline">
      {events.map((event) => {
        const d = describeEvent(event);
        const header = d.execution !== undefined && d.execution !== execution;
        execution = d.execution ?? execution;
        return (
          <Fragment key={event.id}>
            {header && (
              <li className="pt-3 pb-1 text-xs font-semibold tracking-wide text-fg-subtle uppercase first:pt-0">
                {t('timeline.execution', { n: d.execution! })}
              </li>
            )}
            <li className="flex items-start gap-3 py-1" data-event={event.event}>
              <span className="w-20 shrink-0 pt-0.5 text-right font-mono text-xs text-fg-subtle">
                {d.tMs !== undefined ? `+${duration(d.tMs)}` : ''}
              </span>
              <span aria-hidden="true" className={cn('mt-2 size-2 shrink-0 rounded-full', DOT[d.tone])} />
              <div className="min-w-0 flex-1">
                {d.node ? (
                  <button type="button" className="text-left hover:underline" onClick={() => onSelectNode(d.node!)}>
                    {d.text}
                  </button>
                ) : (
                  <span>{d.text}</span>
                )}
                {d.detail && <p className="truncate font-mono text-xs text-fg-muted" title={d.detail}>{d.detail}</p>}
              </div>
            </li>
          </Fragment>
        );
      })}
    </ol>
  );
}
