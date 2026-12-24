// A TextMate grammar for AEL, following the engine's lexer (engine/src/ael/lexer.py) as the
// app's own editor does (app/src/renderer/src/editor/ael-language.ts): comments //, # and
// /* */; strings "..." on one line and """...""" across lines, with escapes and ${expr}
// interpolation; durations (a number glued to ms, s, m, h or d); keywords; block names
// (input, output, ...) as keywords only where they open a block; the capability after `use`.
// Scope names are the common TextMate ones, so any VS Code colour theme colours them.

export const AEL_LANGUAGE_ID = 'ael';
export const AEL_SCOPE = 'source.ael';

const interpolation = {
  name: 'meta.interpolation.ael',
  begin: '\\$\\{',
  end: '\\}',
  beginCaptures: { 0: { name: 'punctuation.definition.template-expression.begin.ael' } },
  endCaptures: { 0: { name: 'punctuation.definition.template-expression.end.ael' } },
  patterns: [{ include: '#expression' }],
};

const escape = { name: 'constant.character.escape.ael', match: '\\\\(u[0-9a-fA-F]{4}|.)' };

export const aelGrammar = {
  scopeName: AEL_SCOPE,
  name: 'AEL',
  fileTypes: ['ael'],
  patterns: [{ include: '#comments' }, { include: '#declaration' }, { include: '#expression' }],
  repository: {
    comments: {
      patterns: [
        { name: 'comment.line.double-slash.ael', match: '//.*$' },
        { name: 'comment.line.number-sign.ael', match: '#.*$' },
        { name: 'comment.block.ael', begin: '/\\*', end: '\\*/' },
      ],
    },
    declaration: {
      patterns: [
        {
          // `workflow name`, `step name`, ... but not `agent.name` (a reference).
          match: '\\b(workflow|step|agent|schema|let)\\s+([A-Za-z_][A-Za-z0-9_]*)\\b(?!\\s*\\.)',
          captures: { 1: { name: 'keyword.other.declaration.ael' }, 2: { name: 'entity.name.function.ael' } },
        },
        {
          match: '\\b(use)\\s+([A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*(?:@[0-9A-Za-z_.-]+)?)',
          captures: { 1: { name: 'keyword.other.use.ael' }, 2: { name: 'support.function.capability.ael' } },
        },
        {
          match: '\\b(input|output|permissions|config|budget|retry|memory)(?=\\s*\\{)',
          captures: { 1: { name: 'keyword.other.block.ael' } },
        },
      ],
    },
    expression: {
      patterns: [
        { include: '#comments' },
        {
          name: 'string.quoted.triple.ael',
          begin: '"""',
          end: '"""',
          patterns: [escape, interpolation],
        },
        {
          name: 'string.quoted.double.ael',
          begin: '"',
          end: '"|$',
          patterns: [escape, interpolation],
        },
        { name: 'constant.numeric.duration.ael', match: '\\b[0-9]+(?:\\.[0-9]+)?(ms|s|m|h|d)\\b' },
        { name: 'constant.numeric.ael', match: '\\b[0-9]+(?:\\.[0-9]+)?\\b' },
        { name: 'constant.language.ael', match: '\\b(true|false|null)\\b' },
        { name: 'keyword.operator.logical.ael', match: '\\b(and|or|not)\\b' },
        {
          name: 'keyword.control.ael',
          match: '\\b(workflow|step|agent|schema|let|if|else|for|each|in|parallel|verify|expect|check|use)\\b',
        },
        { name: 'entity.name.type.ael', match: '\\b[A-Z][A-Za-z0-9_]*\\b' },
        {
          match: '\\b([A-Za-z_][A-Za-z0-9_]*)(?=\\s*:)',
          captures: { 1: { name: 'variable.other.property.ael' } },
        },
        {
          match: '\\b([A-Za-z_][A-Za-z0-9_]*)(?=\\s*\\()',
          captures: { 1: { name: 'entity.name.function.ael' } },
        },
        { name: 'keyword.operator.ael', match: '==|!=|<=|>=|=>|[-+*/%<>=!?]' },
        { name: 'punctuation.separator.ael', match: '[,.]' },
        { name: 'variable.other.ael', match: '\\b[A-Za-z_][A-Za-z0-9_]*\\b' },
      ],
    },
  },
};

/** Monaco's language configuration: comments, brackets, auto-closing, indentation. */
export const aelLanguageConfiguration = {
  comments: { lineComment: '//', blockComment: ['/*', '*/'] as [string, string] },
  brackets: [
    ['{', '}'],
    ['[', ']'],
    ['(', ')'],
  ] as Array<[string, string]>,
  autoClosingPairs: [
    { open: '{', close: '}' },
    { open: '[', close: ']' },
    { open: '(', close: ')' },
    { open: '"', close: '"', notIn: ['string', 'comment'] },
  ],
  surroundingPairs: [
    { open: '{', close: '}' },
    { open: '[', close: ']' },
    { open: '(', close: ')' },
    { open: '"', close: '"' },
  ],
  indentationRules: {
    increaseIndentPattern: /^.*[{[(]\s*(\/\/.*)?$/,
    decreaseIndentPattern: /^\s*[}\])]/,
  },
};
