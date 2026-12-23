import { StringStream } from '@codemirror/language';
import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { aelParser, type AelState } from '../../../src/renderer/src/editor/ael-language';
import { declaredAgents } from '../../../src/renderer/src/editor/complete';
import { rangeOf, suggestion, toCmDiagnostics } from '../../../src/renderer/src/editor/diagnostics';

/** [text, style] for every token of `source`, line by line, as CodeMirror would ask. */
function tokens(source: string): [string, string | null][] {
  const state: AelState = aelParser.startState!(2);
  const out: [string, string | null][] = [];
  for (const line of source.split('\n')) {
    const stream = new StringStream(line, 2, 2);
    while (!stream.eol()) {
      stream.start = stream.pos;
      const style = aelParser.token(stream, state);
      if (style !== null) out.push([stream.current(), style]);
      if (stream.pos === stream.start) throw new Error(`no progress at ${line.slice(stream.pos)}`);
    }
  }
  return out;
}
const styleOf = (source: string, text: string) => tokens(source).find(([t]) => t === text)?.[1];

describe('AEL highlighting', () => {
  it('colours keywords, declarations, types, properties and tool names', () => {
    const source = 'workflow triage {\n  input {\n    invoice: Path\n  }\n  step text {\n    use document.extract_text\n    path: input.invoice\n  }\n}';
    expect(styleOf(source, 'workflow')).toBe('keyword');
    expect(styleOf(source, 'triage')).toBe('variableName.definition');
    expect(styleOf(source, 'text')).toBe('variableName.definition');
    expect(styleOf(source, 'input')).toBe('keyword'); // opens a block
    expect(styleOf(source, 'invoice')).toBe('propertyName');
    expect(styleOf(source, 'Path')).toBe('typeName');
    expect(styleOf(source, 'document.extract_text')).toBe('variableName.function');
    expect(styleOf(source, 'path')).toBe('propertyName');
    // `input` in an expression is a plain name.
    expect(tokens(source).filter(([t]) => t === 'input').map(([, s]) => s)).toEqual(['keyword', 'variableName']);
  });

  it('reads all three comment forms, including one across lines', () => {
    expect(tokens('// a\n# b\n/* c\n d */ step')).toEqual([
      ['// a', 'comment'],
      ['# b', 'comment'],
      ['/* c', 'comment'],
      [' d */', 'comment'],
      ['step', 'keyword'],
    ]);
  });

  it('marks interpolation and escapes inside strings', () => {
    expect(tokens('"out/${data.vendor}-\\n"')).toEqual([
      ['"', 'string'],
      ['out/', 'string'],
      ['${', 'string.special'],
      ['data', 'variableName'],
      ['.', 'punctuation'],
      ['vendor', 'variableName'],
      ['}', 'string.special'],
      ['-', 'string'],
      ['\\n', 'escape'],
      ['"', 'string'],
    ]);
  });

  it('keeps braces inside an interpolation balanced', () => {
    const styles = tokens('"${ {"a": 1}.a } x" step').map(([, s]) => s);
    expect(styles.at(-1)).toBe('keyword');
  });

  it('carries triple-quoted strings across lines; a plain string ends at the line end', () => {
    expect(tokens('"""one\ntwo ${x}\n""" step').map(([t, s]) => `${t}:${s}`)).toEqual([
      '""":string',
      'one:string',
      'two :string',
      '${:string.special',
      'x:variableName',
      '}:string.special',
      '""":string',
      'step:keyword',
    ]);
    expect(tokens('"open\nstep').at(-1)).toEqual(['step', 'keyword']);
  });

  it('reads numbers and durations, and flags a bad unit', () => {
    expect(tokens('1000.0 30s 250ms 1_000 5x')).toEqual([
      ['1000.0', 'number'],
      ['30s', 'number'],
      ['250ms', 'number'],
      ['1_000', 'number'],
      ['5x', 'invalid'],
    ]);
  });

  it('tells literals and logic words apart from other keywords', () => {
    expect(tokens('true and not null')).toEqual([
      ['true', 'bool'],
      ['and', 'operatorKeyword'],
      ['not', 'operatorKeyword'],
      ['null', 'null'],
    ]);
  });

  it('treats agent.x after use as a tool, not a declaration', () => {
    expect(tokens('use agent.librarian')).toEqual([
      ['use', 'keyword'],
      ['agent.librarian', 'variableName.function'],
    ]);
    expect(styleOf('agent librarian {', 'librarian')).toBe('variableName.definition');
    expect(styleOf('basename(x)', 'basename')).toBe('variableName.function');
  });

  it('indents one step per open brace', () => {
    const state: AelState = aelParser.startState!(2);
    for (const line of ['workflow w {', '  step s {']) {
      const stream = new StringStream(line, 2, 2);
      while (!stream.eol()) {
        stream.start = stream.pos;
        aelParser.token(stream, state);
      }
    }
    const context = { unit: 2 } as Parameters<NonNullable<typeof aelParser.indent>>[2];
    expect(aelParser.indent!(state, '', context)).toBe(4);
    expect(aelParser.indent!(state, '}', context)).toBe(2);
  });
});

