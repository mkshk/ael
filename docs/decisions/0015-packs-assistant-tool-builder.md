# 0015. Packs, the Assistant and the tool builder (M7)

- Status: items 1–4 were decided by the owner on 2026-12-25:
  - the Assistant screen is built together with the tool builder;
  - pack grants are kept per pack;
  - LinkedIn sign-in uses PKCE, with the client ID entered in Settings;
  - pack signatures are Ed25519 in minisign's format.

  The agent proposes the other items, from the plan's M7 and the facts below, for the owner to
  confirm. Built in M7; see "As built" for what differs and what is newly proposed.
- Date: 2026-12-25

## Context

The plan's M7 has three parts:

- **M7a, a tool builder.** Describe the tool. The planner drafts AEL, and the checker reports
  problems. The person then sees a plain-language permission summary, does a dry run with mocks, and
  does a real run with approvals. Finally the tool is saved to the roster as `tool.<name>`, with a
  version.
- **M7b, a pack format.** `.aelpack` is a zip with:
  - a manifest;
  - `.ael` files, prompts, fixtures and a README;
  - a *permission request*, never a grant;
  - an optional signature.

  Import shows what the pack asks for, and the person grants it. The spec goes in `docs/PACKS.md`.
- **M7c, six packs:** lead research, sales outreach, lead magnets, email automation, a compliant
  LinkedIn assistant, and automation starters. Each has mock tests in CI and a live demo on the dev
  box.

What exists already:

- **Saved tools.** `tool.<name>` is one workflow saved with a version (M1b). Saving again replaces
  it and keeps no history.
- **The planner** (`POST /v1/draft`, an SSE stream of attempts).
- **Run modes.** A run can be real, mock (only the given mocks, every scope granted) or a dry run
  (synthesized results).
- **The global policy.** `[permissions]` in `ael.toml` sets the most any workflow may use, and each
  workflow narrows it.
- **Mail, calendars, contacts and notes** (M6d), and `http.request` with API keys (M6e).
- **Job streams** through which the app works for the engine: page rendering, computer use, and
  access tokens.

Plan §7.1 names an **Assistant** screen: an objective in, then a plan card with steps, effect badges
and permissions in plain words, and Run, Dry run and Edit as AEL. History is kept locally. No
milestone builds it, and the tool builder is most of it.

What LinkedIn says (read 2026-12-25):

- [Share on LinkedIn](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/share-on-linkedin)
  (`w_member_social`) is a product a developer app adds itself.
- The [native PKCE flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow-native)
  uses a loopback redirect (`http://127.0.0.1:{port}`) and no client secret. LinkedIn turns it on for
  an app when asked: "please reach out to your point of contact at LinkedIn, and we will enable PKCE
  OAuth 2 flow for your app".
- The [standard flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow)
  needs the client secret and an HTTPS redirect. Access tokens last 60 days, and refresh tokens are
  "available for a limited set of partners".
