# 0014. Integrations and triggers: http.request, MCP over HTTP with OAuth, a curated MCP list, automations in the background (M6e)

- Status: items 5, 7, 9 and 13 decided by the owner (2026-12-24): a curated list of MCP servers as
  well as the person's own; MCP over HTTP with both token headers and OAuth; missed schedules are
  skipped and shown; with an automation on, closing the window keeps AEL in the tray. The other
  items are proposed: the agent chose them, from the plan's M6e and the facts below, for the owner
  to confirm. Built in M6e; see "As built" for what differs and what is newly proposed.
- Date: 2026-12-24

## Context

The plan's M6e asks for an MCP catalogue UI over the engine's MCP bridge (add, sync, review
permissions, schema pin), MCP over HTTP, `http.request` with URL grants (effect external), triggers
(cron, folder watch, a local webhook on 127.0.0.1 with a token, IMAP IDLE), and a background mode
(a tray icon and an optional launch-at-login item) so automations run while the window is closed.

What the engine has today: MCP over stdio only, speaking protocol `2025-06-18` with `initialize`
([engine/docs/MCP.md](../../engine/docs/MCP.md)); `web.fetch` with URL grants and a resolver that
refuses private addresses; `ael watch` and the memory watches, which poll folders.

What MCP says now (read 2026-12-24,
[versioning](https://modelcontextprotocol.io/specification/versioning)): the current revision is
**2026-07-28**. It has no `initialize` handshake and no sessions: every request carries
`_meta["io.modelcontextprotocol/protocolVersion"]` and `clientCapabilities`, servers implement
`server/discover`, and Streamable HTTP POSTs carry `MCP-Protocol-Version`, `Mcp-Method` and, for
`tools/call`, `Mcp-Name` ([Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
[stdio](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio)). Servers
of 2025-11-25 and earlier still use `initialize`, and over HTTP an `Mcp-Session-Id`
([2025-11-25 transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)).
A client for both probes with `server/discover` and falls back to `initialize` on any other answer.
Authorization ([2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)):
protected resource metadata (RFC 9728) found from the 401's `resource_metadata` or well-known paths;
authorization server metadata by RFC 8414 or OpenID discovery, with the issuer checked; client
registration by a pre-registered client, then a Client ID Metadata Document, then Dynamic Client
Registration (now deprecated); PKCE with S256, refused when the server does not list it; the
`resource` parameter (RFC 8707) in both requests; scopes from the challenge, else all
`scopes_supported`; `insufficient_scope` (403) asks again with the union of scopes; `iss` checked
(RFC 9207) when the server says it sends it.

## Decision

1. **`http.request`** calls one HTTP API: GET, HEAD, POST, PUT, PATCH or DELETE, with headers, a
   query, and a JSON or text body (at most 1 MiB). Its scope is `web.request`, so grants are URL
   patterns like `web.fetch`'s (`api.example.com`, `https://api.example.com/v1`). Effect `external`;
   it is never retried. Redirects are followed for GET and HEAD only, and only to granted URLs.
   Private and local addresses are refused unless the policy sets `web.allow_private`, as for
   `web.fetch`. Workflows cannot set `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`
   or `Proxy-*`. The answer has the status, the headers, the text (or the parsed JSON) up to
   `web.max_bytes`, and whether it was cut. robots.txt is not read: it is for crawlers, and an API
   call goes only where a grant names it; the API's terms are the person's to keep.
2. **API keys never pass through a workflow.** `[keys.<name>]` in the policy says where a key may go
   (`urls`, URL patterns) and how it is sent (`header`, default `Authorization`; `prefix`, default
   `Bearer `). The key itself is `AEL_APIKEY_<NAME>` in the engine's environment (not `AEL_KEY_`,
   which the web search providers already use), set by the app from its encrypted store (Settings →
   API keys). The engine adds the header to an `http.request` or an MCP request whose URL the key's
   `urls` cover; when several keys cover it, the workflow names one with `key`. A workflow, a run
   record, a log and the planner never see the key itself.
3. **MCP speaks both eras, over stdio and HTTP.** The client sends `server/discover` first and
   speaks 2026-07-28 (per-request `_meta`, the HTTP headers above, `x-mcp-header` parameters
   mirrored as `Mcp-Param-*`); on any other answer it falls back to `initialize` with 2025-11-25,
   and over HTTP keeps the `Mcp-Session-Id`, starts again on a 404 and sends DELETE when done. It
   declares no client capabilities: a tool that needs sampling, elicitation or roots fails with
   `McpUnsupported`. Pinned schemas and drift checks work as before.
4. **An HTTP server is `[mcp.servers.<name>] url = "https://…"`**, with `key = "<name>"` (item 2)
   or `oauth = true` (item 5). Plain `http` only to loopback. Requests go straight to the server
   (no redirects followed). A server that is not on this computer counts as data leaving it: the
   app's banner names it while the policy has it.
5. **MCP OAuth in the app** (owner, 2026-12-24: in M6e). The app follows the 2026-07-28 rules
   above, in the system browser with a loopback redirect and PKCE, like M6d's Google and Microsoft
   sign-ins. Client registration in this order: a client ID the person enters; AEL's Client ID
   Metadata Document at `https://ael.run/mcp/client.json` (served by the website once it is
   deployed) when the server supports those; Dynamic Client Registration with
   `application_type: "native"`. The app keeps the refresh token; the engine asks it for an access
   token for each call over the same job stream as M6d's accounts (`kind: "mcp"`), and asks for a
   fresh one after a 401. A 403 `insufficient_scope` says to sign in again, and that sign-in asks
   for the union of scopes.
6. **Adding a server, syncing it and choosing each tool's effect** happen in Settings → MCP servers,
   each a presence-checked policy change (`[mcp.servers.<name>]`, its `effects`, the `mcp.<name>`
   grant). Sync writes the pinned manifest as `ael mcp sync` does; the card shows each tool's
   effect, whether its schema drifted, and when it was synced.
7. **A curated list of MCP servers** (owner, 2026-12-24) ships with the app. Each entry names the
   publisher, the source, the licence and the transport. A remote entry is a URL and a sign-in. A
   local entry is a package with a pinned version, an integrity hash and a size. It is installed on
   first use into `<data>/mcp/<name>/` with the app's own Node or uv, after a prompt that shows
   the size, the source and the licence, and with install scripts off. Choosing an entry only fills
   the add form: adding is still the person's policy change, and every tool is `external` until
   they review it. The list is checked in CI (pins, licences, reachable sources), and changes only
   with an app release.
8. **Triggers are `[[triggers]]` tables in the policy**, like `[[memory.watch]]`, so they change only
   through PUT /v1/policy with the presence token. Each names a workflow file, its SHA-256 at the
   time the person saved the trigger, the workflow in it, fixed inputs, whether it is on, and one
   of `schedule`, `folder`, `webhook` or `mail`. If the file's content changes, the trigger stops
   and Automations asks the person to confirm it again. A triggered run is an ordinary run under
   the policy's grants and approvals, started by `trigger:<name>`. One run per trigger at a time;
   a trigger that fires while its run is busy is recorded as skipped. Triggers fire only while
   `ael serve` runs.
9. **Schedules** are five-field cron expressions in local time. Times missed while AEL was not
   running are skipped and shown as missed (owner, 2026-12-24). A time that a clock change skips
   does not run; a time that repeats runs once.
10. **Folder triggers** reuse `ael watch`'s poller: a file that stopped changing starts one run with
    its path as the named input; the same content does not start another.
11. **Webhooks** listen on `127.0.0.1` only, on `[webhooks] port` (default 47100; TOML cannot have a
    `[triggers]` table next to `[[triggers]]`), and only while a webhook trigger is on.
    `POST /hooks/<name>` with `Authorization: Bearer <token>`, a token of 256 random bits per trigger
    that the app makes and shows once; the policy keeps only its SHA-256 (`token_sha256`), so no
    secret is stored and a new token needs no engine restart. A request with an `Origin`
    header is refused, so a web page cannot fire one. The body is a JSON object of at most 64 KiB
    whose keys must be the workflow's inputs. The answer is 202 with the run id, or 429 while the
    trigger's run is busy.
12. **Mail triggers** watch one folder of an account from M6d: IMAP IDLE for IMAP accounts (re-issued
    every 25 minutes, RFC 2177), and a check every 2 minutes for Google and Microsoft. Each message
    that arrives after the trigger is turned on starts one run with its id as the named input. AEL
    does not mark it read.
13. **Background mode** (owner, 2026-12-24): while any trigger is on, closing the window keeps AEL
    running in the tray or menu bar, without asking. The first time, a notification says so; the
    tray menu has Open AEL, Pause automations and Quit. "Start AEL when I log in" is a separate
    switch, off by default: a login item on macOS and Windows, and an XDG autostart file in
    `~/.config/autostart` on Linux, written only when the person turns it on. On a Linux desktop
    without a tray, starting AEL again brings the window back. A triggered run that waits for an
    approval, or fails, shows a system notification; clicking it opens the run.

## As built (2026-12-25)

Built as decided above, except where this section says otherwise. Items marked *proposed* are new and
are for the owner to confirm.

- **Item 7, installing a local server.** The list pins the whole package tree, not just the top
  package: `catalog/mcp.json` holds, for each local entry, every package of its npm lock (path,
  version, registry URL, SHA-512 integrity) and the unpacked size. The app downloads each tarball
  from registry.npmjs.org, checks its integrity before unpacking anything, and unpacks it with its
  own tar reader (files and folders only; links, devices and paths that climb out are refused) into
  a temporary folder that replaces `<data>/mcp/<name>/node_modules` only when complete. npm itself
  never runs, so no install script can. The three local entries are npm packages; none needs uv.
  *Proposed:* the server runs as `command = ["ael-node", "<data>/mcp/<name>/node_modules/…/dist/index.js", …]`;
  the engine starts `ael-node` as `$AEL_NODE`, which the app sets to the Node.js it bundles for the
  editor (24.24.0). An engine not started by the app refuses such a server with `McpUnavailable`.
- **Item 7, adding from the list.** Instead of filling the add form, the list's Add button opens a
  short form in place (the name, the folder for the filesystem server, the key for GitHub) and adds
  the server in one presence-checked policy change. Every tool is still `external` until the person
  classifies it. A local entry shows the download size, the package and version, and the licence
  before the person clicks Install.
- **Item 7, checking the list.** CI checks the bundled list's structure (unit tests: unique ids, locks
  that hold the top package, registry URLs, sizes). `scripts/catalog/pin_mcp.py --check` re-reads
  every lock entry from the registry and probes each remote server (the 401 and its protected
  resource metadata, the issuer, S256, CIMD or DCR; or a plain `initialize`). It is run before each
  release rather than in CI, because a third-party server being down would fail unrelated pull
  requests. The same holds for the model and runtime catalogues.
- **Item 5, CIMD.** The app uses AEL's Client ID Metadata Document only once
  `https://ael.run/mcp/client.json` actually serves it (checked at most every 10 minutes); until the
  website is deployed, servers that support both get Dynamic Client Registration. Each sign-in
  records how the client was registered (`own`, `cimd`, `dcr`).
- **Item 6, classifying tools.** Saving the classification writes every tool's effect into the
  server's `effects`, not only the ones the person changed, so a later change in the server's
  annotations cannot change what a tool counts as.
- *Proposed:* **the tray's "Pause automations" uses a presence grant for the app's own native menu.**
  Pausing is a presence-checked engine call. Electron runs a menu item's click handler only for a
  real click on the menu (or when the main process calls it itself, which no page can make it do),
  so the main process issues a grant for that click (`PresenceGate.nativeMenuClick`, sender id -1).
  It is refused while computer use holds input, like any other input.
- **`GET /v1/policy`** has an `integrations` section (the keys' tables without values, each MCP
  server's table with its grants, the triggers, the webhook port), so the app edits the policy text
  from what the engine read. `POST /v1/accounts/forget` takes `{"mcp": "<server>"}` to drop the
  engine's cached access token after a new sign-in or a sign-out.
- **Item 13, details.** Started at login, AEL opens no window. If no automation turns out to be on
  within 60 seconds, the window opens after all. Starting AEL again, or clicking its Dock icon on
  macOS, brings the window back. Closing the window while an automation is on hides it, and the first
  time a notification says so.
- **Not verified:** real sign-ins with Linear, Notion, Sentry, Stripe, Supabase and Vercel (tested
  against a fake authorization server only); CIMD, which needs ael.run deployed; the tray, the login
  item and notifications on a real desktop of each OS (CI covers the window and the automations, not
  the tray).

## Trade-offs

- For: every new way in (an API, a server, a trigger) is a line in the policy that only the person
  changes; keys and tokens stay in the app; triggered runs get no grant an ordinary run would not;
  both MCP eras work, so today's servers and the current spec's do.
- Against: two MCP eras to keep working until old servers are gone; the curated list needs vetting
  and updates with each release; mail triggers poll Google and Microsoft (their push needs a public
  endpoint); background mode depends on a tray, which some Linux desktops lack; the Client ID
  Metadata Document works only once the website serves it.
