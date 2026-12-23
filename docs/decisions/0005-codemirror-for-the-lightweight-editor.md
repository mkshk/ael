# 0005. CodeMirror 6, in a shadow root, for the lightweight AEL editor

- Status: proposed (PR #7, M2c)
- Date: 2026-12-23
- Decided by: the agent, for the owner to confirm

## Context

The plan's M2c says "a Monaco-based AEL editor with syntax highlighting and live diagnostics".
The window it goes into has, since M2a, a strict Content-Security-Policy: styles only from the
app's own files (`style-src 'self'`), with no `'unsafe-inline'` and no nonces
([desktop-app.md](../desktop-app.md#security-settings)). That policy is one of the reasons script
injected into the page, from engine data or LLM output, can do little.

A spike put both editors in the app under that policy (the built app, as the E2E tests run it).

**Monaco** (monaco-editor 0.58.0, MIT, published 2026-11-23):

- 87 CSP violations on opening one 40-line file.
- Every line drawn at the top of the editor, on top of each other, and no colours. Monaco
  renders its lines and overlays as HTML strings with `style="top: ...px"` attributes
  (`viewLine.js`, `viewOverlays.js`, `domLineBreaksComputer.js`) and writes its theme into
  `<style>` elements (`standaloneThemeService`). The policy blocks both.
- About 4 MB for `editor.main`, plus its workers (the TypeScript worker alone is 7 MB) for
  languages AEL does not need.

Making Monaco work would mean `'unsafe-inline'` for styles in the main window, or a per-load
nonce that Monaco's HTML-string rendering cannot use anyway for its `style` attributes.

**CodeMirror 6** (@codemirror/view 6.44.3 and its packages, MIT):

- Inside a **shadow root**, CodeMirror's style-mod adds its rules as a constructed stylesheet
  (`adoptedStyleSheets`), which the policy does not govern: 0 violations, its 77 rules applied,
  the lines laid out.
- On a plain page it writes a `<style>` element instead, which the policy blocks.
- Every other style it sets goes through the CSSOM (`element.style`), which the policy allows.
- The renderer bundle grew by about 430 kB (minified) with CodeMirror and the editor screen
  together.

## Decision

The M2c editor is CodeMirror 6, mounted in an open shadow root
(`app/src/renderer/src/editor/code-editor.tsx`).

- AEL highlighting is a stream tokenizer that follows the engine's lexer
  (`editor/ael-language.ts`). Its colours are design tokens (`--ael-syntax-*`), at 4.5:1 or more
  on every editor background in both themes. CSS custom properties inherit into the shadow root,
  so the editor follows the app's theme.
- Diagnostics come from the engine's own checker (`POST /v1/check`), so the editor and `ael check`
  never disagree.
- The Content-Security-Policy is unchanged.

The Workspace (M5) stays as planned: Theia, which is built on Monaco, in its own
`WebContentsView` with its own policy, as the plan's section 5.1 sets out. This decision covers
only the lightweight editor inside the main window.

## Same cause, two more fixes in this PR

The end-to-end tests now fail on any CSP violation in the app (`tests/e2e/helpers.ts`). With that
guard on, two more surfaced:

- **Radix Dialog** (used by the command palette and the licences dialog since M2b) locks page
  scroll with react-remove-scroll, which inserts a `<style>` element. The policy blocked it, so
  it never worked and only produced a violation. Dialogs now use the native `<dialog>` element
  with `showModal()` (`components/ui/modal.tsx`): the browser makes the rest of the page inert,
  keeps focus inside and closes it on Escape, with no styles injected.
- **Typing over a selection** in the editor: Chromium's own editing puts a `style` attribute on
  the line to keep the deleted text's look, and the policy blocks it (CodeMirror redraws the line
  anyway). The editor now applies that edit itself, through the same input handlers CodeMirror
  uses for typed text (`editor/typing.ts`), so the browser has nothing to edit.

## Consequences

- No `'unsafe-inline'` for styles, in this PR or later ones, for the main window.
- Some Monaco features are not in the lightweight editor: IntelliSense-style hovers, a minimap,
  multi-file navigation. The plan places those in the M5 Workspace anyway.
- CodeMirror's editor DOM is in a shadow root: page-level CSS (Tailwind) does not reach it, so
  its look is set in `editor/theme.ts`. ID references (`aria-describedby`) cannot cross the
  root, so the editor's keyboard help sits inside it.
- A new CodeMirror release that writes `<style>` elements in a shadow root, or sets `style`
  attributes, fails the end-to-end tests rather than shipping.

## Alternatives

- **Monaco with `style-src 'unsafe-inline'`.** Rejected: it weakens the window that holds the
  approval buttons, for an editor that does not need Monaco's language services.
- **Monaco in its own frame or `WebContentsView` with a looser policy.** Possible, and what M5
  does for the Workspace. For M2c it would mean a second origin, a message bridge for the text,
  diagnostics and run commands, and 4 MB or more of code, for one editor pane.
- **A plain `<textarea>` with an overlay for highlighting.** Rejected: no undo history per
  document, search, bracket matching, completion or lint marks without rebuilding them.
