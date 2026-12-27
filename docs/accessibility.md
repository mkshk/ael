# Accessibility

What the desktop app does for people who use a keyboard, a screen reader, larger text or less
motion, how it is checked, and what is not checked yet. The target is WCAG 2.2 at level AA.

## How it is checked

- **Every screen the end-to-end tests photograph is audited**, in the light and the dark theme, with
  axe-core 4.14.1 through `@axe-core/playwright` (`expectAccessible` in
  `app/tests/e2e/helpers.ts`). The rules are axe's WCAG 2.0, 2.1 and 2.2 rules at levels A and AA.
  Any violation fails the test. In M10 that is more than 50 screens and states, from the sign-in and
  the setup wizard to Settings, the Workspace and computer use. Each audit is written to
  `app/test-results/accessibility/<screen>-<theme>.json`, which CI uploads.
- **The colour tokens are checked by a unit test** (`app/tests/unit/design-tokens.test.ts`): every
  text colour reaches 4.5:1 on every background in both themes, the accent's text 4.5:1 on the
  accent, and control borders 3:1 on the canvas. The editor's theme must match the tokens.
- **The keyboard is tested end to end** (`screens.spec.ts`): Tab reaches the rail with a visible
  focus ring, the command palette reaches every screen, and an approval can be denied from the
  keyboard. `editor.spec.ts` leaves the code editor with Escape then Tab.

`AEL_A11Y_REPORT_ONLY=1` writes the audits without failing, to see every finding at once.

## What the app does

- **Keyboard.** Every control is reachable with Tab and shows a 2-pixel focus ring
  (`:focus-visible` in `styles/app.css`). Ctrl+K (⌘K on macOS) opens the command palette, which
  reaches every screen and setting. In the code editor, Tab indents; Escape then Tab leaves it, and
  Ctrl+M (Shift+Alt+M on macOS) switches Tab between the two. Scrollable text (a diff, a plan, a
  tool's source, a mail) takes focus, so it can be scrolled with the arrow keys.
- **Screen readers.** The page's language is set. Navigation, regions and lists are labelled. The
  engine banner and the outcome of a decision or an action are live regions, so they are announced.
  Progress bars carry their value. Icons are hidden from screen readers or labelled. A control's accessible name
  starts with its visible text, so voice control finds it by what it shows.
- **Colour.** Text reaches 4.5:1 and borders of controls 3:1, in both themes. Links in text are
  underlined. A step's state is shown by an icon and a word as well as its colour; a skipped or
  pending step in the run graph has a dashed border.
- **Size.** View → Zoom In (Ctrl+= or ⌘=) enlarges everything. Settings → Density is
  Comfortable by default; Compact makes rows and controls smaller. Small controls such as
  checkboxes are spaced so that each has a 24-pixel target.
- **Motion.** With the system's "reduce motion" setting, animations and transitions stop
  (`prefers-reduced-motion` in `styles/tokens.css` and `styles/app.css`).

## Findings of the M10 audit

| Finding | Fix |
|---|---|
| The rail's Approvals link and the palette button had names that did not start with their visible text (label-content-name-mismatch). | The visible text is the name; the count and the shortcut are added as text for screen readers and `aria-keyshortcuts`. |
| The muted text colour reached 4.49:1 on the accent's background in the dark theme, and a skipped step's badge less than 4.5:1 through the node's transparency. | `--ael-fg-subtle` and `--ael-success` darkened in light and lightened in dark; the node is no longer transparent (a dashed border instead). |
| Links in text were told apart by colour only (1.02:1 to 1.31:1 against the text). | Underlined. |
| Scrollable text had no keyboard access (scrollable-region-focusable). | It takes focus. |
| The account form's permission checkboxes had 22-pixel spacing (target-size). | 26 pixels. |

## Not checked yet

- **With a screen reader**, by a person: VoiceOver, NVDA and Orca. The automated rules cover part
  of WCAG only; reading order, the sense of announcements and a whole task by ear need a person.
- **The Workspace's editor** (Eclipse Theia, in its own view) is not audited by these tests; its
  accessibility is Theia's and Monaco's. AEL's screens around it are.
- **The computer-use overlay** and the system tray menu.
- **High-contrast modes** (Windows contrast themes, macOS "Increase contrast").
- **Zoom at 200%** on every screen.
