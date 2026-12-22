# The desktop app (`app/`)

Status: **M2a, the app skeleton.** It has a locked-down Electron shell, a typed IPC bridge, an
engine supervisor, a single-instance lock, and one screen that shows the engine's state. It also has
an unpacked packaged build with the engine inside and the Electron fuses set. The screens of the
plan (section 7) are not built yet: see [Not built yet](#not-built-yet).

## Processes

The layout follows the plan's section 5.1:

| Process | Code | Trust |
|---|---|---|
| Main | `app/src/main/` | Trusted. Owns the window, the engine process and the engine's three tokens |
| Preload | `app/src/preload/` | Runs sandboxed before the page. Exposes `window.ael` and nothing else |
| Renderer | `app/src/renderer/` | React UI. Sandboxed, context-isolated, no Node.js. Treated as untrusted by the main process |
| Engine | `ael serve` ([engine/docs/SERVE.md](../engine/docs/SERVE.md)) | Child process of the main process, on `127.0.0.1` with a random port |

The renderer never talks to the engine. Its requests go to the main process over IPC, and the
main process calls the engine with the app token. The renderer's network requests are limited to
the app's own origin, so it could not reach the engine even if it knew the port.

`app/src/shared/` holds the IPC contract (zod schemas) that the main process, the preload script
and the renderer share.

## Commands

From the repository root, after `. scripts/dev-env.sh` and `pnpm install`:

| Command | What it does |
|---|---|
| `pnpm app dev` | Vite dev server with hot reload, plus Electron |
| `pnpm app build` | Builds `app/out/` (main, preload, renderer) |
| `pnpm app start` | Runs the built app |
| `pnpm app typecheck` | TypeScript, for the Node side and the browser side |
| `pnpm app test` | Unit tests (vitest) |
| `pnpm app test:e2e` | End-to-end tests (Playwright driving Electron; run `build` first) |
| `node app/scripts/package.mjs --target linux-x64 --engine-dir app/build/engine` | Unpacked packaged app in `app/release/` |
| `node app/scripts/check-package.mjs --target linux-x64 --launch` | Checks the packaged layout and fuses, then launches it |

Electron downloads its binary on first use into `$ELECTRON_CACHE` (`.cache/electron`, about
120 MB). It checks the download against the `checksums.json` of the locked `electron` package.
`pnpm --filter @ael/app exec install-electron` downloads it ahead of time.

In development the app runs the engine from the checkout's `.venv`. `AEL_ENGINE_COMMAND` (a JSON
array such as `["python", "-m", "ael"]`) overrides that. A packaged app ignores the variable and
runs only the engine bundle inside it. `AEL_DATA_DIR` moves the whole data folder; `dev-env.sh`
sets it to `.data/`.

On Linux, Electron needs `libnss3`, `libnspr4` and `libasound2` (Ubuntu 24.04:
`sudo apt-get install libnss3 libasound2t64`). Ubuntu 24.04 also restricts unprivileged user
namespaces, which Chromium's sandbox uses. CI lifts the restriction on its runner with
`sysctl kernel.apparmor_restrict_unprivileged_userns=0`. On WSL2 (WSLg) the restriction is off
by default.

## Security settings

These protections are in place now. The "Tested by" column names the test.

| Protection | Where | Tested by |
|---|---|---|
| `contextIsolation`, `sandbox: true`, no `nodeIntegration` (also in workers and subframes), no `<webview>`, `webSecurity` on, `app.enableSandbox()` for every renderer | `main/index.ts` | e2e: "the window runs with context isolation and the sandbox", "the renderer has no Node.js" |
| The UI loads from `app://ael/` (a custom, standard, secure scheme), never from `file://`. Paths are confined to the built renderer folder | `main/protocol.ts` | unit: `protocol.test.ts` |
| Content-Security-Policy as a response header: `default-src 'none'`, scripts and styles only from `'self'`, no `unsafe-inline`, no `unsafe-eval`, `connect-src 'self'`, `frame-ancestors 'none'`. The dev server gets a relaxed policy for hot reload, and only in an unpackaged app | `main/security.ts` | unit: `security.test.ts`; e2e: "the Content-Security-Policy blocks eval, inline scripts and outside requests" |
| Renderer requests to anything but the app's own origin (and `data:`, `blob:`, `devtools:`) are cancelled and logged by origin | `main/security.ts` | unit and e2e |
| `setWindowOpenHandler` refuses every new window; navigation, frame navigation and redirects away from the app's origin are blocked | `main/security.ts` | unit; e2e: "new windows and navigation away from the app are refused" |
| Permission requests and checks are denied by default (media, notifications, geolocation, HID, serial, USB, ...) | `main/security.ts` | unit; e2e: "permission requests are denied" |
| Downloads are cancelled. The spellchecker is off, because on Windows and Linux it downloads dictionaries from Google (plan section 4: no traffic the person did not ask for) | `main/security.ts` | unit |
| IPC: each request must come from the main frame of the app's own origin, with arguments that match the channel's schema exactly. The answers are checked too, so no field outside the contract (a token, say) can reach the renderer | `main/ipc.ts`, `shared/ipc.ts` | unit: `ipc.test.ts` |
| Engine tokens: three new random 256-bit tokens per engine start, sent on stdin only, never in arguments, environment, logs or IPC. Masked in both log files if they ever appear | `main/engine/supervisor.ts`, `main/log.ts` | unit: `supervisor.test.ts`, `log.test.ts` |
| The engine inherits no `ELECTRON_*` variables and no `NODE_OPTIONS` | `main/engine/supervisor.ts` | unit |
| Developer tools and reload exist only in unpackaged builds | `main/menu.ts`, `main/index.ts` | |
| Single-instance lock per data folder: a second launch focuses the first window and exits | `main/index.ts` | e2e: "a second instance hands over to the first and exits" |
| Electron fuses (below) | `scripts/package.mjs` | `scripts/check-package.mjs`, in CI for every target |