- The member's id comes from [OpenID Connect's userinfo](https://learn.microsoft.com/en-us/linkedin/consumer/integrations/self-serve/sign-in-with-linkedin-v2)
  (`openid profile`).
- Posts go to the [Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api)
  (`POST /rest/posts`), with a `LinkedIn-Version: YYYYMM` header. A version is supported for about a
  year ([versioning](https://learn.microsoft.com/en-us/linkedin/marketing/versioning); the newest
  confirmed there is 202609).

What minisign says ([format](https://jedisct1.github.io/minisign/), read 2026-12-25):

- **Public key:** `base64("Ed" ‖ key id (8 bytes) ‖ Ed25519 public key (32))`.
- **Signature file:**
  - an untrusted comment;
  - `base64("ED" ‖ key id ‖ Ed25519(BLAKE2b-512(file)))`;
  - a trusted comment;
  - a global signature, which is Ed25519 over the 64 signature bytes followed by the trusted
    comment's text.
- New tools must use the hashed `ED` form.
- minisign 2.x makes SLH-DSA keys unless `-E` is given.

## Decision

### Decided by the owner

1. **The Assistant screen and the tool builder are one screen.**
   - The person types an objective, and the planner's draft streams in.
   - The answer is a plan card:
     - the workflow's steps with effect badges;
     - the permissions in plain words, each marked as allowed by the policy or not yet;
     - the checker's warnings.
   - Below the card: Dry run, Run, Edit as AEL, and **Save as a tool**. Save asks for a name and
     the roster details, and shows the version the tool will get.
   - "Build a tool" starts the same flow with a tool in mind. The planner is told to write one
     workflow whose inputs are what varies, and a stepper shows the plan's seven steps.
   - The history stays in the app's data folder (item 13).
2. **Pack grants are kept per pack.**
   - The policy gets one table per installed pack:
     ```toml
     [packs.lead_research]
     version = "1.0.0"
     sha256 = "<SHA-256 of the installed manifest.json>"
     [packs.lead_research.permissions]
     "web.fetch" = ["*"]
     "table.write" = ["leads"]
     ```
   - Only that pack's installed workflows get these grants. The engine checks each one: the
     manifest's hash against `sha256`, and the workflow file's hash against the manifest.
   - Nothing else gains anything: other workflows still have only `[permissions]`.
   - Removing the pack removes its table.
3. **LinkedIn: PKCE, with the client ID entered in Settings.**
   - Settings → LinkedIn takes a client ID. That is AEL's own, once the owner registers an app and
     LinkedIn enables PKCE for it, or the person's own.
   - Sign-in runs in the system browser with PKCE (S256) and a loopback redirect, and asks for
     `openid profile w_member_social`.
   - The access token is kept in the app's keychain store, and the engine asks the app for it for
     each post, through the token job stream that Google and Microsoft accounts use.
   - Settings shows when the 60 days run out.
   - Until there is a client ID, the pack still drafts posts and keeps the calendar, and the person
     copies each text and posts it by hand.
4. **Signatures: Ed25519, in minisign's format.**
   - A pack may hold `manifest.json.minisig`, a minisign signature of `manifest.json`'s bytes. The
     manifest pins every other file by SHA-256.
   - The app checks the signature with Electron's own crypto: Ed25519 and BLAKE2b-512, plus the
     global signature over the trusted comment.
   - Import shows one of three states:
     - **signed by a publisher the person trusts**, with the publisher's name;
     - **signed by a key the person hasn't trusted**, with its key id, and the person may trust it;
     - **unsigned**, with a warning.
   - A signature that does not verify refuses the import.
   - Only the hashed `ED` form is accepted.
   - AEL's built-in packs ship inside the app, which is itself signed, so they carry no signature.
   - AEL's own publisher key comes later, from the owner, with the private key in GitHub Actions
     secrets.

### Proposed

5. **The pack format** (spec in [`engine/docs/PACKS.md`](../../engine/docs/PACKS.md)).
   - **Container:** a zip (`.aelpack`) or a folder with the same files.
   - **Manifest fields:** `pack_version: 1`, `id`, `name`, `version`, `summary`, `publisher`,
     `licence`.
   - **Files:** `files` maps every file to its SHA-256 and size.
   - **Workflows:** `workflows` lists the files and workflows to offer, with titles, and with
     prompts as input defaults (item 7).
   - **Permissions:** the `permissions` request. Each entry is a scope, its values or a `choose`
     (a folder or file the person picks) or `ask` (a name the person types), a reason, and
     `optional`.
   - **Setup hints:** `setup` lists the model roles, accounts and keys the pack needs.
   - **Tests:** `tests` lists mock tests (item 15).
   - **Automations:** `automations` suggests them; the person sets them up on the Automations
     screen.
   - **Allowed files:** only text, meaning `.ael`, `.md`, `.txt`, `.json`, `.csv`, `.html` and
     `.css`. No links, no `..`, no absolute names.
   - **Limits:** at most 200 files, 5 MB per file and 20 MB in all, with the zip's sizes and
     compression checked as it is read.
   - **Checks on import:** every workflow must compile here, and the request must cover every
     scope the workflows need. A request no workflow needs is dropped, with a warning.
6. **A pack's runs get only their pack's grants.**
   - The global `[permissions]` do not apply to them.
   - Everything else in the policy applies unchanged:
     - approvals, limits and model roles;
     - accounts, keys and mail caps.
   - A pack whose files changed since the person granted it, or that the person has not granted,
     can do mock and dry runs but no real ones; it shows what to do.
   - Automations can run pack workflows. The engine knows them by their folder in the profile and
     checks the same hashes.
7. **Prompts fill text inputs.** A workflow entry can say
   `"inputs": {"tone": {"prompt": "prompts/tone.md"}}`. A run that does not give `tone` gets the
   file's text, and the run form shows the text so the person can change it for that run.
8. **Built-in packs ship as folders** in the app's resources, marked **Built in**. They are
   installed and granted through the same import flow as any pack.
9. **The engine never checks signatures.**
   - The engine's core uses only the standard library, which has no Ed25519, so the app checks
     signatures.
   - `ael pack inspect` says "signature not checked".
   - The engine ties an install to the manifest the person saw: the app sends the manifest's
     SHA-256 with the install, and the engine installs only that manifest.
10. **New capabilities for the packs:**
    - **`table.upsert`, `table.get`, `table.query`, `table.delete`:** local tables of JSON rows, the
      packs' CRM.
      - They live in one SQLite file in the profile.
      - The scopes are `table.read` and `table.write`, which hold table names; `*` patterns work as
        in `memory.*`.
      - The app shows them on the pack's page, where rows can be edited and deleted and a table
        exported to CSV.
    - **`notify.send`:** a desktop notification through the app. It needs no scope, and its effect
      is write.
    - **`feed.read`:** RSS and Atom, under `web.fetch` grants and robots.txt.
    - **`document.export`:** Markdown text to HTML, DOCX, Markdown or PDF.
      - AEL's own HTML and DOCX writers use the standard library.
      - PDF is printed by the app's Chromium from that HTML, with scripts and the network off, so
        PDF needs the desktop app.
    - **`mail.label`** (add or remove labels: IMAP keywords, Gmail labels or Outlook categories) and
      **`mail.move`**, under a new scope `mail.organize`. Google accounts need `gmail.modify` for
      it: a new "Organize mail" service in Settings, which means signing in again.
    - **`linkedin.post`:**
      - its effect is external;
      - each post always waits for approval, like `mail.send`, whatever `[approvals]` says;
      - the scope is `linkedin.post = ["profile"]`;
      - `[linkedin] version` sets the API version (default `202609`).
    - **`time.now`:** today, yesterday, tomorrow and the time, as a capability because builtins
      have no clock. A replay gets the recorded answer.
    - **`data.parse_csv`:** CSV text to rows.
11. **LinkedIn is denied to the web tools.** `web.fetch`, `browser.fetch`, `feed.read` and
    `http.request` refuse `linkedin.com`, its subdomains and `lnkd.in`, whatever the grants. Only
    `linkedin.post` talks to LinkedIn, through its API. This follows plan §4.6, and computer use
    already refuses LinkedIn windows (decision 0012).
12. **Tool versions.** Saving over a saved tool gives it a new version unless one is given:
    - **major** when the contract changes in a way callers notice (an input removed or retyped, a
      new required input, a different output or a stronger effect, new scopes);
    - **minor** when it only adds (a new optional input);
    - **patch** when only the source changes.

    The last 20 versions are kept, and the Tools screen can bring one back.
13. **Assistant history:**
    - the app keeps the last 100 objectives, with their drafts and the runs they started, in its
      data folder;
    - the person can delete one or all;
    - drafts in progress are saved as they are typed.
14. **The outreach queue.**
    - Drafted emails go into the `outreach` table.
    - The send workflow calls `mail.send` once per approved row with `on_failure: continue`. Each
      send waits for its own approval (decision 0013 item 6) and shows the whole message, footer
      included.
    - A denied send is marked skipped and the queue goes on.
    - The daily cap and the do-not-mail list apply as for any send.
15. **Pack tests are mock runs:**
    - each test names a workflow, its inputs, a mock file and the outputs to expect (a subset
      match);
    - `ael pack test` runs them, CI runs them for every built-in pack, and the pack's page has a
      Test button.

## As built (2026-12-25)

Built as decided above, except where this section says otherwise. Items marked *proposed* are new and
are for the owner to confirm.

- **Item 1, the Assistant.** There is no seven-step stepper. The screen shows each planner attempt as
  it ends (with "fixing" when the checker found problems), then the plan card. The card's
  permissions come from `POST /v1/compile`, which now returns each step's calls with their scope,
  target and whether the policy grants it: **allowed**, **not allowed** (a real run stops there) or
  **depends** (the value is known only while the workflow runs, such as an input). Steps that ask
  for approval carry an "Asks you first" badge. Edit as AEL opens the draft as a new document in
  the editor. A run started here is recorded on the objective.
- **Item 2, the grant's form.** The policy's table holds the permissions inline, with a comment
  saying where it came from:
  ```toml
  [packs.lead_magnets]
  version = "1.0.0"
  sha256 = "<SHA-256 of the installed manifest.json>"
  permissions = { "filesystem.write" = ["/home/me/Lead magnets"] }
  ```
  Granting a pack again keeps the folders and files it was granted before, so the person need not
  pick them again; a new folder still needs the app's own folder dialog. Removing a pack removes its
  folder and its table in one presence-checked change; a table whose pack is gone shows on the Packs
  screen with a Remove button.
- **Item 4, signatures.** BoringSSL, which Electron uses for Node's crypto, has no BLAKE2b, so the app
  has its own BLAKE2b-512 in TypeScript (tested against RFC 7693's vectors). Ed25519 is Node's. A
  minisign signature names only a key id, so trusting a publisher means pasting their public key:
  the app checks that key against the pack's signature before it adds it, and a key that did not
  sign the pack is refused. Until the key is trusted, the pack counts as unsigned. Trusted
  publishers are listed on the Packs screen and can be removed. The legacy `Ed` form is refused.
  For item 9, the CLI's command is `ael pack check` (with `lock`, `test` and `build`), which prints
  "signature: present, not checked" or "signature: none".
- **Item 7, prompts.** The run form shows each prompt in a fold-out under its input, with "Leave
  empty to use the pack's prompt."
- **Item 10, scopes.** `notify.send` and `linkedin.post` each have a scope after all, so a pack must
  ask for them and the person can leave them out: the packs ask for `["*"]`. *Proposed:* this
  replaces "no scope" and `["profile"]`.
- **Item 10, PDF printing.** The engine hands the HTML to the app as a desktop job. The app prints it
  in a private session (`ael-print`) with JavaScript off. The HTML is served by that session's own
  protocol handler at one address, every other request is cancelled, a Content-Security-Policy is
  added, and printing gives up after 60 seconds.
- **Item 10, mail.organize.** Settings → Accounts has a new Google service, **Organize mail**
  (`gmail.modify`); Microsoft's mail scope already covers moving and categories.
- **Item 11, hosts.** `licdn.com` (LinkedIn's media host) is denied too. `[computer]` settings cannot
  lift the refusal of LinkedIn windows.
- **Item 12, versions.** Besides the rules above: a weaker effect, fewer scopes or a new output field
  is **minor**; an old version that no longer compiles makes the change **major**; saving the same
  source saves nothing. Bringing a version back saves its source again as the next version.
- **Item 13, history.** Each profile has its own history file.
- **Item 14, the outreach queue.** Denying one message stops the run, and the rest stay queued
  (the engine's approval rule, decision 0004). A message held back by the daily cap stays queued for
  the next run; other refusals are recorded as `not sent` with the reason. A draft that still holds
  a `[placeholder]` is not sent: it is marked `needs edit`.
- **Item 15, tests.** Pack tests approve every approval themselves, since they are mock runs.
- *Proposed:* **suggested automations prefill the Automations form.** "Set up" on a pack's
  suggestion opens the form with the workflow, entry, schedule or pattern, and inputs filled in; the
  person checks it and saves.
- **The live demo.** Every built-in pack was installed, granted and run for real through
  `ael serve` on the dev box, with qwen3:8b from the dev Ollama, a local website and feed, a fake
  IMAP/SMTP server and a fake LinkedIn API on loopback. It found four problems, all fixed:
  - fit scores outside 0–10 (the field now says "never a percentage", and a company the model
    cannot score is left out instead of failing the batch);
  - a drafted email with a `[placeholder]` was sent (the outreach prompt now forbids them, and the
    send loop marks such drafts `needs edit`);
  - unsubscribe replies went unread (the workflow now searches for the List-Unsubscribe subject);
  - leads collapsed into one row, which was the demo site serving every company from one host
    (fixed in the demo, not the pack).

  The rerun passed every workflow.
- **Not verified:** a real LinkedIn sign-in and post (LinkedIn must enable PKCE for an app; tested
  against a fake API), Gmail labels against a real Google account, and PDF printing on macOS and
  Windows (CI runs the unit tests there, not a print).

## Trade-offs

- **For:**
  - a pack can do only what the person granted that pack;
  - grants stop working when the pack's files change;
  - signatures use a format publishers already have tools for;
  - the packs add no cloud service: LinkedIn is reached only through its API with the person's
    sign-in, and mail only through the person's own server.
- **Against:**
  - per-pack grants mean a pack cannot borrow a grant the person already gave elsewhere, so a pack
    asks again for a folder already granted;
  - LinkedIn publishing waits on LinkedIn turning on PKCE for an app;
  - PDF export needs the desktop app;
  - signatures are checked by the app only, so the CLI reports them as not checked;
  - Gmail labels need a broader Google scope.

## Not built in M7

- Publishing packs on ael.run, and AEL's publisher key.
- Update checks for packs.
- Packs that bring saved tools, MCP servers or automations with them: automations are only
  suggested.
- Editing a pack's prompts in place: a run can change them.
- A LinkedIn token refresh, which LinkedIn offers only to some partners: the person signs in again
  after 60 days.
