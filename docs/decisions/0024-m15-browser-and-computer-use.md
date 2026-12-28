# 0024. Browser and computer use (M15)

- Status: items 1–3 decided by the owner on 2026-12-28. Item 3 reverses decision 0012's item 9 ("X11 now,
  Wayland later"). Items 4–14 are proposed by the agent in M15, for the owner to confirm. Item 9 builds Wayland
  differently from the plan's route (the portal's own input methods rather than libei), and needs the owner's
  agreement. It follows the plan's M15 ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 4.9, 5 and 7) and
  decisions 0011, 0012, 0015 and 0019.
- Date: 2026-12-28

## Context

M15 asks for AEL's browser windows per task, driven over the Chrome DevTools Protocol (CDP) through Electron,
with snapshots that carry element references; take over and hand back; downloads and uploads only within
grants; then installed Chrome or Edge with a separate profile; and the gaps decision 0012 left in computer use.
It is done when the person signs in and the agent fills a form on a local test site, on Linux, Windows and
macOS. AGENT_PLAN 4.9 keeps the deny list, the overlay or banner and the stop key, and the agent never types
a password that the person did not put in a credential card.

Facts that shaped the design:

- A page is untrusted input, as the model's output is: a page can say anything, including "click Buy".
  What asks has to be judged from the page's element (its tag, its form, its name), never from the model's
  description of it.
- Many sites refuse a sign-in inside an embedded browser, or flag it. Installed Chrome or Edge with a profile
  of its own avoids that; the person's everyday profile must never be touched.
- On Wayland, a program cannot see other windows, where they are, or which one is under a point. The X11
  model ("who owns the window at this point") does not carry over. The desktop's RemoteDesktop portal is the
  only sanctioned way in, and its dialog asks the person each time.
- There is no Wayland desktop on the dev box or in CI (the dev box is WSL with an X server, and CI's Linux
  runners have no compositor or portal). Nothing here can run the Wayland route against a real desktop.

## Owner's decisions (2026-12-28)

1. **Browser approvals: sites on the plan; risky acts ask.** A workflow lists the sites its browser tools
   may act on (`web.act` in its permissions). The plan card shows them, and Start grants them to that run
   (`grants.sites` of `POST /v1/runs`). A site the plan does not list can be granted when the run asks
   (`human.request_permission`). Within its sites, a run navigates, reads, types, chooses and scrolls without
   asking. A step that may not be undone asks each time, judged on the element in the page (`ael.browsing.risk`):
   - a button that submits a form that is not a search (method GET);
   - a click on anything named like send, submit, buy, pay, order, delete, remove, post or publish
     (`ael.risky.IRREVERSIBLE_WORDS`, shared with computer use);
   - Enter where it may send, and keys that may be a site's shortcuts;
   - every upload (the file leaves this computer).

   `[browser] approve = "every"` makes every action ask. LinkedIn stays denied (decision 0015): no site
   pattern may name it, and the window refuses to show it.
2. **Sign-ins: one AEL profile, used per site.** AEL's browser keeps one profile of its own (the
   `persist:ael-browser` partition; Chrome's and Edge's in `<electron data>/browser-profiles/<browser>/`), never
   the person's everyday one. Cookies go only to the run's own sites, so a sign-in kept there is used only by
   runs that have its site on their plan. Settings → Browser lists the sites with sign-ins and clears any of them
   or all. The agent never types into a password, card number, card code or one-time code field. When a site
   needs a sign-in, the run hands the window to the person (`human.handoff`). They sign in themselves and press
   Hand back, and the agent learns only that they are done (and a note, if they leave one).
3. **Computer use: every gap, Wayland too.**
   - Opening and focusing apps.
   - The clipboard, approved each time.
   - OCR as a third way to find a target.
   - A stop key chosen in Settings.
   - Several displays.
   - Wayland sessions.

   This reverses decision 0012's item 9. How Wayland is built is item 9 below.

## The agent's proposals (for the owner to confirm)

