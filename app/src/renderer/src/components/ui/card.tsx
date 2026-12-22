import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function Card({ className, ...props }: HTMLAttributes<HTMLElement>): React.JSX.Element {
  return <section className={cn('rounded-lg border border-line bg-canvas', className)} {...props} />;
}

export function CardHeader({
  title,
  id,
  actions,
  className,
}: {
  title: ReactNode;
  id?: string;
  actions?: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <header className={cn('flex min-h-11 items-center justify-between gap-3 border-b border-line px-4 py-2', className)}>
      <h2 id={id} className="text-md font-semibold">
        {title}
      </h2>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}
