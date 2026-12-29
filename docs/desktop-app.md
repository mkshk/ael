# The desktop app (`app/`)

Status: **M4, accounts.** M2a built a locked-down Electron shell, a typed IPC bridge, an engine
supervisor, a single-instance lock, and an unpacked packaged build with the engine inside and the
Electron fuses set. M2b added the design tokens and components, the left rail, the command
palette, and five screens: Home, Runs, Approvals, Tools and Settings, with approvals decided in
the app through the user-presence token. M2c added the [editor](#the-editor). M3 added
[setup](#setup): local models, AEL's own Ollama and PostgreSQL, and Reset. M4 adds
[accounts](#accounts): sign-in by email link or code, one profile per account, and the `ael://`
link. M5 added the [Workspace](#the-workspace) with the coding agent and [cloud
providers](#cloud-providers). M6a adds [Memory](#memory): the memory index, agent memory and
watched folders. The rest of the plan's section 7 is not built yet: see [Not built yet](#not-built-yet).

## Processes

The layout follows the plan's section 5.1:

| Process | Code | Trust |
|---|---|---|
| Main | `app/src/main/` | Trusted. Owns the window, the engine process and the engine's three tokens |
| Preload | `app/src/preload/` | Runs sandboxed before the page. Exposes `window.ael` and nothing else |
| Renderer | `app/src/renderer/` | React UI. Sandboxed, context-isolated, no Node.js. Treated as untrusted by the main process |
| Engine | `ael serve` ([engine/docs/SERVE.md](../engine/docs/SERVE.md)) | Child process of the main process, on `127.0.0.1` with a random port |
| Page renderer | `app/src/main/browser/` | An offscreen view in no window, for `browser.fetch` pages. Untrusted web content, sandboxed, in its own in-memory session ([below](#rendering-pages-for-workflows)) |
| Task browser windows | `app/src/main/browsing/` | A window per run for the `browser.*` tools: untrusted pages in `WebContentsView`s of the `persist:ael-browser` session, under the app's bar (`browser-bar.html`); or installed Chrome or Edge, a child process over a pipe, with AEL's bar beside it ([below](#browser-windows-for-tasks)) |
| Computer-use helper | `python -I -m ael.hands`, run by `app/src/main/computer/helper.ts` | Child process of the main process, only while a computer-use session lasts. Injects input and reads accessibility trees; killed to stop ([below](#computer-use)) |
| Overlay | `app/src/main/computer/overlay.ts`, `app/src/renderer/overlay.html` | Four red edge strips and a banner with Stop, always on top while a session lasts. The banner is a sandboxed renderer page with the same bridge |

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
| `pnpm app demo` | Opens the built app on a throwaway demo profile with a finished dry run and a run waiting for approval (below). `--keep` keeps the profile |
| `node app/scripts/package.mjs --target linux-x64 --engine-dir app/build/engine` | Unpacked packaged app in `app/release/` |
| `node app/scripts/check-package.mjs --target linux-x64 --launch` | Checks the packaged layout and fuses, then launches it |

Electron downloads its binary on first use into `$ELECTRON_CACHE` (`.cache/electron`, about
120 MB). It checks the download against the `checksums.json` of the locked `electron` package.
`pnpm --filter @ael/app exec install-electron` downloads it ahead of time.

In development the app runs the engine from the checkout's `.venv`. `AEL_ENGINE_COMMAND` (a JSON
array such as `["python", "-m", "ael"]`) overrides that. A packaged app ignores the variable and
runs only the engine bundle inside it. `AEL_DATA_DIR` moves the whole data folder; `dev-env.sh`
sets it to `.data/`.

`pnpm app demo` (`app/scripts/demo.mjs`) is for trying the screens by hand. It makes a temporary
folder with a data folder, a policy that asks before `filesystem.write` and `filesystem.copy`,
and a work folder holding an invoice and two workflows. It opens the built app on that data
folder, then starts two runs the way another client would: `summarize_documents` as a dry run,
and `triage_invoices`, which stops at its `flagged` step for approval. Approve or deny it in the
app. To try the editor, open `review_invoice.ael` from the work folder (the script prints the
path) and press Run: it reads the invoice and copies it once you approve. `triage_invoices.ael`
is there too, for a dry run (a real run of it needs a model for `data.extract`; the demo's own
run uses a recorded answer instead). Closing the app deletes the folder.

On Linux, Electron needs `libnss3`, `libnspr4` and `libasound2` (Ubuntu 24.04:
`sudo apt-get install libnss3 libasound2t64`). Ubuntu 24.04 also restricts unprivileged user
namespaces, which Chromium's sandbox uses. CI lifts the restriction on its runner with
`sysctl kernel.apparmor_restrict_unprivileged_userns=0`. On WSL2 (WSLg) the restriction is off
by default.

## Screens

The plan's section 7 lists them; M2b builds these. Every screen says what to do when it is empty,
loading, offline (the engine is not running) or failed.

| Screen | Route | What it shows |
|---|---|---|
| Home | `#/` | Requests waiting for a decision, recent runs, and setup health (engine, models, policy) |
| Tasks | `#/tasks` | Chat-style threads, each request a task: the plan card, Start, the run's progress per block, its questions and approvals inline, messages to it while it runs, its result and follow-up questions; the threads on the left ([below](#the-tasks-screen-and-the-tool-builder)). `?thread=<id>` selects one; `#/assistant` (before M13) lands here |
| Workspace | `#/workspace` | The folder the person opened, in the full editor (Theia), with tabs for previews, and the Servers, Runtimes and Agent panels ([below](#the-workspace)) |
| Editor | `#/editor` | The open workflows, the selected one's text with highlighting and the engine's checks, a Problems panel, and Save, Dry run and Run ([below](#the-editor)). `?doc=<id>` selects a document |
| Runs | `#/runs` | Every run, newest first, filtered by status or searched by workflow or run id |
| Run | `#/runs/<id>` | Status, mode and start time; Resume, Replay or Cancel where the engine allows it (a run that waits can be cancelled; one waiting for an approval resumes once it is decided, and one waiting for an answer to a `human.*` question shows the question's card, answered there as on the Tasks screen, and offers no Resume). Tabs: **Graph** (React Flow, read-only, one box per step, `if`, `foreach`, `loop` and `match` as containers with their branches, a `match` with a lane per case), **Steps** (a table), **Timeline** (the run's events, live while it runs) and **Inputs and outputs**. Selecting a step opens the inspector: what it calls, its arguments as AEL expressions, checks, retries and its result or error. `?node=<path>` selects a step |
| Approvals | `#/approvals` | The pending requests, and for the selected one: what will happen (the capability's own summary and effect), the exact arguments with their fingerprint, why the policy asks, and Approve and Deny |
| Tools | `#/tools` | The engine's capabilities from `/v1/capabilities`, by category, with their effect, permissions, inputs and outputs, and whether each can run here now: Ready, Needs setup (with the reasons) or Not on this computer. A search ranks the tools in the engine's tool index (`/v1/capabilities/search`, [engine/docs/TOOLS.md](../engine/docs/TOOLS.md)) a moment after the last key press: **Best matches** first, then any other tool whose name or description holds the text, with a line saying whether the ranking used the words alone or their meaning too (when the profile has an embed model). A saved tool has **Versions**: the kept versions, each one's AEL, and Bring back ([below](#the-tasks-screen-and-the-tool-builder)) |
| Packs | `#/packs` | The installed packs with what each was granted, their workflows (Dry run, Run), suggested automations and Test; the built-in packs; Import; trusted publishers. The **Tables** tab shows the packs' local tables: rows edited, copied or deleted, a table exported to CSV or emptied ([below](#packs-and-tables)). `?tab=tables&table=<name>` opens one |
| Modules | `#/modules` | This computer (OS, accelerator, GPU and its memory, RAM) and the optional modules: speech to text, voice, images and video, and OCR on Linux. Each shows how well it runs here and why, its models with their sizes and licences, Install, Update, Apply changes, Remove, progress with Cancel, and Stop while its server runs ([below](#modules)) |
| Documents | `#/docs` | AEL's documents: the list with search, New, Import and Delete, and one document open in the editor at `#/docs/<id>`, live while a task writes in it ([below](#documents)) |
| Memory | `#/memory` | Watched folders with their progress, and every collection, agents' memories included: search, read, edit or delete items, export or delete a collection ([below](#memory)). `?collection=<name>` selects one |
| Automations | `#/automations` | Workflows that run on a schedule, for each new file in a folder, when a webhook is called, or for each new message: add, change, run now, turn off, pause all, confirm an edited workflow again, and "Start AEL when I log in" ([below](#automations)) |
| Settings | `#/settings` | The account (when sign-in is on: email, whether the sign-in service was reached, Check now, Sign out, Delete account), appearance (theme, density), the engine (state, version, restart, logs), model roles with a live availability check, cloud providers with the person's own key ([below](#cloud-providers)), web search ([below](#web-search)), mail, calendar, contacts and notes accounts and the email limits ([below](#mail-calendars-contacts-and-notes)), API keys and MCP servers ([below](#api-keys-and-mcp-servers)), LinkedIn ([below](#linkedin)), the browser for tasks ([below](#browser-windows-for-tasks)), computer use ([below](#computer-use)), the policy (the engine's readable summary, and the file), the data folder, and About (versions, credits, third-party licences). `#/settings#account` scrolls to the account; `#engine`, `#setup`, `#cloud`, `#search`, `#accounts`, `#email`, `#keys`, `#mcp`, `#linkedin`, `#computer` and `#policy` scroll to theirs |
| Sign in | (none) | Shown instead of every other screen while nobody is signed in, in builds with sign-in ([Accounts](#accounts)) |

The left rail holds the screens, the Approvals count, and the engine's state. Below 960 px it
shows icons only. The command palette (Ctrl+K, or Cmd+K on macOS) goes to any screen, pending
approval or recent run, starts a new workflow or opens one, and switches theme or density,
restarts the engine, or opens the log or data folder. A banner across the top says when the engine is restarting or has failed, gives the
reason and the next attempt, and offers Restart and Open log folder. Views that need the engine
say so and come back by themselves when it is ready again. A second banner says "Data leaves
this machine" while a model role may send data to a cloud provider ([Cloud providers](#cloud-providers)),
or while workflows may search the web with a provider ([Web search](#web-search)), or while the
policy grants an MCP server that is not on this computer ([API keys and MCP servers](#api-keys-and-mcp-servers)).

## The editor

`app/src/renderer/src/screens/editor.tsx`, with the editor itself in `renderer/src/editor/` and
its documents in `main/editor/`. It is CodeMirror 6, not Monaco as the plan said: Monaco cannot
run under the window's Content-Security-Policy ([decision 0005](decisions/0005-codemirror-for-the-lightweight-editor.md)).
The full Workspace is M5.

**Files.** The page never names a file. New, Open, Save as and Change working folder each show a
native dialog from the main process, and the page gets back an opaque document id
(`d` and 12 hex digits). So script in the page can read and write only files the person picked.

- Opening reads UTF-8 text up to 1 MB; a byte-order mark is dropped, and Windows line endings
  are kept when saving. Opening a file that is already open selects it.
- At most 50 documents are open. A file that disappears from disk is marked; Save writes it again.
- **Drafts.** Unsaved text is written to `<data folder>/editor/drafts/<id>.ael` 0.4 s after
  typing stops, and before switching document, saving or leaving the screen. So a crash or a
  forced quit loses at most that last moment, and the text is back after a restart. Text equal
  to the saved file is not a draft. Closing a document with a draft asks first.
- The list of open documents is `<data folder>/editor/documents.json`. Both are owner-only
  (folders 0700, files 0600, written to a temporary file and renamed). An unreadable list is
  moved aside to `documents.json.unreadable`, not overwritten.

**Checks as you type.** 0.4 s after typing stops, the editor sends the text to the engine's
checker (`POST /v1/check`). Each problem is marked in the text, with its message and hint in a
tooltip, and listed in the Problems panel, which moves the cursor to it. A hint of the form
"did you mean 'x'?" becomes a one-click fix. While the engine is not running the panel says so,
and the text is checked again when it is back. Errors are solid lines under the text and
warnings dashed ones, so they differ by more than colour.

**Highlighting and completion.** A tokenizer that follows the engine's lexer colours keywords,
declared names, types, properties, tool names after `use`, strings with their `${...}` parts,
numbers and durations, and comments. After `use`, completion offers the engine's capabilities and
the agents the file declares; elsewhere, AEL's keywords.

**Run and Dry run.** Both open the run dialog. It asks the engine to compile the text
(`POST /v1/compile`) and shows the workflow's description, its effect, an input form and its
plan. An input's control follows its declared type, and the text typed is read as `ael run -i`
reads it (`shared/inputs.ts`); a duration can be written as `30s` or `5m`. An empty input takes
its default; in a dry run, a required one gets a sample. A real run works in the document's
**working folder**: the file's folder unless another was chosen in the dialog (untitled
documents use the profile's `work/`). The folder comes from the main process's record of the
document, never from the page. Starting a run opens its run page, where approvals work as
before.

**Keys** (Cmd instead of Ctrl on macOS). Ctrl+S saves and Ctrl+Shift+S saves as; Ctrl+O opens;
Ctrl+N starts a new workflow; Ctrl+Enter opens the run dialog; Ctrl+F searches. Tab indents. To
leave the editor with the keyboard, press Escape and then Tab; Ctrl+M (Shift+Alt+M on macOS)
makes Tab move focus until pressed again.

**Under the strict policy.** CodeMirror runs in a shadow root, where it adds its styles as a
constructed stylesheet. Typing over a selection is applied by the editor rather than by the
browser, whose own edit would set a `style` attribute the policy blocks. Dialogs are native
`<dialog>` elements, because Radix's dialog inserts a `<style>` element. The end-to-end tests
fail on any policy violation, so a regression shows up there.

## The Workspace

`app/src/main/workspace/` and `app/src/renderer/src/screens/workspace*.tsx`. The editor is a Theia
1.78.1 browser application (`editor/workspace`, with the AEL extension in `editor/ael-theia`) whose
server runs on its own Node.js 24, laid over the Workspace screen. Why, what it contains and how
it is locked down are in [decision 0002](decisions/0002-editor-integration.md):

- one window: the editor is a WebContentsView in the app, with its own partition per profile;
- the editor server on Node.js 24.24.0, so the RunAsNode fuse stays off (decision 2);
- 127.0.0.1 and `[::1]` with a host check, a per-start token cookie and same-origin checks (decision 3);
- no Theia AI and no telemetry; extensions from Open VSX only when the person installs one; workspace trust on (decision 4).

**Open folder** shows a native folder dialog; recent folders are kept per profile. The editor's
terminals, tasks and extensions are the person's own programs (decision 5).

**Runtimes** installs Node.js 24.24.0, uv 0.14.0 and CPython 3.12.16 into `<data folder>/runtimes/`,
each checked against its pinned SHA-256, and puts them first on the editor's PATH and on the
coding agent's commands' PATH, nowhere else (decision 6, [catalog.md](catalog.md#workspace-runtimes)).
AEL does not install git; it finds it, and on Windows links to Git for Windows.

**Servers** lists the ports that programs started from the editor's terminals and tasks listen
on, with Show output, Preview and Stop (decision 8). **Preview tabs** show a local dev server in
a sandboxed page of its own partition, with no Node.js and no `window.ael`; top-level navigation
stays on this computer, and everything else opens in the system browser (decision 7).

### The coding agent

The **Agent** panel runs `engine/examples/coding_agent.ael` in the engine, with the open folder
as the run's working folder (`main/workspace/agent.ts`). Decision D9 governs it; the engine's
`docs/SECURITY.md`, "The coding agent (decision D9)", has the rules and
[decision 0008](decisions/0008-coding-agent-d9.md) records them.

- **Let the agent work in this folder** adds the folder to the policy's `[workspace]` folders: one
  click, one presence-checked policy change. The home folder and a disk's root are refused.
- Each request is one run. The panel shows its steps from the run's events: what the agent
  looked at, searched and ran, with each command's output streamed.
- An edit waits with its diff, a commit and a command with what they will do. Approve and Deny
  are in the panel, and the same requests are on the Approvals screen. **Always allow this
  command** adds the exact command, only a plain one, to `[workspace]` allow (another presence-checked
  change), and the request at hand still waits for Approve.
- The conversation is kept per profile and folder (`profiles/<id>/workspace/agent.json`, at most
  50 requests). The next request gets the last four requests and their results as context.
  Stop cancels the run. Clear forgets the conversation; the runs stay in Runs.
- The agent uses the `coder` model role. A minimal setup has none: the panel says so, and
  Settings can switch `coder` to a cloud model ([Cloud providers](#cloud-providers)).
- Containers (`[[terminal.containers]]`) are supported by the engine but set in the policy file
  only; the app has no setting for them yet.

## Cloud providers

Settings → **Cloud providers (optional)** (plan D8; `main/cloud/cloud.ts`). Local models are the
default everywhere. With the person's own key, a role can use an Anthropic model instead.

- **The key** is saved with the OS keychain (Electron safeStorage) in `<settings>/cloud-keys.json`
  and never goes back to the page: the page learns only whether one is saved. Where Linux has no
  keyring, Settings says the key is kept in an owner-only file. Saving or removing a key restarts
  the engine, which gets it as `AEL_KEY_ANTHROPIC` in its environment; `AEL_KEY_*` variables the
  app inherited are dropped. The key does not reach the editor, the policy, logs, or the coding
  agent's commands, whose environment the engine allowlists.
- **A role** switches with its own Switch button: one click, one presence-checked policy change.
  The role's line becomes, for example,
  `coder = { model = "claude-opus-5-5", provider = "anthropic", api_key_env = "AEL_KEY_ANTHROPIC", allow_remote = true, options = { effort = "high" } }`.
  `allow_remote` is set for that role only, so the engine's local-only check still holds for
  every other role. The line it replaced is kept in `profiles/<id>/cloud.json`, and switching
  back puts it back exactly. The models offered are Claude Opus 5.5 (first), Sonnet 5.5, Haiku
  5.5 and Fable 5.2. The `embed` role is not offered: Anthropic has no embeddings.
- A key cannot be removed while a role uses it.
- **The banner** "Data leaves this machine" shows on every screen while the engine reports a
  remote role (`GET /v1/models`, `remote`), however the policy came to say so, and links here.
- The engine's Anthropic client asks for Anthropic's server-side refusal fallbacks on the models
  that have them (engine `docs/MODELS.md`, "Anthropic"); a role can turn them off in the policy.
- OpenAI-compatible cloud services work through the policy file (engine `docs/MODELS.md`); Settings
  offers Anthropic only for now.

## Web search

Settings → **Web search (optional)** (`main/search.ts`; [decision 0010](decisions/0010-web-search.md)).
Workflows and agents search the web with the engine's `web.search`, through one provider the
person chooses:

- the **Brave Search API** or the **Mojeek Search API**, with the person's own key. Searches are
  billed to their plan with the provider;
- **their own SearXNG**, at an address they give, with its JSON format on. AEL does not install,
  run or configure SearXNG: which search engines it asks, and on what terms, is the person's choice.

How it works:

- **Keys** are kept like the Anthropic key: OS keychain (safeStorage) in
  `<settings>/search-keys.json`, never sent back to the page, passed to the engine as
  `AEL_KEY_BRAVE` or `AEL_KEY_MOJEEK` when it starts. Saving or removing one restarts the engine.
  A key cannot be removed while it is the provider.
- **Choosing a provider** is one presence-checked policy change from the Use button: a
  `[web.search]` table, and a `"web.search"` grant in `[permissions]` for that provider's endpoint
  alone (`https://api.search.brave.com/res/v1/web/search`, `https://api.mojeek.com/search`, or
  `<your SearXNG>/search`). Off removes both, so the policy is as it was. A grant written over
  several lines is left to the person.
- A SearXNG address must be http(s) without credentials, query or fragment. Plain http is accepted
  only when every address of the host is loopback or private (a SearXNG on this machine or the
  home network); otherwise searches would cross the internet unencrypted.
- The card says where searches go. It warns when the policy names a provider that no grant
  covers (the engine answers `search_granted` in `GET /v1/policy`).
- **The banner** "Data leaves this machine" says "What workflows search for goes to …" while
  the policy names a granted provider, however it came to say so.

## Mail, calendars, contacts and notes

Settings → **Mail, calendars, contacts and notes (optional)** and Settings → **Email**
(`main/accounts/`, `screens/settings-accounts.tsx`;
[decision 0013](decisions/0013-personal-data.md)). Workflows use the engine's `mail.*`,
`calendar.*`, `contacts.search` and `notes.*` in accounts the person adds:

| Kind | Connects to | Signs in with |
|---|---|---|
| Email (IMAP and SMTP) | the IMAP server, and the SMTP server to send | an app password |
| Calendar (CalDAV), Contacts (CardDAV) | the server address, which AEL searches for the calendars or address books | an app password |
| Google | Gmail, Google Calendar and Google Contacts, through their APIs | the person's own OAuth client ("Desktop app") |
| Microsoft 365 or Outlook.com | Outlook mail, calendar and contacts, through Microsoft Graph | the person's own app registration (public client) |
| Files on this computer | an `.ics` file or a folder of them, a `.vcf` file or folder, and a notes folder (Markdown, as Obsidian keeps them) | nothing |

How it works:

- **An account** is one `[accounts.<name>]` table in the profile's policy, and its grants are
  lines of `[permissions]` that name it (`"mail.read" = ["work"]`). Adding, changing or removing
  one is one presence-checked policy change from the Save or Remove button; nothing else in the
  policy changes. A grant written over several lines is left to the person. A new account starts
  with reading ticked, and nothing that writes or sends. The first account with mail also adds
  `"mail.suppress" = ["*"]`, so workflows can add to the do-not-mail list (never take from it);
  removing the last one takes that line away again.
- **Passwords** are kept like the cloud keys: OS keychain (safeStorage) in
  `<settings>/account-secrets.json`, never sent back to the page, passed to the engine as
  `AEL_ACCOUNT_<NAME>` when it starts, so saving one restarts the engine. The policy names the
  account, never its secret. Leaving the password empty when changing an account keeps it.
- **Google and Microsoft** sign in with the authorization code flow and PKCE (S256) in the system
  browser, with a loopback redirect (`http://127.0.0.1:<port>` for Google, `http://localhost:<port>`
  for Microsoft, as each requires for desktop clients). The listener answers only its own `Host`,
  only `/`, only the sign-in's `state`, and only once; Cancel or five minutes end it. The app
  asks only for the scopes of the services ticked. It keeps the refresh token in the same file
  (Microsoft's rotates; the newest is kept). The engine asks the app for an access token for each
  call it makes (`GET /v1/accounts/jobs`), and the app answers from memory or with one refresh;
  when the engine says a token was refused, the app refreshes once more. A refresh token the
  provider refuses (revoked, or Google's 7 days for an app "In testing") is dropped, and the
  account shows "Not signed in". Changing the client or adding services signs the account out.
- **Sending** asks every time, whatever `[approvals]` says. The approval shows the account, the
  sender, every recipient (Cc and Bcc too), the subject, the whole text as it will go out
  (footer included), and how many recipients the account has left today after it.
- **Settings → Email** sets the daily cap (recipients a day per account, default 20) and the
  postal address that marketing and outreach messages must carry, with an unsubscribe line
  (CAN-SPAM). Without it, the engine refuses to send them. It shows what each account sent today
  and the do-not-mail list: the addresses workflows added with `mail.suppress`, each with when and
  why. Only "Allow again" there takes one off (`DELETE /v1/mail/suppressed/<address>` with the
  presence token).
- Local paths come from the system dialog (Choose…) or are typed; they must be absolute.

## API keys and MCP servers

Settings → **API keys** and Settings → **MCP servers** (`main/integrations/`,
`screens/settings-integrations.tsx`; [decision 0014](decisions/0014-integrations-and-triggers.md)).

- **An API key** is a `[keys.<name>]` table: the addresses it may go to (`urls`), the header
  (default `Authorization`) and its prefix (default `Bearer `). The key itself is kept like the
  account passwords, in `<settings>/integration-secrets.json` with the OS keychain, and reaches the
  engine as `AEL_APIKEY_<NAME>` when it starts. A key saved while the engine runs is handed to it
(`PUT /v1/keys/{name}`, with the presence token), so the engine does not restart; an engine without
that route is restarted, as before M13. Removing a key takes it out the same way. Inherited
  `AEL_APIKEY_*` variables are dropped: only what Settings saved reaches the engine. Workflows call
  APIs with `http.request` and name a key at most; the engine adds the header itself, only for the
  key's addresses, over https or to this computer. A key an MCP server signs in with cannot be
  removed until the server is changed or removed.
- **Commands get it as** (decision 0026, item 4) names an environment variable, such as
  `GITHUB_TOKEN`, that a terminal command may get the key in (`env` in its table). A command that
  asks for a key always waits for approval, and its card lists each key and its variable
  ("Keys it gets"). The form refuses the variables AEL keeps for itself, as the engine does.
- **An MCP server** is a `[mcp.servers.<name>]` table and its `"mcp.<name>" = ["*"]` grant, written
  in one presence-checked change. It is a program on this computer (its command, one argument per
  line), or an address over https (plain http only to this computer) that signs in with nothing, a
  key, or OAuth. Check connects and compares the tools with the pinned manifest; Sync pins them
  (also presence-checked). After a sync the card lists each tool, and the person classifies what
  it does (read, write, external, irreversible); saving writes every tool's effect and syncs again.
- **OAuth sign-in** follows the MCP spec in the system browser, with a loopback redirect
  (`http://127.0.0.1:<port>/callback`) and PKCE: the server's 401 or well-known address leads to its
  protected resource metadata (which must name the server's own address), then the authorization
  server's metadata (its issuer checked; S256 required). AEL is registered with the person's own
  client ID if they gave one, else with AEL's client document `https://ael.run/mcp/client.json` once
  the website serves it, else by dynamic registration as a native app. The `resource` parameter goes
  in both requests, and `iss` is checked when the server says it sends it. The app keeps the refresh
  token with the other secrets and answers the engine's token jobs (`kind: "mcp"`) like the
  accounts'. When the server answers 403 `insufficient_scope`, the card says to sign in again, and
  that sign-in asks for the scopes it had plus the new ones. Changing the address or the way it
  signs in signs it out.
- **AEL's list** (`catalog/mcp.json`, [catalogs](catalog.md#mcp-servers)) adds a remote server in one
  step, or installs a local one: the app downloads the pinned packages from the npm registry,
  checks each against the list's SHA-512, unpacks them with its own reader into
  `<data>/mcp/<name>/`, and runs the server on the Node.js it bundles (`ael-node`, which the engine
  starts as `$AEL_NODE`). npm never runs, so no install script can. Removing such a server removes
  its packages and keeps the files it wrote there.

## Connectors

Settings → **Connectors** (`main/integrations/connectors.ts`, `screens/settings-connectors.tsx`;
[decision 0026](decisions/0026-m17-connectors.md); [engine/docs/CONNECTORS.md](../engine/docs/CONNECTORS.md)):
the person's accounts at the 29 online services AEL has connectors for.

- **Connect an account** opens a search over the services, grouped by domain. The form asks for the
  account's name and label, and for the service's fields, each with the service's own help. A field
  that is not secret goes into the account's `[connectors.<name>]` table. A secret one is kept in
  `<settings>/connector-secrets.json` with the OS keychain, as `connector:<account>:<field>`. It reaches
  the engine as `AEL_CONNECTOR_<ACCOUNT>__<FIELD>` when it starts, and is handed to the running engine
  when it is saved (`PUT /v1/connectors/{account}/secrets/{field}`). The account's name goes into the
  policy's `connector.<service>` grant, unless the grant is already `*`. Table and grant are one
  presence-checked policy change. Inherited `AEL_CONNECTOR_*` variables are dropped.
- **OAuth services** (QuickBooks, Xero, Google Drive, Google Analytics, Dropbox, Canva) sign in with
  the person's own developer app for now (decision 0026, item 2). The form shows the redirect
  address to register, `http://127.0.0.1:47817/connectors/callback`, with Copy and a button that opens the
  service's registration page. It asks for the app's client ID, and its client secret where the
  service needs one. The secret is kept with the other secrets. **Sign in** opens the system browser.
  The app listens on that fixed port, exchanges the code with PKCE where the service has it, and keeps
  the refresh token (`connector-oauth:<account>`). It answers the engine's token jobs
  (`kind: "connector"`), refreshing when the access token has less than two minutes left. A refresh
  the service turns down signs the account out. Xero's organisation and the QuickBooks company are
  written into the account's table after the sign-in. `AEL_APPS` in `shared/connectors.ts` is the
  place for apps the owner registers later. It is empty.
- **Each account** shows Ready, the fields it still needs, Not signed in, or Waiting for the browser.
  It has Test (the service's check, a cheap read), Change, Disconnect, and for OAuth Sign in.
  Disconnecting removes the table, the account's name from the grant, its secrets and its sign-in.
  Every change, test and sign-in needs a click or a key press.
- **Approvals** for a connector operation (Tasks and the Approvals screen) show the service, the
  account, the operation and its effect, and the request as it would be sent, without its
  credentials. The plan card says "Use your GitHub account" for `connector.github`, and the Tools
  screen groups the operations by service, each group closed until it is opened.

## Automations

The **Automations** screen (`main/automations.ts`, `main/background.ts`, `screens/automations.tsx`;
[decision 0014](decisions/0014-integrations-and-triggers.md), items 8–13).

- **An automation** is a `[[triggers]]` table in the policy: a name, a workflow file and the SHA-256
  of its bytes when the person saved it (taken by the main process), the workflow in the file, fixed
  inputs, whether it is on, and a schedule (five-field cron, with common ones to pick), a folder (with
  a pattern and the input that gets each new file's path), a webhook, or a mail account's folder
  (with the input that gets each message's id). Saving, turning it off or on, and removing it are
  each one presence-checked policy change that replaces only that table. The form reads the
  workflow's inputs by compiling the file (`POST /v1/compile`).
- **A changed workflow file** stops the automation until the person clicks "Confirm the workflow
  again", which saves the new SHA-256.
- **A webhook's token** is 32 random bytes the main process makes and shows once, with a `curl`
  example; the policy keeps only its SHA-256. Changing the automation keeps the token unless the
  person asks for a new one. Webhooks listen on `127.0.0.1` at `[webhooks] port` (default 47100).
- Run now and Pause all are presence-checked calls to the engine. Schedules missed while AEL was
  not running are shown as missed, and a trigger that fired while its run was busy as skipped.
- **In the background:** while any automation is on, AEL shows an icon in the menu bar (macOS), the
  notification area (Windows) or the status area (Linux) with Open AEL, Pause automations and
  Quit AEL, and closing the window hides it (the first time, a notification says so). With none on,
  closing quits as before. When a run an automation started waits for an approval or fails, a
  notification says so, and clicking it opens the run. The tray's Pause uses a presence grant for a
  click on the app's own menu, refused while computer use holds input.
- **"Start AEL when I log in"** is off until the person ticks it: a login item on macOS and Windows,
  and `~/.config/autostart/ael.desktop` on Linux (the AppImage file itself when run from one), with
  `--background`. Started that way, AEL opens no window. If no automation is on within 60 seconds,
  the window opens after all. Starting AEL again, or clicking its Dock icon, brings it back.

## The Tasks screen and the tool builder

The **Tasks** screen (`main/tasks.ts`, `screens/tasks.tsx`, `components/tasks/`;
[decision 0022](decisions/0022-m13-tasks-screen.md), and for the tool builder
[decision 0015](decisions/0015-packs-assistant-tool-builder.md), items 1, 12 and 13). It replaced the
Assistant screen in M13.

- **A thread** starts with a request: the person types what they want done, attaches files or folders
  (Attach files, Attach a folder, or a drop on the window) or AEL's documents (Attach documents: a list
  of the documents to tick, [below](#documents)) and picks **Do a task** or **Build a tool**.
  Enter sends; Shift+Enter is a new line. The request goes to the planner (`POST /v1/draft`, a stream of
  attempts): as a block outline for a task (`blocks: true`), as one reusable workflow for a tool. Each
  attempt shows as it ends, with "fixing" when the checker found problems; Stop ends the draft, and a
  plan that failed can be planned again.
- **The plan card** comes from `POST /v1/compile`: each block with its agent's objective, or each step
  with its description, its effect badge, an "Asks you first" badge where the policy wants approval, and
  each permission in plain words, marked **allowed**, **not allowed** (a real run stops there unless it
  asks and the person grants it; a link goes to Settings → Policy) or **depends** (known only while it
  runs, or granted by what the person attached). The checker's warnings and the workflow's inputs follow.
  **Start** runs it for real and **Dry run** runs it with mocks; **Edit as AEL** opens the source as a new
  document in the editor, and **Copy the AEL** copies it. Nothing the planner writes runs before Start.
- **The cloud offer.** When an Anthropic key is saved and the task looks large (three blocks or more, or
  the local planner failed), the plan card offers to run that task's orchestrator and agent roles on a
  Claude model. Choosing it shows a banner on the card, on the run and in the app's banner while the run
  runs; **Run it locally** takes it back. It is never chosen by itself, and it applies to that task only
  (`POST /v1/runs` `cloud`). On a plan that failed, it plans the task again with that model.
- **Attachments** are granted to that run only, read-only unless the person ticks "may write" on a folder
  (`POST /v1/runs` `grants`; [engine/docs/PERSON.md](../engine/docs/PERSON.md#files-and-folders-attached-at-the-start)).
  **For code** on a folder (M14, [decision 0023](decisions/0023-m14-coding-tools.md), item 2) gives the run the
  coding tools there instead (read and search its code, change files, run its tests and commands), each change
  and each command under D9; it grants no plain file writes. A folder card that asks for a folder for code has
  the same choice.
  Only paths the person picked in the system dialog or dropped on the window are accepted: the main
  process keeps them, and the renderer's drop hands it `File` objects, whose paths the preload reads, so
  the page cannot name a path of its own.
- **The run** shows in the thread: its phase (running, asks you something, waits for your approval,
  paused, interrupted, done, failed, stopped), each block with its state, its last line for the person,
  its plan checklist, the tools it used and an objective replanning gave it; then its questions and
  approvals, its result, or where it stopped. **Pause**, **Continue** and **Stop** control it; a run the
  engine was stopped in the middle of continues from its last checkpoint. **Open the run** goes to the
  run's page. Phase changes are announced to screen readers.
- **Questions** are answered in the thread, each kind with its own card (PERSON.md): a line of text, a
  choice, a form, files or a folder picked in the system dialog (the task gets those only), a permission
  for that task, or a key in a **credential card**. The card saves the key in Settings → API keys, adding
  the card's addresses to the key's, hands it to the running engine (`PUT /v1/keys/{name}`), and answers
  with the key's name: the task never sees the key. Each can be declined with a note the task reads.
  Approvals are decided in the thread as on the Approvals screen. A coding command's card shows the
  command line, its folder, where it runs, the allow rule that would cover it, and every change made since
  the last command the person approved; a new project's card lists its files; a push names the remote and
  the commits ([engine/docs/CODE.md](../engine/docs/CODE.md)).
- **Coding tasks.** A block's changes in a project the task created go in without a click; the block says
  how many, and every command waits for the person with those changes on its card. The processes a task
  started (a dev server) are listed under "Started by this task" in its run (`GET /v1/processes`): each
  with its command, whether it runs, **Open** for each local address it printed (in the browser: only
  `localhost`, `127.0.0.1` or `[::1]`), its **Output**, and **Stop**. They keep running after the task
  ends, until Stop, the task's Stop, or quitting AEL.
- **Messages.** While the task runs or waits, the composer writes to it (`POST /v1/runs/{id}/messages`):
  the message shows "waiting for the task's next turn", then which block read it at which turn.
- **Follow-ups.** After the task ends, the composer asks about it (`POST /v1/runs/{id}/ask`): the fast
  role answers from the run's record, or says that the message asks for more, which becomes a new request
  in the same thread, with the run's outputs as its context, and a plan card that waits for Start.
- **Save as a tool** (in "Build a tool") takes a name, a title and a line about it, shows the version
  the tool will get (`POST /v1/tools/plan`: new, major, minor, patch or the same), and saves it as
  `tool.<name>` (`POST /v1/tools`). The Tools screen's **Versions** shows the last 20 versions with
  their AEL; **Bring back** saves an old one again as the next version.
- **Threads:** the last 100 of the open profile, each up to 200 entries, in `tasks/threads.json` beside
  the editor's documents ([Data folders](#data-folders)). Each can be deleted, or all of them; runs and
  saved tools stay. The Assistant's history (`assistant/history.json`) is moved into threads once and
  the old file is kept.

## Packs and tables

The **Packs** screen (`main/packs/`, `screens/packs.tsx`;
[engine/docs/PACKS.md](../engine/docs/PACKS.md);
[decision 0015](decisions/0015-packs-assistant-tool-builder.md), items 2 and 4–8).

- **Import** opens a `.aelpack` file or a pack folder with the system dialog; the built-in packs (in
  the app's resources, `resources/packs/`) open from the list. The engine inspects the pack, and the
  app checks its signature. Nothing is installed yet. The renderer names a pack only by an
  inspection id, never by a path.
- **The inspection** shows the signature (trusted publisher, unknown key, unsigned), the workflows,
  problems and warnings, what the pack asks for, the setup it needs, the suggested automations and
  its README.
- **Granting:** each request is a row the person ticks. Fixed values are granted as the pack names
  them; a folder or file comes only from the app's own dialog (or what this pack was granted
  before); an account from the person's accounts; a web address as its host; a name as typed.
  **Install and grant** is one presence-checked click: the engine installs exactly the manifest
  the person saw (its SHA-256 goes with the install), and the app writes `[packs.<id>]` in the
  policy. Only that pack's workflows get its grant, and only while its files are the ones granted.
- **An installed pack** shows its grant, **Grant again** when its files changed, **Change what it
  may do**, **Update** when a newer built-in copy ships, **Test** (its mock tests), and **Remove**,
  which removes its folder and its grant. Each workflow has **Dry run** and **Run**; the run form
  shows the pack's prompts under their inputs, and an empty prompt input uses the pack's text. A
  suggested automation's **Set up** opens the Automations form filled in.
- **Signatures** are minisign's (`manifest.json.minisig`), checked in the main process: Ed25519 from
  Node's crypto, and BLAKE2b-512 in TypeScript (`main/packs/blake2b.ts`), since BoringSSL has none.
  A key the person has not trusted counts as unsigned until they paste the publisher's public key;
  the app adds it only if it signed this pack. Trusted keys are kept in
  `<settings>/trusted-publishers.json` and listed on the screen, where they can be removed.
- **Tables** (`table.*` in workflows) are local JSON rows in the profile's SQLite file. The Tables
  tab pages through a table 100 rows at a time; a row can be added or edited as JSON, deleted, or
  copied (its `text` if it has one, else the row). **Export CSV** writes the table where the person
  picks; **Empty the table** (presence-checked) deletes it.

## Modules

The **Modules** screen (`main/modules/manager.ts`, `screens/modules.tsx`; [docs/modules.md](modules.md);
[decision 0016](decisions/0016-modules.md)).

- **What fits** comes from the engine (`GET /v1/modules`), from the manifests the app ships in
  `resources/modules/` (`AEL_MODULES_DIR`). **Check this computer again** probes the computer again.
- **Installing** asks the engine for a plan (`POST /v1/modules/<id>/plan`), checks it, and carries it out:
  - Python and uv for modules go into `<data>/modules/.runtime/`, apart from the Workspace's;
  - uv installs the variant's lock (hash-checked wheels, no resolution);
  - ComfyUI's source archive and a language server's npm package are unpacked;
  - Node.js for modules goes into `<data>/modules/.runtime/` too, when a language server needs it (the
    Python one does; the TypeScript one is a native program). The screen shows its size with the module's;
  - the models' files come through setup's downloader;
  - `installed.json` is written last.

  Install, Apply changes and Remove each need a click or key press just before. So does opening a licence,
  which opens the browser. One install or removal runs at a time. Cancel stops an install; a removal
  cannot be stopped.
- **Before files change**, the app asks the engine to release the module (`POST /v1/modules/<id>/release`).
  That stops its server, and is refused while a run is using the module. **Stop** does the same while
  ComfyUI runs, which frees the GPU at once.
- The screen follows the install through `modules:changed` events: the step, bytes done, and failures.
  When the app quits, an install in progress is cancelled. What it downloaded stays for the next attempt.
- **Runs.** A step that calls a module shows its progress (`capability_progress`) as a bar under the
  running step.

## Updates

Settings → **Updates** (`main/updates/`, `screens/settings.tsx`; [decision 0017](decisions/0017-packaging-signing-updates.md);
[RELEASING.md](RELEASING.md)). The owner chose "check, then ask".

- **Checking.** AEL asks GitHub's API for the latest published release of `mkshk/ael`
  (`GET https://api.github.com/repos/mkshk/ael/releases/latest`; drafts and prereleases are never
  "latest"): 10 seconds after it starts and every 6 hours, while **Check for new versions
  automatically** is on (the default), and whenever the person presses **Check now**. The request
  carries `User-Agent: AEL/<version>` and nothing else about the computer or the person. The setting
  is in `<settings>/updates.json`.
- **When a newer version exists**, the card says so with the release's notes (plain text, never HTML),
  and the rail shows **AEL x.y.z is available**, which leads to the card.
- **How this copy updates** depends on how it was installed (`main/updates/kind.ts`):

  | Copy | Updates |
  |---|---|
  | Windows setup program (`Uninstall AEL.exe` next to `AEL.exe`) | downloads on **Download**, installs on **Restart now** or when AEL next quits |
  | Linux AppImage (`$APPIMAGE` set) | the same; the new AppImage replaces the file |
  | macOS app signed with a Developer ID and notarised (`resources/build.json`) | the same, through Squirrel.Mac |
  | Windows portable zip, Linux `.deb` (`resources/package-type`), Linux `.tar.gz`, the unsigned macOS beta | **Open the download page** opens the release on GitHub |
  | A development build | never checks |

  The unsigned macOS beta cannot replace itself: Squirrel.Mac accepts only an update with the same
  designated requirement as the running app, and an ad hoc signature has none that survives a new build.
- **Downloading** uses electron-updater 6.8.11: it reads the release's `latest.yml`,
  `latest-mac.yml` or `latest-linux.yml`, downloads the file named there into the user's cache folder
  (`@aelapp-updater/`), and checks its SHA-512 against that file. Its requests go through its own
  Electron session, which the app limits to this repository's release files on `github.com` and the
  hosts GitHub redirects downloads to (`release-assets.githubusercontent.com`,
  `objects.githubusercontent.com`). It never checks or downloads by itself, and never takes a
  prerelease or an older version.
- **Installing.** **Restart now** first closes the Workspace editor (asking about unsaved changes) and
  stops the engine, Ollama and PostgreSQL cleanly, because the Windows installer closes whatever still
  runs from AEL's folder within about a second. Then the installer runs silently and AEL starts again.
- Download, Restart now, Open the download page and the automatic-checks setting each need a click or key
  press just before. Models and modules update on their own screens.

## LinkedIn

Settings → **LinkedIn** (`main/accounts/linkedin.ts`, `screens/settings-linkedin.tsx`;
[decision 0015](decisions/0015-packs-assistant-tool-builder.md), items 3 and 11).

- A **client ID** (not a secret) from a LinkedIn developer app with "Sign In with LinkedIn using
  OpenID Connect" and "Share on LinkedIn", and LinkedIn's native PKCE flow turned on for it.
  Without one, the LinkedIn assistant pack still drafts posts into the `linkedin_posts` table, and
  the card links there to copy them.
- **Sign in** opens LinkedIn's native PKCE authorization in the system browser with a loopback
  redirect (`http://127.0.0.1:<port>`), asking for `openid profile w_member_social`. The token
  (60 days) and the member's id are kept in the app's key store; the engine asks for them for each
  post through the token job stream, and the page never sees them. The card says until when the
  sign-in lasts, and to sign in again when it has run out.
- `linkedin.post` always waits for approval with the exact text. Nothing in AEL reads LinkedIn:
  `web.fetch`, `browser.fetch`, `feed.read` and `http.request` refuse `linkedin.com`, `lnkd.in` and
  `licdn.com`, and computer use refuses LinkedIn windows.

## Rendering pages for workflows

The engine's `browser.fetch` renders pages that need JavaScript. In the app it renders them in the
app's own Chromium, so nothing is downloaded for it (`main/browser/`;
[decision 0011](decisions/0011-browser-rendering.md)). The engine is started with
`AEL_APP_RENDERER=1`, and the main process follows its job stream (`GET /v1/browser/jobs`,
[engine/docs/SERVE.md](../engine/docs/SERVE.md), "Rendering pages in the desktop app").

- One page at a time, in an offscreen `WebContentsView` that is in no window, in the in-memory
  session `ael-render`, cleared before and after each page.
- Every request of that session goes through `main/browser/gate.ts`, which asks the engine's gate
  (`POST /v1/browser/gate`): the rules of `web.fetch` and the policy's `web.browse` grants. This
  side refuses other schemes (WebSockets included) and service workers itself, and, unless
  `web.allow_private`, a host that Chromium resolves to a private or local address.
- Every document gets `Content-Security-Policy: sandbox allow-scripts allow-same-origin`, so
  `print()`, `alert()` and `confirm()` do nothing: `print()` would open the system print dialog.
  WebRTC sends no UDP outside a proxy; no client certificate is offered.
- The app's hardening applies as to any web contents (permissions, downloads, new windows,
  `<webview>`); the view may navigate over http(s), and the gate decides each navigation.
- The text is read in an isolated world and cut to `browser.max_bytes`; the engine checks the
  answer again (the final URL must be granted).
- The log says how long each page took and how many requests the app refused, never the URL.

## Browser windows for tasks

The engine's other `browser.*` tools drive a real browser window for a run
([decision 0024](decisions/0024-m15-browser-and-computer-use.md); [engine/docs/SECURITY.md](../engine/docs/SECURITY.md),
"Browser windows for tasks"). The engine plans and asks; the app acts (`main/browsing/`), following
`GET /v1/browsing/jobs` ([engine/docs/SERVE.md](../engine/docs/SERVE.md), "Browser windows in the desktop app").

- **A window per run**, labelled with its task, with up to 8 tabs (a page's popup, such as a sign-in with
  another site, opens as a tab of the same window). It opens at the run's first `browser.open` and closes
  when the run ends; a paused run keeps it.
- **AEL's browser** (the default) shows the pages in `WebContentsView`s of the `persist:ael-browser` session,
  never the person's everyday browser. **Chrome or Edge**, as installed here, run with a profile in
  `<electron data>/browser-profiles/<chrome|edge>/` (third-party cookies blocked, no password manager, no
  autofill) and are driven over `--remote-debugging-pipe`; AEL's bar is then a small window beside Chrome's.
- **The rules of the run.** Every request of the run's tabs goes through `main/browsing/rules.ts` with the
  rules each job carries: only http and https, navigations asked of the engine's gate, private addresses only
  where a site names them, LinkedIn never, cookies only to the run's sites. Chrome's and Edge's requests are
  held and decided the same way (CDP `Fetch`).
- **The bar** shows the task, who has the window, Take over, Hand back and Stop. While the agent drives, the
  bar covers the page (in Chrome, the person's input is ignored over CDP), so the person's clicks and keys
  do not reach it. Take over gives the page to the person and pauses the run; Hand back resumes it, or
  answers `human.handoff` (a real click, the presence token); Stop cancels the run. Closing the window is
  final for the run.
- **Approval cards** for a step that may not be undone show the site, the action, the element as the page
  names it, and for a form the fields and values (`approvals.browser.*`).
- **Settings → Browser** picks AEL's browser, Chrome or Edge (those installed), lists the sites the profile
  has sign-ins for, and clears one, all, or a Chrome or Edge profile.
- **Downloads** are refused, except the one `browser.download` waits for, saved into a folder the engine
  made; uploads take only the files the engine sends, after the person approved them.

To try it by hand, `scripts/test-shop.py` serves the E2E tests' shop on `http://localhost:8765/account`
(standard library only; it prints the test sign-in). Ask a task to update the address there: the plan card
lists `localhost:8765`, the run hands the window over at the sign-in, and Save asks.

## Documents

AEL keeps the person's documents itself ([decision 0025](decisions/0025-m16-documents-sheets-llm-tools.md);
`main/docs.ts`, `screens/docs.tsx`, `screens/doc.tsx`, `docs/`). The engine holds them
([engine/docs/SERVE.md](../engine/docs/SERVE.md), "Documents"); a task writes in them with the
`document.*` tools ([engine/docs/CAPABILITIES.md](../engine/docs/CAPABILITIES.md), "AEL's documents").

- **The list** (`#/docs`): every document, newest first, with who made it (you, or a task, with a link
  to its run) and when it changed; a search by title; **New**, **Import** (a Markdown, text, HTML, Word
  or PDF file, picked in the system's open dialog: the renderer never names a path) and **Delete**,
  which asks first.
- **The editor** (`#/docs/<id>`): Plate (platejs 53.6.4) bound to the engine's Yjs document with
  `@slate-yjs/core`. Headings, paragraphs, bold, italic, underline, strikethrough, inline code, links,
  bullet, numbered and check lists, quotes, code blocks, tables, rules, and pictures and charts (shown
  as images; only `data:` pictures). The person and any number of tasks write at the same time:
  typing merges with a task's edits character by character. Ctrl+Z (Cmd+Z) undoes only the person's
  own edits. Every top-level block keeps the id the document tools use. The editor's code loads only
  when a document is opened.
- **While a task writes**, the block it is writing in is highlighted with a label, and the header says
  "AEL is writing", until its run ends. When a task asks to change a document it did not create and that was not attached, the
  request shows on the document too, with the change block by block, and Approve and Deny.
- **Comments**: a task's comments (`document.comment`) and the person's, on their blocks, with
  Resolve and "show resolved".
- **History**: the runs that changed the document, each with how many blocks it changed and added, a
  link to the run, and **Undo**, which puts back what that run changed. Undo and Delete need a click or
  key press in the app just before (the presence token).
- **Export**: HTML, Word (`.docx`), Markdown or PDF, saved where the person chooses in the system's
  save dialog. A PDF is printed by the app, as below.
- **From the Tasks screen**: Attach documents adds documents to a request; the plan card lists them,
  and says the task may also write in the documents it creates. The run card links to the documents a
  run created or changed.
- **Live sync**: `main/docs.ts` relays the engine's live stream for each open document to the page
  that opened it and reconnects after a break; the first message of each connection is the whole
  document, which Yjs merges, so edits made while the stream was down are not lost. The person's edits
  go to the engine as Yjs updates in small batches.

## Notifications and PDF printing

`main/desktop.ts` follows the engine's desktop job stream (`GET /v1/desktop/jobs`,
[engine/docs/SERVE.md](../engine/docs/SERVE.md), "Desktop jobs").

- **`notify.send`** shows a desktop notification; clicking it opens the run.
- **`document.export` to PDF:** the engine writes the HTML, and the app prints it in a
  `WebContentsView` that is in no window, in the in-memory session `ael-print`, with JavaScript off.
  The HTML is served by that session's own protocol handler at one address; every other request is
  cancelled, and the document carries a Content-Security-Policy of `default-src 'none'` (inline
  styles and `data:` images only), so neither a web address nor a local file reaches the PDF.
  Printing gives up after 60 seconds. The printer holds the view until its page is closed: Electron
  destroys the page of a view that is garbage-collected, and a view in no window has no other holder.
  Without the app, `ael` writes HTML, DOCX and Markdown, not PDF.
- **Charts in Word files:** a DOCX keeps a chart as SVG with a PNG copy, for programs that cannot show
  SVG. The app draws the PNG from the SVG in a hidden, offscreen `BrowserWindow` in the same session,
  with JavaScript off and the same Content-Security-Policy, and destroys the window after (a
  `WebContentsView` in no window never paints). The print and picture windows are not app windows:
  nothing else in the app reaches them. Without the app the PNG is blank and the chart's description
  stands under it.

## Computer use

The engine's `computer.*` capabilities see the screen and act on it with the mouse and keyboard
([decision 0012](decisions/0012-computer-use.md); [engine/docs/SECURITY.md](../engine/docs/SECURITY.md),
"Computer use"). The engine plans and asks; the app acts (`main/computer/`). The engine is started
with `AEL_APP_COMPUTER=1`, and the main process follows its job stream (`GET /v1/computer/jobs`,
[engine/docs/SERVE.md](../engine/docs/SERVE.md), "Computer use in the desktop app").

- **Sessions.** A run's first computer call asks for a session on the Approvals screen: the apps
  and the time limit. Approving it (a real click, as for every approval) starts the session in
  the app before the decision goes to the engine, and the app takes it back if the engine does
  not record it. The app refuses every job of a run without an active session. A session ends
  with its run, at its time limit, or with Stop.
- **The helper** is the engine's own Python (`python -I -m ael.hands`), started when a session
  begins and killed when the last one ends or the person presses Stop. It talks JSON lines on
  stdin and stdout: XTest and AT-SPI (jeepney) on Linux X11, `SendInput` and UI Automation on
  Windows, `CGEventPost` and the AX API on macOS. The app gives it its own process ids, which it
  never acts on.
- **Seeing.** `observe` asks the helper for the app in front and its accessibility tree, and takes a
  screenshot of one display with `desktopCapturer`: the one the engine names, else the one with the
  focused element, else the primary one, at its full resolution. Nothing is captured while AEL, a
  denied app or an app outside the grant has the keyboard. Screenshots are saved under
  `<data folder>/computer/shots/` (JPEG, owner-only) and sent to the engine scaled, only when it
  asks for the vision role.
- **Acting.** Each action goes to the helper with what must still be at the point; the helper
  refuses it if something else is there, if the app is denied or outside the grant, or if typing
  would go into a password field. While an action runs and for 1.5 s after, the presence gate
  ignores input, so injected clicks never count as the person's.
- **Approval cards.** An action that asks shows why (it may not be undone, or AEL cannot tell
  where typing goes), the app and window, the element, the text to type, and a crop of the
  screenshot with the target outlined (`computer:shot`, read from the saved file). An app to open
  shows its name; a clipboard read says what it reads, and a write shows the text (its first
  2,000 characters, and how many there are).
- **Apps and the clipboard.** `apps` and `open` go to the helper, which finds installed apps itself
  and never runs a command it was given. The clipboard is the main process's (Electron's
  `clipboard`): a job needs no session, as the engine asks the person each time; it is refused after
  Stop, a read is refused when a password manager marked the clipboard as secret, and the log has
  the number of characters only.
- **The overlay and Stop.** While a session lasts, four red strips frame every display and a banner
  at the top of the primary one says "AEL is controlling this computer", for how many runs and until when, with Stop. The windows are always on top,
  never take focus, and are kept out of screenshots where the OS can (not on X11). Stop (the
  banner, the global stop key, or Settings) kills the helper, ends every session and cancels their
  runs. The key is `Ctrl+Alt+Shift+Escape` (`Control+Option+Shift+Escape` on macOS) unless the
  person picks another in Settings, and is registered only while a session lasts.
- **Settings → Computer use** shows whether computer use works here (the helper's backend, and
  whether apps expose their accessibility trees), the macOS permissions with buttons to their
  System Settings panes, the active sessions with Stop, the stop key (one of five), the model, and how long
  screenshots are kept: 1, 7 or 30 days (default 7, in `<settings>/computer.json`). When
  computer use would run on the general vision role, the card offers `qwen3-vl:8b` (6.2 GB) as
  the `computer` role, through Setup.
- **The log** `logs/computer.log` records sessions and each action with its result, never typed
  text (only its length).
- On Linux, apps show their accessibility tree only if the desktop's accessibility switch was on
  when they started, and Chromium-based apps rarely show one; AEL then finds targets by OCR or
  with the vision model.
- **Wayland** (decision 0024; not yet run on a real desktop). The helper's hello says `portal`.
  At a session's first job the helper asks the desktop's RemoteDesktop portal to share one window;
  the person picks it in the desktop's dialog, then clicks it. Screenshots are that window's
  picture, which the helper reads from the stream (the `frame` op), never `desktopCapturer`. The
  overlay stays down: the desktop's sharing indicator stands in for it, and its Stop stops computer
  use in the app (`onDesktopStop`). Settings says so, and says when accessibility is off, which
  Wayland needs.

## Memory

The Memory screen (`main/memory.ts`, `screens/memory.tsx`) shows the engine's memory index
(engine `docs/CAPABILITIES.md`, "Memory") through `/v1/memory` (engine `docs/SERVE.md`).

- **Watched folders.** **Add folder** opens the system folder dialog. The folder becomes a
  `[[memory.watch]]` table in the policy, with a collection named after the folder, so it is a
  presence-checked policy change like the others: it needs a real click, and **Stop watching**
  does too. The app writes these tables at the end of the policy and changes nothing else in it.
  It refuses the home folder and the root of a disk, as the coding agent does. Collection names
  never start with `agent.`, which agents' memories use. The engine then indexes the folder's
  documents (text, Markdown, HTML, PDF, Word, PowerPoint, Excel) and keeps them up to date. Each
  folder shows how many files are indexed, skipped (not a document) or failed, and why.
  Stopping a watch keeps its collection; **Delete collection** removes it.
- **Collections.** The list shows each collection's item count; an agent's memory is titled
  "Agent memory: name". A collection shows its embedding model, its items (50 at a time,
  filtered by source) and a search box, which uses the policy's `embed` role.
- **Items** can be edited (the text is embedded again) or deleted. **Export** writes the
  collection as JSON Lines, one item per line without vectors, to a file the person picks, and
  makes it owner-only.
- **Grants.** Workflows and agents still need `memory.read` and `memory.write` in the policy's
  `[permissions]` to use a collection, for example `"memory.read" = ["notes", "agent.*"]`.
  Watching a folder grants them nothing. The app does not write those grants yet: edit `ael.toml`
  in the profile folder (Settings, Open data folder).
- The `embed` role always stays local: the cloud provider switch never offers it.

## Design system

- **Tokens** (`renderer/src/styles/tokens.css`) are CSS variables prefixed `--ael-`: colours for
  light and dark, type sizes (14 px base), a 4 px spacing unit, radii, shadows and motion (150 ms
  and 200 ms, none when the system asks for reduced motion). `data-density="compact"` on `<html>`
  makes text, rows and controls smaller. Every text colour pair meets WCAG AA contrast (4.5:1) in
  both themes; control borders reach 3:1. The editor's syntax colours (`--ael-syntax-*`) reach
  4.5:1 on the canvas, the active line and the selection.
- **Tailwind CSS 4** maps the tokens to utility classes (`styles/app.css`, `@theme inline`), so
  components use `bg-panel` or `text-fg-muted` and never raw colours.
- **Components** (`renderer/src/components/ui/`) are small wrappers around Radix primitives:
  button, badge, card, input, keyboard key, tooltip, segmented control, tabs and skeleton. Modal
  dialogs use the native `<dialog>` element instead (`modal.tsx`; [why](#the-editor)). Domain
  components (`components/`) show effects, run and step states, capability icons, values, and the
  empty, loading, offline and error states.
- **Theme and density** follow the system by default; a choice in Settings is kept in local
  storage and applied before the UI first renders.
- **Fonts** are Inter and JetBrains Mono, bundled (OFL-1.1), so the app loads nothing from the
  network.
- **Strings** all go through `renderer/src/i18n.ts`, with plural forms from `Intl.PluralRules`.
- **Accessibility:** controls are reachable by keyboard and show a focus ring; regions and lists
  are labelled; the engine banner and the outcome of a decision or an action are live regions, so
  screen readers announce them. Every screen the end-to-end tests photograph is audited against
  WCAG 2.2 A and AA with axe-core, in both themes ([accessibility.md](accessibility.md)).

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
| Approval decisions carry the presence token only right after a real click or key press in the app's window ([below](#approvals-and-user-presence)) | `main/presence.ts`, `main/engine/api.ts` | unit: `presence.test.ts`, `api.test.ts`; e2e: "a decision without a click or key press in the app is refused" |
| The engine client calls only `/v1/` paths on the engine's own address, follows no redirects, and sends the presence token only when it holds a grant from the gate | `main/engine/client.ts` | unit: `client.test.ts` |
| Engine answers are parsed with schemas before they become view models; anything unexpected is an error, and unknown effects count as `irreversible` | `main/engine/views.ts` | unit: `views.test.ts` |
| Run event streams belong to the window that opened them: at most 8 each, stopped when that window goes away, and only it can stop them | `main/engine/api.ts` | unit: `api.test.ts` |
| Editor files: paths come only from native dialogs the main process shows; the page names documents by id, and an id is the only argument the editor channels take | `main/editor/`, `main/index.ts` | unit: `documents.test.ts`, `ipc.test.ts`; e2e: "the editor bridge takes document ids, never paths" |
| A real run started in the editor works in the folder the main process holds for that document; `runs:start` has no working-folder argument, and dry runs get none | `main/engine/api.ts` | unit: `api.test.ts`, `ipc.test.ts` |
| Drafts and the list of open documents are owner-only, written atomically | `main/editor/documents.ts` | unit: `documents.test.ts` |
| Sign-in tokens stay in the main process, in `auth.json` encrypted with `safeStorage`, owner-only. The `auth:` answers have no token fields, and the bridge has no way to set a session | `main/auth/store.ts`, `shared/auth.ts` | unit: `manager.test.ts` ("keeps no token in the view or in plain text on disk"); e2e: "the renderer has no Node.js, only the ael bridge" |
| `ael://` links and loopback callbacks are untrusted: one path, a code or an error with strict patterns, and nothing else. A code is useless without the PKCE secret of a sign-in this app started | `main/auth/callback.ts`, `main/auth/loopback.ts` | unit: `callback.test.ts`, `loopback.test.ts`, `manager.test.ts` |
| The loopback listener binds `127.0.0.1` only, answers only `/auth/callback` with a matching `Host`, serves a self-contained page with `default-src 'none'` and no referrer, and stops after the sign-in or an hour | `main/auth/loopback.ts` | unit: `loopback.test.ts` |
| The app carries only the Supabase publishable key: the build and `check-package.mjs` refuse secret and `service_role` keys | `main/auth/config.ts`, `electron.vite.config.ts`, `scripts/secret-scan.mjs` | unit: `config.test.ts`, `secret-scan.test.ts`; CI: app package |
| Deleting the account needs the presence token's real click, and the account's email typed out | `main/auth/handlers.ts`, `screens/settings.tsx` | unit: `handlers.test.ts`; e2e: "deleting the account needs a real click" |
| `browser.fetch` pages: an offscreen view in its own in-memory session, every request decided by the engine's gate, other schemes and service workers refused, a CSP `sandbox` on every document, no dialogs, WebRTC through proxies only, no client certificates | `main/browser/` | unit: `browser.test.ts`; e2e: `browser.spec.ts` |
| Account passwords, refresh tokens and OAuth client secrets stay in the main process, in `account-secrets.json` encrypted with `safeStorage`, owner-only; the `accounts:` answers say only whether one is saved. Only passwords reach the engine, in its environment; access tokens go one at a time, over the engine's app-token stream | `main/accounts/manager.ts`, `shared/accounts.ts` | unit: `accounts.test.ts`; e2e: `accounts.spec.ts` |
| The OAuth loopback listener answers only its own `Host`, only `/` with the sign-in's `state`, and once; another state is turned away without ending the wait | `main/accounts/oauth.ts` | unit: `accounts.test.ts` |
| Saving or removing an account, starting a sign-in (it opens the browser), the mail settings and taking an address off the do-not-mail list each need a real click | `main/accounts/manager.ts` | unit: `accounts.test.ts` ("needs a click for every policy change") |
| Task browser windows act only on the run's sites: every request is decided by the run's rules (navigations by the engine's gate), cookies go only to its sites, the person's input does not reach the page while the agent drives, Hand back needs a real click, downloads are refused but the one awaited | `main/browsing/` | unit: `browsing.test.ts`, `chrome.test.ts`; e2e: `browsing.spec.ts`, `browsing-chrome.spec.ts` |
| Computer use acts only in a session approved in the app; injected input never counts as the person's (the presence gate holds during and 1.5 s after each action); the helper refuses AEL's own windows, denied apps, apps outside the grant and password fields; nothing is captured while those have the keyboard; typed text is never logged | `main/computer/`, `main/presence.ts`, `engine/src/ael/hands/` | unit: `computer.test.ts`, engine `test_hands.py`, `test_computer.py`; e2e: `computer.spec.ts` |
| No policy exceptions: the build inlines no assets as `data:` URLs (fonts would be blocked), the editor's styles are constructed stylesheets, and any violation fails the end-to-end tests | `electron.vite.config.ts`, `renderer/src/editor/`, `tests/e2e/helpers.ts` | every e2e test |

## IPC contract

All channels are in `app/src/shared/channels.ts`, with schemas in `app/src/shared/ipc.ts`. The
renderer sees them as `window.ael` (`app/src/shared/api.ts`).

| Channel | Direction | Arguments | Answer |
|---|---|---|---|
| `app:info` | renderer → main | none | app, Electron and Chrome versions, platform, arch, packaged or not, data and log folders |
| `app:open-logs` | renderer → main | none | opens the log folder in the system file manager |
| `app:open-data-folder` | renderer → main | none | opens the data folder in the system file manager |
| `app:open-notices` | renderer → main | none | opens this build's `THIRD_PARTY_NOTICES.txt` in the system's text viewer (packaged builds; `app:info` says whether there is one) |
| `engine:status` | renderer → main | none | the engine status (below) |
| `engine:restart` | renderer → main | none | stops the engine, clears a "failed" state, starts it again |
| `runs:list` | renderer → main | none | the latest 200 runs |
| `runs:get` | renderer → main | run id | the run, its step states, approvals, inputs and outputs, and its graph |
| `runs:cancel`, `runs:resume`, `runs:replay` | renderer → main | run id | the engine's answer (replay: whether it matched, and the differences) |
| `runs:watch` | renderer → main | run id | a watch id; the run's events then arrive on `runs:stream` |
| `runs:unwatch` | renderer → main | watch id | stops that stream |
| `approvals:list` | renderer → main | none | every approval request, pending or decided |
| `docs:list` | renderer → main | `{query?, run?}` | AEL's documents, newest first; with `run`, the ones that run created or changed |
| `docs:create`, `docs:rename` | renderer → main | `{title}`; `{id, title}` | the document |
| `docs:delete` | renderer → main | document id | deletes it (presence: a click or key press just before) |
| `docs:import` | renderer → main | none | opens the system's open dialog and imports the file picked; `null` when cancelled |
| `docs:export` | renderer → main | `{id, format}` | opens the system's save dialog and writes the file; `null` when cancelled |
| `docs:history` | renderer → main | document id | the runs that changed it |
| `docs:undo` | renderer → main | `{id, run}` | puts back what that run changed (presence) |
| `docs:update` | renderer → main | `{id, update}` | the person's edit, a Yjs update in base64 |
| `docs:watch`, `docs:unwatch` | renderer → main | document id; watch id | a watch id; the document's live messages then arrive on `docs:live` |
| `approvals:decide` | renderer → main | run id, step path, `approve` or `deny`, the arguments' hash | the decision and whether the run resumed; `presence_required` without a real click ([below](#approvals-and-user-presence)) |
| `capabilities:list` | renderer → main | none | the engine's capabilities with their display names, categories, effects, permissions, inputs and outputs |
| `models:list` | renderer → main | none | the model roles, each checked against its model server |
| `policy:get` | renderer → main | none | the policy file, the engine's summary of it, and any problem with it |
| `runs:start` | renderer → main | source, workflow, inputs, `run` or `dry_run`, and the document id | the new run's id; a real run works in that document's working folder |
| `editor:list` | renderer → main | none | the open documents: id, name, folder, untitled, unsaved changes, missing, working folder |
| `editor:new` | renderer → main | none | a new untitled document and its text |
| `editor:open` | renderer → main | none | shows the Open dialog; the document and its text, or null if cancelled |
| `editor:read` | renderer → main | document id | the document and its text (its draft if it has one) |
| `editor:draft` | renderer → main | document id, text | keeps unsaved text; the document |
| `editor:save`, `editor:save-as` | renderer → main | document id, text | writes the file (an untitled document, or Save as, shows the Save dialog); null if cancelled |
| `editor:close` | renderer → main | document id | forgets the document and its draft |
| `editor:choose-workdir` | renderer → main | document id | shows a folder dialog; the document, or null if cancelled |
| `editor:clear-workdir` | renderer → main | document id | back to the file's folder |
| `editor:check` | renderer → main | text | the engine's diagnostics, each with its start and end |
| `editor:compile` | renderer → main | text | the workflows the text can run, with inputs and plans, or its errors |
| `auth:view` | renderer → main | none | the sign-in state: configured or not, the state (`unconfigured`, `signed-out`, `sending`, `waiting`, `verifying`, `signed-in`), why the person was signed out, the account (email, user id, last confirmed, end of the 30 days, online or offline), the email waiting for its link, an error, whether a keyring protects the tokens, and the website |
| `auth:send-link` | renderer → main | email | emails a link and a code; the view |
| `auth:verify-code` | renderer → main | the code from the email | signs in; the view |
| `auth:cancel` | renderer → main | none | stops waiting for the email; the view |
| `auth:check` | renderer → main | none | asks Supabase to confirm the session now; the view |
| `auth:sign-out` | renderer → main | none | signs out; the view |
| `auth:delete-account` | renderer → main | none | deletes the account; `presence_required` without a real click |
| `auth:open-site` | renderer → main | `privacy`, `terms` or `docs` | opens that page of the website in the browser |
| `auth:changed` | main → renderer | | the sign-in view, on every change |
| `workspace:info` | renderer → main | none | the open folder, recent folders, the editor's state and address, the tabs and previews |
| `workspace:open-folder` | renderer → main | none | shows a folder dialog and opens the folder in the editor; the info |
| `workspace:open-recent`, `workspace:forget-recent` | renderer → main | a recent folder | opens it, or drops it from the list |
| `workspace:close`, `workspace:restart` | renderer → main | none | closes the folder, or restarts the editor server |
| `workspace:place` | renderer → main | the editor area's position, or null | lays the editor (or the selected preview) over it; null hides it while a dialog is open |
| `workspace:select` | renderer → main | `editor` or a preview id | shows that tab |
| `workspace:preview-open`, `workspace:preview-navigate` | renderer → main | a local address (and a preview id) | opens or moves a preview tab; other addresses are refused |
| `workspace:preview-action`, `workspace:preview-close` | renderer → main | preview id (and back, forward, reload, devtools or browser) | acts on the preview |
| `workspace:servers` | renderer → main | none | the servers that the editor's terminals and tasks started |
| `workspace:stop-server`, `workspace:show-server-output` | renderer → main | a process id, or a terminal id | stops it, or shows its terminal |
| `workspace:runtimes` | renderer → main | whether to look for git again | the runtimes, installed or not, with progress, and git |
| `workspace:install-runtime`, `workspace:cancel-runtime`, `workspace:remove-runtime` | renderer → main | `node`, `uv` or `python` | the runtimes |
| `workspace:get-git` | renderer → main | none | opens Git for Windows' download page in the browser |
| `workspace:agent` | renderer → main | none | the coding agent for the open folder: whether the policy lets it work there, the allow rules, the conversation |
| `workspace:agent-send`, `workspace:agent-stop`, `workspace:agent-clear` | renderer → main | a request, or a request's id | starts a run for the request, cancels one, or forgets the conversation |
| `workspace:agent-allow-folder`, `workspace:agent-allow-command` | renderer → main | none, or a plain command | the policy change; `presence_required` without a real click |
| `cloud:info` | renderer → main | none | whether a key is saved (never the key) and protected, the chat roles, which roles send data off the machine |
| `cloud:set-key`, `cloud:remove-key` | renderer → main | the provider (and key) | saves or removes the key and restarts the engine; `bad_key`, `in_use` |
| `cloud:use-role` | renderer → main | role, and `local` or a Claude model | the policy change; `presence_required` without a real click |
| `search:info` | renderer → main | none | which search keys are saved (never the keys) and protected, the provider the policy names, its endpoint, and whether a grant covers it |
| `search:set-key`, `search:remove-key` | renderer → main | `brave` or `mojeek` (and the key) | saves or removes the key and restarts the engine; `bad_key`, `in_use` |
| `search:use` | renderer → main | `none`, `brave`, `mojeek`, or `searxng` and its address | the policy change; `presence_required` without a real click; `no_key`, `bad_url`, `not_plain` |
| `accounts:info` | renderer → main | none | the accounts (kind, services, where they connect, whether a password or sign-in is saved, their grants), the mail settings, the do-not-mail list, what each account sent today, and whether secrets are protected |
| `accounts:save`, `accounts:remove` | renderer → main | an account (with its password, if typed), or a name | the policy change, and the password saved or deleted (the engine restarts when one changes); `presence_required` without a real click; `no_password`, `exists`, `not_found`, `not_plain`, `bad_request` |
| `accounts:sign-in`, `accounts:cancel-sign-in`, `accounts:sign-out` | renderer → main | a Google or Microsoft account's name | opens the provider's sign-in in the browser and waits for it (only after a real click: `presence_required`), stops waiting, or forgets the sign-in; `sign_in` |
| `accounts:choose-folder` | renderer → main | `calendar`, `contacts` or `notes` | shows the system dialog; the path, or nothing if cancelled |
| `mail:settings`, `mail:unsuppress` | renderer → main | the daily cap and postal address, or an address | the policy's `[mail]` table, or the address off the do-not-mail list; `presence_required` without a real click |
| `integrations:info` | renderer → main | none | the API keys (where each goes, whether it is saved, which servers use it; never the key), the MCP servers (transport, address or command, sign-in state, grant, tools and their effects, when synced), AEL's list, and what is installing or signing in |
| `api-keys:save`, `api-keys:remove` | renderer → main | a key's name, addresses, header and prefix (and the key, if typed), or a name | the policy change, and the key saved or deleted (the engine restarts when one changes); `presence_required` without a real click; `no_key`, `in_use`, `bad_request` |
| `mcp:save`, `mcp:remove` | renderer → main | a server (transport, command or address, sign-in, key, client ID, timeout), or a name | the policy change with the server's grant; `presence_required`; `no_key`, `not_found`, `not_plain`, `bad_request` |
| `mcp:check`, `mcp:sync`, `mcp:effects` | renderer → main | a server's name (and each tool's effect) | the server's tools against its pinned manifest, or a new manifest (sync and effects need a real click) |
| `mcp:add-from-catalog`, `mcp:choose-folder` | renderer → main | a list entry, its name, a folder or key if it needs one | adds the server, installing a local one first (only after a real click); `install`, `exists`, `busy` |
| `mcp:sign-in`, `mcp:cancel-sign-in`, `mcp:sign-out` | renderer → main | a server's name | the OAuth sign-in in the browser (only after a real click), stops waiting, or forgets it; `sign_in` |
| `automations:info` | renderer → main | none | the automations with their last run, skipped and missed times, problems and next time; whether they are paused; the webhook port; the mail accounts; whether AEL starts at login |
| `automations:inspect`, `automations:choose-workflow`, `automations:choose-folder` | renderer → main | a workflow file | the file's SHA-256 and each workflow's inputs (the engine compiles it), or the system dialog's choice |
| `automations:save`, `automations:remove`, `automations:update` | renderer → main | an automation (and whether to make a new webhook token), a name, or a name with on/off or confirm | the policy change; a new webhook's token, once; `presence_required`; `bad_request`, `not_found`, `workflow` |
| `automations:run-now`, `automations:pause` | renderer → main | a name, or paused | the run's id, or the new state (only after a real click) |
| `automations:open-at-login` | renderer → main | on | the login item or autostart entry; a setting of this computer, not of the policy |
| `memory:view` | renderer → main | none | whether the index is open (and why not), its backend, the collections, the watched folders with their progress |
| `memory:items` | renderer → main | collection, offset, source | 50 items, the collection and its sources |
| `memory:search` | renderer → main | collection, query, source | the 20 closest items with their scores |
| `memory:edit`, `memory:delete`, `memory:drop` | renderer → main | collection (and item and text, or ids or a source) | the edited item, the number deleted, or the deleted collection |
| `memory:export` | renderer → main | collection | shows a save dialog and writes JSON Lines; the path and count, or nothing if cancelled |
| `memory:add-watch`, `memory:remove-watch` | renderer → main | none, or a watch's key | shows a folder dialog, or stops that watch: the policy change; `presence_required` without a real click; `too_wide`, `already_watched`, `not_watched` |
| `computer:info` | renderer → main | none | the helper's status (backend, accessibility, macOS permissions), the active sessions, the stop key, the model role, screenshot retention |
| `computer:stop` | renderer → main | none | Stop: kills the helper, ends every session, cancels their runs. Needs no click: it only takes permission away |
| `computer:shot` | renderer → main | screenshot id and a box | a crop of that screenshot as a `data:` URL, with the box to outline |
| `computer:set-retention` | renderer → main | 1, 7 or 30 | the new view; deletes older screenshots |
| `computer:set-stop-key` | renderer → main | one of the five stop keys | the new view; a session's key is swapped at once |
| `browsing:info` | renderer → main | none | the browser in use, Chrome and Edge as found here, the signed-in sites |
| `browsing:set-choice`, `browsing:clear-site`, `browsing:clear-all`, `browsing:clear-profile` | renderer → main | the choice; a site's host; none; `chrome` or `edge` | the new view |
| `browsing:show` | renderer → main | a run id | brings the run's window to the front |
| `bar:state`, `bar:take-over`, `bar:hand-back`, `bar:stop`, `bar:action` | a window's bar → main | none; none; `{note}`; none; back, forward or reload | the bar's state, or done. The sender's own window only; Hand back needs a real click (presence) |
| `computer:open-permission` | renderer → main | `accessibility` or `screen` | opens that macOS System Settings pane |
| `computer:add-model` | renderer → main | none | adds `qwen3-vl:8b` as the `computer` role through Setup; `no_setup` before setup |
| `app:copy` | renderer → main | text | copies it to the clipboard |
| `packs:info` | renderer → main | none | the installed packs with their grants and whether they changed, the built-in packs, grants whose pack is gone, the trusted publishers |
| `packs:import`, `packs:inspect-built-in`, `packs:inspect-installed` | renderer → main | none, a built-in pack's id, or an installed pack's id | shows the system dialog (import); the inspection (an id, the engine's report, the signature state, the requests with their kinds), or nothing if cancelled |
| `packs:choose` | renderer → main | inspection id, scope, folder or file | shows the system dialog; the chosen path, kept for that inspection |
| `packs:install` | renderer → main | inspection id and the grant | installs and writes `[packs.<id>]` (only after a real click); `presence_required`, `grant`, `bad_pack`, `policy`, `not_found` |
| `packs:remove` | renderer → main | a pack id, or a grant whose pack is gone | removes the pack and its grant (only after a real click) |
| `packs:trust-key`, `packs:untrust-key` | renderer → main | inspection id, name and public key; or a key id | the trusted keys (only after a real click); `signature` when the key did not sign the pack |
| `packs:run`, `packs:test` | renderer → main | pack id, workflow, inputs, mode; or a pack id | the run's id; the tests' results |
| `tables:list`, `tables:page` | renderer → main | none, or a table, offset and limit | the tables with their row counts; a page of rows |
| `tables:save-row`, `tables:delete-row` | renderer → main | table, key (and the row) | the saved row, or the number deleted |
| `tables:drop`, `tables:export` | renderer → main | a table | empties it (only after a real click); shows a save dialog and writes CSV |
| `tasks:info` | renderer → main | none | the open profile's threads |
| `tasks:create`, `tasks:request` | renderer → main | a request's text, mode and attachments (and the thread) | the thread, its plan drafting; progress arrives on `tasks:changed`; an attachment the person did not pick or drop is refused |
| `tasks:edit`, `tasks:redraft`, `tasks:stop-draft`, `tasks:set-cloud` | renderer → main | a plan (and its new source, or a cloud model) | the thread; choosing a cloud model only after a real click |
| `tasks:start` | renderer → main | a plan, its workflow, inputs and mode | the thread with its run; a real run only after a real click |
| `tasks:message`, `tasks:ask` | renderer → main | a run and the text | the thread (only after a real click or key press) |
| `tasks:answer`, `tasks:credential` | renderer → main | a run's question (node and arguments hash) and the answer or a decline; or a key for a credential card | the run (only after a real click or key press); picked paths must have come from the dialog |
| `tasks:pause`, `tasks:continue`, `tasks:stop` | renderer → main | a run (and whether to force) | the run |
| `tasks:pick-files`, `tasks:pick-folder`, `tasks:offer` | renderer → main | the file types and whether several; none; dropped files' paths, read by the preload | the paths the person picked or dropped, kept by the main process for attachments and answers |
| `tasks:remove`, `tasks:clear` | renderer → main | a thread, or none | the threads |
| `tools:plan`, `tools:save` | renderer → main | a name, source, title and summary (and the item it came from) | the version it would get (new, major, minor, patch, same), or the saved tool |
| `tools:versions`, `tools:version`, `tools:restore` | renderer → main | a tool name (and version) | the kept versions; one version's AEL; the version it was brought back as |
| `linkedin:info` | renderer → main | none | the client ID, whether signed in, the member's name, when the sign-in runs out (never the token) |
| `linkedin:set-client`, `linkedin:sign-in` | renderer → main | a client ID or none; none | the new view (only after a real click); `no_client`, `sign_in` |
| `linkedin:cancel-sign-in`, `linkedin:sign-out` | renderer → main | none | stops waiting for the browser; deletes the sign-in |
| `modules:info` | renderer → main | whether to probe the computer again | this computer, each module with its fit, models, sizes, licences, what is installed and running, and the install in progress; `unavailable` while the engine is not running |
| `modules:install` | renderer → main | a module id, the whole set of models wanted, the models whose licence was accepted | starts the install or the change of models (only after a real click), and returns at once; progress arrives on `modules:changed`, and a failure (no room on the disk, a plan refused as `unsupported` or `licence`, a module in use) shows on the module's card; `busy` while another install or removal runs |
| `modules:remove` | renderer → main | a module id | removes the module's folder (only after a real click), as `modules:install` reports; `busy` while another install or removal runs |
| `modules:cancel`, `modules:stop` | renderer → main | a module id | stops the install in progress (a removal cannot be stopped); stops the module's server |
| `modules:open-licence` | renderer → main | a module id and a model or component name | opens that licence's page in the browser (only after a real click) |
| `updates:info` | renderer → main | none | this copy's version, how it updates (`auto`, `notify` or `off`, and why), whether automatic checks are on, the state, the newer release with its plain-text notes, download progress |
| `updates:check` | renderer → main | none | asks GitHub for the latest release now (a check within 10 seconds of the last one reuses its answer) |
| `updates:set-automatic` | renderer → main | on or off | the same view; checks at start and every 6 hours, or not (only after a real click) |
| `updates:download`, `updates:install` | renderer → main | none | downloads the newer version, or restarts into it (`auto` copies only, and only after a real click) |
| `updates:open-release` | renderer → main | none | opens the newer release's page on GitHub, built from its version (only after a real click) |
| `backups:info` | renderer → main | none | the open profile's backups (newest first), the last and next daily backup, what is under way, the last error and restore ([docs/backups.md](backups.md)) |
| `backups:now`, `backups:export` | renderer → main | none | backs the profile up into its `backups/` folder, or to a file chosen in a save dialog |
| `backups:choose` | renderer → main | none | an open dialog for a `.aelbackup` file; the engine checks it, and the answer describes it under a one-time reference |
| `backups:inspect` | renderer → main | a backup's reference | what the backup holds: when and by which version it was made, its runs and memory items, its size, whether it is another account's |
| `backups:restore` | renderer → main | a backup's reference | backs up the current state, then restores that backup (only after a real click) |
| `backups:open-folder` | renderer → main | none | opens the profile's `backups/` folder in the system file manager |
| `workspace:changed`, `workspace:runtimes-changed`, `workspace:agent-changed`, `cloud:changed`, `search:changed`, `accounts:changed`, `integrations:changed`, `automations:changed`, `computer:changed`, `browsing:changed`, `bar:changed` (to a window's bar), `packs:changed`, `tasks:changed`, `linkedin:changed`, `modules:changed`, `updates:changed`, `backups:changed` | main → renderer | | the matching view, on every change |
| `app:navigate` | main → renderer | | a screen the editor's AEL commands asked for, or the run an automation's notification opens |
| `engine:status-changed` | main → renderer | | the engine status, on every change |
| `runs:stream` | main → renderer | | a run event, `reconnecting`, or `end` with the run's status, tagged with the watch id |

Engine-backed channels answer `{ok: true, value}` or `{ok: false, error: {code, message}}`. The
codes are the engine's own (`not_found`, `args_changed`, `already_decided`, `bad_workdir`, ...)
or the app's: `engine_unavailable`, `timeout`, `network`, `bad_response`, `presence_required`, and
for the editor's files `not_found`, `too_many`, `too_large`, `not_text`, `io_error`, and for
sign-in `offline`, `rate_limited`, `bad_email`, `bad_code`, `too_soon`, `link_expired`,
`not_available` and others, each with a sentence to show. The renderer retries only the
transient ones.

Engine status: `state` (`stopped`, `starting`, `ready`, `restarting`, `failed`, `stopping`),
`version`, `irVersion` and `pid` while it runs, `restarts` (automatic restarts so far), `lastError`
(a sentence a person can act on) and `retryAt` while a restart is pending.

## Talking to the engine

`main/engine/client.ts` is the only code that calls the engine. It takes the address and tokens
from the supervisor, and only while the engine is ready. `main/engine/views.ts` turns the
engine's JSON into the view models of `shared/views.ts`: lower-case step states, effects and
statuses the UI knows, and each workflow graph with its expressions printed back as AEL
(`shared/expr.ts`). The renderer never sees the engine's raw answers.

**Run events.** `runs:watch` opens the engine's server-sent event stream for one run
(`main/engine/sse.ts`). If the stream breaks or goes silent for 45 s (the engine sends a
keep-alive every 15 s), it reconnects with `Last-Event-ID`, with backoff from 1 s to 10 s, so no
event is lost or repeated. It ends when the engine sends `end`, or when the run does not exist.
The renderer keeps up to 5,000 events per run and refreshes the run's data at most every 150 ms
while events arrive.

## Approvals and user presence

The engine decides an approval only with the user-presence token (plan section 4, item 5). The
main process holds that token and attaches it to `approvals:decide` only when the request follows
a real activation in the app's window:

- a left mouse button release, Enter pressed, or Space released (what activates a button),
  reported by Electron's `input-event` on that window's `WebContents`;
- within 1.5 s;
- one decision per activation, so one click cannot approve two requests; key repeat does not count.

Script in the page cannot make such an event: `element.click()` and `dispatchEvent()` never
reach the main process. A request without one is refused with `presence_required`, logged, and
never sent to the engine. The decision also carries the hash of the arguments the person saw: if
they changed, the engine refuses it (`args_changed`) and the screen shows the new ones. See
[decision 0004](decisions/0004-user-presence-for-approvals.md) for the limits of this design.

The same grant guards every policy change from Settings and Automations. One more source of
presence exists: a click on the tray's own "Pause automations" (`PresenceGate.nativeMenuClick`).
Electron runs a menu item's handler only for a real click on the menu, and the gate refuses it
while computer use holds input.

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

## Setup

The setup wizard (`#/setup`) installs what local models need, into the data folder, with no
admin rights. A fresh install opens on it. **Set up later** goes to Home, which offers setup
until it is done; Settings and the command palette (**Run setup**) open it again at any time.
The code is in `app/src/main/setup/` (main process) and `app/src/renderer/src/screens/setup.tsx`.

### The steps

1. **Check this computer.** The engine's `GET /v1/doctor`
   ([engine/docs/DOCTOR.md](../engine/docs/DOCTOR.md)) reports the OS, CPU, memory, disk, GPUs,
   any Ollama already running, and the tier.
2. **Choose a plan.** **Recommended** or **Minimal** for the tier, or **Custom** (a model per
   role from the catalog), as [catalog.md](catalog.md) lists them. Then the model server: **AEL's own
   Ollama**, or **my Ollama at …** when one is running. The plan lists each item with its download
   and disk size, licence and whether it is already there, plus the free space on the models
   drive. The models folder can be moved before anything is installed in it.
3. **Install.** One row per step, with progress bars, speed, **Pause**, **Resume** and
   **Cancel**. What finished stays; running setup again continues where it stopped.
4. **Apply the model settings.** The `[models]` section setup would write into the profile's
   `ael.toml`, before and after. Nothing changes until **Apply** is clicked: the write goes
   through `PUT /v1/policy` with a presence grant, like an approval
   ([decision 0004](decisions/0004-user-presence-for-approvals.md)). The section names roles only,
   so workflows keep working when the models change.

| Step | What it does | Skipped when |
|---|---|---|
| `space` | Checks free space for the plan, plus 1 GB to spare, on each drive involved | nothing is missing |
| `ollama-install` | Downloads, checks and unpacks Ollama; picks its port once | the pinned version is there |
| `ollama-start` | Starts AEL's Ollama and waits until it answers | it is running |
| `ollama-check` | (own Ollama) Checks the chosen server answers | never |
| `postgres-install` | Downloads, checks and unpacks PostgreSQL, then adds pgvector | both are there |
| `postgres-init` | `initdb` with SCRAM-SHA-256 and a generated admin password | the cluster exists |
| `postgres-start` | Starts PostgreSQL on a free loopback port | it is running |
| `postgres-database` | Creates the profile's role and database, with the `vector` extension | they exist |
| `model:<name>` | `ollama pull`, then (AEL's Ollama) checks the manifest against the catalog's pins | the model is there and matches |
| `warm` | Loads each model once, so the first real call is not the slow one | every model was warmed |
| `store` | Restarts the engine with PostgreSQL as its run store | the store is PostgreSQL already |

Running setup again with nothing missing skips every step: nothing is downloaded, pulled or
written. CI checks this with real downloads (below).

### Downloads

`download.ts` fetches the Ollama and PostgreSQL archives pinned in `catalog/runtimes.json`, the
Workspace's runtimes, and the optional modules' files ([Modules](#modules)):

- **Allowlisted.** Every hop, redirects included, must be HTTPS to one of these:
  - GitHub release hosts;
  - `nodejs.org/dist/`, for the Workspace's Node.js;
  - for modules, a Hugging Face file at a pinned commit (`huggingface.co/<owner>/<repo>/resolve/<40 hex>/`,
    then its `*.hf.co` CDN, or for a small file the same commit under `/api/resolve-cache/models/`);
  - for modules, a GitHub source archive (`codeload.github.com`).

  URLs with a port or a user name are refused.
- **Resumable.** Bytes go to `<name>.part`; a later attempt continues with an HTTP Range
  request.
- **Checked.** The SHA-256 covers the whole file. A mismatch deletes it, and nothing unchecked
  is unpacked.
- **Unpacked safely.** The system's own `tar` unpacks each archive into a staging folder (bsdtar
  on macOS and Windows, which also reads zip; the modules' archives are tar.gz, which GNU tar on Linux
  reads too). It refuses entries that climb out of the folder.
  The expected files are checked and an install marker is written. Only then is the folder
  renamed into place.

Models come through Ollama's own pull, which checks every blob.

### AEL's own Ollama

- **Binaries:** `<data>/bin/ollama/<version>/`. **Models:** `<data>/models/`, or the folder chosen
  in the wizard.
- **Port:** a free port on 127.0.0.1, chosen at install and kept, because the policy's `[models]`
  URL names it.
- **Environment:** built from scratch rather than inherited. The person's `OLLAMA_*` settings
  and Electron's variables are dropped. Setup then sets:
  - `OLLAMA_HOST=127.0.0.1:<port>` and `OLLAMA_MODELS`;
  - `OLLAMA_NO_CLOUD=1`, which turns off Ollama's cloud models and web search;
  - `HOME` (and `USERPROFILE` on Windows) under `<data>/ollama/home`, where Ollama keeps its key;
  - `CUDA_CACHE_PATH` under `<data>/ollama/cuda-cache`.
- **Lifecycle:** it starts with the app and stops when the app quits. If something already
  answers on its port (say, after a crash), the app uses it. Its output goes to
  `<data>/logs/ollama.log`.

With **my Ollama**, setup pulls into that server and points the policy at it. Its folders and
settings are not touched, and Reset leaves its models alone.

### PostgreSQL

- **Binaries:** PostgreSQL 17 from theseus-rs in `<data>/bin/postgres/<version>/`, with
  pgvector built by CI. **Cluster:** `<data>/pg/data`.
- **Connections:** it listens on 127.0.0.1 only, with no Unix socket, on a free port chosen at
  each start.
- **Roles:** the admin role `ael_admin`, and one role and database per profile, `ael_<profile>`
  (a user id's hyphens become underscores). An account's database is made the first time the
  account opens; if that fails, the account stays on SQLite and the log says why.
  Passwords are random (32 bytes) and stored in `<settings>/secrets.json`, encrypted with
  Electron's `safeStorage`. Where Linux has no keyring, `safeStorage` cannot protect them: the
  file is then only as private as its owner-only permissions, and Settings says so.
- **The engine's store:** the engine gets the profile's URL on its stdin launch line, never in
  arguments or the environment. Both logs mask it.
- **Moving runs over:** on the switch, the engine copies the runs it kept in SQLite
  ([engine/docs/SERVE.md](../engine/docs/SERVE.md#the-profile)).
- **When it fails:** if PostgreSQL will not start, the engine stays on SQLite and setup reports
  why.
- **Backups:** the profile's daily backups hold its runs and memory whichever store it uses,
  copied into SQLite for the archive ([docs/backups.md](backups.md)). There is no `pg_dump`.

### PostgreSQL upgrades

Minor versions (17.x) use the same data format. When an app update pins a newer minor version,
the app keeps starting the installed one (as `setup.json` records it) until setup runs again.
Setup then installs the new binaries next to the old ones, and the cluster opens as it is. A major version (18) needs the
cluster converted. That path is planned and **not built**. The plan:

1. Install the new major's binaries next to the old ones, before anything stops.
2. Back up each profile ([docs/backups.md](backups.md)).
3. Stop the old server and run the new `pg_upgrade --link` into `<data>/pg/data-18`.
4. Start the new server. On success, switch `setup.json` to it and delete the old cluster after
   a week. If the upgrade fails, keep running the old cluster and say so in Settings.

The catalog pins one major version, so a release of the app either keeps it or ships this
upgrade.

### Reset

**Settings > Reset AEL…** deletes everything AEL put on the computer, then the app closes. It
needs a click, like Apply. It stops the engine, Ollama and PostgreSQL, then deletes:

- `bin/`, `pg/`, `ollama/` and `downloads/` in the data folder, and the models folder, but only
  folders that hold AEL's `.ael-owned` marker (AEL writes it in the folders it creates);
- the profiles, the editor's documents, the task threads (and the Assistant's history from before
  M13), computer use's screenshots and the MCP servers' state (`profiles/`, `editor/`, `tasks/`,
  `assistant/`, `computer/`, `mcp/`);
- every file AEL keeps in the settings folder: `setup.json`, the keys, passwords and sign-ins
  (`secrets.json`, `auth.json` after signing out as far as the network allows, `cloud-keys.json`,
  `search-keys.json`, `account-secrets.json`, `integration-secrets.json`,
  `connector-secrets.json`, `linkedin-secrets.json`), and `trusted-publishers.json`, `updates.json`, `computer.json` and
  `background.json`;
- AEL's log files, the cache folder, and a downloaded update (electron-updater's `@aelapp-updater`);
- Electron's own profile, which a small helper deletes after the app has exited.

It also turns off start at login (the OS's login item, or `~/.config/autostart/ael.desktop` on
Linux) and removes the `ael://` registration ([Signing out](#signing-out-and-deleting-the-account)).

Anything else in those folders is listed as kept. Workflow files saved elsewhere, and models in
the person's own Ollama, are not touched. Nothing outside the data, settings and cache folders
is ever deleted. A symbolic link or a junction in a folder Reset deletes is removed as a link, and
what it points to stays. On Windows, Electron's profile is deleted with .NET's `Directory.Delete`,
because Windows PowerShell 5.1's `Remove-Item -Recurse` would follow a junction.

### Setup state

`<settings>/setup.json` records what setup has done:

- the status (`new`, `skipped`, `incomplete` or `ready`);
- the tier, the plan and its roles;
- the Ollama mode, version and port;
- the PostgreSQL version, cluster and databases;
- the installed and warmed models;
- the models folder and the run store.

Folders follow from the data root:

```
<data>/bin/ollama/<version>/            Ollama
<data>/bin/postgres/<version>/<root>/   PostgreSQL, with pgvector
<data>/pg/data/                         the cluster
<data>/ollama/home/, cuda-cache/        HOME and the GPU kernel cache of AEL's Ollama
<data>/models/                          OLLAMA_MODELS (unless another folder was chosen)
<data>/downloads/                       archives while they download
<data>/profiles/<name>/backups/         the profile's backups (docs/backups.md)
<data>/logs/ollama.log, postgres.log    their output
```

## Accounts

Builds with a sign-in service ask the person to sign in before anything else, setup included
(decisions D7 and D12 in the plan; [decision 0007](decisions/0007-accounts-and-sign-in.md)).
Supabase holds the account: an email address and a user id. Everything else stays on the
computer. The code is in `app/src/main/auth/` (main process),
`app/src/renderer/src/screens/sign-in.tsx` and the Account card in Settings.

### Which builds have sign-in

| Build | Sign-in service |
|---|---|
| Packaged | The one built in: `AEL_SUPABASE_URL`, `AEL_SUPABASE_PUBLISHABLE_KEY` and `AEL_SITE_URL` as they were when `pnpm build` ran. CI sets them from the repository variables ([supabase/SETUP.md](../supabase/SETUP.md), step 6) |
| Unpackaged (`pnpm dev`, tests) | The same three variables from the environment when `AEL_SUPABASE_URL` is set (empty turns sign-in off); otherwise the built-in one |
| Neither set | No sign-in. The app runs as before on the `default` profile |

The build stops if the key is a secret key, a `service_role` key or a legacy `anon` key, or if
only half of the settings are given. `scripts/check-package.mjs` also checks that `app.asar`
holds no secret or `service_role` key.

### Signing in

1. The person types their email. The app asks Supabase to email a sign-in link and a code (auth-js
   `signInWithOtp`, PKCE flow). The secret half of the PKCE pair stays in the app.
2. The app opens a loopback listener on `127.0.0.1` with a random port for the link to come back
   to, and keeps it for an hour.
3. The email link goes to Supabase, which sends the browser on with a one-time code:
   - with a website: to `<site>/auth/callback?lb=<port>`, which opens
     `ael://auth/callback?code=...` and offers the loopback address if the link does not open
     the app ([docs/website.md](website.md#the-sign-in-hand-off));
   - without one: straight to `http://127.0.0.1:<port>/auth/callback`.
4. The app swaps the code for a session with its PKCE secret. A code without that secret, or for
   a sign-in this app did not start, does nothing.
5. Or the person types the code from the email (`verifyOtp`). That works from any device once the
   templates in `supabase/templates/` are in place.

An email can be sent again after 60 seconds. A link that is too old or already used comes back
as an error, and the screen says so.

`ael://` links reach the app in three ways:

- on macOS, by `open-url`;
- on Windows and Linux, as an argument to a second instance, which hands it to the first;
- as an argument on the first launch.

Only `ael://auth/callback` with a code or an error is accepted; anything else is ignored.
Packaged apps register the scheme when they send a link:

- **Windows:** for the current user (`HKCU`).
- **macOS:** through the app's `Info.plist`.
- **Linux:** a hidden `ael-url-handler.desktop` in `~/.local/share/applications`, set as the
  `x-scheme-handler/ael` default in `~/.config/mimeapps.list` (the freedesktop location, which
  GIO and KDE read). The app then runs `xdg-mime` too, for desktops with their own store. It uses
  the AppImage path when the app runs from one.

Unpackaged apps register only with `AEL_REGISTER_PROTOCOL=1`. Reset removes the registration.

### Staying signed in (D7)

| When | What happens |
|---|---|
| At start, then every 4 hours | The app asks Supabase to confirm the session (a token refresh). A quick look at `/auth/v1/health` first means being offline is noticed within 5 seconds |
| Supabase cannot be reached | The app keeps working. Settings shows "Offline" and when the service was last reached |
| 7 days left | A banner says how many days are left. Settings has Check now |
| 30 days with no confirmation | The account's profile closes: the engine stops, and the sign-in screen offers Check now. The first confirmation opens it again with everything in place |
| Supabase refuses the session | The person is signed out (revoked elsewhere, or the account was deleted). Local data stays |

Tokens are kept in `<settings>/auth.json`, encrypted with Electron's `safeStorage` and owner-only,
like the database passwords ([PostgreSQL](#postgresql)). Where Linux has no keyring, the sign-in
screen and Settings say the file is not protected by one. The renderer never sees a token. The
IPC answers carry only the account's email, its user id, dates and the connection state.

### Profiles

Each account has its own profile, named by its Supabase user id:

- the engine runs with `--profile <user id>` (runs, checkpoints and approvals);
- the editor keeps its documents in `<data>/profiles/<user id>/editor/`;
- with PostgreSQL, each account gets its own role and database the first time it opens.

Switching accounts stops the engine, opens the new profile and reloads the window, so nothing
from the previous account stays on screen. Data made in the `default` profile before sign-in
existed stays there. It is not moved into an account.

### Signing out and deleting the account

- **Sign out** (Settings): ends this computer's session with Supabase, if it can be reached, and
  forgets the tokens. The profile stays on the computer for the next sign-in.
- **Delete my account** (Settings): needs a real click, like approvals, and the account's email typed
  out. The app calls the `delete-account` Edge Function (`supabase/functions/`), which deletes the
  caller's own Supabase user. The local profile stays until Reset. If the function is not
  deployed, the app says so.
- **Reset** also signs out (best effort, 3 seconds), removes the `ael://` registration and
  deletes `auth.json`.

## Data folders

`app/src/main/paths.ts`, following the plan's section 5.3:

| OS | Data folder (engine profiles, logs, runtimes, models, modules) | Settings | Cache |
|---|---|---|---|
| macOS | `~/Library/Application Support/AEL` | the same folder | `~/Library/Caches/AEL` |
| Windows | `%LOCALAPPDATA%\AEL` | `%APPDATA%\AEL` | `%LOCALAPPDATA%\AEL\Cache` |
| Linux | `$XDG_DATA_HOME/ael` (`~/.local/share/ael`) | `$XDG_CONFIG_HOME/ael` (`~/.config/ael`) | `$XDG_CACHE_HOME/ael` (`~/.cache/ael`) |
| `AEL_DATA_DIR` set | that folder | `<it>/settings` | `<it>/cache` |

Electron's own profile goes in `<settings>/electron`. With sign-in, each account's engine profile
is `<data folder>/profiles/<user id>`, and its editor documents and drafts are in
`<data folder>/profiles/<user id>/editor/` ([Accounts](#profiles)). Without sign-in, the profile is
`<data folder>/profiles/default` and the editor uses `<data folder>/editor/`. The sign-in tokens
are in `<settings>/auth.json`, the cloud model keys in `<settings>/cloud-keys.json`, the web search keys in `<settings>/search-keys.json`, and the accounts' passwords and sign-ins in `<settings>/account-secrets.json`. The engine keeps the do-not-mail list and the day's send counts next to the policy, in `<profile>/.ael/mail/`. Each
profile also has `workspace/` (recent folders, the coding agent's conversations, the editor's
secrets) and `cloud.json` (the roles' lines from before a switch to a cloud model). The
Workspace runtimes are in `<data folder>/runtimes/`. Installed packs are in `<profile>/packs/<id>/`
and the packs' tables in `<profile>/.ael/tables.sqlite3`. The task threads are in
`tasks/threads.json` next to `editor/` (the Assistant's history from before M13 stays in
`assistant/history.json`). The trusted publishers are in
`<settings>/trusted-publishers.json`, and the LinkedIn client ID and sign-in in
`<settings>/linkedin-secrets.json` (encrypted with the OS keychain). Computer use keeps its screenshots in
`<data folder>/computer/shots/`, its retention setting in `<settings>/computer.json`, and its
action log in `logs/computer.log`. Whether AEL checks for updates by itself is in
`<settings>/updates.json`; a downloaded update waits in the user's cache folder, in electron-updater's
`@aelapp-updater/` (`~/.cache`, `~/Library/Caches` or `%LOCALAPPDATA%`). The optional modules are in `<data folder>/modules/`: each module's
version folder, models, working files and server log, plus Python and uv for modules in `.runtime/`
([docs/modules.md](modules.md), "Folders"). Reset removes them with the rest.

## Uninstalling

The owner's decision for M10 ([decision 0018](decisions/0018-m10-hardening.md)): uninstalling removes
everything AEL registered, and keeps the person's data unless they choose otherwise.

| | Windows | macOS | Linux |
|---|---|---|---|
| Remove the app | Settings > Apps > AEL > Uninstall | move AEL.app to the Bin | delete the AppImage, or `sudo apt remove ael` |
| Start at login | the uninstaller removes it | Reset turns it off; after deleting AEL.app first, System Settings > General > Login Items | Reset removes the autostart entry; once the program is gone the desktop skips it (`TryExec`) |
| The `ael://` link handler | the uninstaller removes it | goes with the app (it is declared in AEL.app) | Reset removes it; once the program is gone desktops ignore it (`TryExec`) |
| Shortcuts | the uninstaller removes the Start menu and desktop shortcuts | none | the deb's menu entry goes with the package; the AppImage makes none |
| The cache and a downloaded update | the uninstaller removes them | Reset | Reset |
| The data and settings | the uninstaller asks, and keeps them unless the person says Yes | Reset | Reset |

**On Windows** the uninstaller (`packaging/installer.nsh`) does this for the person's own account.
When a person starts it, it asks:

> Also delete your AEL data? Your profiles, workflows, run history, backups, models, logs and
> settings (N MB) are in: %LOCALAPPDATA%\AEL, %APPDATA%\AEL. Choose No to keep them: installing AEL
> again finds them.

No is the default. A silent uninstall (`"Uninstall AEL.exe" /S`) keeps the data, and
`/S --delete-app-data` deletes it. An update runs the old uninstaller with `--updated`, which
keeps everything, the login item included. The uninstaller removes a login item or a link handler
only if it starts `AEL.exe` from the folder being uninstalled. Another program's entries stay.
Deleting the data removes a junction or symbolic link inside it, but not what it points to: a
models folder moved to another drive through a junction keeps its files there. If
`%LOCALAPPDATA%\AEL` itself is a link, only the link is removed. (NSIS's own `RMDir /r` follows
junctions, so the uninstaller deletes with `rd /s` instead. The Windows installer check in CI
proves both cases.) Reset is careful in the same way on every system.

**On macOS and Linux** there is no uninstaller. **Settings > Reset AEL…** ([Reset](#reset)) removes
AEL's data, its settings and what it registered, then closes the app. After that, delete the app.
To keep the data, delete only the app: installing AEL again finds the data. A data folder chosen
with `AEL_DATA_DIR` is never deleted by an uninstaller. Reset removes only what AEL made in it.

## Packaging and fuses

`app/scripts/package.mjs` builds the app with electron-builder for `linux-x64`, `win-x64`, `mac-x64`
or `mac-arm64`: an unpacked folder, or with `--installers` the installers people download
([RELEASING.md](RELEASING.md)):

| Target | Installers |
|---|---|
| `win-x64` | `AEL-<version>-win-x64.exe` (NSIS, per user into `%LOCALAPPDATA%\Programs\AEL`, no administrator rights, Start menu and desktop shortcuts) and `AEL-<version>-win-x64.zip` (portable) |
| `mac-x64`, `mac-arm64` | `AEL-<version>-mac-<arch>.dmg` and `.zip` (the zip is what updates download) |
| `linux-x64` | `AEL-<version>-linux-x64.AppImage` (electron-builder's static runtime, no libfuse2 needed), `.deb` (installs to `/opt/AEL` with an AppArmor profile for Chromium's sandbox) and `.tar.gz` |

The app code goes into `app.asar`, and the engine bundle into `resources/engine` (on macOS,
`AEL.app/Contents/Resources/engine`), next to the editor bundle, pgvector, the packs and the module
manifests. The app ships no `node_modules`: everything is bundled at build time. Every build also gets
`resources/build.json` (version, target, commit, engine version, how it was signed) and
`resources/notices/`: `THIRD_PARTY_NOTICES.txt` (every bundled component with its licence text, and what
AEL downloads on request) and `sbom.cdx.json` (the same as a CycloneDX 1.6 SBOM), written by
`app/scripts/notices.mjs`. Settings → About opens the notices. electron-builder keeps Electron's
`LICENSE.electron.txt` and Chromium's `LICENSES.chromium.html` next to the program on Windows and Linux,
and in `AEL.app/Contents/Resources` on macOS.
The icon is `app/packaging/icon.svg`, rendered to PNGs by `app/scripts/render-icon.mjs`.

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

Unsigned macOS builds are signed ad hoc after the fuses are flipped, which Apple Silicon needs to
run them at all. Gatekeeper still treats them as unsigned. With a Developer ID (release tags, once the
owner adds the secrets: [RELEASING.md](RELEASING.md#signing)), electron-builder signs every Mach-O
inside, the bundled Python and Node.js included, with the hardened runtime, and notarises the app.

Because the inspect fuse is off, Playwright cannot drive a packaged app. The end-to-end tests run
the unpacked build, and `check-package.mjs --launch` checks the packaged one from outside: it
starts it, waits for the bundled engine in the log, kills the app, and checks that the engine
exits. A build with sign-in starts no engine until someone signs in, so there it checks that the app
starts and waits. `check-installers.mjs` checks the installers ([RELEASING.md](RELEASING.md#what-ci-checks)).

Sizes, linux-x64 (local build):

| Part | Size |
|---|---|
| Electron and Chromium | 267 MB (the `ael` executable is 225 MB of it) |
| Engine bundle (`resources/engine`) | 79 MB |
| App code (`app.asar`) | 2.1 MB (the renderer bundle is 1.3 MB minified, of which about 0.4 MB came with the editor, plus fonts and the licence texts) |
| Total, unpacked | 348 MB |
| `.tar.gz` | 144 MB |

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
| electron-updater | 6.8.11 (bundled into the main process with builder-util-runtime, fs-extra, js-yaml, semver, sax and others, all listed in the notices) | MIT |
| @electron/fuses | 2.1.3 | MIT |
| React, React DOM | 19.3.1 | MIT |
| @vitejs/plugin-react | 6.3.1 | MIT |
| zod | 4.6.7 | MIT |
| @supabase/auth-js | 2.121.0 (its one dependency: tslib, 0BSD) | MIT |
| TypeScript | 7.1.2 | Apache-2.0 |
| vitest | 5.1.2 | MIT |
| @playwright/test | 1.66.1 | Apache-2.0 |
| tailwindcss, @tailwindcss/vite | 4.3.5 | MIT |
| radix-ui | 1.9.1 | MIT |
| lucide-react | 1.94.0 | ISC |
| cmdk | 1.1.1 | MIT |
| @tanstack/react-query | 5.108.9 | MIT |
| @tanstack/react-router | 1.171.0 | MIT |
| zustand | 5.1.0 | MIT |
| @xyflow/react (React Flow) | 13.1.0 | MIT |
| clsx | 2.1.1 | MIT |
| tailwind-merge | 3.7.3 | MIT |
| @fontsource-variable/inter | 5.3.2 | OFL-1.1 |
| @fontsource-variable/jetbrains-mono | 5.3.1 | OFL-1.1 |
| @codemirror/state, view, language, commands, search, lint, autocomplete | 6.7.6, 6.44.3, 6.13.1, 6.11.2, 6.7.3, 6.9.8, 6.20.4 | MIT |
| @lezer/highlight | 1.2.5 | MIT |

Everything the app bundles is listed with its licence text in `third-party-licenses.md`, written
next to each bundle by the build and shown in Settings > About. React Flow's attribution link is
hidden in the graph, because links out of the app cannot open; it is credited in About instead.

Node.js for development is 26.15.1 LTS (`.node-version`, the same pin as `scripts/bootstrap-dev.sh`),
and pnpm is 12.30.1 (`packageManager` in `package.json`). pnpm runs no dependency install scripts
except those allowed in `pnpm-workspace.yaml` (none are; electron-winstaller's is denied). Its
release-age check flags versions published very recently by adding them to
`minimumReleaseAgeExclude`; that list is empty here. @vitejs/plugin-react is pinned to 6.3.1
because 6.4.0 came out on the day this was written, and for the same reason lucide-react is at
1.94.0, zustand at 5.1.0, and @codemirror/view at 6.44.3 (6.44.4 came out on 2026-12-22).

`@tanstack/react-router` ships instructions for AI coding agents ("skills"). The
`permissions` entry in `pnpm-workspace.yaml` turns them off: third-party packages do not get to
instruct the agents working on this repository.

## Tests

- **Unit tests** (`app/tests/unit/`, vitest) cover the IPC contract, the presence gate, the engine
  client, the event stream parser and reconnects, the view mappers, expression printing, the graph
  layout, formatting, event descriptions, the packaging scripts' arguments, the editor's documents
  and drafts, the run form's input reading, and (in `tests/unit/renderer/`, type-checked with the
  browser's types) the AEL tokenizer, diagnostic positions and completion. The engine answers they
  read (`tests/unit/fixtures/engine/`) were recorded from a real `ael serve`.
  `tests/unit/setup/` covers setup piece by piece, with fakes for the network, Ollama and
  PostgreSQL. The pieces: the downloader, archives, catalogs, Ollama, PostgreSQL, the installer,
  secrets, state, Reset, the policy section, the IPC handlers, and the setup manager's plans,
  installs, second runs, pauses, failures, policy change, services and Reset.
  `tests/unit/minisign.test.ts` checks BLAKE2b-512 against RFC 7693 and Node's crypto, and the
  minisign verifier against signatures made by minisign 2.0.1 itself
  (`tests/unit/fixtures/minisign/`: a public key, a signature of a pack manifest, a legacy one).
  `packs.test.ts` covers import, grants and their refusals, signatures, update, removal and
  orphaned grants against a fake engine; `tasks.test.ts`, `linkedin.test.ts` and
  `desktop.test.ts` cover the Tasks screen's main process (drafting, attachments only from the
  dialogs, start grants, the cloud choice, messages, follow-ups, answers and credential cards, the
  Assistant's history moved), the LinkedIn sign-in and token answers, and the desktop jobs;
  `task-progress.test.ts` covers the blocks, phases and form answers the Tasks screen shows. `modules.test.ts` installs a module end to end against a fake engine, a fake uv and a fake
  downloader: the plan's checks and refusals, the runtimes, uv's arguments and environment, archives,
  verified model files, a second install that downloads and runs nothing, a changed file hashed
  again, a new version replacing the old, cancelling, removal, and the presence checks.
  `tests/integration/modules.test.ts` does real installs with the real engine and real downloads, so it
  runs only when asked (`AEL_MODULES_TEST=1`, [docs/modules.md](modules.md), "Tests"). CI's `modules`
  job runs it.
  `tests/unit/auth/` runs the real auth-js client against a fake Supabase
  (`tests/support/fake-supabase.ts`): links by loopback, website and `ael://`, codes, refused
  and stale callbacks, offline starts, the 30 days, revoked sessions, sign-out on and offline,
  deleting the account, and Reset. It also covers the delete-account Edge Function's logic.
  `updates.test.ts` covers how each kind of install updates, version order, GitHub's answer (drafts,
  prereleases, odd tags, plain-text notes), what electron-updater's session may reach, the check,
  the 6-hour timer and its setting, download, install after a clean stop, and the presence checks,
  with a fake GitHub and a fake electron-updater. `packaging.test.ts` covers the signing plan, the
  installer names, the size budget, the licence texts' pinned hashes, the notices and SBOM, the update
  files, and the draft release's merged `latest-mac.yml`, `SHA256SUMS` and notes.
- **End-to-end tests** (`app/tests/e2e/`, Playwright driving Electron) run the built app against
  the real engine. `app.spec.ts` covers the shell and the supervisor. `screens.spec.ts` runs
  `triage_invoices` on a demo profile, waits for its approval, clicks Approve and checks that the
  run finishes; it also checks that decisions without a real click are refused, denies one from
  the keyboard, and goes through Tools, Settings and the command palette. `editor.spec.ts` opens a
  workflow, breaks it and fixes it with the hint's fix, saves it, and runs it for real from the
  editor, with the approval clicked; it dry-runs a new workflow, checks that its draft survives
  a restart, and saves it with Save as. Native dialogs are answered by stubs in the main process.
  `setup.spec.ts` starts from a fresh data folder:
  - it scans the computer with the real engine and installs a plan into a fake "own Ollama"
    (`tests/e2e/fixtures/fake-ollama.ts`), holding the download half-way;
  - it checks that Apply is refused without a click, then applies;
  - it runs setup again (nothing is pulled and the policy is unchanged), then resets and waits
    until the data folder is gone;
  - it also checks that **Set up later** stays on Home.

  `workspace.spec.ts` opens a folder in the editor (AEL's checks, a terminal, git, the theme, Open
  in AEL); starts a dev server in the terminal and finds it in Servers, previews it, shows its
  output and stops it; and runs the coding agent against a scripted model: Let the agent work,
  an edit approved from its diff in the panel and another on the Approvals screen, a command
  always allowed and then run without asking, and the result. `cloud.spec.ts` saves an
  Anthropic key, switches `coder` to Claude Opus 5.5, checks the banner on two screens, the
  policy line and that the engine has the key, refuses to remove a key in use, and switches
  back. It makes no request outside the computer: the engine's HTTPS proxy is a closed local port.
  `memory.spec.ts` checks that adding a folder needs a click, adds one with three files (two
  indexed, one skipped), searches, edits and deletes an item, deletes a file and sees its items
  go, stops watching and deletes the collection. The fake Ollama makes word-count embeddings, so
  a search finds the right text. `search.spec.ts` runs a searching workflow without a provider
  (refused: no grant), saves a Brave key and chooses Brave (the policy's table and grant, the
  banner, never the key), refuses to remove the key in use, chooses a fake SearXNG on loopback and
  runs the workflow against it for real, then turns search off and checks the policy is as it was.
  No search leaves the computer: no workflow runs while Brave is the provider.
  `accounts.spec.ts` adds an IMAP account against the engine's own fake IMAP and SMTP servers
  on loopback (`tests/e2e/fixtures/fake_mail_server.py`): a new account is not saved without its
  password, which then reaches neither the policy, the page nor the log. It lowers the daily cap
  and sets the postal address, runs a workflow whose message waits for approval with its
  recipient, subject, text and what is left of the cap, approves it, and checks what the SMTP
  server got (no footer on an ordinary message). A workflow adds an address to the do-not-mail
  list; Settings shows it, a send to it is refused, and Allow again takes it off. Removing the
  account takes its table, grants and password.
  `integrations.spec.ts` saves an API key, which reaches neither the policy nor the page; a
  workflow's `http.request` to an API on loopback carries it in the key's header, and the run's
  record does not. It adds the engine's fake MCP server as a program, checks it (drift), syncs it,
  classifies two tools, and signs in to an HTTP server through a fake OAuth authorization server
  on loopback, with the browser stubbed (`tests/unit/fixtures/fake-as.ts`). It adds DeepWiki from
  AEL's list (nothing is contacted until a sync), then removes the servers and the key.
  `connectors.spec.ts` connects a GitHub account with a token, which reaches neither the policy
  nor the page, and checks its table and grant. It connects QuickBooks with a developer app: the
  redirect address, the registration page, and a sign-in the stubbed browser cancels at once, so no
  service is contacted. It disconnects GitHub, saves an API key that commands get as
  `GITHUB_TOKEN`, and opens GitHub's group on the Tools screen.
  `automations.spec.ts` saves a schedule with a fixed input and runs it now; saves a webhook, whose
  token is shown once and kept as its SHA-256, and calls it from the test with a wrong token (401)
  and the right one (202, the run gets the body's input); edits the workflow file, so both wait
  until confirmed again; turns one off, pauses and resumes, and removes them. It does not tick
  "Start AEL when I log in", which would add a real login item.
  `browser.spec.ts` renders a page from a local site that tries what pages try: a cross-origin
  frame, a worker, a service worker, a WebSocket, POSTs, a beacon, a redirect out of the grant,
  `print()`, `alert()`, a pop-up and WebRTC. Only the `/ok/` paths are granted, and the site's own
  log shows that nothing else was asked for. It also checks a page that redirects out of the grant
  (refused), one that never answers (timed out), and that the next page renders.
  `computer.spec.ts` runs only on Linux with `AEL_E2E_COMPUTER=1`, in an X11 session whose
  accessibility switch is on (CI: `xvfb-run` inside `dbus-run-session`). A second Electron app
  (`tests/e2e/fixtures/computer-target/`) shows an invoice form and logs every click and key that
  reaches it. One workflow looks at it: the session is asked once, with its card, and the
  elements come back. Another clicks the email field, types an address, saves, and clicks
  Delete invoice: the session is asked once, only Delete asks again (its card shows the crop),
  the target app saw trusted events with the right text, and the log has the text's length but
  not the text. A third run is stopped from Settings while it waits: its session ends, the run is
  cancelled, the overlay goes, and nothing more reaches the target.

  `modules.spec.ts` checks the Modules screen: the four modules, the OCR module's fit on each OS,
  the ComfyUI models with the two marked not verified, a licence button opening its page (stubbed),
  an installed Voice module that keeps a model only when asked, and Remove with its confirmation.

  `updates.spec.ts` points the update check at a loopback server standing in for GitHub's releases
  API: Check now finds a newer release, the request carries only `User-Agent: AEL/<version>`, the
  notes stay plain text, the rail says so and leads to the card, Open the download page opens the
  page built from the version (stubbed), a script without a click is refused, and turning automatic
  checks off is kept. The unpacked build counts as the copy that cannot replace itself on each system.

  `packs.spec.ts` grants and installs the built-in Lead magnets pack (its folder picked with the
  stubbed dialog, the policy's `[packs.lead_magnets]` checked), runs its tests and a dry run with a
  prompt input, installs Automation starters with nothing granted and sets up a suggested
  automation from it, imports a signed copy (an unknown key, a wrong key refused, the right key
  trusted, then removed), edits, copies, exports and empties a table, and removes the pack and its
  grant. `tasks.spec.ts` plans a task in blocks with a scripted model, starts it with the keyboard,
  answers its question in the thread while a message waits for its next turn, checks the result, the
  message read at that turn and a follow-up answered from the record, sends one that becomes a new
  task, opens the run, follows an old `#/assistant` link and deletes the thread. `linkedin.spec.ts` saves a client ID and checks the authorization address
  the sign-in opens (the browser stubbed), then cancels it. `export.spec.ts` prints a PDF through
  the app.
  `auth.spec.ts` runs against the fake Supabase. It signs in by the loopback link, signs out,
  and signs in as a second account by the code, checking that each account has its own profile
  and documents. It hands a link to a second instance as `ael://`, restarts offline, checks
  Check now, and deletes the account. It also checks that deleting needs a real click. On Linux
  with `gio`, it goes the whole way:
  - the app registers itself as the `ael://` handler, in throwaway XDG folders;
  - the website's hand-off code turns the email link into an `ael://` link;
  - `gio open` starts AEL with it, as a browser would.

  The other specs run with sign-in off.
- **Real provisioning** (`tests/integration/provision.test.ts`, the `provision` CI job on Linux,
  Windows and Intel macOS) downloads the pinned Ollama and PostgreSQL, adds pgvector, pulls and
  checks the smallest model, and runs setup twice. It then stops and starts the services and
  resets. Run it with `AEL_PROVISION_TEST=1 pnpm exec vitest run -c
  vitest.integration.config.mts` in `app/`, with pgvector in `app/build/pgvector`. It downloads
  about 2.5 GB, or 0.9 GB on macOS.
- Every end-to-end test fails if the app reports a Content-Security-Policy violation.
- The end-to-end tests wrap the engine in `tests/e2e/fixtures/engine_tap.py`, which tells the
  test the engine's address and app token so it can start runs like another client. It never
  passes on the presence token, so the tests can decide an approval only by clicking in the app.
- Each screen is captured in light and dark (`app/test-results/screenshots/`, uploaded by CI).

## Not built yet

- In the editor: a file chooser for `Path` inputs (type the path, relative to the working
  folder), watching open files for changes made elsewhere, and hovers, go-to-definition and
  formatting. The Workspace (M5) is the full editor.
- Editing the policy in Settings: it shows the policy read-only. The app changes it only through
  its own buttons, each a presence-checked change: setup's Apply, the coding agent's folder and
  command rules, the cloud provider switch, the web search provider (with its one `web.search`
  grant), the accounts and their grants, the mail settings, API keys, MCP servers and their grants, automations, the packs' grants, and Memory's watched folders. Other grants in `[permissions]`, such as `memory.read`
  or `web.fetch`, are edited in the file.
- In Modules ([decision 0016](decisions/0016-modules.md), "Not built in M8"): AMD and Intel GPUs
  (they run the CPU variant), a token for the ComfyUI server, the Gemma terms link on the LTX-2.3
  card, a setting for ComfyUI's idle stop, and real ComfyUI installs on Windows and Apple Silicon. The
  Wan 2.2 14B GGUF and LTX-2.3 models are offered but have never run.
- Importing into memory from the Memory screen (other than by watching a folder).
- Mail, calendars, contacts and notes: tested against fake servers only. Real Gmail, Outlook.com
  and Microsoft 365, iCloud and Fastmail accounts, and real Google and Microsoft sign-ins, are not
  tried yet ([decision 0013](decisions/0013-personal-data.md)). Messages go without attachments,
  and CalDAV and CardDAV accounts take only a password (no OAuth).
- In computer use: end-to-end tests on Windows and macOS, and a run on a real Wayland desktop
  ([decision 0024](decisions/0024-m15-browser-and-computer-use.md), items 9 and 14); opening apps on
  Wayland.
- An OpenAI-compatible provider in Settings (the engine supports one through the policy), and a
  setting for the coding agent's containers.
- A cloud role per workspace: a role switched to a cloud model serves every workspace and run of
  the profile ([decision 0008](decisions/0008-coding-agent-d9.md), 9).
- "Approve similar requests": the engine has no such rule yet, so each request is decided on its own.
- A main-process egress allowlist and the Network activity panel (plan section 4, item 1). Today
  only renderer requests are restricted; the main process itself calls only the engine on loopback.
- Settings persistence and window state.
- MCP servers and automations: tested against fakes only. Real sign-ins with the OAuth servers in
  [AEL's list](catalog.md#mcp-servers) are not tried yet, AEL's client document needs ael.run
  deployed, and the tray, the login item and the notifications are not tested on a real desktop of
  each OS. A Linux desktop without a tray shows no icon: closing the window still hides it while
  automations are on, and starting AEL again brings it back.
- Packs: publishing them on ael.run, AEL's own publisher key, update checks for imported packs,
  and packs that bring saved tools, MCP servers or automations (automations are only suggested).
  A pack's prompts are changed per run, not edited in place.
- LinkedIn: tested against a fake API only. A real sign-in needs LinkedIn to turn on PKCE for the
  app, and there is no token refresh (LinkedIn offers it only to some partners): the person signs
  in again after 60 days.
- Accounts:
  - sign-in with a password, Google or GitHub (D12 chose email links only);
  - a passphrase for the sign-in tokens where Linux has no keyring;
  - CAPTCHA ([decision 0007](decisions/0007-accounts-and-sign-in.md));
  - moving `default` profile data into an account.
- Signing and notarisation with real certificates: wired, and off until the owner adds the secrets
  ([RELEASING.md](RELEASING.md#signing)). Until then macOS and Windows warn before the first launch,
  and the macOS app does not update itself.
- Killing the engine's own child processes (MCP servers, the code sandbox) when the engine is
  killed hard. A graceful stop lets the engine end them itself.
- In setup:
  - the PostgreSQL major-version upgrade ([above](#postgresql-upgrades));
  - a passphrase for the database passwords where Linux has no keyring (plan section 5.3).
    Settings says when they are not protected by a keyring;
  - moving the models folder once models are in it.
- After a crash, AEL's PostgreSQL (and on some systems its Ollama) keeps running until AEL starts
  again. It then stops the old PostgreSQL and starts it afresh, and reuses an Ollama that
  answers on its port.