The presence token is held by the supervisor and not used yet. M2b sends it with approval decisions
that the person clicks in the app's own UI (plan section 4, item 5).

## IPC contract

All channels are in `app/src/shared/channels.ts`, with schemas in `app/src/shared/ipc.ts`. The
renderer sees them as `window.ael` (`app/src/shared/api.ts`).

| Channel | Direction | Arguments | Answer |
|---|---|---|---|
| `app:info` | renderer → main | none | app, Electron and Chrome versions, platform, arch, packaged or not, data and log folders |
| `app:open-logs` | renderer → main | none | opens the log folder in the system file manager |
| `engine:status` | renderer → main | none | the engine status (below) |
| `engine:restart` | renderer → main | none | stops the engine, clears a "failed" state, starts it again |
| `engine:status-changed` | main → renderer | | the engine status, on every change |

Engine status: `state` (`stopped`, `starting`, `ready`, `restarting`, `failed`, `stopping`),
`version`, `irVersion` and `pid` while it runs, `restarts` (automatic restarts so far), `lastError`
(a sentence a person can act on) and `retryAt` while a restart is pending.

## Engine supervisor

`app/src/main/engine/supervisor.ts` runs `<engine> serve --data-dir <data folder> --tokens-stdin`.

1. **Start.** New tokens go on stdin as one JSON line. Stdin stays open, because the engine stops
   when it closes. So if the app is killed, the engine exits by itself; CI checks this on the
   packaged app.
2. **Ready.** The engine's single stdout line gives its URL, port, pid and version. A URL that is
   not `http://127.0.0.1:<port>` or `http://[::1]:<port>` is refused.
3. **Health.** `GET /v1/health` with the app token.
4. **Restart.** An unexpected exit, a missing ready line, a spawn error or repeated failed health
   checks lead to a restart with backoff. The reason, with the last line the engine wrote to
   stderr, is shown to the person. A setup problem (no engine found) fails at once without retrying.
5. **Stop.** Close stdin, then SIGTERM, then SIGKILL. The app waits for this before it quits.

| Setting | Value |
|---|---|
| Ready timeout | 60 s |
| Health check | every 5 s, 3 s timeout; restart after 3 failures in a row |
| Backoff | 1 s, 2 s, 4 s, 8 s, ... up to 30 s |
| Give up | after 5 failed starts in a row; a run that stays ready for 60 s resets the count |
| Stop | 5 s after stdin closes, then SIGTERM; 3 s later SIGKILL |

Logs, owner-only on Linux and macOS, rotated at 5 MB with 3 old files kept:

- `<data folder>/logs/app.log`: the app and the supervisor (starts, readiness, restarts,
  refused IPC, blocked requests, denied permissions);
- `<data folder>/logs/engine.log`: the engine's stdout and stderr.

Logs stay on the machine (plan section 4: no telemetry). Logged URLs show only their origin.

## Data folders

`app/src/main/paths.ts`, following the plan's section 5.3:

| OS | Data folder (engine profiles, logs, later models and modules) | Settings | Cache |
|---|---|---|---|
| macOS | `~/Library/Application Support/AEL` | the same folder | `~/Library/Caches/AEL` |
| Windows | `%LOCALAPPDATA%\AEL` | `%APPDATA%\AEL` | `%LOCALAPPDATA%\AEL\Cache` |
| Linux | `$XDG_DATA_HOME/ael` (`~/.local/share/ael`) | `$XDG_CONFIG_HOME/ael` (`~/.config/ael`) | `$XDG_CACHE_HOME/ael` (`~/.cache/ael`) |
| `AEL_DATA_DIR` set | that folder | `<it>/settings` | `<it>/cache` |

Electron's own profile goes in `<settings>/electron`. The engine profile is
`<data folder>/profiles/default` until accounts arrive (M4).

## Packaging and fuses

`app/scripts/package.mjs` builds an unpacked app with electron-builder (`--dir`) for `linux-x64`,
`win-x64`, `mac-x64` or `mac-arm64`. The app code goes into `app.asar`, and the engine bundle into
`resources/engine` (on macOS, `AEL.app/Contents/Resources/engine`). The app ships no
`node_modules`: everything is bundled at build time. Installers, signing, notarisation and
updates are M9.

