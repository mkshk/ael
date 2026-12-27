import { valueText } from '../lib/format';
import { cn } from '../lib/cn';

/** A workflow value as text (never as HTML): strings raw, anything else as JSON. */
export function ValueView({ value, className }: { value: unknown; className?: string }): React.JSX.Element {
  return (
    <pre tabIndex={0} className={cn('max-h-80 overflow-auto rounded-md border border-line bg-panel p-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap', className)}>
      {valueText(value)}
    </pre>
  );
}

/** Name and value pairs, the values in monospace. */
export function ValueTable({ values, label }: { values: Record<string, unknown>; label: string }): React.JSX.Element {
  const entries = Object.entries(values);
  return (
    <table className="w-full border-collapse text-sm" aria-label={label}>
      <tbody>
        {entries.map(([name, value]) => (
          <tr key={name} className="border-b border-line last:border-0 align-top">
            <th scope="row" className="w-1/4 py-1.5 pr-3 text-left font-medium text-fg-muted">
              {name}
            </th>
            <td className="py-1.5 font-mono break-all whitespace-pre-wrap">{valueText(value, 4_000)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
