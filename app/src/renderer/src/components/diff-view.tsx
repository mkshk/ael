// A unified diff (the engine's preview of a workspace.edit), one line each: added lines green,
// removed lines red, the hunk headers muted. Text only: React escapes every line.
import { t } from '../i18n';
import { cn } from '../lib/cn';

function tone(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'text-fg-muted';
  if (line.startsWith('@@')) return 'bg-hover text-fg-muted';
  if (line.startsWith('+')) return 'bg-success-subtle text-success';
  if (line.startsWith('-')) return 'bg-danger-subtle text-danger';
  return '';
}

export function DiffView({ diff, path, className }: { diff: string; path: string; className?: string }): React.JSX.Element {
  const lines = diff.replace(/\n$/, '').split('\n');
  return (
    <pre
      tabIndex={0}
      aria-label={t('diff.label', { path })}
      data-testid="diff"
      className={cn('max-h-96 overflow-auto rounded-md border border-line bg-canvas py-1 font-mono text-xs leading-5', className)}
    >
      {lines.map((line, i) => (
        <div key={i} className={cn('min-w-fit px-2 whitespace-pre', tone(line))} data-line={line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : undefined}>
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}