4. **Take over and hand back.** A run's window shows who has it. While the agent drives, AEL's own window
   is covered by its bar, transparent below its strip, so the person's clicks and keys do not reach the page.
   In Chrome and Edge, the person's input is ignored over CDP (`Input.setIgnoreInputEvents`). The agent's input
   goes over CDP. Take over gives the page to the person and pauses the run at its next quiet point (the app's
   `POST /v1/runs/{id}/pause`), and Hand back resumes it. A paused run keeps its window and its computer-use
   session; a run that ends closes them (`RunManager`). The person closing the window is final for the run:
   later steps fail with `closed` until the run hands the window to the person again.
5. **Every request of a task's tab follows the run's rules** (`ael.browsing`, the app's `rules.ts`):
   - only http and https;
   - navigations are asked of the engine (`POST /v1/browsing/gate`), which checks the sites, robots.txt (as
     `web.fetch` does) and LinkedIn;
   - a private address only where a site names that host itself (`localhost:8000`), or `web.allow_private`;
   - what a page loads may come from other public hosts, as in any browser, but never LinkedIn or a private
     address;
   - requests that belong to no tab (service workers) are refused.
6. **Downloads and uploads.**
   - `browser.download` saves what one link or button downloads, into a path the run may write
     (`filesystem.write`). Every other download is refused.
   - `browser.upload` puts files the run may read (`filesystem.read`) into a file field, after asking each
     time.
   - `browser.screenshot` writes a PNG into a path the run may write.
7. **Chrome and Edge: what differs from AEL's browser.**
   - AEL starts the installed browser itself, with `--user-data-dir` in AEL's data folder, and speaks CDP over
     a pipe (`--remote-debugging-pipe`): no port is opened.
   - The profile blocks third-party cookies and has no password manager and no autofill.
   - AEL's bar is a small window of the app beside Chrome's window, not inside it.
   - Every request of the run's page, its frames and its workers is held (CDP `Fetch`) and decided as in AEL's
     browser. Pages outside the run's window get nothing.
   - Settings → Browser picks AEL's browser, Chrome or Edge, among those installed.
   - The Chrome E2E test runs in CI on Linux and Windows. On macOS, Chrome asks for the keychain on its first
     start, so the test skips there and the owner's Mac checklist covers it.
8. **The clipboard, opening apps, OCR, displays and the stop key.**
   - `computer.clipboard_read` and `computer.clipboard_write` ask the person every time, whatever
     `[approvals]` or `[computer] approve` say (`ALWAYS_APPROVED`), and need no computer-use session. A read
     the person approved is still refused when a password manager marked the clipboard as secret
     (`org.nspasteboard.ConcealedType` on macOS, `x-kde-passwordManagerHint` on KDE,
     `ExcludeClipboardContentFromMonitorProcessing` on Windows). The log records the number of characters,
     never the text. At most 100,000 characters.
   - `computer.open_app` starts an installed app by its name, or brings it to the front when it runs. The
     helper finds the app itself, so the model never gives a command. Sources: desktop entries on Linux (the
     XDG folders, Flatpak and Snap), `.app` bundles on macOS, and the Start menu's apps on Windows. Nothing
     runs through a shell. AEL itself is refused, and so is an app outside the session's apps. The app gets
     the session's environment without AEL's own variables. On X11 an app's windows are matched by their
     class, never by the executable: a runtime such as electron or python is shared by many apps, AEL among
     them.
   - OCR finds a described target before the vision model does: the one place on the screen whose text the
     description names ("the Save button": "save"; a quoted text wins). When the text is in several places,
     or OCR is not available, the vision model decides. Linux needs the OCR module, now 1.1.0 with an op
     that gives line boxes. An installed 1.0.0 shows an update in Settings → Modules, which downloads the
     module again (about 145 MB); without it, Linux targets go to the vision model as before. macOS and
     Windows use their own OCR. When an app shows no accessibility tree, `computer.observe` lists the
     screen's text lines from OCR instead.
   - Several displays: `computer.observe` and `computer.look` take `display` (1 to 16; the primary one is 1).
     Without it, the display with the focused element is used. The overlay frames every display; the banner
     stays on the primary one.
   - The stop key is chosen in Settings → Computer use among five that no app types by itself:
     Ctrl+Alt+Shift+Escape (the default), Ctrl+Alt+Shift+Space, Ctrl+Alt+Shift+F12, Ctrl+Alt+Shift+End,
     Alt+Shift+Escape. Ctrl+Shift+Esc opens Task Manager on Windows, and some X servers quit on
     Ctrl+Alt+Backspace.
9. **Wayland through the portal's own input methods, in one shared window** (`ael.hands.wayland`,
   `ael.hands.portal`). This differs from the plan's libei route. libei needs a native library that AEL
   would have to ship or find, and speaking its protocol would be new code. The portal's `Notify*` methods go
   over D-Bus with jeepney, which computer use already uses, and GNOME and KDE implement them.
   - When a session begins, the desktop's own dialog asks the person to share **one window** and to allow
     input (RemoteDesktop with a ScreenCast source of type window). Nothing is kept for later sessions (no
     restore token), so each session asks again. Declining, or no answer within three minutes, is Stop.
   - The person then clicks that window. The first window that comes to the front, is not AEL's own and fits
     the stream's size is taken as the shared one (AT-SPI tells which window is active).
   - The agent sees only that window: its picture is the stream of that window alone, never AEL's windows or
     other apps. The helper reads it through PipeWire with GStreamer's `pipewiresrc`, which needs GStreamer's
     PipeWire plugin (`gstreamer1.0-pipewire` on Debian and Ubuntu, `pipewire-gstreamer` on Fedora).
   - Every action needs the shared window in front. Otherwise the helper refuses and asks the person to click
     it, because a point of the stream could land on a window over it. Points are the stream's coordinates,
     which the compositor maps into the window.
   - The tree's boxes are in the window's own coordinates. They are used only when the window's size there
     matches the stream's (both then start at the same corner); otherwise the tree is withheld, and targets
     come from the picture (OCR or the vision model).
   - AEL's overlay stays down: its windows cannot stay on top on Wayland, and one coming to the front would
     take the front from the shared window. The desktop's own sharing indicator stands in for it. Its Stop
     closes the portal's session, which stops computer use in AEL as AEL's own Stop does.
   - The clipboard works as elsewhere. Opening apps is not offered: Wayland does not let a program bring
     another app's window to the front.
   - An injected click that lands in AEL's own window can never approve anything, here or elsewhere
     (`PresenceGate.hold`, unchanged).

   **Not run on a real desktop.** It is tested against a fake portal on a private D-Bus bus, which speaks
   the documented calls, signals and file descriptor, and its GStreamer code against real GStreamer core
   elements. What GNOME or KDE do with it is unverified: the dialog's wording, whether the first frame comes
   at once, keysyms outside the keymap, and whether the tree's window coordinates and the stream's agree.
   The alternatives were the libei route, as untested as this one and with a native library, or keeping
   Wayland out until a machine can test it (decision 0012's choice).
10. **Planner words for the clipboard.** "clipboard", "paste", "i copied" and the like bring the clipboard
    tools into a plan's candidates (`ael.planner.prompt.CAPABILITY_WORDS`). Four requests were added to the
    tool-search eval (opening an app, switching windows, reading and writing the clipboard).
11. **Prompt injection, extended to pages.** The M10 tests now include browser pages
    (`tests/test_prompt_injection.py`). A page that tells the agent what to do cannot make it:
    - click what may not be undone without asking;
    - upload a file without asking;
    - type into a password or card field;
    - go to another site;
    - post a form the person approved to another site.
12. **26 `browser.*` tools and `human.handoff`.** The plan's section 5 counts 30 browser tools. M15 has 26
    (with `browser.fetch`): open, navigate, back, forward, reload, snapshot, read, find, click, type, fill,
    select, check, press, hover, scroll, wait, screenshot, look, tabs, switch_tab, close_tab, download,
    upload and close. Cookies, storage and a page's script are left out on purpose: no tool runs script of the
    agent's in a page, and sign-ins are the person's. Computer use has 9 tools of the plan's 12 (observe, look,
    click, type, key, scroll, open_app, clipboard_read, clipboard_write). The tool index holds 157 tools.
