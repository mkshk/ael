// The AEL code editor: CodeMirror 6 in a shadow root (decision 0005). Inside a shadow root,
// CodeMirror adds its styles as constructed stylesheets rather than <style> elements, so the
// app's Content-Security-Policy (style-src 'self') holds with no exception.
//
// The text is checked by the engine shortly after each pause in typing; the result marks
// the text and goes to the screen's Problems panel.
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, temporarilySetTabFocusMode } from '@codemirror/commands';
import { bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { forceLinting, linter, lintGutter, lintKeymap } from '@codemirror/lint';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { EditorSelection, EditorState } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { MAX_SOURCE_CHARS, type CheckResult, type Diagnostic } from '../../../shared/editor';
import { t } from '../i18n';
import { ApiError } from '../lib/api';
import { aelLanguage } from './ael-language';
import { aelCompletions, type ToolChoice } from './complete';
import { toCmDiagnostics } from './diagnostics';
import { aelHighlight, aelTheme } from './theme';
import { typeOverSelection } from './typing';

/** How long typing pauses before the engine checks the text. */
export const CHECK_DELAY_MS = 400;

export type CheckOutcome =
  | { state: 'checked'; diagnostics: Diagnostic[] }
  | { state: 'offline' }
  | { state: 'failed'; message: string }
  | { state: 'too_large' };

export interface CodeEditorHandle {
  focus(): void;
  /** Moves the cursor to a 1-based line and column and shows it. */
  goTo(line: number, col: number): void;
  source(): string;
  /** Checks the text again now (for example once the engine is back). */
  recheck(): void;
}

export interface CodeEditorProps {
  /** A new key starts a new editor (another document); the same key keeps its undo history. */
  docKey: string;
  initial: string;
  label: string;
  onChange(source: string): void;
  check(source: string): Promise<CheckResult>;
  onChecked(outcome: CheckOutcome): void;
  tools: readonly ToolChoice[];
}

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // The editor is built once per document; it reads the latest callbacks through this.
  const latest = useRef(props);
  latest.current = props;

  useImperativeHandle(ref, () => ({
    focus: () => view.current?.focus(),
    goTo(line, col) {
      const v = view.current;
      if (!v) return;
      const at = v.state.doc.line(Math.min(Math.max(line, 1), v.state.doc.lines));
      const pos = Math.min(at.from + Math.max(col - 1, 0), at.to);
      v.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
      v.focus();
    },
    source: () => view.current?.state.doc.toString() ?? '',
    recheck() {
      if (view.current) forceLinting(view.current);
    },
  }));

  useEffect(() => {
    const element = host.current!;
    // React may run this twice in development; a host has one shadow root for life.
    const root = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
    // ID references do not cross a shadow root, so the keyboard help lives inside it.
    const help = document.createElement('p');
    help.id = 'keyboard-help';
    help.hidden = true;
    help.textContent = t('editor.keyboardHelp');
    root.replaceChildren(help);

    const lint = linter(
      async (v) => {
        const source = v.state.doc.toString();
        if (source.length > MAX_SOURCE_CHARS) {
          latest.current.onChecked({ state: 'too_large' });
          return [];
        }
        try {
          const result = await latest.current.check(source);
          // Positions belong to the text that was checked; newer text is checked again.
          if (v.state.doc.toString() !== source) return [];
          latest.current.onChecked({ state: 'checked', diagnostics: result.diagnostics });
          return toCmDiagnostics(v.state.doc, result.diagnostics, (name) => t('editor.useSuggestion', { name }));
        } catch (error) {
          if (error instanceof ApiError && error.code === 'engine_unavailable') latest.current.onChecked({ state: 'offline' });
          else latest.current.onChecked({ state: 'failed', message: error instanceof Error ? error.message : String(error) });
          return [];
        }
      },
      { delay: CHECK_DELAY_MS },
    );

    const editor = new EditorView({
      root,
      parent: root,
      state: EditorState.create({
        doc: latest.current.initial,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          dropCursor(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          highlightActiveLine(),
          highlightSelectionMatches(),
          search({ top: true }),
          indentUnit.of('  '),
          EditorState.tabSize.of(2),
          typeOverSelection,
          aelLanguage,
          aelHighlight,
          aelTheme,
          lint,
          lintGutter(),
          autocompletion({ override: [aelCompletions(() => latest.current.tools)], icons: false }),
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...completionKeymap,
            ...lintKeymap,
            indentWithTab,
            // Tab indents; Escape then Tab leaves the editor (and Ctrl+M toggles it).
            { key: 'Escape', run: temporarilySetTabFocusMode },
          ]),
          // The content is editable, so focusable already; tabindex says so to checkers that read only
          // attributes, such as axe's scrollable-region-focusable rule.
          EditorView.contentAttributes.of({ 'aria-label': latest.current.label, 'aria-describedby': 'keyboard-help', tabindex: '0' }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, [props.docKey]);

  return <div ref={host} data-testid="code-editor" className="h-full min-h-0" />;
});
