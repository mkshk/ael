# 0002. The Workspace editor: Theia as a browser application, on its own Node.js

- Status: proposed (M5)
- Date: 2026-12-23
- Decided by:
  - the owner, on 2026-12-23: Theia (D3, "Theia is fine"), and "Bundle Node 24 LTS" for the editor server (decision 2);
  - the agent, for the owner to confirm: everything else here.

## Context

The plan's M5a asks for a time-boxed spike between two shapes:

- (i) a Theia *browser* application, with its backend in an Electron `utilityProcess` and its
  frontend in a WebContentsView inside the app window;
- (ii) Theia's own Electron application, as a separate Workspace window.

It asks to measure start time, memory, native modules, extension support, theming, bundle size and
licences, on Windows first, and to write the result here. M5b adds managed runtimes, a Servers
panel and preview tabs.

## What was measured

On this development machine (WSL2 Ubuntu, x64), with Theia 1.78.1 and the editor's 49 built-in
extensions:

| | Backend in a `utilityProcess` | Backend on plain Node.js 24.24.0 |
|---|---|---|
| Backend listening | 0.74 s | 0.92 s |
| Backend memory (RSS) | 195 MB | 219 MB |
| Editor shell drawn, from the app's start | 1.4 s | 2.8 s (first start, cold caches) |

The whole app with the editor open used about 717 MB: browser process 167 MB, GPU 157 MB,
network service 98 MB, the editor's page 295 MB.

Not measured on this machine: Windows and macOS. CI runs the Workspace end-to-end test on the
assembled bundle on Linux, Windows and Intel macOS, and `check-package.mjs --launch` starts the
packaged editor server on each target. The owner checks Apple Silicon on their Mac
([decision 0001](0001-apple-silicon-verification.md)).

## Decision 1: option (i), a Theia browser application in the app window

The editor is a WebContentsView laid over the Workspace screen's editor area. The app keeps one
window, its own rail and banners, and its approvals. The editor's page has its own session
partition per profile (`persist:workspace-<profile>`). Option (ii) would add a second window
with its own chrome, and it has the same problem as decision 2.

A dialog or the command palette in the app hides the editor while it is open, because nothing in
the app's page can be drawn above a WebContentsView.

## Decision 2: the editor server runs on its own Node.js 24, not on Electron

Theia starts its plugin host and file watcher by re-running `process.execPath` as Node.js
(`ELECTRON_RUN_AS_NODE`). Packaged AEL turns that off with the RunAsNode fuse (M2), because
otherwise any program on the machine could use AEL's signed binary as a Node.js interpreter, and
on macOS it would inherit the privacy permissions the person gave AEL.

So the packaged app ships Node.js 24.24.0 LTS (MIT) in `resources/editor/node/`, only to run the
editor server, and the fuse stays off. The main process spawns it with a Node IPC channel.

- The archives are pinned in `editor/workspace/node.json`, with SHA-256 checksums from
  https://nodejs.org/dist/v24.24.0/SHASUMS256.txt. Only the `node` binary and its licence are
  bundled, not npm.
