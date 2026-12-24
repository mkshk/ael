import { describe, expect, it } from 'vitest';
import type { AelDiagnostic } from '../src/common/ael-protocol.js';
import { toEditorDiagnostic } from '../src/browser/diagnostics.js';

const base: AelDiagnostic = { code: 'E0301', severity: 'error', message: 'unknown tool', line: 3, col: 7, end_line: 3, end_col: 22, hint: null };

describe('engine diagnostics in the editor', () => {
  it('turns 1-based, end-exclusive places into 0-based ranges', () => {
    expect(toEditorDiagnostic(base)).toEqual({
      range: { start: { line: 2, character: 6 }, end: { line: 2, character: 21 } },
      severity: 1,
      code: 'E0301',
      source: 'ael',
      message: 'unknown tool',
    });
  });

  it('underlines at least one character, and puts unplaced ones at the top', () => {
    expect(toEditorDiagnostic({ ...base, end_line: 0, end_col: 0 }).range).toEqual({ start: { line: 2, character: 6 }, end: { line: 2, character: 7 } });
    expect(toEditorDiagnostic({ ...base, end_line: 1, end_col: 1 }).range.end).toEqual({ line: 2, character: 7 });
    expect(toEditorDiagnostic({ ...base, line: 0, col: 0, end_line: 0, end_col: 0 }).range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } });
  });

  it('keeps warnings apart and adds the hint', () => {
    const d = toEditorDiagnostic({ ...base, severity: 'warning', hint: 'did you mean filesystem.copy?' });
    expect(d.severity).toBe(2);
    expect(d.message).toBe('unknown tool\ndid you mean filesystem.copy?');
  });
});
