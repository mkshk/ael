// Engine diagnostics in the editor. The engine counts lines and columns from 1, in
// characters (code points), with the end exclusive; CodeMirror counts offsets in UTF-16
// code units from the start of the document.
import type { Action, Diagnostic as CmDiagnostic } from '@codemirror/lint';
import type { Text } from '@codemirror/state';
import type { Diagnostic } from '../../../shared/editor';

type Place = Pick<Diagnostic, 'line' | 'col' | 'endLine' | 'endCol'>;

/** The UTF-16 offset of code point `index` in `text` (clamped to its length). */
function unitOffset(text: string, index: number): number {
  let units = 0;
  let points = 0;
  while (points < index && units < text.length) {
    const code = text.codePointAt(units)!;
    units += code > 0xffff ? 2 : 1;
    points += 1;
  }
  return Math.min(units, text.length);
}

function offsetOf(doc: Text, line: number, col: number): number {
  const at = doc.line(Math.min(Math.max(line, 1), doc.lines));
  return at.from + unitOffset(at.text, Math.max(col, 1) - 1);
}

/**
 * Where a diagnostic sits in `doc`. One with no place (line 0) marks the first line; one that
 * is a single point marks the word there, so it can be seen and hovered.
 */
export function rangeOf(doc: Text, place: Place): { from: number; to: number } {
  if (place.line < 1) {
    const first = doc.line(1);
    return { from: first.from, to: first.to };
  }
  const from = offsetOf(doc, place.line, place.col);
  let to = place.endLine >= 1 ? offsetOf(doc, place.endLine, place.endCol) : from;
  if (to <= from) {
    const line = doc.lineAt(from);
    const rest = line.text.slice(from - line.from);
    const word = /^[\p{L}\p{N}_.]+/u.exec(rest)?.[0] ?? rest.slice(0, 1);
    to = from + word.length;
  }
  return { from, to };
}

/** The replacement a "did you mean 'x'?" hint offers, if it names one. */
export function suggestion(hint: string | undefined): string | null {
  const match = /did you mean '([^']+)'\?/i.exec(hint ?? '');
  return match ? match[1]! : null;
}

/** CodeMirror diagnostics for the engine's, with the hint shown under the message. */
export function toCmDiagnostics(doc: Text, diagnostics: readonly Diagnostic[], useLabel: (name: string) => string): CmDiagnostic[] {
  return diagnostics.map((d) => {
    const { from, to } = rangeOf(doc, d);
    const diagnostic: CmDiagnostic = {
      from,
      to,
      severity: d.severity,
      source: d.code,
      message: d.hint ? `${d.message}\n${d.hint}` : d.message,
      renderMessage: () => {
        const box = document.createElement('div');
        box.textContent = d.message;
        if (d.hint) {
          const hint = document.createElement('div');
          hint.className = 'cm-ael-hint';
          hint.textContent = d.hint;
          box.append(hint);
        }
        return box;
      },
    };
    const replacement = suggestion(d.hint);
    if (replacement && /^[\w.@-]+$/.test(doc.sliceString(from, to))) {
      const action: Action = {
        name: useLabel(replacement),
        apply: (view, start, end) => view.dispatch({ changes: { from: start, to: end, insert: replacement } }),
      };
      diagnostic.actions = [action];
    }
    return diagnostic;
  });
}