- Cost: 122 MB unpacked on Linux; the download archives are 38–59 MB.
- Node.js 26, the current line, was not chosen: its Linux binary needs `libatomic.so.1`, which
  minimal distributions (WSL's Ubuntu included) lack (found in M0b). Node.js 24 does not.

## Decision 3: who can reach the editor server

The server binds 127.0.0.1 on a port kept per profile, so the editor's layout, which Theia keeps
in its origin's storage, survives restarts. Every request and WebSocket goes through an access
gate (`editor/ael-theia/src/node/access-gate.ts`):

1. **Host.** It must be `localhost:<port>`. This blocks DNS rebinding.
2. **Access token.** A new random token per start, in an httpOnly, host-only cookie that only the
   editor's partition holds.
3. **Same origin.** Theia's webviews run in `<uuid>.webview.localhost:<port>`, which is
   same-site with the editor, so cross-origin requests are refused. WebSockets must carry the
   editor's exact Origin.
4. **Webview hosts** get only Theia's static webview loader files.

Chromium may try `localhost` over IPv6 first, so the server also takes `[::1]:<port>` on the
same HTTP server. Otherwise another local program listening there would receive the editor's
requests, cookie included. The app does not load the editor from a port that is taken on either
address.

The config (token, port, the engine's URL and the editor token) goes over the IPC channel,
never on the command line or in the environment, which terminals and extensions inherit. The
editor server's environment is an allowlist (`app/src/main/workspace/env.ts`). The main process
parses every message from the editor server against a schema and treats it as untrusted.

## Decision 4: what the editor contains, and what it leaves off

- Theia 1.78.1 (EPL-2.0) packages, built as one browser application (`editor/workspace`).
- 49 VS Code built-in extensions, 1.108.2, from `eclipse-theia/vscode-builtin-extensions`
  (MIT), pinned by SHA-256 in `editor/workspace/plugins.json`.
- The AEL extension (`editor/ael-theia`): highlighting, the engine's checks through the editor
  token, "Open in AEL", links into Approvals, the app's light and dark themes, and the host link.
- Off for good: Theia AI, whose models would be chosen outside AEL's roles (the plan rules out a
  second agent system), and telemetry (`vscode.env.isTelemetryEnabled` is always false).
  Extension recommendations, automatic type acquisition, git autofetch and JSON schema
  downloads are off by default.
- Extension secrets (`context.secrets`) are kept by the main process, encrypted with safeStorage,
  per profile, in a file separate from the app's own secrets. Theia's keytar is not used: its
  install script downloads a binary.
- Workspace trust is on. Theia asks before it trusts a folder, and extensions start only after
  the answer.
- Extensions come from Open VSX (Theia's registry) only when the person installs one.
- Native parts, prebuilt for each target: node-pty 1.2.0-beta.12, @parcel/watcher 2.6.0,
  @vscode/ripgrep 1.18.0 (ripgrep 15.0.0). No dependency install script runs; the build copies
  each target's prebuilds. `@vscode/windows-ca-certs` (an optional dependency of
  `@vscode/proxy-agent`) is not built either. Without it, on Windows, extensions that use the
  proxy agent trust Node's own CA list instead of the Windows certificate store.
- Bundle size, unpacked: 393 MB on Linux (Node.js 122 MB, built-in extensions 180 MB, Theia 91 MB)
  and 360 MB on Windows.

## Decision 5: the editor's processes are the person's own

The terminals, tasks and extensions the editor server starts are ordinary local programs that
the person runs, like those in any terminal. AEL's network rules (plan §4) cover the app's own
pages and the main process; they do not reach these programs. The editor's page itself may
request only its own origin and its webview hosts; links to other sites open in the system
browser.

## Decision 6 (M5b): managed runtimes, and a second download host

The Workspace can install Node.js 24.24.0, uv 0.14.0 and CPython 3.12.16 (python-build-standalone
20261215) into `<data folder>/runtimes/`, on request, from the Runtimes dialog. They go first on
the editor server's PATH only; nothing else on the computer changes. Pins and checksums are in
`catalog/runtimes.json` ([catalog.md](../catalog.md#workspace-runtimes)). The Node.js and CPython
pins are the same as the editor's and the engine's.

The plan names "Node (official binaries)", which are on nodejs.org, not GitHub. So the
downloader's hosts are now the GitHub release hosts and `nodejs.org`, path `/dist/` only. Every
download is still checked against a pinned SHA-256 before it is unpacked.

AEL does not install git. It finds it, and never runs macOS's `/usr/bin/git` stub without the
Command Line Tools, which would open an install prompt. On Windows it links to Git for Windows.

## Decision 7 (M5b): preview tabs

A preview is a WebContentsView in its own partition per profile (`persist:preview-<profile>`),
sandboxed, with no preload, so a page has no Node.js and no `window.ael`. The developer tools
are available.

- **Top-level navigation** stays on this computer: `localhost`, `*.localhost`, `127.x` and
  `[::1]`. Links elsewhere open in the system browser.
- **Subresources and frames** may load http(s), ws(s), data and blob from anywhere, because dev
  servers load fonts and scripts from CDNs.
- **Permissions** (camera, notifications, ...) are all denied, and downloads are cancelled.
- At most 8 previews.

## Decision 8 (M5b): finding servers

The editor reports each terminal's and task's process id (`AelProcessManager`). The main process
lists processes and listening TCP sockets:

- Linux: `/proc`.
- macOS: `ps` and `lsof`.
- Windows: one PowerShell run of `Win32_Process` and `Get-NetTCPConnection`. `netstat` is not
  used because its text is translated on non-English Windows.

A server is a descendant of a terminal listening on loopback or every interface. A port that one
of the terminal's ancestors also holds is not a server: it was inherited. Chromium's
remote-debugging socket, for one, is not close-on-exec and reaches every shell this way when the
app runs under Playwright. Stop sends SIGTERM, then SIGKILL after 3 s; on Windows it runs
`taskkill /T /F`.

## Consequences

- Each download of the app grows by the editor bundle (decision 4).
- The editor server is a second Node.js runtime to keep patched. Bump it with Electron's Node.js
  line, using `node.json`'s checksums.
- The Windows extension-proxy limit in decision 4 stays until there is a reason to allow that
  build script.
