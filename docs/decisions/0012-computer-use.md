# 0012. Computer use: the engine decides, the app acts, every action is a step (M6c)

- Status: items 9 and 10 decided by the owner (2026-12-24); items 1–8 proposed, from the M6c spike,
  for the owner to confirm (they follow the plan's M6c or are implementation choices). M6c is built
  on them; items 11–20 record what the build added or changed, also for the owner to confirm.
- Date: 2026-12-24

## Context

The plan's M6c lists what computer use needs: screenshots, accessibility trees and OCR to see;
pointer, keyboard, app launch and clipboard to act; the accessibility tree first, then a local
vision-language model, to find things; and safety: the `computer.control` scope, effect external,
approval for the session plus approval per irreversible step, an "AI is controlling your computer"
overlay, a global stop hotkey, a default deny list (password managers, banking, OS security
settings, linkedin.com), no typing of secrets, and screenshots kept locally with a retention
setting. It does not say which process does what, or how the pieces meet the engine's runtime.

## What the spike tested

`spike/computer-use` on the branch `spike/m6c-computer-use` (draft PR #12, closed, not merged) ran
in Electron 45.8.2 on the CI runners (three rounds) and on the dev box. Electron's main process opened a target window that
recorded what reached it, an overlay, and a global shortcut; took a screenshot with
`desktopCapturer`; and drove a Python helper over JSON lines on stdin and stdout. The helper uses
ctypes only: XTest on X11, `SendInput` on Windows, `CGEventPost` on macOS. For accessibility trees
it uses AT-SPI2 over D-Bus (jeepney, MIT), UI Automation through PowerShell, and the AX API.

| | Linux (X11: Xvfb in CI and on the dev box) | Windows (CI runner) | macOS 26 (CI runner, Intel) |
|---|---|---|---|
| Screenshot (`desktopCapturer`) | 9–93 ms | 45–79 ms | 104–185 ms; 0.5–2.9 s the first time |
| Overlay kept out of screenshots | no (the OS has no such flag) | yes | yes |
| Click, checkbox, scroll, Unicode text ("zoë… ✓ 日本") | all reach the page | all reach the page | all reach the page |
| The process that owns the window at a point; the focused process | yes (`_NET_WM_PID`) | yes | yes (window list; AX) |
| Accessibility tree: "Save invoice" at its exact box | 28–118 ms, once accessibility is on | 4–8 s (PowerShell start-up included) | 0.5–1.5 s |
| Global shortcut, also when the helper presses it | fires | fires | fires |
| Permissions | none | none | Accessibility and Screen Recording were already granted on the runner; a real Mac asks for both |

Other findings:
- **Injected input counts as the person's.** The page saw every injected event as `isTrusted`,
  and Electron's main process saw them as ordinary `mouseDown` and `char` input events. AEL's
  presence gate (decision 0004) works from those events. An agent that clicked AEL's own Approve
  button would therefore pass it. That must not be possible.
- On Windows, a console-mode helper (`python.exe`) gets its own console window, which comes up on
  top and takes the keyboard, unless it is started with `windowsHide`. The helper must also read its
  stdin as UTF-8 (Windows reads the locale's code page).
- A transparent full-screen overlay needs a compositor. Xvfb in CI has none, so the overlay painted
  the whole screen grey (the clicks still went through). Four thin edge strips and a small banner
  need no transparency and cover none of the content.
- Chromium (and GTK) expose AT-SPI trees only when accessibility is on when the app starts, and
  build a page's tree only after the first request.

**Grounding with local models** (dev box, Ollama, a 1280×800 screenshot of a form, ten targets
from a 13-pixel checkbox to a sidebar link, temperature 0):

| Model | Answer as 0–1000 of width and height | Answer in pixels | Time per question, model loaded |
|---|---|---|---|
| `qwen3-vl:8b-instruct-q4_K_M` (in the catalogue for T2) | 10 of 10 | | 0.5 s |
| `qwen3.5:9b-q4_K_M` (T1's default and vision role) | 9 of 10 | 0 of 10 | 2.5–4.6 s |
| `qwen2.5vl:3b` (dev box only) | 0 of 10 | 10 of 10 | 0.3–0.5 s |

So each model's coordinate convention must be known, as the plan says. Ten targets on one screen
is a small test: real desktops, dark themes and small text are not covered yet.

## Decision

1. **Computer use runs only in the desktop app.** The engine plans, checks permissions, asks for
   approvals and records; the app acts and holds the safety controls. The engine itself never
   injects input. Without the app, the capabilities report "needs the desktop app" (readiness
   `needs_setup`), as the overlay, the hotkey and the person's consent exist only there.
2. **The helper** is a separate process started by the app with the engine's own Python and
   ctypes, plus jeepney on Linux and PowerShell's UI Automation on Windows: no native Node module
   and no new compiled code in the app. The app talks to it over stdin and stdout. Stopping it is
   killing it.
3. **Every action is an ordinary workflow step**, so approvals, pausing, resuming, checkpoints,
   events and the run record work as they do for every other capability. The agent's model sees
   text. Capabilities:
   - `computer.observe` (read): the focused app and window, the screen size, and the
     accessibility tree as a list of elements (`id`, role, name, box);
   - `computer.look` (read): asks the vision role a question about the screen;
   - `computer.click`, `computer.type`, `computer.key`, `computer.scroll` (external, never
     idempotent): a target is an element id from `observe` or a description;
   - all need the scope `computer.control`, whose values name apps (a bundle id, an executable or
     window class name, `*`). As with every scope, a workflow or agent can only narrow it.
4. **Finding the target:** an element id or a name match in the accessibility tree first; else
   the vision role on a fresh screenshot, scaled by the engine to a size the model's convention
   maps back exactly. The model catalogue records each vision model's convention.
5. **Approvals.** A run's first computer action asks for the session: "control your computer for
   this run: these apps, for up to N minutes". Later actions in that run do not ask, unless the
   action is irreversible. That is decided on the element the target resolved to, not on the
   model's description: a name such as send, submit, delete, remove, purchase, buy, pay, order,
   confirm, transfer, publish or post; Enter in a one-line field; Delete outside a text field. The
   request shows the app, the element and a crop of the screenshot. At the moment of acting, the
   app checks that the same element is still at that point, and refuses otherwise. A policy setting
   can make every action ask.
6. **AEL never acts on itself.** Before every action the helper looks up the process that owns the
   window at the point and the focused window, and the app refuses any action on its own windows.
   While an action runs and for the presence gate's window after it (1.5 s), the gate accepts no
   click or key as the person's. Approvals stay the person's alone.
7. **The safety controls:** the overlay (edge strips and a banner with a Stop button, kept out of
   screenshots where the OS allows) is up for as long as the session is; a global stop hotkey
   (configurable, default `Ctrl+Alt+Shift+Escape`, `Control+Option+Shift+Escape` on macOS) and the
   Stop button kill the helper and cancel the run's session; the session also ends with the run or
   at its time limit.
8. **Denied by default** (editable in the policy): password managers (1Password, Bitwarden,
   KeePassXC and others, Keychain Access, Passwords, Seahorse, KWallet), the OS's security and
   privacy settings and its credential prompts, windows whose title or address names linkedin.com,
   and window titles with banking words. Typing into a password field is always refused, so an
   agent never types a secret. Screenshots and the action log stay in the data folder, kept for 7
   days by default (a Settings value).

## Owner's decisions (2026-12-24)

9. **Wayland: X11 now, Wayland later.** The plan's route is the RemoteDesktop portal with libei,
   which GNOME 46+ and KDE 6 ship and others may not, and there is no Wayland desktop to test on (not
   in CI, not the dev box). M6c supports X11 sessions; on Wayland the Tools roster says "not
   supported yet" with the reason. The portal route is built when there is a machine to test it on.
   (The other option was to build the portal route now, untested.)
10. **The computer-use model: offered on first use.** A new model role, `computer`, falls back to
    the vision role. When the person first turns computer use on, the app offers `qwen3-vl:8b`
    (6.2 GB) with its size; if they decline, computer use runs on the vision role (`qwen3.5:9b` on
    T1: 9 of 10, about 3 s a question). (The other options were: always the vision role; or
    `qwen3-vl:8b` in T1's setup for everyone.)

## What the build added or changed (M6c, proposed)

11. **The session is its own approval.** A run's first computer call files a separate request
    (path `<node>@session<n>`, capability `computer.session`, arguments `{apps, minutes}`), shown in
    the app as "computer use" with the apps and the time limit. When it is approved, the call that
    asked goes on without a second question unless it is irreversible. A denied session fails the
    call. `[computer] session` sets the limit (default 30 minutes).
12. **The app starts the session before it sends the decision.** Approving in the app first
    records the session in the app, then posts the decision; if the engine does not record an
    approval, the app takes the session back. So the first job never reaches an app that has no
    session yet. The app refuses every job of a run that has no active session (`no_session`,
    `expired` or `stopped`).
13. **When AEL cannot tell where typing would go, it asks.** Typing or a key press asks first
    when the app shows no element with the keyboard focus (an app with no accessibility tree), in
    addition to the irreversible cases of item 5. Enter with Ctrl or Cmd also counts as
    irreversible (it sends in many apps).
14. **No screenshot of what AEL may not touch.** When AEL's own window, a denied app or an app
    outside the grant has the keyboard, `computer.observe` returns no elements and no screenshot,
    with a note saying why; `computer.look` and grounding fail the same way.
15. **One display for now.** The screenshot is the primary display at its full resolution. When
    the desktop spans more than that display, a description cannot be grounded (`unsupported`) and
    `computer.observe` says so in its note; element ids from the tree still work.
16. **Screenshots go to Ollama only.** The `computer` role, or the vision role it falls back to,
    must be an Ollama model; a cloud provider in that role fails with `ModelUnavailable`. Sending
    screenshots of the desktop to a cloud provider would need its own decision, with the cloud
    banner (plan section 4).
17. **Stop also ends runs that wait for an approval.** Stop kills the helper, ends every session
    and cancels each run that had one. A run can be waiting for an approval at that moment, and the
    engine used to refuse to cancel a run with no task (`409 not_active`). Now
    `POST /v1/runs/{id}/cancel` ends a waiting run as `cancelled`, its pending requests leave
    `GET /v1/approvals`, and resuming it asks again. This changes the serve API for every
    capability, not only computer use.
18. **Chromium-based apps on Linux mostly go through vision.** Chromium and Electron apps (Chrome,
    VS Code, Slack and others) build their AT-SPI tree only when a screen reader such as Orca is
    detected or the app asks for it itself, and every app reads the desktop's accessibility switch
    (`org.a11y.Status IsEnabled`) only when it starts. Such apps show few or no elements, and AEL
    finds targets in them with the vision role. The helper says which case applies in
    `computer.observe`'s note. The E2E test's target app turns its own accessibility on.
19. **Irreversible is judged on every element at the target.** The click's check looks at the
    element the run observed (or the vision model found) and at the one the helper finds at the
    point now, and asks if either has such a name. In CI, the hit test at the centre of "Delete
    invoice" returned an unnamed part of the button, and the first build, which preferred the hit,
    let the click through without asking. The X11 helper's hit test now also falls back to the
    tree for unnamed elements that cannot be acted on.
20. **What is kept, and where.** Screenshots are JPEG files with a small JSON record under the
    data folder's `computer/shots/` (mode 0600), deleted after 1, 7 or 30 days (Settings, default
    7). The approval card shows a crop around the target, with the target outlined. The action log,
    `logs/computer.log`, records each action and its result but never the typed text, only its
    length. A development-only variable, `AEL_HANDS_COMMAND` (a JSON array), replaces the helper's
    command line; packaged builds ignore it.

## Not built yet

- Launching or focusing an app, and the clipboard (the plan's M6c lists both). An agent works in
  the app that is in front; the person brings it forward.
- OCR as a third way to find a target (the tree and the vision role are built; OCR stays in
  `vision.ocr` for documents).
- More than one display; Wayland (item 9).
- A configurable stop hotkey: it is `Ctrl+Alt+Shift+Escape` (`Control+Option+Shift+Escape` on
  macOS), and Settings shows it.
- End-to-end tests on Windows and macOS. The Linux E2E test (X11 under Xvfb, with the
  accessibility bus on) runs in CI. The Windows and macOS helpers ran in the spike's CI rounds, and
  their unit tests run everywhere, but nothing drives them end to end in CI, and a real Mac asks
  for Accessibility and Screen Recording.

## Trade-offs

- For: the engine's existing approval, record and resume machinery covers every action; nothing
  compiled is added to the app; the app, which holds the person's consent, is the only process that
  can act, and it can stop instantly.
- Against: a text-only planner sees the screen through the accessibility tree and the vision
  model's answers, not directly (a model that takes the screenshot in each turn would need images
  in the agent runtime); Windows trees through PowerShell take seconds; the irreversible-action
  check is a word list, so it can miss a button labelled in another language or with an icon
  only, which is why a policy setting can make every action ask.
