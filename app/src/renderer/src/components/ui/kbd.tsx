import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export function Kbd({ className, ...props }: HTMLAttributes<HTMLElement>): React.JSX.Element {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded-sm border border-line-strong bg-panel px-1 font-sans text-xs text-fg-muted',
        className,
      )}
      {...props}
    />
  );
}

/** ⌘ on macOS, Ctrl elsewhere. */
export const modKey = (): string => (navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl');
