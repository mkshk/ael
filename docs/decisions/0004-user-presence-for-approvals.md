# 0004. User presence for approvals: a real click or key press in the app, just before

- Status: proposed (PR #6, M2b)
- Date: 2026-12-22
- Decided by: the agent, for the owner to confirm

## Context

The plan (section 4, item 5) says approvals and policy changes come only from the person, through
the user-presence token. The Electron main process holds that token, and attaches it "only after
a click in the app's own UI".

The renderer is treated as untrusted. It shows LLM output and engine data, and a bug there must
not be enough to approve a step. So the main process cannot just believe a renderer message that
says "the person clicked Approve". It needs evidence it gets from outside the page.

Electron reports every input that reaches a window from the operating system through the
`WebContents` `input-event`. Script in the page cannot make one: `element.click()` and
`dispatchEvent()` run inside the renderer and never reach the browser process. Tests confirm
this (`tests/e2e/screens.spec.ts`). Playwright's clicks and key presses do arrive, because
they go through DevTools input dispatch, as a person's input would go through the OS.

## Decision

`app/src/main/presence.ts` is a gate between the renderer's `approvals:decide` request and the
engine:

- **What counts:** the input that activates a focused button in Chromium. That is a left mouse
  button release, Enter pressed, or Space released. Key repeat does not count.
- **Where:** in the same window (`WebContents`) that sends the decision. A click in another window
  does not count.
- **When:** within 1.5 s before the request. A click is followed by the request within a few
  milliseconds; 1.5 s leaves room for a busy machine without leaving an old click lying around.
- **How often:** each activation allows one decision. It is used up when the request passes the
  gate, so one click cannot approve two requests.
- **Proof:** the gate hands out a `PresenceGrant`, which nothing else can construct. The engine
  client attaches the presence token only for a request that holds one.
- **Otherwise:** the request is refused with `presence_required`, logged in `app.log`, and never
  reaches the engine. The screen asks the person to click Approve or Deny.

The decision also carries the hash of the arguments the screen showed. If they changed, the engine
refuses with `args_changed` and the screen shows the new ones. Policy edits (M5c) will use the
same gate.

## Consequences

- A script in the renderer cannot approve anything by itself. It would need a real click or key
  press from the person in that window, at that moment.
- **Limit:** a renderer that is already compromised could wait for the person's next real click
  anywhere in the window, then send a decision of its choosing. The gate proves that a person was
  present, not what they meant. The defences against a compromised renderer are the M2a settings
  that keep it from happening: the sandbox, context isolation, a CSP with no inline script and no
  `eval`, no remote content, and the IPC schemas. A follow-up could show a native confirmation
  dialog, drawn by the main process, for `irreversible` effects. The person would then confirm in
  a place the renderer cannot draw on. This is left for the owner to decide.
- **Accessibility gap:** assistive technology that sends real key or mouse input works, such as
  switch access or voice control that types Enter. Screen readers often activate a button through
  the accessibility API instead, which Chromium turns into a click inside the page with no
  `input-event`. That is likely for NVDA's browse mode (Enter on a button) and VoiceOver's
  VO-Space. Such a decision would be refused, and the person would have to press Enter or Space
  with the screen reader passing keys through. Not yet tested with a screen reader.
  - Suggested fix, for the owner to decide: when a decision comes without presence, the main
    process asks in a native dialog ("Allow Copy file for run …?"), and the person's answer
    there counts. The renderer cannot draw on or press a native dialog, and screen readers can
    use it. The same dialog could confirm `irreversible` effects (the previous point).
- The app does not offer "approve similar requests". The engine has no such rule yet; when it
  does, it must come from a decision under this gate as well.
