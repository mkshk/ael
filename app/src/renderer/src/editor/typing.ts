// Typing over a selection, done by CodeMirror rather than by the browser. When a typed
// character replaces selected text, Chromium's own editing puts a `style` attribute on the
// line to keep the deleted text's look; the app's Content-Security-Policy (style-src 'self')
// blocks it and reports a violation (CodeMirror then redraws the line anyway). Applying the
// change here, through the same input handlers CodeMirror runs for typed text (closing
// brackets, completion), leaves the browser nothing to edit.
import type { Extension, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

export const typeOverSelection: Extension = EditorView.domEventHandlers({
  beforeinput(event, view) {
    if (event.inputType !== 'insertText' || event.data === null || event.isComposing || view.composing) return false;
    const { state } = view;
    if (state.selection.ranges.every((range) => range.empty)) return false;
    event.preventDefault();
    const text = event.data;
    const { from, to } = state.selection.main;
    let insert: Transaction | undefined;
    const defaultInsert = (): Transaction =>
      (insert ??= state.update(state.replaceSelection(text), { userEvent: 'input.type', scrollIntoView: true }));
    if (!state.facet(EditorView.inputHandler).some((handler) => handler(view, from, to, text, defaultInsert))) view.dispatch(defaultInsert());
    return true;
  },
});
