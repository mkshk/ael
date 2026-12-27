# Electron security checklist

The desktop app against each item of Electron's
[security checklist](https://www.electronjs.org/docs/latest/tutorial/security), reviewed for M10
(December 2026). Each row names the code that does it and the test that fails if it stops doing it.
The threat model is in [SECURITY.md](../../SECURITY.md).

The app shows five kinds of web content. Each runs sandboxed and with context isolation:

| Content | Where | Trusted? |
|---|---|---|
| The app's own page (`app://ael`) | the main window | yes: the app's own code, with the `window.ael` bridge |
| The Workspace editor (Theia, served on localhost) | a view in the main window, its own partition | the bundled editor; it has no bridge |
| Preview tabs (the person's own dev server) | views in the main window, their own partition | no |
| Pages the browser automation renders for the engine | offscreen views, their own partition per job | no |
| The computer-use banner and the PDF printer | small windows or views | the app's own markup; the printer runs no scripts |

| # | Checklist item | What AEL does | Code | Verified by |
|---|---|---|---|---|
| 1 | Only load secure content | The app's page is served by its own `app://` protocol from the asar. Remote pages are never loaded into a window with the bridge. The renderer can reach only the app's origins: every other request is cancelled. | `src/main/protocol.ts`, `src/main/security.ts` (`isAllowedRendererRequest`) | `tests/unit/security.test.ts`, `tests/unit/protocol.test.ts`, E2E `app.spec.ts` "the Content-Security-Policy blocks ... outside requests" |
| 2 | No Node.js integration for remote content | `nodeIntegration`, `nodeIntegrationInWorker` and `nodeIntegrationInSubFrames` are off in every window and view. | `src/main/index.ts` (main window), `workspace/view.ts`, `workspace/previews.ts`, `browser/renderer.ts`, `computer/overlay.ts`, `desktop.ts` | E2E `app.spec.ts` "the renderer has no Node.js, only the ael bridge", "the window runs with context isolation and the sandbox" |
| 3 | Context isolation | On everywhere. The preload exposes one object, `window.ael`, through `contextBridge`. | `src/preload/index.ts` | E2E `app.spec.ts` (the bridge's every function is listed; anything new fails the test until reviewed) |
| 4 | Process sandboxing | `sandbox: true` everywhere. On Linux, Chromium's own sandbox is used: the app is never started with `--no-sandbox`. | as in 2 | E2E `app.spec.ts` "context isolation and the sandbox" |
| 5 | Handle permission requests | Every session denies every permission request and check (camera, microphone, notifications, geolocation, HID, serial, USB...). The one exception is the editor's own page, which may use the clipboard. | `src/main/security.ts` (`hardenSession`), `workspace/view.ts`, `workspace/previews.ts`, `desktop.ts` | E2E `app.spec.ts` "permission requests are denied"; `tests/unit/security.test.ts` |
| 6 | Do not disable `webSecurity` | `webSecurity: true` everywhere. | as in 2 | E2E `app.spec.ts` |
| 7 | A Content Security Policy | `default-src 'none'`, scripts and styles only from `'self'`, no `unsafe-inline` or `unsafe-eval` in builds, `object-src`, `base-uri`, `form-action` and `frame-ancestors` `'none'`. Sent as a response header by the `app://` handler. Every E2E test fails on any CSP violation in the app's page. | `src/main/security.ts` (`contentSecurityPolicy`) | E2E `app.spec.ts` "the Content-Security-Policy blocks eval, inline scripts and outside requests"; `tests/e2e/helpers.ts` (the check after each test, an automatic fixture of its `test`) |
| 8 | No `allowRunningInsecureContent` | Off everywhere. | as in 2 | E2E `app.spec.ts` |
| 9 | No experimental features | `experimentalFeatures: false`. | `src/main/index.ts` | E2E `app.spec.ts` |
| 10 | No `enableBlinkFeatures` | Never set. | (none) | a search of `src/` finds no use |
| 11 | `<webview>`: no `allowpopups` | `<webview>` is off (`webviewTag: false`), and attaching one is refused in every web contents. | `src/main/security.ts` (`will-attach-webview`) | `tests/unit/security.test.ts` |
| 12 | `<webview>`: verify options | Not used (11). | | |
| 13 | Limit navigation | Every web contents refuses navigation, frame navigation and redirects away from the app's origins. The editor stays on its own server. A preview tab's page stays on this computer's local servers, and a link elsewhere opens in the system browser. | `src/main/security.ts` (`hardenWebContents`), `workspace/previews.ts` | E2E `app.spec.ts` "new windows and navigation away from the app are refused"; `tests/unit/security.test.ts` |
| 14 | Limit new windows | `setWindowOpenHandler` denies every new window. A link the editor opens goes to the system browser, through the guard in 15. | `src/main/security.ts`, `workspace/view.ts` | E2E `app.spec.ts` "new windows ... are refused" |
| 15 | `shell.openExternal` with untrusted content | One guard is the only caller of `shell.openExternal`. It opens `http(s)` URLs with a host and no user name or password, at most 8 KB, with no spaces or control characters, plus the two macOS privacy settings panes computer use names. Everything else is refused, and only the scheme is logged. | `src/main/external.ts` | `tests/unit/external.test.ts` (allowed and refused lists, two fast-check properties, and a scan of `src/main` that finds exactly one call) |
| 16 | A current Electron | Electron 45.8.2 (17 December 2026), the newest release of a supported stable line (end of life 27 April 2027, per [Electron's schedule](https://releases.electronjs.org/schedule)). The beta checklist ([BETA.md](../BETA.md)) has a step to move to the latest patch before each release. | `app/package.json` | the beta checklist |
| 17 | Validate the sender of IPC messages | Every invoke handler first checks that the sender is the app's own top-level frame (`app://ael`, or the dev server in development), then that the arguments are no deeper than 64 levels and no more than 200,000 values, then parses them with the channel's zod schema. A handler receives only the schema's output. Approvals and policy changes also need a real click or key press in the window in the last 1.5 s (the presence gate, [decision 0004](../decisions/0004-user-presence-for-approvals.md)). | `src/main/ipc.ts` (`trustedSender`, `withinShape`, `wrapInvokeHandler`), `src/main/presence.ts` | `tests/unit/ipc.test.ts`; `tests/unit/ipc-fuzz.test.ts` (every channel, random arguments: a handler runs only with what its schema accepted, nothing else gets through, no prototype is polluted, other senders are refused); `tests/unit/presence.test.ts` |
| 18 | Avoid `file://` | The app's page uses `app://`, registered as a standard, secure scheme. `file://` gets no extra privileges (fuse in 19). | `src/main/index.ts` (`registerSchemesAsPrivileged`), `src/main/protocol.ts` | `tests/unit/protocol.test.ts` |
| 19 | Fuses | `RunAsNode` off, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off, `EnableEmbeddedAsarIntegrityValidation` on, `OnlyLoadAppFromAsar` on, `EnableCookieEncryption` on, `GrantFileProtocolExtraPrivileges` off, `LoadBrowserProcessSpecificV8Snapshot` off. | `scripts/package.mjs` (`FUSES`) | `scripts/check-package.mjs` reads the fuses back from every packaged build in CI |
| 20 | Do not expose Electron APIs to untrusted content | The bridge exposes named functions, never `ipcRenderer` or any Electron object. Each function sends one fixed channel. None takes a file path or URL to open: files come from the system dialogs, and links are built by the main process. | `src/preload/index.ts` | E2E `app.spec.ts` (`ipcRenderer`, `require`, `process`, `module` and `Buffer` are undefined in the page) |

## Beyond the checklist

- **Downloads** are cancelled in every session. Updates are downloaded by electron-updater in the main
  process, from GitHub Releases only, and checked against the release's SHA-512.
- **The spellchecker** is off. On Windows and Linux it downloads dictionaries from Google, and the
  privacy policy allows no such traffic.
- **DevTools** are off in packaged builds, except in preview tabs, where the person debugs their
  own app.
- **Browser automation pages** run with WebGL, dialogs, WebSQL and DevTools off, audio muted, and
  WebRTC kept from revealing local addresses. Their requests are checked against the grants by the
  engine's rules, DNS answers included.
- **Secrets** never reach a renderer. Keys, passwords and sign-in tokens go in through the bridge and
  never come out. The main process masks every saved secret in every log ([SECURITY.md](../../SECURITY.md),
  "Secrets and logs").

## Findings of the M10 review

| Finding | Fix |
|---|---|
| A 200,000-deep array sent over IPC overflowed zod's stack. The `RangeError` escaped as an unhandled error instead of a refusal. | Arguments are measured before parsing (`withinShape`, iterative). |
| `shell.openExternal` was called in ten places, each with its own check. | One guard (`src/main/external.ts`); a test finds any new caller. |
| The mail settings' postal address had no length limit. | 1,000 characters (`MailSettingsInputSchema`). |
| zod's `safeParse` threw a `TypeError` on an argument whose `length` is an object without a prototype: zod runs length checks after the type check failed (found by the fuzz test on the Windows runner). Structured clone gives every object a prototype, so it should not be reachable over IPC. | A schema that throws counts as a refusal (`src/main/ipc.ts`), with a fixed test for every channel. |
| Reset on Windows deleted Electron's profile with `Remove-Item -Recurse`, which in Windows PowerShell 5.1 follows a junction out of the folder. | `[System.IO.Directory]::Delete`, which removes the link only. |
| Only the engine's tokens and the PostgreSQL password were masked in logs. | Every value a `SecretStore` reads or saves is masked in all logs. |