13. **What counts as a site.** A site is a host or a URL pattern with a host (`shop.example.com`,
    `https://shop.example.com/orders/*`, `*.example.com`). A wildcard may stand only for a site's subdomains,
    never for a whole domain ending (`*.com`), and no pattern may name LinkedIn. A plan lists at most 20.
14. **Tests on three systems.**
    - The browser's E2E tests (a local shop: the person signs in, the agent fills in a form, and Save asks)
      run in CI on Linux, Windows and macOS in AEL's browser, and in Chrome on Linux and Windows.
    - The computer-use E2E tests run on Linux under Xvfb: a session, an app opened by its desktop entry, the
      clipboard asked each time.
    - `computer.open_app` and several displays on macOS and Windows have unit tests only. They need the owner's
      check on a Mac and on Windows.

## Results on the dev box (2026-12-28)

The browser flow with the dev box's local model (`qwen3.5:9b-q4_K_M` on Ollama 0.40.25, `num_ctx` 8192, no
thinking, temperature 0) in the app under Xvfb. The test shop was on a local port, and a script played the
person: it signed in at the handoff and approved each card. The request was "Update my address on
localhost:PORT: sign in, set my name to Ada Lovelace and my address to 12 Analytical Way, and save".

- The first three runs failed, each in its own way:
  1. The shop had no home page. The agent opened `/`, found a 404 and asked the person what to do. A real site
     has a home page, so the shop now links to its account and sign-in pages (`scripts/test-shop.py` and the E2E
     fixture, the same site).
  2. On the sign-in page the agent asked for an API key with `human.request_credential`. Its catalog said to
     use it for anything like a password. Its description and catalog now send a site's sign-in to
     `human.handoff`. The agent of a block with the browser window's tools is told so too (`HANDOFF_RULE` in
     `ael.runtime.loop`).
  3. After Hand back, the agent took `{"done": true}` for "still waiting" and called `human.handoff` again,
     until the loop made it finish. The form was never filled, and the run counted as succeeded, because a
     block's result is the model's word. `human.handoff`'s description and the rule now say that the call
     returns once the person is done, and that the window is the agent's again.
