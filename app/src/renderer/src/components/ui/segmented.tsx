import { ToggleGroup } from 'radix-ui';
import { cn } from '../../lib/cn';

export interface SegmentedProps<V extends string> {
  label: string;
  value: V;
  options: readonly { value: V; label: string }[];
  onChange(value: V): void;
  className?: string;
}

/** A single choice among a few, as a row of toggle buttons (arrow keys move between them). */
export function Segmented<V extends string>({ label, value, options, onChange, className }: SegmentedProps<V>): React.JSX.Element {
  return (
    <ToggleGroup.Root
      type="single"
      aria-label={label}
      value={value}
      onValueChange={(next) => next && onChange(next as V)}
      className={cn('inline-flex rounded-md border border-control-line bg-panel p-0.5', className)}
    >
      {options.map((option) => (
        <ToggleGroup.Item
          key={option.value}
          value={option.value}
          className="h-7 rounded-sm px-3 text-sm text-fg-muted hover:text-fg data-[state=on]:bg-canvas data-[state=on]:font-medium data-[state=on]:text-fg data-[state=on]:shadow-sm compact:h-6"
        >
          {option.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
