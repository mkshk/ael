// AEL syntax for CodeMirror: a stream tokenizer that follows the engine's lexer
// (engine/src/ael/lexer.py). Comments are //, # and /* */; strings are "..." on one line
// or """...""" across lines, both with escapes and ${expr} interpolation; durations are a
// number glued to ms, s, m, h or d. Block names such as `input` and `output` are contextual
// (plain identifiers elsewhere, as in `input.invoice`), so they are coloured as keywords
// only where they open a block.
import { StreamLanguage, type StreamParser, type StringStream } from '@codemirror/language';

export const KEYWORDS = [
  'workflow', 'step', 'agent', 'schema', 'let', 'if', 'else', 'for', 'each', 'in',
  'parallel', 'verify', 'expect', 'check', 'use', 'true', 'false', 'null', 'and', 'or', 'not',
] as const;
const keywords = new Set<string>(KEYWORDS);

/** Words followed by a name being declared. */
const DECLARES = new Set(['workflow', 'step', 'agent', 'schema', 'let']);
/** Contextual block names, coloured as keywords before `{`. */
export const BLOCKS = ['input', 'output', 'permissions', 'config', 'budget', 'retry', 'memory'] as const;
const blocks = new Set<string>(BLOCKS);

type Context = { kind: 'comment' } | { kind: 'string' } | { kind: 'triple' } | { kind: 'interp'; depth: number };

export interface AelState {
  stack: Context[];
  /** The next name is the capability after `use`. */
  afterUse: boolean;
  /** The next name is being declared (after `workflow`, `step`, ...). */
  declaring: boolean;
  /** Open braces, brackets and parentheses in code, for indentation. */
  depth: number;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;

function top(state: AelState): Context | undefined {
  return state.stack[state.stack.length - 1];
}

function comment(stream: StringStream, state: AelState): string {
  while (!stream.eol()) {
    if (stream.match('*/')) {
      state.stack.pop();
      break;
    }
    stream.next();
  }
  return 'comment';
}

function stringBody(stream: StringStream, state: AelState, kind: 'string' | 'triple'): string {
  const start = stream.pos;
  while (!stream.eol()) {
    const closes = kind === 'string' ? stream.peek() === '"' : stream.match('"""', false);
    const opens = stream.match('${', false);
    const escape = stream.peek() === '\\';
    if (closes || opens || escape) {
      if (stream.pos > start) return 'string';
      if (closes) {
        stream.pos += kind === 'string' ? 1 : 3;
        state.stack.pop();
        return 'string';
      }
      if (opens) {
        stream.pos += 2;
        state.stack.push({ kind: 'interp', depth: 0 });
        return 'string.special';
      }
      stream.next();
      if (!stream.match(/^u[0-9a-fA-F]{4}/)) stream.next();
      return 'escape';
    }
    stream.next();
  }
  // A plain string cannot cross a line (the engine says "unterminated string").
  if (kind === 'string') state.stack.pop();
  return 'string';
}

function name(stream: StringStream, state: AelState): string {
  const word = stream.current();
  if (state.afterUse) {
    state.afterUse = false;
    // A capability, a saved tool or an agent: filesystem.copy, agent.librarian, x@1.0.0.
    stream.match(/^(\.[A-Za-z_][A-Za-z0-9_]*)*(@[0-9A-Za-z_.-]+)?/);
    return 'variableName.function';
  }
  if (keywords.has(word)) {
    if (word === 'true' || word === 'false') return 'bool';
    if (word === 'null') return 'null';
    if (word === 'and' || word === 'or' || word === 'not') return 'operatorKeyword';
    if (word === 'use') state.afterUse = true;
    // `agent.x` and `workflow.x` are references in expressions, not declarations.
    else if (DECLARES.has(word) && !stream.match(/^\s*\./, false)) state.declaring = true;
    return 'keyword';
  }
  if (state.declaring) {
    state.declaring = false;
    return 'variableName.definition';
  }
  if (blocks.has(word) && stream.match(/^\s*\{/, false)) return 'keyword';
  if (stream.match(/^\s*:/, false)) return 'propertyName';
  if (/^[A-Z]/.test(word)) return 'typeName';
  if (stream.match(/^\s*\(/, false)) return 'variableName.function';
  return 'variableName';
}

export const aelParser: StreamParser<AelState> = {
  name: 'ael',
  startState: () => ({ stack: [], afterUse: false, declaring: false, depth: 0 }),
  copyState: (state) => ({ ...state, stack: state.stack.map((c) => ({ ...c })) }),
  token(stream, state) {
    const context = top(state);
    if (context?.kind === 'comment') return comment(stream, state);
    if (context?.kind === 'string' || context?.kind === 'triple') return stringBody(stream, state, context.kind);
    if (stream.eatSpace()) return null;

    if (stream.match('//') || stream.peek() === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('/*')) {
      state.stack.push({ kind: 'comment' });
      return comment(stream, state);
    }
    if (stream.match('"""')) {
      state.stack.push({ kind: 'triple' });
      return 'string';
    }
    if (stream.eat('"')) {
      state.stack.push({ kind: 'string' });
      return 'string';
    }
    if (context?.kind === 'interp') {
      if (stream.peek() === '}') {
        stream.next();
        if (context.depth === 0) {
          state.stack.pop();
          return 'string.special';
        }
        context.depth -= 1;
        return 'brace';
      }
      if (stream.peek() === '{') {
        stream.next();
        context.depth += 1;
        return 'brace';
      }
    }
    if (stream.match(IDENT)) return name(stream, state);
    // Anything but a name ends `use ...` or a declaration.
    state.afterUse = false;
    state.declaring = false;
    if (stream.match(/^\d[\d_]*(\.\d[\d_]*)?/)) {
      if (stream.match(/^(ms|s|m|h|d)(?![A-Za-z0-9_])/)) return 'number';
      if (stream.match(/^[A-Za-z]+/)) return 'invalid';
      return 'number';
    }
    if (stream.match(/^(->|==|!=|<=|>=|[<>+\-*/%=?@])/)) return 'operator';
    const ch = stream.next()!;
    if ('{[('.includes(ch)) state.depth += 1;
    else if ('}])'.includes(ch)) state.depth = Math.max(0, state.depth - 1);
    if (ch === '{' || ch === '}') return 'brace';
    if (ch === '(' || ch === ')') return 'paren';
    if (ch === '[' || ch === ']') return 'squareBracket';
    if (ch === ',' || ch === ';') return 'separator';
    if (ch === ':' || ch === '.') return 'punctuation';
    return 'invalid';
  },
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
    closeBrackets: { brackets: ['(', '[', '{', '"'] },
    indentOnInput: /^\s*[}\])]$/,
  },
  indent(state, textAfter, context) {
    // Inside a multi-line string or comment, keep the person's indentation.
    if (state.stack.length > 0 && top(state)?.kind !== 'interp') return null;
    const closing = /^\s*[}\])]/.test(textAfter) ? 1 : 0;
    return Math.max(0, state.depth - closing) * context.unit;
  },
};

export const aelLanguage = StreamLanguage.define(aelParser);
