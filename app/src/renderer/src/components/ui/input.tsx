import { forwardRef, type InputHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      className={cn(
        'h-control w-full rounded-md border border-control-line bg-canvas px-2.5 text-fg placeholder:text-fg-subtle',
        'focus-visible:border-focus focus-visible:outline-1 focus-visible:outline-offset-0',
        className,
      )}
      {...props}
    />
  );
});
