// Pieces the Settings cards share.
import type { ReactNode } from 'react';

export function Row({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-line px-4 py-3 last:border-0">
      <span className="w-40 shrink-0 font-medium">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export const selectClass =
  'h-control rounded-md border border-control-line bg-canvas px-2 text-fg focus-visible:border-focus focus-visible:outline-1 focus-visible:outline-offset-0 disabled:opacity-60';

export function errorText(error: unknown): string | null {
  return error ? (error instanceof Error ? error.message : String(error)) : null;
}
