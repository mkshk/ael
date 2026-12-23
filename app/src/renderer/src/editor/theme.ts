// The editor's look, from the design tokens (tokens.css). Custom properties inherit into
// the editor's shadow root, so light and dark follow the app's theme with no extra work.
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const v = (name: string): string => `var(--ael-${name})`;

export const aelTheme = EditorView.theme({
  '&': {
    height: '100%',
    color: v('fg'),
    backgroundColor: v('canvas'),
    fontSize: '13px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: v('font-mono'), lineHeight: '1.6' },
  '.cm-content': { caretColor: v('fg'), padding: '8px 0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: v('fg') },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: v('editor-selection'),
  },
  '.cm-activeLine': { backgroundColor: v('hover') },
  '.cm-gutters': { backgroundColor: v('panel'), color: v('fg-subtle'), border: 'none', borderRight: `1px solid ${v('line')}` },
  '.cm-activeLineGutter': { backgroundColor: v('hover'), color: v('fg-muted') },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px', minWidth: '40px' },
  '.cm-foldPlaceholder': { backgroundColor: v('hover'), border: `1px solid ${v('line')}`, color: v('fg-muted') },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: v('accent-subtle'), outline: `1px solid ${v('line-strong')}` },
  '&.cm-focused .cm-nonmatchingBracket': { backgroundColor: v('danger-subtle') },
  '.cm-searchMatch': { backgroundColor: v('warning-subtle'), outline: `1px solid ${v('warning')}` },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: v('accent-subtle'), outline: `1px solid ${v('accent')}` },
  '.cm-selectionMatch': { backgroundColor: v('active') },
  '.cm-panels': { backgroundColor: v('panel'), color: v('fg') },
  '.cm-panels.cm-panels-bottom': { borderTop: `1px solid ${v('line')}` },
  '.cm-panels.cm-panels-top': { borderBottom: `1px solid ${v('line')}` },
  '.cm-panel input, .cm-panel button, .cm-textfield, .cm-button': {
    fontFamily: v('font-sans'),
    fontSize: '12px',
    color: v('fg'),
    backgroundColor: v('canvas'),
    backgroundImage: 'none',
    border: `1px solid ${v('control-line')}`,
    borderRadius: v('radius-sm'),
  },
  '.cm-panel label': { fontFamily: v('font-sans'), fontSize: '12px', color: v('fg-muted') },
  '.cm-tooltip': {
    backgroundColor: v('canvas'),
    color: v('fg'),
    border: `1px solid ${v('line-strong')}`,
    borderRadius: v('radius-md'),
    boxShadow: v('shadow-md'),
    fontFamily: v('font-sans'),
    fontSize: '13px',
  },
  '.cm-tooltip-autocomplete > ul': { fontFamily: v('font-mono'), maxHeight: '16em' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 8px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: v('accent-subtle'), color: v('fg') },
  '.cm-completionDetail': { color: v('fg-subtle'), fontFamily: v('font-sans'), fontStyle: 'normal', marginLeft: '12px' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600', color: v('accent-text') },
  '.cm-completionInfo': { padding: '6px 10px', maxWidth: '320px' },
  '.cm-diagnostic': { padding: '6px 10px', borderLeft: '3px solid transparent' },
  '.cm-diagnostic-error': { borderLeftColor: v('danger') },
  '.cm-diagnostic-warning': { borderLeftColor: v('warning') },
  '.cm-diagnosticSource': { color: v('fg-subtle'), fontFamily: v('font-mono'), fontSize: '11px', opacity: '1' },
  '.cm-diagnosticAction': {
    fontFamily: v('font-sans'),
    backgroundColor: v('accent'),
    color: v('accent-fg'),
    borderRadius: v('radius-sm'),
    padding: '2px 8px',
    marginTop: '6px',
  },
  '.cm-ael-hint': { color: v('fg-muted'), marginTop: '2px' },
  // Marks are lines under the text, drawn as backgrounds so a mark inside another (an error
  // in a step with a warning) shows over it: solid for errors, dashed for warnings.
  '.cm-lintRange': { backgroundPosition: 'left bottom', backgroundRepeat: 'no-repeat', backgroundSize: '100% 2px', paddingBottom: '1px' },
  '.cm-lintRange-error': { backgroundImage: `linear-gradient(${v('danger')}, ${v('danger')})` },
  '.cm-lintRange-warning': { backgroundImage: `repeating-linear-gradient(to right, ${v('warning')} 0 4px, transparent 4px 7px)` },
  '.cm-lintRange-info, .cm-lintRange-hint': { backgroundImage: 'none' },
  '.cm-lint-marker': { width: '0.8em', height: '0.8em' },
});

export const aelHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.comment, color: v('syntax-comment'), fontStyle: 'italic' },
    { tag: [tags.keyword, tags.operatorKeyword], color: v('syntax-keyword') },
    { tag: [tags.bool, tags.null], color: v('syntax-keyword') },
    { tag: tags.string, color: v('syntax-string') },
    { tag: [tags.special(tags.string), tags.escape], color: v('syntax-special') },
    { tag: tags.number, color: v('syntax-number') },
    { tag: tags.typeName, color: v('syntax-type') },
    { tag: tags.function(tags.variableName), color: v('syntax-function') },
    { tag: tags.definition(tags.variableName), color: v('syntax-definition'), fontWeight: '600' },
    { tag: tags.propertyName, color: v('syntax-property') },
    { tag: tags.operator, color: v('syntax-operator') },
    { tag: tags.invalid, color: v('syntax-invalid'), textDecoration: 'underline' },
  ]),
);
