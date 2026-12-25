# 0011. Rendering pages in the desktop app: Electron's own Chromium, gated by `webRequest` (M6b)

- Status: accepted (owner, 2026-12-24), from the M6b browser spike; built in M6b
- Date: 2026-12-24

## Context

`browser.fetch` renders pages that need JavaScript. Today it drives Playwright's Chromium, which
the person installs with `pip install 'ael[browser]' && playwright install chromium`. That is a
second Chromium download on top of the one inside Electron, and plan section 3 lists Playwright
browsers among the downloads that need a prompt first.

The plan's M6b asked for a spike: "drive an offscreen Electron WebContentsView through
`webContents.debugger` (CDP) instead of downloading Playwright's Chromium. Keep the PR 11 Gate
rules (GET/HEAD only, grants, private-IP block, robots) either way."

## What the spike tested

A standalone Electron 45.8.2 script on the dev box (Linux, WSL2) opened an offscreen
`WebContentsView` in its own session and loaded a test page from a local server that logged every
request it received. The server log is the ground truth: a request in the log got through.

The test rule: refuse every request that is not GET or HEAD, and every path that contains
`secret`. The page tried, in turn: a cross-origin image; a cross-origin iframe (another renderer
process) with its own image, script, GET and POST; `<link rel=prefetch>`; `fetch` to a path that
redirects to a refused one; an iframe that redirects the same way; `sendBeacon` (a POST); a
WebSocket; `EventSource`; a dynamic `import()`; a dedicated worker that fetches and POSTs; a
service worker whose install step fetches; `window.open`; a form POST into an iframe; a CSS
background image; a WebRTC peer connection with a STUN server on the test machine; and a file
download.

| Way to gate | What got through |
|---|---|
| CDP `Fetch.enable` on the page target | everything the cross-origin iframe asked for (image, script, GET, POST); the service worker's script and its fetch; WebRTC STUN packets, which carry the machine's local IP address |
| CDP with `Target.setAutoAttach` on child targets | the same CDP `Fetch` domain is missing on worker targets ("'Fetch.enable' wasn't found"), so workers cannot be gated this way |
| The session's `webRequest.onBeforeRequest`, answered asynchronously (as a round trip to the engine would be) | nothing that the rule refuses |

Other findings:
- `onBeforeRequest` fires again for each redirect hop, so a redirect to a refused URL is stopped.
- The service-worker script request carries `Service-Worker: script`; refusing it in
  `onBeforeSendHeaders` leaves the page with no registration, and the server never sees the script.
- `will-download` with `preventDefault()` cancels downloads (the GET itself goes out if the gate
  allows it; nothing is saved).
- `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` stops the STUN packets.
- `setWindowOpenHandler` refuses pop-ups, and `setPermissionRequestHandler` refuses permission prompts.
- A page can redefine `HTMLElement.prototype.innerText` in its own world (the spike's page
  returned "SPOOFED"); `executeJavaScriptInIsolatedWorld` reads the real text.
- A fresh `WebContentsView` needs a first `loadURL('about:blank')` before debugger commands
  answer, and `debugger.sendCommand` refuses an explicit `undefined` session id. Neither matters
  if CDP is not used.
- `session.resolveHost` answers with Chromium's own resolver.

While building it, two more findings:
- `window.print()` in an offscreen view opens the system print dialog on the person's screen
  (a "Print" window appeared on the dev box), and stalls the page; `alert()` stalls it too unless
  dialogs are off. Electron has no hook on printing. A `Content-Security-Policy: sandbox
  allow-scripts allow-same-origin` response header on every document fixes both: without
  `allow-modals`, Chromium ignores `print()`, `alert()` and `confirm()`, in the page and in the
  frames it creates, and `localStorage` and cookies still work. A page cannot loosen it: policies
  combine, and the flags come from a header, not from an attribute the page could remove.
- By default Electron answers a site's request for a client certificate with the first one in the
  store; the renderer offers rendered pages none.

Not tested yet: pages that take a lot of memory. macOS and Windows are covered by the app E2E
test in CI.

## Decision

1. **In the desktop app, `browser.fetch` renders in Electron**, not in Playwright's Chromium. The
   CLI keeps Playwright as it is.
2. **The gate is the session's `webRequest`, not CDP.** Every request of the render session goes
   to the engine's existing `Gate` (the PR 11 rules, unchanged: http(s) only, GET or HEAD, a
   `web.browse` grant, no private address unless `web.allow_private`, robots.txt for frames and
   navigations, pacing). The Gate stays in Python, so the rules are not written twice.
3. **The private-address check also runs on Chromium's resolver.** Today the Gate resolves the
   host with Python and Chromium then resolves it again, so a DNS answer that changes in between
   (DNS rebinding) is not caught. The same is true of the Playwright path. In the app, main also
   checks `session.resolveHost`, whose answer Chromium caches for the connection, which narrows
   that window. It does not close it; a proxy that connects to the checked address would, and it
   is not proposed now.
4. **How the engine reaches the renderer:** the app opens `GET /v1/browser/jobs`, a server-sent
   event stream on the engine (app token), when the engine starts. `browser.fetch` sends a job
   there when the app is attached, and Playwright is used when it is not. For each request of the
   page, main asks `POST /v1/browser/gate` (app token, the job's random gate id); the result goes
   back with `POST /v1/browser/jobs/{id}`. The app opens no listening port, and a gate id exists
   only while its `browser.fetch` call runs.
5. **The render session:** one in-memory partition, one render at a time, storage and cache
   cleared before and after each render; service workers refused by header; WebSockets and every
   scheme but http(s), data and blob refused; downloads cancelled; pop-ups and permission prompts
   refused; WebRTC limited to proxied UDP; no preload, no Node, sandboxed; the page text read in an
   isolated world; the policy's user agent, timeout, `max_bytes` and `wait_until` (`load`,
   `domcontentloaded`, or `networkidle` counted from `webRequest` completions).

6. **Every document is sandboxed** by a CSP `sandbox` header without `allow-modals`, and no client
   certificate is offered (the two later findings above).

## Trade-offs

- For: no second Chromium to download, store or update; one Chromium, which Electron's
  releases keep patched; the gate covers cross-origin frames, workers and service workers, which
  the plan's CDP route misses.
- Against: renders happen inside the app's main process tree, so a page that eats memory slows
  the app (the timeout and one render at a time limit this); `browser.fetch` behaves slightly
  differently in the app and in the CLI; it adds a second engine-to-app channel to test on three
  platforms.
- If refused: the app keeps Playwright, and the Settings roster card says how to install it.
