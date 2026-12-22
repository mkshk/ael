import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

/** A screen: a header with the title and actions, then scrolling content. */
export function Page({
  title,
  description,
  actions,
  children,
  className,
  scroll = true,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  scroll?: boolean;
}): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-14 shrink-0 items-center justify-between gap-4 border-b border-line px-6 py-3">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold">{title}</h1>
          {description && <div className="truncate text-sm text-fg-muted">{description}</div>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </header>
      <div className={cn('min-h-0 flex-1', scroll && 'overflow-auto', className)}>{children}</div>
    </div>
  );
}
