// Engine diagnostics (1-based lines and columns, exclusive end, 0 for "no place") as the
// 0-based ranges the editor uses. Kept free of Theia imports so it can be tested alone.
import type { AelDiagnostic } from '../common/ael-protocol.js';

export interface EditorDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  /** 1 error, 2 warning (the Language Server Protocol's values). */
  severity: 1 | 2;
  code: string;
  source: 'ael';
  message: string;
}

export function toEditorDiagnostic(d: AelDiagnostic): EditorDiagnostic {
  const placed = d.line > 0;
  const startLine = placed ? d.line - 1 : 0;
  const startChar = placed && d.col > 0 ? d.col - 1 : 0;
  let endLine = d.end_line > 0 ? d.end_line - 1 : startLine;
  let endChar = d.end_col > 0 ? d.end_col - 1 : startChar;
  // An empty or inverted range would draw nothing: underline at least one character.
  if (endLine < startLine || (endLine === startLine && endChar <= startChar)) {
    endLine = startLine;
    endChar = startChar + 1;
  }
  return {
    range: { start: { line: startLine, character: startChar }, end: { line: endLine, character: endChar } },
    severity: d.severity === 'warning' ? 2 : 1,
    code: d.code,
    source: 'ael',
    message: d.hint ? `${d.message}\n${d.hint}` : d.message,
  };
}