The packaged app runs the engine from the bundle's `BUNDLE.json` `entry`, for example
`python/bin/python3 -I -B -m ael`. An entry that would leave the engine folder is refused.

Electron fuses, set on every packaged build and checked by `check-package.mjs`
([Electron docs](https://www.electronjs.org/docs/latest/tutorial/fuses)):

| Fuse | Value | Why |
|---|---|---|
| `RunAsNode` | off | `ELECTRON_RUN_AS_NODE` cannot turn the app into a plain Node.js |
| `EnableNodeOptionsEnvironmentVariable` | off | `NODE_OPTIONS` cannot inject code |
| `EnableNodeCliInspectArguments` | off | `--inspect` cannot attach a debugger |
| `EnableCookieEncryption` | on | cookies are encrypted with the OS key store |
| `EnableEmbeddedAsarIntegrityValidation` | on | `app.asar` is checked against its hash on load (macOS and Windows; Electron does not support it on Linux) |
| `OnlyLoadAppFromAsar` | on | no loose `app/` folder can replace the app |
| `GrantFileProtocolExtraPrivileges` | off | the app does not use `file://` |
| `LoadBrowserProcessSpecificV8Snapshot` | off | not used |

Unsigned macOS builds are re-signed ad hoc after the fuses are flipped, which Apple Silicon needs to
run them at all. Gatekeeper still treats them as unsigned. Developer ID signing and notarisation
of every Mach-O, the bundled Python included, are M9.

Because the inspect fuse is off, Playwright cannot drive a packaged app. The end-to-end tests run
the unpacked build, and `check-package.mjs --launch` checks the packaged one from outside: it
starts it, waits for the bundled engine in the log, kills the app, and checks that the engine
exits.

Sizes, linux-x64 (local build):

| Part | Size |
|---|---|
| Electron and Chromium | 266 MB (the `ael` executable is 225 MB of it) |
| Engine bundle (`resources/engine`) | 79 MB |
| App code (`app.asar`) | 0.8 MB |
| Total, unpacked | 346 MB |
| `.tar.gz` | 149 MB |

Only the `en-US` Chromium locale is kept (`electronLanguages`). The UI is English-only for now,
and all its strings go through `app/src/renderer/src/i18n.ts`.

## Minimum OS versions

Electron sets them; the engine bundle needs less on every OS ([engine-bundle.md](engine-bundle.md#findings)).

| OS | Electron 45 | Engine bundle |
|---|---|---|
| macOS | 13 Ventura, Intel and Apple Silicon (the `electron` package README) | 11.0 arm64, 10.15 x64 |
| Windows | 10, x64 | 8.1 |
| Linux | glibc 2.25 (the newest `GLIBC_` symbol version the `ael` executable needs, read with `objdump -T`); Electron supports distributions that Chromium and their makers still support | glibc 2.17 |

Not yet tested on the oldest of these. M10 adds a run on an old distribution.

## Versions

Pinned in `app/package.json`; the lockfile `pnpm-lock.yaml` pins everything else with integrity
hashes.

| Package | Version | Licence |
|---|---|---|
| Electron | 45.8.2 (Chromium 156, Node 24.24.0) | MIT |
| electron-vite | 6.0.0 | MIT |
| Vite | 8.4.5 | MIT |
| electron-builder | 26.18.0 | MIT |
| @electron/fuses | 2.1.3 | MIT |
| React, React DOM | 19.3.1 | MIT |
| @vitejs/plugin-react | 6.3.1 | MIT |
| zod | 4.6.7 | MIT |
| TypeScript | 7.1.2 | Apache-2.0 |
| vitest | 5.1.2 | MIT |
| @playwright/test | 1.66.1 | Apache-2.0 |

Node.js for development is 26.15.1 LTS (`.node-version`, the same pin as `scripts/bootstrap-dev.sh`),
and pnpm is 12.30.1 (`packageManager` in `package.json`). pnpm runs no dependency install scripts
except those allowed in `pnpm-workspace.yaml` (none are; electron-winstaller's is denied). Its
release-age check flags versions published very recently by adding them to
`minimumReleaseAgeExclude`; that list is empty here. @vitejs/plugin-react is pinned to 6.3.1
because 6.4.0 came out on the day this was written.

## Not built yet

- The design system, the left rail, the command palette and the core screens (M2b).
- The AEL editor with live diagnostics, and Run and Dry run (M2c).
- Approval decisions from the UI with the presence token (M2b), and policy edits (M2b, M5c).
- A main-process egress allowlist and the Network activity panel (plan section 4, item 1). Today
  only renderer requests are restricted; the main process itself calls only the engine on loopback.
- Settings persistence, window state, tray, deep links (`ael://`), accounts (M4).
- Icons, installers, signing, notarisation and auto-update (M9).
- Killing the engine's own child processes (MCP servers, the code sandbox) when the engine is
  killed hard. A graceful stop lets the engine end them itself.
