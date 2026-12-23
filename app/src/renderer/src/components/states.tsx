// Loading, empty, error and offline states for every async view (plan section 7.3).
// Empty states teach the next action; errors say what happened and what to do next.
import { CircleAlert, PlugZap, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '../i18n';
import { ApiError } from '../lib/api';
import { cn } from '../lib/cn';
import { useEngineStore } from '../lib/engine';
import { Skeleton } from './ui/skeleton';
import { Button } from './ui/button';

export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-2 px-6 py-10 text-center', className)}>
      {Icon && <Icon aria-hidden="true" className="mb-1 size-8 text-fg-subtle" strokeWidth={1.5} />}
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-md text-fg-muted">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function LoadingRows({ rows = 4, label }: { rows?: number; label?: string }): React.JSX.Element {
  return (
    <div role="status" aria-label={label ?? t('app.loading')} className="flex flex-col gap-2 p-4">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-8" />
      ))}
    </div>
  );
}

/** The engine is not running: the view's data cannot come. */
export function OfflineState({ className }: { className?: string }): React.JSX.Element {
  return (
    <EmptyState icon={PlugZap} title={t('async.offline.title')} className={className}>
      {t('async.offline.body')}
    </EmptyState>
  );
}

export function ErrorState({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }): React.JSX.Element {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div role="alert" className={cn('flex flex-col items-center gap-2 px-6 py-10 text-center', className)}>
      <CircleAlert aria-hidden="true" className="mb-1 size-8 text-danger" strokeWidth={1.5} />
      <p className="font-medium">{t('async.error')}</p>
      <p className="max-w-md text-fg-muted">{message}</p>
      {onRetry && (
        <Button className="mt-2" onClick={onRetry}>
          {t('action.retry')}
        </Button>
      )}
    </div>
  );
}

interface QueryLike<T> {
  data: T | undefined;
  error: unknown;
  isPending: boolean;
  refetch: () => unknown;
}

/**
 * Renders a query's four states: offline (engine not running and no data yet), loading,
 * error (with retry) and the content.
 */
export function QueryView<T>({
  query,
  children,
  loading,
  className,
}: {
  query: QueryLike<T>;
  children: (data: T) => ReactNode;
  loading?: ReactNode;
  className?: string;
}): React.JSX.Element {
  const ready = useEngineStore((s) => s.status?.state === 'ready');
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (!ready && !(query.error instanceof ApiError && query.error.code !== 'engine_unavailable')) {
    return <OfflineState className={className} />;
  }
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} className={className} />;
  return <>{loading ?? <LoadingRows />}</>;
}
