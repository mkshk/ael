// The run's steps as a table: the keyboard- and screen-reader-friendly view of the graph.
import type { NodeRow } from '../../../shared/views';
import { EffectBadge } from '../components/effect-badge';
import { EmptyState } from '../components/states';
import { StatusBadge } from '../components/status-badge';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { duration } from '../lib/format';
import type { StepProgress } from './events';

export function Steps({
  rows,
  selectedPaths,
  onSelect,
  progress,
}: {
  rows: NodeRow[];
  selectedPaths: Set<string>;
  onSelect: (path: string) => void;
  /** The latest progress of long steps (a module making a video), shown while they run. */
  progress?: Map<string, StepProgress>;
}): React.JSX.Element {
  if (rows.length === 0) return <EmptyState title={t('run.steps.empty')} />;
  return (
    <table className="w-full border-collapse" data-testid="steps-table">
      <thead className="sticky top-0 bg-canvas text-left text-sm text-fg-muted">
        <tr className="border-b border-line">
          <th scope="col" className="py-2 pr-3 pl-6 font-medium">{t('run.steps.col.step')}</th>
          <th scope="col" className="px-3 py-2 font-medium">{t('run.steps.col.state')}</th>
          <th scope="col" className="px-3 py-2 font-medium">{t('run.steps.col.call')}</th>
          <th scope="col" className="py-2 pr-6 pl-3 text-right font-medium">{t('run.steps.col.duration')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.path} className={cn('h-row border-b border-line hover:bg-hover', selectedPaths.has(row.path) && 'bg-accent-subtle')}>
            <td className="py-1.5 pr-3 pl-6">
              <button type="button" className="font-mono text-sm font-medium hover:underline" onClick={() => onSelect(row.path)}>
                {row.path}
              </button>
            </td>
            <td className="px-3 py-1.5">
              <StatusBadge state={row.state} kind="node" />
              {row.state === 'running' && progress?.get(row.path) && <ProgressLine progress={progress.get(row.path)!} />}
            </td>
            <td className="px-3 py-1.5">
              <span className="flex items-center gap-2">
                {row.call && <code className="text-sm text-fg-muted">{row.call}</code>}
                {row.effect && row.kind === 'step' && <EffectBadge effect={row.effect} />}
              </span>
            </td>
            <td className="py-1.5 pr-6 pl-3 text-right text-sm text-fg-muted">
              {row.startedMs !== undefined && row.finishedMs !== undefined ? duration(row.finishedMs - row.startedMs) : '–'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ProgressLine({ progress }: { progress: StepProgress }): React.JSX.Element {
  const percent = progress.fraction === null ? null : Math.round(progress.fraction * 100);
  return (
    <div className="mt-1 flex max-w-56 flex-col gap-0.5" data-testid="step-progress">
      <div
        role="progressbar"
        aria-label={progress.message || t('run.steps.progress')}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== null ? { 'aria-valuenow': percent } : {})}
        className="h-1 overflow-hidden rounded-full bg-hover"
      >
        <div className={cn('h-full rounded-full bg-accent', percent === null && 'w-1/3 animate-pulse')} style={percent !== null ? { width: `${percent}%` } : undefined} />
      </div>
      {progress.message && (
        <span className="truncate text-xs text-fg-muted" title={progress.message}>
          {progress.message}
          {percent !== null && ` · ${percent}%`}
        </span>
      )}
    </div>
  );
}
