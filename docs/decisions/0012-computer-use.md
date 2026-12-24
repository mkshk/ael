# 0012. Computer use: the engine decides, the app acts, every action is a step (M6c)

- Status: proposed, from the M6c spike. Items 9 and 10 are the owner's to decide; the rest follows
  the plan's M6c or is an implementation choice recorded here for review.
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

## Owner's decisions

9. **Wayland.** The plan's route is the RemoteDesktop portal with libei. GNOME 46+ and KDE 6 ship
   it, and others may not. There is no Wayland desktop to test on: not in CI, and not the dev box
   (WSLg). Options: (a) X11 sessions in M6c, and Wayland reported as "not supported yet" with the
   reason, until there is a machine to test on; (b) build the portal route now, untested.
10. **The computer-use model on T1.** T1's vision role is `qwen3.5:9b`, which T1 already has
    (9 of 10, about 3 s a question). `qwen3-vl:8b` did better (10 of 10, 0.5 s) but is 6.2 GB more.
    Options: (a) offer `qwen3-vl:8b` when the person first turns computer use on, with its size;
    (b) always use the vision role; (c) add `qwen3-vl:8b` to T1's recommended setup for everyone.

## Trade-offs

- For: the engine's existing approval, record and resume machinery covers every action; nothing
  compiled is added to the app; the app, which holds the person's consent, is the only process that
  can act, and it can stop instantly.
- Against: a text-only planner sees the screen through the accessibility tree and the vision
  model's answers, not directly (a model that takes the screenshot in each turn would need images
  in the agent runtime); Windows trees through PowerShell take seconds; the irreversible-action
  check is a word list, so it can miss a button labelled in another language or with an icon
  only, which is why a policy setting can make every action ask.