describe('diagnostics in the editor', () => {
  const doc = Text.of(['workflow w {', '  step s {', '    use filesystem.cpy', '  }', '}']);

  it('maps 1-based, end-exclusive places to offsets', () => {
    const { from, to } = rangeOf(doc, { line: 3, col: 9, endLine: 3, endCol: 23 });
    expect(doc.sliceString(from, to)).toBe('filesystem.cpy');
    const block = rangeOf(doc, { line: 2, col: 3, endLine: 4, endCol: 4 });
    expect(doc.sliceString(block.from, block.to)).toBe('step s {\n    use filesystem.cpy\n  }');
  });

  it('widens a point to the word there, and puts a placeless one on the first line', () => {
    const point = rangeOf(doc, { line: 3, col: 9, endLine: 3, endCol: 9 });
    expect(doc.sliceString(point.from, point.to)).toBe('filesystem.cpy');
    const nowhere = rangeOf(doc, { line: 0, col: 0, endLine: 0, endCol: 0 });
    expect(doc.sliceString(nowhere.from, nowhere.to)).toBe('workflow w {');
  });

  it('counts columns in characters, as the engine does', () => {
    const emoji = Text.of(['x: "🙂🙂" bad']);
    const { from, to } = rangeOf(emoji, { line: 1, col: 9, endLine: 1, endCol: 12 });
    expect(emoji.sliceString(from, to)).toBe('bad');
  });

  it('clamps places past the end', () => {
    const { from, to } = rangeOf(doc, { line: 99, col: 99, endLine: 99, endCol: 120 });
    expect([from, to]).toEqual([doc.length, doc.length]);
  });

  it('offers the hint\'s suggestion as a fix', () => {
    expect(suggestion("did you mean 'filesystem.copy'?")).toBe('filesystem.copy');
    expect(suggestion('use it, return it in `output`, or remove the step')).toBeNull();
    const [d] = toCmDiagnostics(
      doc,
      [{ code: 'E0301', severity: 'error', message: "unknown capability 'filesystem.cpy'", line: 3, col: 9, endLine: 3, endCol: 23, hint: "did you mean 'filesystem.copy'?" }],
      (name) => `Use ${name}`,
    );
    expect(d).toMatchObject({ severity: 'error', source: 'E0301', message: "unknown capability 'filesystem.cpy'\ndid you mean 'filesystem.copy'?" });
    expect(d!.actions?.map((a) => a.name)).toEqual(['Use filesystem.copy']);
  });

  it('offers no fix over a span that is not one name', () => {
    const [d] = toCmDiagnostics(doc, [{ code: 'W1', severity: 'warning', message: 'm', line: 2, col: 3, endLine: 4, endCol: 4, hint: "did you mean 'x'?" }], (n) => n);
    expect(d!.actions).toBeUndefined();
  });
});

describe('completions', () => {
  it('finds the agents a source declares', () => {
    expect(declaredAgents('agent librarian {\n}\n  agent  scout{\n// agent nope {')).toEqual(['agent.librarian', 'agent.scout']);
  });
});
