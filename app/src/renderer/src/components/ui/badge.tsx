import type { HTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export const tones = {
  neutral: 'bg-hover text-fg-muted',
  accent: 'bg-accent-subtle text-accent-text',
  info: 'bg-info-subtle text-info',
  success: 'bg-success-subtle text-success',
  warning: 'bg-warning-subtle text-warning',
  danger: 'bg-danger-subtle text-danger',
  violet: 'bg-violet-subtle text-violet',
} as const;

export type Tone = keyof typeof tones;

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
}

/** A small label. Colour is never the only signal: pair it with an icon or words. */
export function Badge({ tone = 'neutral', className, ...props }: BadgeProps): React.JSX.Element {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-xs font-medium whitespace-nowrap [&_svg]:size-3.5',
        tones[tone],
        className,
      )}
      {...props}
    />
  );
}
