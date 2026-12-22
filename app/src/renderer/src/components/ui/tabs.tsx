import { Tabs as T } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '../../lib/cn';

export const Tabs = T.Root;

export function TabsList({ className, ...props }: ComponentProps<typeof T.List>): React.JSX.Element {
  return <T.List className={cn('flex shrink-0 items-end gap-1 border-b border-line px-4', className)} {...props} />;
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof T.Trigger>): React.JSX.Element {
  return (
    <T.Trigger
      className={cn(
        '-mb-px inline-flex h-9 items-center gap-1.5 border-b-2 border-transparent px-2 text-sm font-medium text-fg-muted hover:text-fg',
        'data-[state=active]:border-accent data-[state=active]:text-fg [&_svg]:size-4',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof T.Content>): React.JSX.Element {
  return <T.Content className={cn('min-h-0 flex-1 focus-visible:outline-none', className)} {...props} />;
}