- After these changes, 6 of 6 runs succeeded. Each took 30 to 70 s from Start, with one handoff and one approval
  (Save). Every time, the shop received the name and the address, and the password was in none of the model's
  requests. The plan took 10 to 19 s, and listed the shop's site every time.

## Not built yet

- Signing in with a credential card: the person signs in in the window. Passwords never pass through AEL.
- A browser extension in the person's own browser, and the person's everyday profile: never planned.
- Wayland on desktops without the RemoteDesktop portal (wlroots compositors such as Sway), and opening apps
  on Wayland.
- Allowing an action for one task on its plan card (AGENT_PLAN 4.9); every risky action still asks each time.

## Trade-offs

- For: approvals are judged on the page's elements, which a page cannot talk its way past; the person's
  sign-ins stay in a profile only AEL's runs with that site use; Chrome and Edge cover the sites that refuse
  an embedded browser; on Wayland the agent sees and acts in one window only, chosen by the person in the
  desktop's own dialog.
- Against: a site whose buttons are unnamed images, or that sends a form from a plain link, may not be judged
  risky (the model's words are never used to make up for it); a plan that forgets a site must ask for it;
  Chrome needs its bar as a separate window; Wayland asks twice at the start of each session (the dialog, then
  a click), refuses whenever the shared window is not in front, and has not run on a real desktop.

## Versions and sources

- Electron 45.8.2 (CDP through `webContents.debugger`); Chrome and Edge as installed, over
  `--remote-debugging-pipe` (<https://chromedevtools.github.io/devtools-protocol/>).
- xdg-desktop-portal's RemoteDesktop and ScreenCast interfaces
  (<https://flatpak.github.io/xdg-desktop-portal/docs/>, LGPL-2.1), used over D-Bus with jeepney 0.9 (MIT).
- GStreamer 1.x (LGPL-2.1, <https://gstreamer.freedesktop.org/>) and PipeWire's GStreamer plugin, from the
  system, loaded with ctypes; AEL ships neither.
- The OCR module 1.1.0: RapidOCR as before ([docs/modules.md](../modules.md)).
