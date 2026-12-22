import { cn } from '../../lib/cn';

/** A placeholder while content loads; hidden from screen readers (the region says it is busy). */
export function Skeleton({ className }: { className?: string }): React.JSX.Element {
  return <div aria-hidden="true" className={cn('animate-pulse rounded-md bg-hover', className)} />;
}
