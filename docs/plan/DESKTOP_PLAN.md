# AEL Desktop: plan

Status: mostly a plan. The **Milestone status** table below is the source of truth for what is built. Anything it does not mark done is not built yet, except the engine described in section 2.
Written: 2026-12-22 as the handoff plan. Decisions confirmed by the user the same day (section 3). Moved into the repo in M0b; the original handoff prompt is archived next to it as [`HANDOFF_PROMPT.md`](HANDOFF_PROMPT.md).

- **Starting code:** `ael/` in `mkshk/xeno-bot`, branch `ael/11-integrations`, commit `850d4d4` (engine v0.7.0). Imported into this repo's `engine/` with full history in M0a (tag `engine-v0.7.0`).
- **Target repo:** `https://github.com/mkshk/ael`. The user created it; it is public and was empty on 2026-12-22.
- **Target folder:** `/home/xeno/ael`. Everything goes in this folder: code, dev toolchains, dev data, and model weights (section 5.5).

## Milestone status

Updated with every PR. Status values: `not started`, `in progress`, `in review (#PR)`, `done (#PR)`.

| Milestone | Scope | Status |
|---|---|---|
| M0a | Initial commit, xeno-bot backup bundle, engine imported into `engine/` with history, tag `engine-v0.7.0`, engine tests green, `main` pushed | done (2026-12-22; direct push, no PR) |
| M0b | Plan into `docs/plan/`, README, CONTRIBUTING, LICENSE files (D10), `scripts/dev-env.sh` + `scripts/bootstrap-dev.sh`, IDE excludes, engine metadata, engine CI on three OSes, engine fixes for Windows | done (#1) |
| M0c | Stop the Xeno stack; dev Ollama on port 11435 with models copied from Xeno; xeno-bot rollback to `d369fef` | done (2026-12-22; housekeeping, no PR): Xeno stack stopped; xeno-bot `main` at `d369fef`, `ael/*` branches deleted, PR #15 closed; dev Ollama v0.40.25 on 127.0.0.1:11435 (`scripts/dev-ollama.sh`) serving the 7 copied models (28.99 GB); `ael models --check` and `examples/research_agent.ael` pass live |
| M1 | Engine as a local service: `ael serve`, roster metadata and user tools, packaging spike | done: M1a (`ael serve`, see `engine/docs/SERVE.md`) done (#2); M1b (roster metadata, saved tools, see `engine/docs/IR.md`) done (#3); M1c (engine bundle, see `docs/engine-bundle.md`) done (#4) |
| M2 | Desktop shell and design system | done: M2a (app skeleton, see `docs/desktop-app.md`) done (#5); M2b (design system, core screens, approvals with user presence, see `docs/decisions/0004-user-presence-for-approvals.md`) done (#6); M2c (the AEL editor, on CodeMirror rather than Monaco, see `docs/decisions/0005-codemirror-for-the-lightweight-editor.md`) done (#7) |
| M3 | First-run setup: hardware probe and provisioning | done (#8), one PR for M3a and M3b: `ael doctor` and `/v1/doctor` (`engine/docs/DOCTOR.md`); the setup wizard, downloader, app-managed Ollama and PostgreSQL 17 with pgvector built in CI, pinned catalogs (`docs/catalog.md`), the Apply click for `[models]`, backups and Reset (`docs/desktop-app.md`, "Setup"; `docs/decisions/0006-setup-postgres-and-reset.md`). Not built: the PostgreSQL major-version upgrade (documented), the keyring-less passphrase, moving the models folder after install |
| M4 | Accounts and website | done (#9), one PR for M4a and M4b: sign-in by email link or code with `@supabase/auth-js` (PKCE), the `ael://` link and the loopback fallback, D7's 30 days offline, one profile per account, sign-out and Delete account (`docs/desktop-app.md`, "Accounts"; `docs/decisions/0007-accounts-and-sign-in.md`); `supabase/` (SETUP.md, the delete-account Edge Function, email templates); the website `web/` (`docs/website.md`). Not done yet: a real Supabase project and the Vercel deployment (the owner sets them up), so the deep-link acceptance on Linux and Windows against Supabase is still to run; the keyring-less passphrase; final privacy policy and terms |
| M5 | Workspace: Theia, terminal, servers, previews, coding agent | done (#10), one PR for M5a–c: the Theia 1.78.1 editor on its own Node.js 24 behind an access gate, runtimes, Servers and preview tabs ([decision 0002](../decisions/0002-editor-integration.md)); the coding agent under D9, confirmed by the owner on 2026-12-23 (engine `docs/SECURITY.md`; [decision 0008](../decisions/0008-coding-agent-d9.md)); BYOK with an Anthropic client and the banner (`docs/desktop-app.md`, "Cloud providers"). Proposed in 0008, for the owner to confirm: no `web.fetch` in the agent, Settings offering Anthropic only, a cloud role switched for the whole profile rather than per workspace. Not built: an OpenAI-compatible option in Settings, a setting for containers (policy only). The Linux and Windows acceptance runs with a real model are still to do |
| M6 | Tool roster (a–e) | done (#11), one PR for M6a–e. M6a built: Word, PowerPoint and Excel text, `document.chunk`, the memory index (`vector.index` / `vector.search`, plain SQLite or pgvector), agent memory, watched folders in `ael serve`, the Memory screen, OCR with macOS Vision, Windows OCR or RapidOCR ([decision 0009](../decisions/0009-memory.md)). M6a not built: the app's installer for the Linux OCR module (M8). M6b built: `web.search` with the Brave Search API, the Mojeek Search API (your own key) or your own SearXNG, and Settings → Web search ([decision 0010](../decisions/0010-web-search.md)). M6b also built: `browser.fetch` renders in the app's own Chromium, gated by the render session's `webRequest`, so the app needs no Playwright download ([decision 0011](../decisions/0011-browser-rendering.md)). M6c built: computer use on Linux X11, Windows and macOS through the app's helper (`computer.observe`, `computer.look`, `computer.click`, `computer.type`, `computer.key`, `computer.scroll`), with the session approval, approval per irreversible step, the overlay, the Stop key, the deny list and Settings → Computer use ([decision 0012](../decisions/0012-computer-use.md)). M6c not built: app launch and focus, the clipboard, more than one display, Wayland, end-to-end tests on Windows and macOS (the Linux one runs in CI). M6d built: mail (`mail.search`, `mail.read`, `mail.draft`, `mail.send`, `mail.suppress`), calendars (`calendar.events`, `calendar.create`), `contacts.search` and notes (`notes.search`, `notes.read`, `notes.write`) in the person's own IMAP/SMTP, CalDAV, CardDAV, Google and Microsoft accounts and local ICS, vCard and Markdown files; every send asks, under a daily cap, with a do-not-mail list and the CAN-SPAM footer on marketing mail; Settings → Mail, calendars, contacts and notes, and Settings → Email ([decision 0013](../decisions/0013-personal-data.md)). M6d not verified: real Gmail, Outlook.com, Microsoft 365, iCloud and Fastmail accounts, and real Google and Microsoft sign-ins (tested against fakes only). M6e built: `http.request` with URL grants and API keys the engine adds itself (`[keys]`, Settings → API keys); MCP in both protocol eras over stdio and HTTP, with key or OAuth sign-in in the app (discovery, client document or dynamic registration, PKCE, `resource`, `iss`); Settings → MCP servers (add, check, sync, classify each tool's effect) and AEL's list of MCP servers (ten remote, three local installed from pinned npm trees and run on the app's Node.js); automations in `ael serve` (cron schedules, folders, webhooks on 127.0.0.1 with a token kept as its SHA-256, IMAP IDLE and polling mail) and the Automations screen; the tray while an automation is on, notifications for runs that wait or fail, and an optional start at login ([decision 0014](../decisions/0014-integrations-and-triggers.md)). M6e not verified: real OAuth sign-ins with the listed servers, AEL's client document (needs ael.run deployed), and the tray, login item and notifications on a real desktop of each OS. Across M6 so far: the Tools roster shows whether each capability is ready here, needs setup (with the reasons) or is not supported on this computer |
| M7 | Tool builder and pre-shipped packs | done (#13), one PR for M7a–c ([decision 0015](../decisions/0015-packs-assistant-tool-builder.md)). M7a built: the Assistant screen (an objective, the planner's attempts, a plan card with each step's effect and its permissions against the policy, Dry run, Run, Edit as AEL, a local history per profile) with the tool builder (Save as a tool with the version it gets; major, minor and patch from the contract; the last 20 versions kept and brought back from Tools). M7b built: the pack format (`engine/docs/PACKS.md`; `ael pack lock|check|test|build`, `/v1/packs`), grants per pack in `[packs.<id>]` tied to the manifest's SHA-256, minisign signatures checked by the app with trusted publishers, the Packs screen (import, grant, test, run, update, remove, suggested automations) and the Tables tab; new capabilities `table.*`, `notify.send`, `feed.read`, `document.export` (PDF printed by the app), `mail.label`, `mail.move`, `linkedin.post`, `time.now`, `data.parse_csv`; LinkedIn denied to every web tool; Settings → LinkedIn (PKCE, the client ID entered there). M7c built: six built-in packs (lead research, sales outreach, lead magnets, email automation, LinkedIn assistant, automation starters), each with mock tests in CI and run live on the dev box with qwen3:8b against local fakes. M7 not verified: a real LinkedIn sign-in and post (needs LinkedIn to enable PKCE for an app), Gmail labels on a real account |
| M8 | Hardware-gated modules | done (#14), one PR for M8a and M8b ([decision 0016](../decisions/0016-modules.md); [docs/modules.md](../modules.md)). M8a built: module manifests (`ael-module/1`: variants with hash-locked wheel locks, fit rules against `ael doctor`'s profile, models with pinned files and licences, a job or server runtime), `ael modules` and `/v1/modules` (fit, plan, release), the app's installer (Python and uv for modules, uv from the lock with hashes, pinned downloads from Hugging Face commits and GitHub archives, models kept across versions, `installed.json` written last, updates beside the old version), the Modules screen (fit with its reasons, models with sizes and licences, install, change models, update, remove, progress, cancel, stop), `capability_progress` events shown on the run page, cancellation that ends a module's process tree, and one model at a time on the GPU (Ollama unloaded before a media job, ComfyUI freed before a model call); the Linux OCR module's installer (from M6a). M8b built: Speech to text (faster-whisper with Whisper large-v3-turbo or small), Voice (Kokoro-82M), and Images and video through ComfyUI v0.50.0 (Z-Image-Turbo; Wan 2.2 TI2V 5B for `video.from_image` and `video.from_text`), with `media.transcribe`, `media.speak`, `image.generate`, `video.from_image` and `video.from_text`. Verified on the dev box's RTX 3070 Laptop (8 GB): every module installed with the app's installer, and a picture and a two-second clip from it made through an AEL workflow; CI installs Voice and Speech for real on Linux, Windows and Intel macOS, and OCR on Linux. Proposed in 0016, for the owner to confirm: no token for ComfyUI (a deviation from section 5.1), ComfyUI for images too, a driver for CUDA 13 required rather than a CPU fallback, no ROCm. M8 not built: AMD and Intel GPUs (they run the CPU variant), a ComfyUI token. M8 not verified: the Wan 2.2 14B GGUF and LTX-2.3 models (listed, never run), ComfyUI on Windows and Apple Silicon, Apple Silicon at all (the owner's Mac) |
| M9 | Packaging, signing, updates, release | done (#15; v0.1.0 published), one PR ([decision 0017](../decisions/0017-packaging-signing-updates.md); [docs/RELEASING.md](../RELEASING.md)). Built: the installers (Windows NSIS per user and portable zip, macOS dmg and zip for Intel and Apple silicon, Linux AppImage with the static runtime, deb and tar.gz), the icon, `resources/build.json`, third-party notices and a CycloneDX SBOM for each target with every bundled and downloaded component, a size budget per installer checked in CI, `check-installers.mjs` (sizes, update files' hashes, contents, launch, and a real install and removal on Linux and Windows), signing wired for Developer ID with notarisation and for Azure Artifact Signing or an OV certificate (off until the owner adds the secrets; release tags only), Settings → Updates (AEL's own check of GitHub Releases at start and every 6 hours, electron-updater to download on a click and install on restart, notify-only for the portable zip, deb, tar.gz and the unsigned macOS app), a draft GitHub Release from a `v*` tag with `SHA256SUMS`, the website's unsigned-beta instructions. The owner decided: an unsigned beta, check then ask, a draft v0.1.0, Apple silicon cross-built on Intel. Proposed in 0017, for the owner to confirm: the static AppImage runtime, AEL's own update check, notify-only for the deb, installers built with sign-in, the engine bundle staying inside the app. M9 not verified: signing and notarisation with real certificates, a whole update between two published releases, the Windows and macOS installers outside CI, the Apple silicon disk image (the owner's Mac) |
| M10 | Hardening and beta | done (#19; Mac check passed on Apple silicon), one PR ([decision 0018](../decisions/0018-m10-hardening.md); [SECURITY.md](../../SECURITY.md)). Built: the security review against Electron's checklist ([docs/security/electron-checklist.md](../security/electron-checklist.md)) with its findings fixed; fuzzing of every IPC channel (fast-check) and of the engine's API, parser, policy loader and IR validator (Hypothesis); tests for path traversal, symbolic links and Windows junctions, and for prompt injection from web pages, mail and the screen; links never followed in AEL's own folders; one guard for external links; secrets masked in every app log and in the engine's log and run history; the threat model in SECURITY.md; backups (daily, Back up now, Export and Restore, [docs/backups.md](../backups.md)); uninstalling that removes what AEL registered and asks before deleting the data; the privacy policy rewritten from the code and in effect; accessibility audits of every photographed screen against WCAG 2.2 AA ([docs/accessibility.md](../accessibility.md)); performance budgets checked in CI ([docs/performance.md](../performance.md)); [docs/BETA.md](../BETA.md). The owner decided: security@ael.run, ask before deleting the data and keep it by default, the policy final and the terms a draft, no secrets in backups. Proposed in 0018, for the owner to confirm: links never followed, the masking rules, the external link guard, fuzzing in CI, the accessibility target and the budgets. M10 not verified: a screen reader pass by a person, the Theia editor's accessibility, a restore across operating systems outside the tests, GPU sharing with other programs, the uninstaller on the owner's Windows |
| M11 | Tool registry and search (the agent platform plan, [AGENT_PLAN.md](AGENT_PLAN.md)) | done (#22; Mac check passed), one PR ([decision 0020](../decisions/0020-m11-tool-index.md); [engine/docs/TOOLS.md](../../engine/docs/TOOLS.md)). Built: a `catalog` block in every built-in contract (domain, verb, objects, tags, phrases, when to use it and when not, examples checked against the inputs), derived for MCP and saved tools; the tool index (`<profile>/.ael/tools-index.sqlite3`: FTS5 with BM25, an embedding per tool from the `embed` role, synced by content hash, left out of backups); search by words and meaning merged by reciprocal rank fusion, falling back to words; `ael tools search\|describe\|index\|eval`, `GET /v1/capabilities/search` and `/v1/capabilities/index` with embedding in the background; ranked results on the Tools screen; sixteen more file tools (23 in all: list, tree, find, text search, line ranges, append, move, mkdir, delete a folder, zip, unzip, hash, diff, replace text, disk usage, duplicates); the retrieval eval (116 labelled requests and 30 held-out tasks, gated in CI by words) and the tool-count spike. Measured on the dev box: recall@10 0.991 and MRR 0.918 fused (0.922 and 0.751 by words), a fused search of 1,000 tools in 20 ms; qwen3.5:9b picks the right tool 0.966 of the time from the top 10 of a search (371 prompt tokens), against 0.948 from all 83 (2,716). Proposed in 0020, for the owner to confirm: the route names, the `transform` verb, vectors without an extension, the fusion weight, the file tools' guards, the new file modes, and for M12 a core set of about 10 tools plus a search per step. M11 not built: the agent's `tools.search` and the planner's use of the index (M12), connectors and the other tool families (M12–M18). M11 not verified: the search on Windows and macOS outside CI, an embedding model other than qwen3-embedding:0.6b |
| M12 | The task loop and language: loop agents, `human.*`, messages to running tasks, `loop` and `match`, blocks and replanning | done (#24; Mac check passed), one PR ([decision 0021](../decisions/0021-m12-task-loop.md); [engine/docs/TASKS.md](../../engine/docs/TASKS.md), [PERSON.md](../../engine/docs/PERSON.md)). Built: loop agents (`plan: true`, `ask: true`, `search`): a plan and a scratchpad shown after the latest result each turn, tools found in the tool index and loaded by search (checkpointed, only tools the agent could call), up to 4 read calls in a turn, artifacts for long results, old turns compacted to a line each past `budget.context`, budgets of turns (50 by default, up to 1,000), time and context; the seven `human.*` tools (ask, choose, form, files, folder, permission, credential), with answers checked on the engine's side and what they grant kept to the run; questions stored with the run and answered with `ael answer`, a terminal, or `POST /v1/runs/{id}/questions/{node}` with the presence token; messages to a running task (`ael message`, `POST /v1/runs/{id}/messages`) delivered at the next turn; pausing at the next turn (`POST /v1/runs/{id}/pause`); `loop until ... max N`, `match`, tool patterns and `replan:` in the language, `ael-ir/2` written only when needed; replanning of blocks not started yet; block outlines (`ael draft --blocks`, `/v1/draft` with `blocks`); the roles `agent`, `orchestrator` and `fast` falling back to `default`; the task eval set (42 tasks, `ael eval --set tasks`; 40 of 42 on the dev box's local model); a test that kills a task mid-turn and resumes it; a turn that repeats the one before refused; in the app, "Waiting for you" for every waiting run, a note and Cancel (no Resume) on a run waiting for an answer, and `loop` and `match` in the run graph. Differs from the plan (0021): found tools are called by name (no `tools.call`), old turns are compacted without a model, replanning rewrites only objectives, `human.form` is its own tool. M12 not built: the Tasks screen and the plan card (M13), `human.handoff` (M15), keys as environment variables for commands (M14). M12 not verified: the eval on a cloud model (no key on the dev box), the task loop on Windows and macOS outside CI |
| M13 | The chat-style Tasks screen | done (#25; Mac check passed), one PR ([decision 0022](../decisions/0022-m13-tasks-screen.md); [docs/desktop-app.md](../desktop-app.md#the-tasks-screen-and-the-tool-builder)). Built: the Tasks screen in place of the Assistant (`#/assistant` redirects): threads per profile with the Assistant's history moved in; a request with files and folders picked or dropped, planned in blocks (or as a tool); the plan card with each block's objective, effects and permissions against the policy, and nothing run before Start; the run in the thread with its phase, each block's state, latest line, plan and tools, its questions answered on cards (text, choice, form, files, folder, permission, credential) and approvals decided there, Pause, Continue (an interrupted run from its checkpoint) and Stop, its result; messages while it runs, shown when a block reads them; follow-ups answered from the run's record by the `fast` role (`POST /v1/runs/{id}/ask`) or planned as a new task; the cloud model for one large task, chosen on the plan card, with banners; keys handed to the running engine (`PUT /v1/keys/{name}`, no restart; changes decision 0014); attachments granted to that run only; a scope the run can be given while it runs no longer fails it at start; question cards on the run page. Not built: allowing an action for one task on the plan card (approvals stay per policy), credentials listed on the plan card ahead of the run |
| M14 | Coding tools and the code index | done (#26; Mac check passed), one PR ([decision 0023](../decisions/0023-m14-coding-tools.md); [engine/docs/CODE.md](../../engine/docs/CODE.md)). Built: the code index (file hashes in a Merkle tree, tree-sitter symbols from 12 bundled grammars, a ranked repo map, ripgrep, optional semantic chunks); 25 code tools, 13 git tools and 4 process tools (128 tools in all); project templates (static-site, node-library, vite-react, python-package), a new project made with one approval and then reviewed at each command (D9); folders given to a task for code, attached or picked on a folder card; processes that outlive their run, on the run card with Open (local addresses, in the browser) and Stop; the TypeScript and Python language servers as modules, with the npm registry as a download host; the block planner shown the coding tools for a task about code, and its outline put the way they work; several calls in one turn (changes decision 0021); `ael eval --set coding`, 10 of 10 on qwen3.5:9b with commands in a container; a site scaffolded, edited, tested and served by a task on the local model (6 runs whose output was kept: 6 served the page, 5 tested it first). Differences: git checkout, stash and init without a click (for the owner to confirm); a task's previews open in the browser, not in a Workspace tab. Not built: keys as environment variables for commands (proposed M17), a container setting in the app, language servers for other languages, the plan's tool targets (code 25 of 50, terminal and processes 5 of 8). Not verified: arm64 Mac; the app with the local model (its E2E test uses a scripted model); Windows and macOS outside CI |
| M15 | AEL's browser, then Chrome or Edge; computer use gaps | done (#27; Mac check passed), one PR ([decision 0024](../decisions/0024-m15-browser-and-computer-use.md); [engine/docs/CAPABILITIES.md](../../engine/docs/CAPABILITIES.md), "AEL's browser for tasks" and "Computer use"). Built: a browser window per task, labelled with it, in AEL's own profile, through CDP; 25 new `browser.*` tools (26 with `browser.fetch`) and `human.handoff`; snapshots with element refs; Take over (pauses the run) and Hand back; sites listed on the plan card and granted by Start; steps that may not be undone ask, judged on the page's element; never typing into a password, card or one-time code field; every request decided by the run's rules, cookies only to its sites; downloads and uploads only within grants; installed Chrome or Edge with a profile of AEL's, over a pipe; Settings → Browser (the browser, the signed-in sites, clearing); the prompt-injection tests extended to pages. In computer use: opening and focusing apps by name; the clipboard, asked each time; OCR before the vision model, and as the elements when an app has no tree (the OCR module 1.1.0); several displays; the stop key chosen in Settings; Wayland through the RemoteDesktop portal, in one window the person shares (157 tools in all); `scripts/test-shop.py` for checking by hand. Measured: the browser flow with the dev box's local model, 6 of 6 runs after two fixes to the handoff's wording (0024, Results). Differs from the plan (0024): Wayland through the portal's own input methods, not libei; the plan's tool targets: browser 26 of 30, computer use 9 of 12. Not built: opening apps on Wayland; allowing an action for one task on its plan card. Not verified: Wayland on a real desktop (tested against a fake portal only); Chrome on macOS (the owner's Mac check); opening apps and several displays on macOS and Windows (unit tests only); arm64 Mac |
| M16 | Documents (Plate.js), spreadsheets, LLM tools | done (#28; Mac check passed), one PR ([decision 0025](../decisions/0025-m16-documents-sheets-llm-tools.md); [engine/docs/CAPABILITIES.md](../../engine/docs/CAPABILITIES.md), "AEL's documents", "Spreadsheets and data" and "Text tools"; [docs/desktop-app.md](../desktop-app.md), "Documents"). Built: AEL's document store (Yjs documents with pycrdt, in the profile); the Documents screen and its editor (Plate bound to the engine's Yjs document), where the person and tasks write at once; 16 document tools (create, list, read with block ids, outline, find, insert, update a block, delete and move blocks, replace a section, comments, rename, delete, import, charts); a task free in the documents it created and the ones attached to its request, asking once per document for any other, and always for a delete; history that undoes what a run changed; "AEL is writing" where a task writes, until its run ends; import of Markdown, text, HTML, Word and PDF, export to HTML, Word, Markdown and PDF, charts as SVG with a PNG copy in Word files drawn by the app; attaching documents to a request, and run cards that link to the documents a run wrote; reading and writing XLSX and CSV with the standard library, never a formula; 17 table operations, with a small formula language; 8 LLM tools (summarise, rewrite, translate, compare, critique, answer from sources, outline, tag) on the `fast` role (201 tools in all). Differs from the plan (0025): Plate bound with slate-yjs directly; reading another document also asks. Not built: tracked changes, replies to comments, formulas, .xls, charts in workbooks; the plan's tool targets: documents 19 of 20, spreadsheets and data 29 of 35, LLM tools 11 of 20. The report flow ran 94 times with the dev box's local model; the faults it found are fixed (0025, Results). Not verified: arm64 Mac |
| M17 | Connectors from official APIs, to about 1,000 tools | done (#29; Mac check passed), one PR ([decision 0026](../decisions/0026-m17-connectors.md); [engine/docs/CONNECTORS.md](../../engine/docs/CONNECTORS.md); [docs/desktop-app.md](../desktop-app.md), "Connectors"). Built: the generator (OpenAPI, Swagger, Google discovery documents, and curated operations where a service publishes none or uses GraphQL), with each description pinned by its SHA-256; 29 services in 14 domains with 873 operations, each effect reviewed by hand (519 read, 194 write, 97 external, 63 irreversible; 1,074 tools in all); accounts as `[connectors.<account>]` tables and `connector.<service>` grants, their secrets in the app's key store; keys, Basic credentials, the client-credentials grant, and OAuth with the person's own developer app on a fixed loopback redirect; only big acts ask (decision 0026, item 1), and the approval card shows the request as it would be sent; email sends keep the mail rules; local-first tool search (a service's tools only when it is connected or named; others weighed down); a recorded answer for every read operation, played back in the tests, and a recorder for test accounts that replaces personal data; Settings → Connectors (connect, sign in, test, change, disconnect); saved API keys in terminal commands as environment variables, named on the card and masked in the output (item 4). Not built: recordings from sandboxes (the owner's test tokens are not in place); AEL's own OAuth apps; a credential card for a connector inside a task; Shopify Hydrogen on Oxygen; Cloudflare Pages deploys from files. Not verified: any live call to a service; an OAuth sign-in with a real service; Canva's API terms; arm64 Mac |
| M18 | Multi-domain tasks and beta 2 | done (#30; v0.2.0 published 2026-12-30; Mac check to come), one PR ([decision 0027](../decisions/0027-m18-multi-domain-tasks-and-beta-2.md); [engine/docs/CONNECTORS.md](../../engine/docs/CONNECTORS.md); [docs/releases/v0.2.0.md](../releases/v0.2.0.md)). Built: connector tools in planned tasks (the owner's `connector.github.*` error fixed: a tool named by its scope is the tool, a grant on what the tools act on is one on `"*"`, a block starts with at most 6 of a service's tools and searches for the rest, and a block that names a connected service but has no tools gets them; the checker names the real tools); the planner shown a connected service's tools by its domain; `vercel.create_deployment` deploys a folder AEL reads (a project's `public/` when its page is there), to production by default; Shopify's products with their images, variants and cart links (`cartUrl`, from the manifest's new `links`); manifest parameters with defaults; what the planner adds to a store's site, its deploy and a report (the site's folder asked for and passed on as a `SiteFolder` record, the Buy links written into the page, the report saved where the person says); an export of the task's own document; the eval across domains (51 tasks: 6 connector tasks, the example task of AGENT_PLAN section 1, checks of what a call sent); a loop agent's failed-call message and account hint, and compaction of its latest turns; engine 0.8.0 and app 0.2.0 with release notes from `docs/releases/`; the known advisories moved to fixed versions. Measured on the dev box with qwen3.5:9b: the example task passed 3 of 15 runs (the latest passed, under the strictest checks), the eval 45 of 51; the first screen 1.8–2.3 s warm and 4.2 s cold, 345 MB at idle. Confirmed by the owner in 0027: items 5–16. Not built: recordings from the owner's test accounts (their tokens were not in place); AEL's own OAuth apps; a cloud model's plan of the example task. Not verified: a live call to Shopify, QuickBooks or Vercel; the example task in the desktop app on test accounts; why the first screen is slower than M10's 0.7 s; an arm64 Mac |
| M19 | Task reliability | done (#32; Mac check passed), one PR ([decision 0028](../decisions/0028-m19-task-reliability.md); [engine/docs/TASKS.md](../../engine/docs/TASKS.md)). Scope and done criteria set by the owner on 2026-12-30. Built: a loop agent's finish checked before it is accepted (the files its objective names, the paths and links it gives, its tools called, a model's review), another try told what the last did, asking the person first after a call that cannot be taken back, replanning that keeps what a block is for, a call that failed twice refused. Done when the example task passes at least 6 of 10 runs on the local model, a held-out set written first passes clearly more often than on M18's code, and the 51-task eval stays at 45 of 51 or better. Measured on the local model: the example task 10 of 10 (3 of 10 on M18's code) and the eval 48 of 51, both met; the held-out set 8 of 30 (7 of 30), not met: 3 of its 10 tasks fail in planning, before a block runs. On the local model the review seldom changed a result, and the eval took 50 minutes against 33 |
| M20 | Planning reliability | done (#33; Mac check passed), one PR ([decision 0029](../decisions/0029-m20-planning-reliability.md); [engine/docs/TASKS.md](../../engine/docs/TASKS.md), "Made to fit the request"). Scope and done criteria set by the owner on 2026-12-31. Built: a new held-out set, written and committed first; plans fitted to the person's request (the permissions a block's tools need, asked for on the paths and sites the request names and shown on the plan card; inputs no one could give left out; the tools to read, list and write what an objective names; asking when the request says to; the request as each block's context; a block told that its result is all the blocks after it get; a number for a number asked for); the review as a policy setting, on by default (`[tasks] review`); a file written with no content refused; reading a folder names its files. Done when the new held-out set passes at least 6 more of its 30 runs than on M19's code, the example task at least 8 of 10, and the 51-task eval at least 47 of 51. Measured on the local model: the held-out set 14 of 30 (6 of 30 on M19's code) and the example task 10 of 10, both met; the eval 46 of 51, not met by one, its two new failures in tasks M20's changes did not reach. Not built: correcting a grant the model wrote that is empty or wrong (Stripe's task failed so in all three rounds). Found: given the request as its context, the example task's first block takes 10 turns where it took 2 |
| M21 | Plan fitting, round 2, and beta 3 | done (#34; Mac check passed), one PR ([decision 0030](../decisions/0030-m21-plan-fitting-round-2.md); [engine/docs/TASKS.md](../../engine/docs/TASKS.md), "Made to fit the request"; [docs/releases/v0.3.0.md](../releases/v0.3.0.md)). Scope and done criteria set by the owner on 2027-01-01. Built: a new held-out set, written and committed first; a file grant the model wrote fitted to the request's paths (an empty one filled, a path of the model's own replaced or taken out); an input named after a service left out; a block of AEL's documents when the request asks for one; a block that only fetches told to fetch and finish; outputs that read a field no result has; a refused path that names the granted one it may mean; the eval's answer for `quickbooks.get_invoice`; from the development runs, a result that is a type's name sent back once, the number asked for first of several outputs, a sum as a `Float`, a service's list tool for what the request names, Stripe's amounts said to be in cents, what a block passes on, and "ask which" as asking; after the measurement, three rules that mend plans the checker refuses; version 0.3.0 with engine 0.9.0, carrying M19 to M21, and its release notes. Done when the new held-out set passes at least 6 more of its 30 runs than on M20's code, the example task at least 8 of 10, and the 51-task eval at least 47 of 51. Measured on the local model: the example task 8 of 10 and the eval 48 of 51, both met; the held-out set 15 of 30 (14 of 30 on M20's code), not met. Of its 15 failed runs, 7 were plans that did not check, which the three later rules mend, unmeasured; the others a request read the other way, totals added up wrong, and a library's hours not passed on |
| M22 | Accuracy, round 3, and beta 4 | done (#35), one PR ([decision 0031](../decisions/0031-m22-accuracy-round-3.md); [engine/docs/TASKS.md](../../engine/docs/TASKS.md), "Made to fit the request" and "Before a finish is accepted"; [docs/releases/v0.4.0.md](../releases/v0.4.0.md)). Scope and done criteria set by the owner on 2027-01-02. Built: a new held-out set, written and committed first; `data.calculate`, which works out a sum of numbers exactly, given to a block that works figures out, whose finish with a figure no tool gave is sent back once; the replanner shown what each block reads and told to name the block that holds the data instead of copying it, and a rewritten objective pointed at the block's inputs; what a block passes on naming dates and times, not a yes or no; a file after "in" that is not there yet taken as the file to write, and one that is asked about on the plan card, which plans again with the answer; from the development round, a site grant given the pages the request names; version 0.4.0 with engine 0.10.0, and its release notes. Done when the new held-out set passes at least 6 more of its 30 runs than on main's code (12 of 30 there), the example task at least 8 of 10, and the 51-task eval at least 48 of 51. Measured on M22's code: the held-out set 21 of 30 (9 more: met), the example task 8 of 10 (met), the eval 48 of 51 (met) |

## 0. How to use this document

- This is the plan for turning the AEL engine into a downloadable desktop product.
- Work through it milestone by milestone (section 8), as stacked pull requests.
- After each PR, report to the user and wait for their go-ahead before starting the next.
- Section 3 lists the decisions. Most are confirmed. The rest have defaults, and the table says at which milestone to ask the user about each.
- Claims marked **verify** came from secondary sources or could not be confirmed during research. Check them against the primary source before you build on them.
- This file lives in the repo as `docs/plan/DESKTOP_PLAN.md` (since M0b). Keep the **Milestone status** table at the top current, as `engine/docs/ROADMAP.md` does for the engine.

## 1. Product in one page

AEL becomes a desktop app for macOS, Windows and Linux. It works like this:

1. **Download and extract.** The user downloads a zip, an AppImage or a per-user installer from the website, then opens the app.
2. **Setup wizard.**
   - On first launch the wizard probes the machine: OS, CPU, RAM, disk, GPU and VRAM, Docker, display server.
   - It proposes a setup sized to that machine.
   - It installs what the plan needs, into the app's own data folder: local models through Ollama, a local Postgres with pgvector, and optional modules.
3. **Sign in.** The user signs in with an account on the creator's Supabase project. Supabase holds login identity only.
   - Everything else stays on the user's machine: workflows, documents, memory, runs, email, CRM data, credentials.
   - There is no telemetry.
4. **Assistant.** The user states an objective in plain language.
   - The planner writes an AEL workflow, and the checker validates it.
   - The user sees the steps and the permissions they need, approves, and watches the run live.
   - Effectful actions pause for approval, exactly as the AEL policy model already works.
5. **Tool roster.** A browsable catalogue of every capability, grouped into packs:
   - files and documents, memory, web search, computer use, personal data (mail, calendar, contacts), MCP servers, HTTP and webhooks, media.
   - Each tool shows its permissions, hardware needs and setup state.
6. **Workspace.** A VS Code-class editor inside the app, with:
   - an integrated terminal and managed language runtimes;
   - a panel of running dev servers, and in-app previews of what they serve;
   - a coding agent built on AEL agents.
7. **Packs and tool builder.**
   - Pre-shipped agent packs: lead research, sales outreach, lead magnets, email automation, a compliant LinkedIn assistant, automation starters.
   - Users build their own tools by describing them. The planner writes AEL, the user reviews and dry-runs it, then saves it into the roster.
8. **Modules.** Optional, hardware-gated add-ons (speech, image, image-to-video) installed on demand. Each shows whether this machine can run it.
9. **Website.** A website on Vercel for the landing page, downloads, privacy policy and docs. Installers are hosted on the public `mkshk/ael` repo's GitHub Releases.

The UI must be elegant and robust: calm visuals, keyboard-first, and accessible. Every state is designed (loading, empty, error, offline), and nothing loses work.

## 2. Starting point (what exists today)

- **AEL engine v0.7.0** in `/home/xeno/ai-server/ael`: Python 3.11+, MIT, standard-library core.
  - Language: lexer, parser, checker, typed AST, diagnostics, versioned IR (`ael-ir/1`).
  - Runtime: asyncio scheduler, retries, timeouts, verification, if / for each / parallel.
  - Policy: `ael.toml` with permissions and approvals; the rule is that permissions only shrink.
  - Store: SQLite or Postgres, with checkpoints, resume, replay and inspect.
  - Models: Ollama and OpenAI-compatible clients, with model roles.
  - Planner: draft, then repair, with a JSON-outline fallback and an eval set.
  - Agents: model-backed, with budgets; tool calls are checkpointed steps.
  - Sandbox: `code.python` runs in Docker with no network.
  - Web: `web.fetch` with robots.txt handling, SSRF guard and pacing.
  - Integrations: optional Playwright `browser.fetch`, directory watch, MCP stdio bridge.
- **CLI commands:** check, compile, plan, run, draft, eval, runs, inspect, approve, resume, replay, capabilities, builtins, ast, models, watch, mcp, policy.
- **Tests:** 445 pass and 1 is skipped (Postgres).
- **Docs:** `ael/docs/` holds ARCHITECTURE, LANGUAGE_SPEC, IR, RUNTIME_SPEC, CAPABILITIES, SECURITY, MODELS, PLANNER, MCP and ROADMAP.
- **Already planned in the engine but not built:**
  - agent `memory: read | read_write` (it fails today with `ImplementationMissing`);
  - a persistent vector index (`vector.rank` only ranks the vectors it is given);
  - an LSP, MCP over HTTP, cross-file imports.
  - Sub-workflows work within a single file (`use workflow.name`).
- **Pull requests in `mkshk/xeno-bot`:**
  - #4 (AEL PR 1) is merged into `main`, as merge commit `7bc14b9`.
  - #6–#14 are merged, but each into its stacked base branch (`ael/01-frontend` … `ael/09-agents`), not into `main`.
  - #15 (`ael/11-integrations` → `ael/10-sandbox`) is open.
  - **The complete, linear engine history is the branch `ael/11-integrations`**: 12 commits, all under `ael/`. No AEL commit touched anything outside `ael/`.
  - Xeno's last commit before AEL is `d369fef`, the merge of PR #5. The user wants xeno-bot rolled back to it (D11, M0).
- **Not reused: Xeno**, the local chat app in the same repo (FastAPI, React, Docker Compose). It was a proof of concept. AEL Desktop is a new product in a new repo.
- **Dev machine:**
  - WSL2 Ubuntu on a Windows laptop, with Docker Desktop.
  - RTX 3070 Laptop GPU with 8 GB, Ryzen 9 5800HX, about 14 GB RAM visible to WSL, about 800 GB free disk.
  - `gh` is installed. Node, npm, uv and ripgrep are **not** installed.
  - The global git identity is unset. `/home/xeno/ai-server/.git/config` sets `user.name` and `user.email` locally; copy them into the new repo's local config without printing the email.
  - Xeno's Ollama models: `/home/xeno/ai-data/ollama/models`, 63 GB. The files are owned by root and readable by everyone, so a copy works and hard links do not (`fs.protected_hardlinks=1`).

## 3. Decisions

Confirmed by the user on 2026-12-22, unless the Status column says otherwise. Ask about the open ones at the milestone shown, with the recommended option first.

| # | Decision | Choice | Status | Notes |
|---|---|---|---|---|
| D1 | Product and repo name | App name **AEL**; repo **`mkshk/ael`** | Confirmed; the user created the repo | GitHub repos can be renamed later (Settings → Rename; old URLs redirect). |
| D2 | Repo visibility and installers | The repo is **public**, so installers go on **this repo's GitHub Releases**. No separate releases repo | Follows from the user's choice | The website links to GitHub Releases, never to binaries hosted on Vercel. Public repos run standard GitHub Actions runners free, macOS included (**verify** current terms). Because the code is public, settle D10 in M0. |
| D3 | Editor inside the Workspace | **Eclipse Theia** (EPL-2.0), embedded in the app's Workspace | Confirmed ("Theia is fine") | Extensions come from Open VSX. M5a is now a Theia *integration* spike, no longer a three-way comparison. |
| D4 | Desktop shell | **Electron** + React + TypeScript | Default; not asked separately | Fits Theia, which is itself Electron and Node based. |
| D5 | Platforms and test hardware | CI builds all three OSes from M1. Hand-testing on Linux (WSLg), Windows (the host) and **macOS on the user's Apple Silicon Mac** | Confirmed: the user has a Mac | The agent cannot reach the Mac. Any PR that touches macOS behaviour includes a short manual test checklist; the user runs the CI artifact and reports back. mac-arm64 has priority over mac-x64. Since M1a, CI runs macOS on Intel runners only, and Apple Silicon is verified on the user's Mac: [decision 0001](../decisions/0001-apple-silicon-verification.md). |
| D6 | Code signing | **Sign before public launch**: Apple Developer Program (about USD 99/yr per Apple staff on the forums, **verify**) with Developer ID and notarisation; Windows through Azure Artifact Signing, or an OV certificate if Azure does not accept the user (**verify** price and eligibility for individuals) | Confirmed | Enrolment takes the user's identity and can take days, so remind the user to start it by M2. The user stores the signing secrets in GitHub Actions secrets. The agent never asks for certificate passwords in chat. Unsigned beta builds are fine before launch. |
| D7 | Sign-in policy | Sign in once online. The app then works offline and revalidates when online. After 30 days without a successful refresh it asks to sign in again | Confirmed 2026-12-23 (M4) | Alternatives: never expire offline; sign-in optional. Built as in `docs/decisions/0007-accounts-and-sign-in.md`, decision 6. |
| D8 | Cloud AI | **Local by default.** Bring-your-own key (BYOK) is optional, opt-in per model role and per workspace. When a remote provider is active, a visible "data leaves this machine" banner shows | Confirmed ("BYOK too, but defaults to local") | Providers: OpenAI-compatible (already in the engine, with `api_key_env` and `allow_remote`) and Anthropic (new client). Keys live in the OS keychain and reach the engine as environment variables at spawn time, never in `policy.toml`. Built in M5c, with the Settings UI. |
| D9 | Coding agent and host execution | The coding agent's terminal commands run on the host **only after approval of each command**, or under allowlist rules the user writes. File edits show as diffs and need approval by default | Confirmed 2026-12-23: "Approve each + my allowlist" for commands, "Approve each diff" for edits, containers in M5 | This is a deliberate exception to "do not execute arbitrary generated code directly on the host", scoped to the workspace folder the user opened. Optional dev-container mode when Docker is present. |
| D10 | Licensing of the new repo | `engine/` is **MIT** (`engine/LICENSE`). Everything else in the repo (app, website, packs, docs, scripts) is **all rights reserved** until the user chooses otherwise (root `LICENSE`). Copyright holder: **mkshk** | Confirmed 2026-12-22 (M0a) | Alternatives considered: everything MIT; engine MIT with the rest Apache-2.0. "All rights reserved" can be loosened later; a permissive grant cannot be withdrawn for released code. ComfyUI (GPL-3.0) and SearXNG (AGPL-3.0) run unmodified as separate processes, downloaded on demand, with source links. Theia is EPL-2.0 (weak copyleft, file-level). |
| D11 | Xeno | **Roll `mkshk/xeno-bot` back to its last pre-AEL commit, `d369fef`**, and remove AEL from it. Stop the Xeno stack | Confirmed ("keep Xeno to its commit till before the AEL and roll back the history accordingly") | Exact steps in M0. Make a backup bundle first. Never use `docker compose down -v`, and never delete `/home/xeno/ai-data`. Before the force-push, show the user the exact commands and get a final go. |
| D12 | Supabase | The user creates the project and sets the project URL and the publishable key as repository variables, never the secret (service-role) key. Providers: **email links only** (with the code in the email as a fallback). "Delete my account" through an Edge Function. Move to the paid plan before public launch | Confirmed 2026-12-23 (M4): email links only; the Edge Function yes | The free plan pauses a project after a week of low database activity, and limits auth to 50,000 MAU. |

## 4. Fixed constraints (not up for decision)

1. **Local first.** The only network traffic the app makes by itself:
   - Supabase auth;
   - update checks and downloads from GitHub Releases;
   - model and module downloads, each verified by SHA-256;
   - web access the user has granted;
   - cloud providers the user has opted into.

   Everything else is blocked in the main process. A **Network activity** panel lists every outbound connection the app made.
2. **No user content on Supabase.** No app tables, unless the user later approves one with RLS on. The service-role key never ships in the app.
3. **No telemetry.** Crash logs stay local. The user can export them by hand.
4. **AEL's security model carries over unchanged:**
   - permissions only shrink;
   - no workflow, pack, planner output or agent can grant itself permissions;
   - effectful steps need approval as the policy says;
   - all LLM output is untrusted input.
5. **Approvals and policy changes come only from the user.**
   - The engine accepts them only with a user-presence token. The Electron main process holds that token, and attaches it only after a click in the app's own UI.
   - The editor, previews and agents never get it.
6. **LinkedIn.**
   - Not built:
     - scraping;
     - automated connection requests, messages, likes or comments;
     - computer-use or browser automation on linkedin.com. This is denied by default in policy.
   - Why: the LinkedIn User Agreement §8.2 and the Help page "Prohibited software and extensions" forbid bots, scraping and extensions that automate activity, and accounts get restricted.
   - Built: drafting, and posting to the user's *own* profile through the official Share on LinkedIn API with the user's OAuth consent.
7. **Outbound email.**
   - Sends need approval by default, and run under daily caps.
   - The pack keeps a suppression list of people who opted out.
   - Every message carries an unsubscribe link and the sender's postal address (CAN-SPAM).
   - The pack documents GDPR and PECR obligations for EU and UK recipients.
8. **Respect robots.txt and site terms**, as `web.fetch` already does. The same rules extend to every new web tool.
9. **Never document planned features as implemented.** ROADMAP status columns are the source of truth.
10. **Everything for development lives in `/home/xeno/ael`** (section 5.5): code, toolchains, caches, dev data and model weights.
    - Small toolchains install into `.tools/` without asking: Node LTS, pnpm, uv, ripgrep. List them in the PR report.
    - Nothing goes system-wide, and nothing needs sudo.
    - The one exception is Docker's own image storage. Persistent dev services use bind mounts into `.data/`.

    **Ask the user before any large install**, and state the size first. This covers:
    - Playwright browsers, CUDA or torch stacks, ComfyUI and its models;
    - the Supabase local stack images, Xcode, Wine;
    - anything that needs sudo, or that installs system-wide on Windows.
11. **Never install anything system-wide on the end user's machine** without an explicit prompt. The app installs into its own data folder, needs no admin rights, and never edits the system PATH.

## 5. Architecture

### 5.1 Processes and trust boundaries

```
┌──────────────────────────── Electron app ─────────────────────────────┐
│ Main process (trusted)                                                │
│  • window manager, single-instance lock, deep links (ael://)          │
│  • Supabase auth (PKCE), session in OS keychain via safeStorage       │
│  • engine supervisor (spawn, health, restart, logs)                   │
│  • holds engine tokens: app (full) + user-presence (approve/policy)   │
│  • network egress allowlist, updater, module/model downloader         │
│                                                                       │
│ Renderer: React UI (sandboxed, contextIsolation, strict CSP)          │
│  └─ talks to main over a typed, validated IPC bridge only             │
│ WebContentsView: Workspace editor (separate session partition)        │
│  └─ gets an "editor" engine token: check/compile/draft/dry-run only   │
│ WebContentsView(s): preview browser (separate partition, no Node)     │
└───────────────────────────────────────────────────────────────────────┘
        │ HTTP + SSE on 127.0.0.1:<random>, bearer token, Host check
┌───────▼──────── AEL engine (Python, bundled runtime) ─────────────────┐
│ `ael serve`: REST + SSE API over the existing engine                  │
│ runs, approvals, store, planner, agents, capabilities, scheduler,     │
│ triggers (cron, file watch, local webhook, mail arrival)              │
└──┬─────────────┬──────────────┬───────────────┬──────────────┬────────┘
   │             │              │               │              │
 Ollama     Postgres+pgvector  Editor server   Docker/Podman   Modules
 (managed   (managed cluster,  (Theia or VS    (if present:    (ComfyUI,
  or user's) per-profile DB)    Code server)    code.python)    STT, TTS, SearXNG)
```

- All local servers bind to `127.0.0.1` on random ports, each with its own token or password.
- The engine checks the `Host` header (DNS-rebinding defence), sends no CORS headers, and refuses any `Origin` not on its allowlist.
- The editor server and preview browser never see the app token or the user-presence token.

### 5.2 Engine API (M1, sketch)

```
GET  /v1/health                         version, ir_version, pid
GET  /v1/doctor                         machine profile + tier (M3)
GET  /v1/capabilities[?category=]       roster metadata incl. ui + requirements
GET  /v1/capabilities/{name}
POST /v1/check      {source, path?}     diagnostics (same JSON as `ael check --json`)
POST /v1/compile    {source}            ir + plan
POST /v1/draft      {objective, context?}  planner; streams attempts
POST /v1/runs       {source | tool_ref, inputs, mode: run|dry_run|mock}
GET  /v1/runs, /v1/runs/{id}
GET  /v1/runs/{id}/events               SSE, resumable with Last-Event-ID
POST /v1/runs/{id}/approvals/{node}     {decision, note}      user-presence token
POST /v1/runs/{id}/resume | cancel | replay
GET  /v1/policy;  PUT /v1/policy                             user-presence token
GET  /v1/models;  POST /v1/models/pull                       progress via SSE
GET/POST /v1/tools                      saved user tools (workflow-as-capability)
GET/POST /v1/triggers                   schedules, watches, webhooks
```

- Implement it as an optional extra, `ael[serve]`, on Starlette and uvicorn.
  - Both are small, and the justification goes in the PR.
  - The standard-library core stays dependency-free.
- Events reuse the CLI's progress events. Write an event schema doc.

### 5.3 Data layout

- **Base folders:**

| OS | Settings | Large data |
|---|---|---|
| macOS | `~/Library/Application Support/AEL/` | the same folder; caches in `~/Library/Caches/AEL/` |
| Windows | `%APPDATA%\AEL\` | `%LOCALAPPDATA%\AEL\` |
| Linux | `$XDG_CONFIG_HOME/ael` | `$XDG_DATA_HOME/ael`; caches in `$XDG_CACHE_HOME/ael` |

- The setup wizard can move the large-data folder (models, modules) to another drive.
- **Layout under the data root:**
  - `bin/`: Ollama, Postgres, ripgrep, editor server.
  - `runtimes/`: bundled Python, managed Node and Python for the Workspace.
  - `models/`: Ollama models (`OLLAMA_MODELS`).
  - `modules/<id>/<version>/`.
  - `pg/`: one cluster. Each profile gets its own database and role.
  - `profiles/<supabase_user_id>/`, holding:
    - `policy.toml`, `tools/`, `packs/`, `workspaces.json`;
    - `memory/`, `logs/`, `backups/`.
- **Secrets** (session, Postgres passwords, OAuth tokens, API keys) live in the OS keychain through Electron `safeStorage`.
  - On Linux without a secret service, safeStorage falls back to plain text. Detect that with `safeStorage.getSelectedStorageBackend()`, warn the user, and offer a passphrase.
- **Sign-out** keeps local data. "Delete local data" is a separate, confirmed action.

### 5.4 Repo layout (new repo)

```
engine/      Python package `ael` (history imported from xeno-bot/ael)
app/         Electron + React desktop app (main/, preload/, renderer/)
editor/      AEL editor extension (syntax, diagnostics, run, agent panel) + editor-server integration
packs/       pre-shipped agent packs (.ael, manifests, prompts, fixtures, tests)
modules/     module manifests and install recipes
catalog/     model catalog (tiers, sizes, licences, sha256), versioned JSON
supabase/    config.toml, migrations (expected empty), SETUP.md
web/         Next.js website for Vercel
scripts/     bundling (python runtime, postgres, ollama), signing, release helpers
docs/        product docs; engine docs move to docs/engine/
.github/     CI: engine tests, app build matrix, release
.vscode/     settings.json excluding .data/.tools/.cache/.venv from watchers and search

# gitignored, local only (section 5.5)
.tools/  .venv/  .cache/  .data/  node_modules/
```

Use pnpm workspaces for the JavaScript side. Pin the current Node LTS and current stable Electron (**verify** versions at M2).

### 5.5 Development folder (`/home/xeno/ael`)

The user wants everything for this project in one folder, including model data, and will open that folder in the IDE.

```
/home/xeno/ael/
  <repo files>               engine/, app/, editor/, packs/, ...   (tracked)
  handoff/                   this plan + the handoff prompt (copied to docs/plan/ in M0b; the local folder is deleted once M0b merges)
  .tools/                    node, pnpm, uv, rg, ollama (dev binaries)        gitignored
  .venv/                     engine dev virtualenv (Python 3.12)             gitignored
  .cache/                    uv, npm, pnpm store, electron, playwright caches gitignored
  .data/                     dev app data root (AEL_DATA_DIR)                gitignored
    models/                  OLLAMA_MODELS for the dev Ollama
    pg/  modules/  runtimes/  profiles/  hf/
    backups/                 includes the xeno-bot backup bundle from M0
```

- **`scripts/dev-env.sh`** (tracked) sets, for every shell and tool run:
  - `PATH` with `.tools/*/bin` first;
  - `AEL_DATA_DIR=$ROOT/.data`;
  - `OLLAMA_MODELS=$ROOT/.data/models` and `OLLAMA_HOST=127.0.0.1:11435`;
  - `UV_CACHE_DIR`, `npm_config_cache`, the pnpm `store-dir`, `ELECTRON_CACHE` and `PLAYWRIGHT_BROWSERS_PATH` under `.cache/`;
  - `HF_HOME=$ROOT/.data/hf`.

  Source it before any command.
- **Dev Ollama** runs natively from `.tools/ollama` on port 11435. This is the same pattern as the app-managed Ollama in M3, and it uses the WSL CUDA driver.
  - **Seed the models** by copying them from Xeno's store, `/home/xeno/ai-data/ollama/models`, not by downloading again.
  - To copy one model, copy its manifest (`manifests/registry.ollama.ai/library/<name>/<tag>`) and every blob that manifest names. Never modify or move the source.
  - **Copy set**, about 29 GB:

    | Model | Size |
    |---|---|
    | `qwen3.5:9b-q4_K_M` | 6.6 GB |
    | `qwen3:8b-q4_K_M` | 5.2 GB |
    | `qwen2.5-coder:7b-instruct-q4_K_M` | 4.7 GB |
    | `qwen3-vl:8b-instruct-q4_K_M` | 6.2 GB |
    | `qwen3-embedding:0.6b` | 0.6 GB |
    | `qwen2.5vl:3b` | 3.2 GB |
    | `qwen3:4b` | 2.5 GB |

  - Tell the user the total before copying.
  - Point `[models]` in the dev `policy.toml` at `http://127.0.0.1:11435`. Keep `num_ctx = 8192` for chat roles, because the GPU has 8 GB.
- The IDE settings exclude `.data/`, `.tools/`, `.cache/` and `.venv/` from file watching and search. Model blobs are large.
- **Do not reuse Xeno's services.** After M0, nothing in this project calls `xeno-ollama`, `xeno-postgres` or any other Xeno container.

## 6. Technology choices

| Area | Choice | Why |
|---|---|---|
| Shell | Electron, electron-vite, electron-builder, electron-updater | Mature packaging and auto-update for all three OSes, the same Chromium everywhere, Node in the main process for the editor stack and node-pty |
| UI | React, TypeScript (strict), Tailwind, Radix primitives (shadcn/ui pattern), lucide icons, cmdk command palette, TanStack Query + Router, Zustand, zod for IPC validation | Accessible primitives, fast iteration, typed boundaries |
| Fonts | Inter (UI), JetBrains Mono (code); both OFL, bundled | Offline and consistent |
| Graphs | React Flow for the run graph; Mermaid export stays available | Interactive trace view |
| Editor | **Eclipse Theia** (D3, confirmed); extensions from Open VSX (EPL-2.0 registry; **verify** usage tiers) | Built for white-label desktop products on all three OSes, with VS Code extension compatibility. Microsoft's Marketplace terms limit it to Microsoft products, so Open VSX it is |
| Engine runtime | python-build-standalone CPython 3.12 + wheels installed with uv into a relocatable folder | Known pattern for Electron. Watch for absolute paths in uv-created installs, and sign every bundled binary on macOS |
| LLM runtime | Ollama: reuse the user's install if present, else an app-managed binary on a private port with `OLLAMA_MODELS` in the data folder | Ollama documents no silent-install flag. Standalone builds exist (for example the Windows zip with only the CLI and GPU libraries). No admin rights needed |
| Database | App-managed Postgres (16 or 17) + pgvector; SQLite for the "Minimal" profile | The user asked for local Postgres; the engine already supports both. Spike the packaging (M3) |
| Search | Opt-in search APIs with the person's own key (Brave Search API, Mojeek Search API), or the person's own SearXNG at an address they give. AEL does not install SearXNG (owner, 2026-12-24; [decision 0010](../decisions/0010-web-search.md)) | The major engines' robots.txt forbid the scraping a managed SearXNG would do; an API used with the person's key is used under its terms |
| Sandbox | Docker or Podman if present, for `code.python` and dev containers | Never auto-install Docker. Docker Desktop needs a paid subscription in larger companies; tell the user |
| Auth | supabase-js in the main process, PKCE flow, system browser, `ael://auth/callback` deep link, loopback fallback | RFC 8252: no embedded webviews for OAuth |
| Website | Next.js on Vercel; downloads link to GitHub Releases | The Vercel Hobby plan is for non-commercial personal use only. A free app is likely fine, but monetising means moving to Pro |

## 7. UI and UX specification

### 7.1 Information architecture

Left rail, top to bottom:
- **Home**
- **Assistant**
- **Workspace**
- **Runs**
- **Tools**
- **Automations**
- **Packs**
- **Modules**
- **Memory**
- **Settings**

Pinned at the bottom: the approvals inbox (with a badge), machine status (GPU and VRAM, the model loaded, engine health) and the account.

| Screen | Purpose and key elements |
|---|---|
| Setup wizard | Welcome → machine scan (live checklist) → proposed plan (Recommended / Minimal / Custom, with download size and disk use per item) → data folder → install with resumable progress → sign in → done |
| Home | Pending approvals, recent runs, quick actions from installed packs, setup health |
| Assistant | Chat-style objective input. The response is a **plan card**: readable steps, each with an effect badge (read / write / irreversible / external), and the permissions it needs in plain words. Buttons: Run, Dry run, Edit as AEL. The live trace shows inline. History is saved locally |
| Runs | List with filters, run detail (graph + timeline + node inspector with inputs, outputs, verification and checkpoints), resume / replay / cancel |
| Approvals | One focused view per request: what will happen, the exact arguments, a diff or preview where possible, which policy rule triggered it, and Approve / Deny / Approve similar for this run |
| Tools | Roster by category, with search. Each card: description, effect class, scopes, hardware needs, status (ready / needs setup / unsupported here) and a "Try it" form generated from the contract |
| Automations | Triggers (schedule, folder watch, webhook, mail arrival) bound to workflows; on/off, last run, next run |
| Packs | Installed and available packs; install shows the requested permissions before anything is granted |
| Modules | Catalogue filtered by this machine's profile: compatible / runs slowly / not supported (with the reason), size, licence |
| Memory | Everything the agents remember and every indexed document: search, view, edit, delete, export, plus watched folders |
| Workspace | Embedded editor + terminal, Servers panel (ports, logs, Preview), preview tabs, coding agent panel |
| Settings | Models and roles, policy (readable view; edits go through the user-presence flow), data location, privacy and network activity, accounts and connections, updates, about and licences |

### 7.2 Visual direction

- **Calm and precise.**
  - Neutral greys with one accent colour.
  - Thin borders rather than heavy shadows, generous whitespace.
  - An 8 px spacing grid; a 13–14 px base UI size.
  - Motion: 150–200 ms ease-out, and none for large layout changes.
- **Dark and light themes** are both first-class, with a density setting.
- **Effect badges** and their icons are the product's signature. Use them the same way everywhere: plan cards, approvals, the roster, run nodes. Never use colour alone; always add an icon and a label.
- **Design tokens** live in one file (colour, type scale, spacing, radius, elevation, motion) and are shared by the app and website.
- **Empty states** teach the next action. Errors say what happened, what was kept, and what to do next.

### 7.3 Quality bar

- WCAG 2.2 AA: full keyboard navigation, visible focus, screen-reader labels, reduced-motion support.
- A command palette (Ctrl/Cmd+K) reaches every screen and the common actions.
- Every async view has loading, empty, error and offline states.
- If the engine disconnects, a banner appears and the app reconnects by itself.
- Drafts autosave locally, so a crash loses no typed objective or unsaved workflow.
- Long tasks always show progress and a Cancel button.
- All strings go through an i18n layer (English only at first).
- Every UI PR includes screenshots of light and dark themes, plus an Electron end-to-end test through Playwright's Electron support. That support does not download browsers. Still ask before adding any browser download.

## 8. Milestones

Each milestone is one or more stacked PRs on the new repo. Each PR:
- leaves the tree working;
- adds tests;
- updates docs and ROADMAP status;
- is reported to the user before the next one starts.

Research current versions, licences and download URLs at the start of each milestone.

### M0. Repo bootstrap, dev environment, Xeno rollback (1 push + 1 PR + housekeeping)

**M0a: import the engine (the first push creates `main`)**

1. Ask the user about D10 (licensing). The repo is public.
2. Copy the git identity from `/home/xeno/ai-server/.git/config` (`user.name`, `user.email`) into `/home/xeno/ael/.git/config`. Don't print the email.
3. **Initial commit:** a `.gitignore` covering `.tools/ .venv/ .cache/ .data/ node_modules/ handoff/`, plus Python and Node defaults.
4. Back up xeno-bot before anything changes:
   ```
   mkdir -p .data/backups
   git -C /home/xeno/ai-server bundle create /home/xeno/ael/.data/backups/xeno-bot-before-rollback.bundle --all
   ```
5. Import the engine with its history. Use the commit id, not the branch name, because the branch is deleted later:
   ```
   SPLIT=$(git -C /home/xeno/ai-server subtree split --prefix=ael 850d4d4)
   git subtree add --prefix=engine /home/xeno/ai-server "$SPLIT"
   git tag -a engine-v0.7.0 -m "AEL engine v0.7.0, imported from mkshk/xeno-bot"
   ```
   - This was checked in a scratch repo on 2026-12-22: the split has 12 commits.
   - `git log --oneline` shows them below the "Add 'engine/' from commit …" merge.
   - `git log -- engine` shows only the merge. That is expected: a path-limited log doesn't follow paths from before the move.
   - `subtree split` writes objects only. It doesn't touch the ai-server working tree.
6. Create `.venv` (Python 3.12) and run the engine tests from `engine/`. Push `main` and the tag with the credential pattern from the handoff prompt.

**M0b: bootstrap PR (branch `m0/bootstrap` → `main`)**

- Move this plan to `docs/plan/DESKTOP_PLAN.md`, with a milestone status table. Add a root `README` covering what AEL is, its status and dev setup, plus `CONTRIBUTING` and the `LICENSE` files (D10). The engine keeps MIT in `engine/LICENSE`.
- `scripts/dev-env.sh` and `scripts/bootstrap-dev.sh`. The bootstrap script downloads Node LTS, uv and ripgrep into `.tools/`, verifies their checksums, and enables pnpm through corepack. Add `.vscode/settings.json` with the excludes.
- Update the engine metadata (repository URL → `mkshk/ael`) and fix README paths. No behaviour changes.
- **CI:** engine tests on ubuntu, windows and macos with Python 3.12. Docker and Postgres tests are skipped where the service is absent. Fix real Windows and macOS failures, such as path handling.
- Create only the folders the current milestone needs. No empty scaffolding for later milestones.

**M0c: dev Ollama and Xeno retirement** (housekeeping; report it, no PR)

1. **Stop the Xeno stack.** Read `/home/xeno/ai-server/stop.sh` first, and use it if all it does is stop the services; otherwise run `docker compose stop`. Never run `down -v`, and never delete `/home/xeno/ai-data`.
2. **Dev Ollama** (section 5.5):
   - State the download size, then install the Linux standalone Ollama into `.tools/ollama`.
   - Copy the model set, about 29 GB; tell the user before you start.
   - Start Ollama on `127.0.0.1:11435`.
   - Run `ael models --check`, then run `examples/research_agent.ael` live.
3. **Roll back xeno-bot.** Do this only after `main` on `mkshk/ael` shows the engine history on GitHub.
   - Comment on PR #15 with "AEL moved to https://github.com/mkshk/ael (engine/, full history)", then close it.
   - Show the user these commands and wait for a final go:
     ```
     cd /home/xeno/ai-server
     git checkout main                 # local main is 263c7d3, an ancestor of d369fef
     git merge --ff-only d369fef       # local main -> last pre-AEL commit
     git push --force-with-lease=main:7bc14b9 origin main   # rewinds origin/main past the PR #4 merge
     git push origin --delete ael/01-frontend ael/02-checker ael/03-ir ael/04-runtime ael/05-policy \
       ael/06-persistence ael/07-local-ai ael/08-planner ael/09-agents ael/10-sandbox ael/11-integrations
     git branch -D ael/01-frontend ael/02-checker ael/03-ir ael/04-runtime ael/05-policy \
       ael/06-persistence ael/07-local-ai ael/08-planner ael/09-agents ael/10-sandbox ael/11-integrations
     ```
   - If branch protection rejects the force-push, ask the user to lift it for one push. Use `git revert -m 1 7bc14b9` instead only if the user prefers that; it keeps the history but removes `ael/`.
   - Verify:
     - `git ls-tree --name-only origin/main` has no `ael`;
     - `git ls-remote origin 'refs/heads/ael/*'` is empty;
     - `git status` is clean, and the checkout is at `d369fef`.
   - GitHub keeps the merged PRs #4 and #6–#14 in its PR list, along with their `refs/pull/*` refs. Nobody can delete those through git; say so in the report.

Acceptance:
- `mkshk/ael` `main` holds `engine/` with the 12 history commits and the tag `engine-v0.7.0`.
- The M0b PR is green on three OSes.
- The engine tests pass from `.venv`.
- The dev Ollama on port 11435 serves the copied models.
- xeno-bot `main` is at `d369fef`, with no `ael/*` branches and PR #15 closed.
- The Xeno containers are stopped, and `/home/xeno/ai-data` is untouched.

### M1. Engine as a local service (2–3 PRs)

- **M1a: `ael serve`.**
  - Implement the API in 5.2: tokens (app / editor / user-presence), Host and Origin checks, SSE events with replay.
  - Add a profile-aware data root and `ael serve --data-dir`.
  - Tests cover auth failures, DNS-rebinding Host values, event resumption and approval through the API.
- **M1b: roster metadata and user tools.**
  - Add an optional `ui` block to capability manifests (display name, category, icon, short description) and a `requirements` block (module, hardware).
  - **Workflow-as-capability:**
    - A saved workflow becomes a roster tool `tool.<name>`.
    - Its contract comes from its `input` block and outputs, its effects are the union of its steps', and its scopes are the scopes its steps need, as for `use workflow.x` ([decision 0003](../decisions/0003-tool-scopes-from-steps.md); the plan first said "its declared permissions").
    - Callers still need every scope (permissions only shrink).
    - The design note goes in `engine/docs/IR.md`.
- **M1c: packaging spike** for the engine.
  - Build a relocatable folder: python-build-standalone 3.12 + `ael[serve]` + extras.
  - Build it in CI for linux-x64, win-x64 and mac-x64 (native), and for mac-arm64 cross-built on the Intel runner; the user runs the mac-arm64 bundle on their Mac ([decision 0001](../decisions/0001-apple-silicon-verification.md)).
  - Prove it runs after being moved to another path.
  - Record the size.

Acceptance: a scripted HTTP client runs the existing examples through `ael serve`, including an approval pause and a resume. The CI-built bundle runs on all three OSes.

### M2. Desktop shell and design system (2–3 PRs)

- **M2a: app skeleton.**
  - Main, preload and renderer, with:
    - `contextIsolation`, `sandbox: true`, no `nodeIntegration`, a strict CSP;
    - `setWindowOpenHandler` denying new windows, navigation blocked;
    - a permission-request handler that denies by default;
    - Electron fuses (RunAsNode off, ASAR integrity on, cookie encryption on).
  - Typed IPC with zod validation.
  - An engine supervisor: spawn, health check, restart with backoff, log files, graceful shutdown.
  - A single-instance lock.
- **M2b: design system and core screens.**
  - Tokens, themes, the components in use, command palette, left rail.
  - Screens: Home, Runs (list + detail with React Flow graph), Approvals, Tools (roster from `/v1/capabilities`), Settings (models, policy view, data location).
- **M2c: AEL editing.**
  - A Monaco-based AEL editor with syntax highlighting and live diagnostics through `/v1/check`.
    (Built on CodeMirror 6 instead, which works under the window's Content-Security-Policy: see
    `docs/decisions/0005-codemirror-for-the-lightweight-editor.md`.)
  - Dry-run and Run buttons. This is the lightweight editor; the full Workspace comes in M5.

Acceptance: on Linux (WSLg) and on Windows, the app starts the engine, runs `examples/triage_invoices.ael` with a real approval clicked in the UI, and shows the trace. Screenshots go in the PR.

### M3. First-run setup: hardware probe and provisioning (2 PRs)

- **M3a: `ael doctor --json` and the `/v1/doctor` endpoint.** The probe reports:
  - OS, version, arch; CPU model, cores, AVX2; RAM; free disk on the chosen data drive.
  - **GPUs:**
    - NVIDIA through `nvidia-smi` or NVML: name, VRAM, driver, CUDA.
    - Apple Silicon: chip, unified memory (`sysctl hw.memsize`), Metal.
    - AMD: `rocm-smi` on Linux.
    - Windows adapters: use DXGI or the registry `HardwareInformation.qwMemorySize`. Don't use `Win32_VideoController.AdapterRAM`, which caps at 4 GB.
  - Docker or Podman present; Wayland or X11; an existing Ollama and its models.
  - It computes a tier (section 9). llmfit is a useful reference for this approach (**verify** its licence before reusing code).
- **M3b: provisioning.**
  - **Wizard UI** with Recommended, Minimal and Custom plans.
  - **Downloader:** resumable, SHA-256 checked, pausable, with disk-space preflight.
  - **App-managed Ollama:** private port, `OLLAMA_MODELS` in the data folder, started and stopped with the app. If the user already has Ollama, offer to reuse it.
    - Findings from the dev Ollama (M0c, v0.40.25): on first start Ollama writes an identity key to `$HOME/.ollama`, so the managed server needs `HOME` pointed into the data folder; set `OLLAMA_NO_CLOUD=1` (it disables Ollama's remote inference and web search); set `CUDA_CACHE_PATH` into the data folder. The Linux x64 build is 1.76 GB compressed (`.tar.zst`, CUDA 12 and 13 libraries) and 2.6 GB unpacked.
    - The first load of a model on a fresh machine includes CUDA kernel compilation: on the RTX 3070 the 9B model took about 95 s to load the first time and 23 s once the kernel cache was warm. The wizard should warm each installed model once, with progress shown.
  - **App-managed Postgres + pgvector.** Spike to pick between:
    - theseus-rs PostgreSQL binaries plus pgvector built in CI;
    - Python wheels that bundle both (pgserver, pgbox);
    - `@boomship/postgres-vector-embedded`.

    Judge them on all target OSes and arches, PG ≥ 16, pgvector ≥ 0.8, licence and maintenance.
  - **Cluster setup:** initdb, SCRAM password kept in the keychain, a scheduled `pg_dump` to `backups/`, and a documented upgrade path.
  - **Model catalog:** `catalog/models.json`, versioned, and pinned by SHA-256 where the source allows it.
  - **Reset and uninstall:** remove everything under the data root.

Acceptance:
- On a fresh profile on the dev machine, the wizard installs Ollama, a tier-appropriate model set and Postgres. Running it again changes nothing.
- On native Windows, the probe reports the RTX 3070 with 8 GB correctly.
- "Reset" leaves nothing behind.

### M4. Accounts and website (2 PRs)

- **M4a: desktop auth.**
  - supabase-js runs in the main process with PKCE, with a storage adapter backed by safeStorage.
  - **Deep link:**
    - register `ael://` with `setAsDefaultProtocolClient`;
    - macOS uses `open-url`; Windows and Linux use `second-instance` argv;
    - Linux registers it through the `.desktop` MimeType in the AppImage and deb.
  - **Loopback fallback:** a temporary `127.0.0.1` port, for Linux desktops where deep links fail. **Verify** how Supabase matches redirect URLs with wildcards or ports.
  - **Offline policy** per D7.
  - **Profiles:** one per Supabase user id. Sign-out keeps local data.
  - **`supabase/` folder:**
    - `SETUP.md` covers creating the project, adding redirect URLs, enabling providers and CAPTCHA, email templates, and the paid plan before launch.
    - Migrations stay empty.
    - "Delete my account" needs a server-side function holding the service-role key, such as a Supabase Edge Function. Add it only if the user agrees.
  - **Tests** use a fake auth server. Use the Supabase local stack only if the user approves the image download.
- **M4b: website (`web/`).**
  - Next.js pages: landing, download (detects the OS and links the latest GitHub Release assets with checksums), privacy policy (exactly what is stored: auth identity only), terms, docs, and an auth helper page that hands email magic links over to the app.
  - Deploy to Vercel previews from the user's account.

Acceptance:
- Sign up, sign in and sign out work on Linux and Windows through the deep link.
- No token is stored on disk in plain text where a keychain exists.
- The app keeps working offline within the grace period.
- The website preview builds.

### M5. Workspace: editor, terminal, servers, previews, coding agent (3 PRs)

- **M5a: Theia integration (D3, confirmed).**
  - **Time-boxed spike** on the integration shape:
    - (i) a Theia *browser* application: its backend runs in an Electron `utilityProcess`, and its frontend loads in a WebContentsView inside the app shell. This is recommended: one app, one window, our own chrome around it.
    - (ii) Theia's own Electron application, opened as a separate Workspace window.
  - Measure each on native Windows first, then Linux, then macOS (the user's Mac):
    - cold start and memory;
    - native modules (node-pty, the file watcher) rebuilt for Electron's ABI;
    - VS Code extension compatibility through Open VSX, and offline `.vsix` installs;
    - theming through Theia colour tokens to match the app, and keybinding conflicts with the shell;
    - bundle size and licence notices.
  - Write the decision in `docs/decisions/0002-editor-integration.md`.
  - **Then build it:**
    - its own session partition;
    - bound to 127.0.0.1 with a token;
    - telemetry off, extension registry set to Open VSX.
  - **Ship an AEL Theia extension:** syntax, diagnostics through `ael check --json`, run and dry-run commands, links into the Approvals UI, and the coding agent panel (M5c).
  - **Theia AI:** reuse its chat UI only if it can be driven by the AEL engine through the editor token. Don't run a second, separate agent system with its own LLM settings. Disable or remove Theia AI's own provider configuration so models are chosen in one place, the AEL roles.
- **M5b: toolchains, servers and previews.**
  - **Managed runtimes:** Python (uv) and Node (official binaries), downloaded into `runtimes/` and added to the editor terminal's PATH only. Detect git; on Windows, link to Git for Windows.
    - Found in M0b: the official Node.js 26 Linux x64 binary needs the system library `libatomic.so.1`, which minimal distributions (including WSL's Ubuntu) lack; Node 24 does not. Detect it and explain, or choose the Node line accordingly; never install system packages.
  - **Servers panel:** lists listening ports owned by workspace processes, with logs, stop, and Preview.
  - **Preview tabs:** a separate partition with no Node, devtools available, and the address bar limited to localhost. External links open in the system browser.
- **M5c: coding agent.** An AEL model-backed agent with workspace-scoped tools:
  - `workspace.list` / `read` / `search` (ripgrep, bundled);
  - `workspace.edit`: a patch shown as a diff, with approval per D9;
  - `terminal.run`: approval per command, an allowlist in policy, output streamed;
  - `git.status` / `diff` / `commit` (commit needs approval), `preview.open`, `web.fetch` for docs.

  The agent works in a chat panel in the Workspace. Each turn is checkpointed, so a session resumes after a crash. Models come from the tier's coder role.

  **BYOK (D8, confirmed).**
  - Settings → Models → "Cloud providers (optional)".
  - Providers: OpenAI-compatible (the engine already supports it) and a new Anthropic client. Use current model IDs, and look them up when you build it.
  - Keys go in the OS keychain and reach the engine as environment variables at spawn time.
  - A remote provider is only ever used through a role the user switched to it. The engine's `allow_remote` check stays in place.
  - While a remote provider is active, the banner shows on every screen.
  - Local is the default everywhere.

  SECURITY.md documents the D9 exception, and its tests cover:
  - path traversal out of the workspace;
  - symlink escapes;
  - commands that try to dodge the allowlist;
  - indirect prompt injection from repo files.

Acceptance:
- On Linux and Windows:
  - open a folder, edit, run `npm`/`python` in the terminal, see the dev server in Servers, and preview it.
  - Ask the agent to add a feature: diffs appear, approved commands run, and the tests pass.
- An agent run cannot read outside the workspace.

### M6. Tool roster (5 PRs: a–e)

Every capability gets a contract and manifest, an effect class, scopes, `ui` and `requirements` metadata, mocks, tests, a CAPABILITIES.md entry and a roster card.

- **M6a: documents and memory.**
  - Parse more formats: DOCX, XLSX, PPTX, HTML, images through local OCR (pick an engine; check its licence).
  - A **persistent vector index** in pgvector: `vector.index`, `vector.search`, and SQLite-vec or plain SQLite for Minimal.
  - Watched folders feed auto-ingest, using the PR 11 watcher.
  - Implement **agent memory** `read` / `read_write` (planned in the spec) with the Memory screen.
- **M6b: web.**
  - `web.search` through opt-in API-key providers (Brave Search API, Mojeek Search API) or the person's own SearXNG. AEL does not install SearXNG ([decision 0010](../decisions/0010-web-search.md), owner, 2026-12-24).
  - **Browser spike:** drive an offscreen Electron WebContentsView through `webContents.debugger` (CDP) instead of downloading Playwright's Chromium. Keep the PR 11 Gate rules (GET/HEAD only, grants, private-IP block, robots) either way.
    Done: the spike found that CDP misses cross-origin frames and service workers, so the gate is the render session's `webRequest` hook instead ([decision 0011](../decisions/0011-browser-rendering.md)).
- **M6c: computer use.**
  - **Perception:**
    - screenshots: macOS needs Screen Recording permission; Windows uses Graphics Capture or GDI; Linux uses X11, or on Wayland the portal ScreenCast over PipeWire;
    - accessibility trees: macOS AXUIElement (needs Accessibility permission), Windows UI Automation, Linux AT-SPI2;
    - OCR.
  - **Actions:**
    - pointer and keyboard: macOS CGEvent, Windows SendInput, X11 XTest; on Wayland the portal RemoteDesktop with libei;
    - Wayland coverage is uneven: GNOME 46+ and KDE 6 ship the portal backend, Hyprland and others may not. Document it and degrade gracefully;
    - app launch and focus, clipboard.
  - **Grounding:**
    - accessibility tree first: cheaper, works on every tier;
    - then a local vision-language model for pixel grounding on T1 and up. Candidates: the Qwen3-VL family, UI-TARS, GUI-Owl 1.5. **Verify** Ollama availability and licences;
    - match coordinate conventions to the model family.
  - **Safety:**
    - scope `computer.control`, effect external, never idempotent;
    - approval for the session, plus approval per step for irreversible actions (send, delete, submit, purchase);
    - a visible "AI is controlling your computer" overlay and a global stop hotkey;
    - denied by default: password managers, banking, OS security settings, linkedin.com;
    - agents never type secrets;
    - screenshots stay local, in an action log with a retention setting.
  - Spike done: screenshots, injected input, accessibility trees and a global stop key work on X11, Windows and macOS from the app with a Python helper. Injected input passes as the person's, so AEL must never act on its own windows. Design: [decision 0012](../decisions/0012-computer-use.md): X11 now and Wayland later, and `qwen3-vl:8b` offered on first use (owner, 2026-12-24); the rest proposed.
  - Built (see the status table): the capabilities, the helper, sessions and approvals, the overlay and Stop, Settings, screenshots with retention. Grounding uses the accessibility tree, then the vision model; OCR is not used for grounding yet.
- **M6d: personal data.**
  - **Mail:** IMAP/SMTP with app passwords.
  - **Calendar and contacts:** CalDAV/CardDAV, plus local ICS, vCard and Markdown notes.
  - **Google:**
    - `gmail.send` is a *sensitive* scope and needs Google's app verification;
    - `gmail.readonly` and `modify`, and IMAP through OAuth, are *restricted* scopes. Restricted scopes may need a CASA security assessment;
    - so v1 offers a bring-your-own Google OAuth client and app-password IMAP, and verification of a platform client comes later.
  - **Microsoft Graph:** similar; it needs publisher verification.
  - Tokens live in the keychain, and data is cached locally only.
  - Design: [decision 0013](../decisions/0013-personal-data.md). Owner, 2026-12-24: every send asks, under a daily cap (default 20) and a do-not-mail list; the postal address and unsubscribe line only on messages marked as marketing or outreach.
  - Built (see the status table): the engine capabilities with IMAP/SMTP, CalDAV/CardDAV, Gmail, Google Calendar and People, Microsoft Graph and local files; the app's account settings, passwords in the key store, Google and Microsoft sign-in with PKCE on loopback, access tokens handed to the engine per call, and the mail and event approval cards.
- **M6e: integrations and triggers.**
  - An MCP catalogue UI over the PR 11 bridge: add, sync, review permissions, schema pin.
  - **MCP over HTTP** (already a planned item).
  - `http.request` with URL grants, effect external.
  - **Triggers:** cron, folder watch, a local webhook on 127.0.0.1 with a token, IMAP IDLE.
  - **Background mode:** a tray icon, and an optional launch-at-login item, so automations run while the window is closed.
  - Design: [decision 0014](../decisions/0014-integrations-and-triggers.md). Owner, 2026-12-24: a curated list of MCP servers as well as the person's own; MCP over HTTP with token headers and OAuth; missed schedules skipped and shown; with an automation on, closing the window keeps AEL in the tray.
  - Built (see the status table): the engine's `http.request`, `[keys]`, both MCP eras over stdio and HTTP, and automations in `ael serve`; the app's Settings → API keys and MCP servers with OAuth sign-in, AEL's list with its installer, the Automations screen and background mode. What differs from the decision, and what is newly proposed, is under "As built" there.

Acceptance per sub-PR:
- every new capability passes its mock tests;
- each pack has one live demo on the dev box;
- the roster shows the right status per machine profile.

### M7. Tool builder and pre-shipped packs (3 PRs)

- **M7a: tool builder.** A guided flow:
  1. describe the tool;
  2. the planner drafts AEL;
  3. checker diagnostics;
  4. a plain-language permission summary;
  5. a dry run with mocks;
  6. a real run with approvals;
  7. save to the roster as `tool.<name>`, versioned.
- **M7b: pack format.**
  - `.aelpack` is a zip holding:
    - a manifest;
    - `.ael` files;
    - prompts;
    - fixtures;
    - a README;
    - a *permission request*, never a grant;
    - an optional signature.
  - Import shows the requested permissions, and the user grants them.
  - Spec in `docs/PACKS.md`.
- **M7c: packs.** Each has workflows, agents, prompts, fixtures, mock tests and a live demo:
  1. **Lead research:**
     - input: the user's ICP plus a seed CSV or company domains;
     - enriches from public company websites through `web.fetch`, with robots.txt honoured;
     - scores leads into a local CRM table;
     - paid data providers only with the user's own API key, opt-in.
  2. **Sales outreach:** drafts personalised emails from CRM rows, sends them through the user's mailbox from an approval queue, with daily caps, the suppression list and CAN-SPAM elements; detects replies and drafts follow-ups.
  3. **Lead magnets:** an e-book, checklist or report from a topic plus the user's documents (RAG), exported to PDF, DOCX or HTML, with an optional landing-page scaffold opened in the Workspace.
  4. **Email automation:** inbox triage, labels, reply *drafts* (sending is a separate approved step), digests, follow-up reminders.
  5. **LinkedIn assistant (compliant):**
     - post ideas and drafts from the user's material, and a content calendar;
     - publishing to the user's own profile through the official Share on LinkedIn API (`w_member_social`, OAuth). **Verify** the current product access in the LinkedIn developer portal;
     - comment and message drafts are copied to the clipboard for the user to send by hand;
     - CRM notes from profile text the user pastes in;
     - no automation on linkedin.com.
  6. **Automation starters:** folder watch → summarise → notify; a daily briefing from calendar, mail and RSS; invoice triage, from the existing example.

Acceptance:
- Every pack passes its mock tests in CI and runs live on the dev box with local models.
- Every outbound action pauses for approval by default.

### M8. Modules: hardware-gated (2 PRs)

- **M8a: module system.**
  - **Manifest:**
    - id, version, licence;
    - requirements: OS, arch, GPU vendor, minimum VRAM, RAM, disk;
    - an install recipe: URLs + SHA-256, a lockfile for the venv;
    - runtime: command, port, health check;
    - the capabilities it exposes, and how to uninstall it.
  - **Module manager UI** on the machine profile.
  - **Long-running jobs:** progress events and cancellation.
  - The existing GPU semaphore unloads LLMs before media jobs. Loading is sequential; never assume two big models fit at once.
- **M8b: first modules.**
  - Speech-to-text (faster-whisper or whisper.cpp) and text-to-speech (Piper or Kokoro; check licences).
  - Image generation.
  - **Image-to-video and text-to-video through ComfyUI** (GPL-3.0, installed on demand as a separate process with torch for CUDA, ROCm, MPS or CPU):
    - **Wan 2.2 TI2V-5B** by default on 8 GB NVIDIA. The ComfyUI docs say it fits 8 GB with native offloading.
    - **Wan 2.2 14B I2V** as GGUF quants for patient users on 8 GB+. A community report gives about 3 minutes for 5 seconds of 480p on 8 GB.
    - **LTX-2 family** for 16 GB+. Its LTX-2 Community License is free below USD 10M annual revenue; show the licence at install.
    - **Verify** Wan 2.2's licence.
    - Apple Silicon and CPU-only machines are marked "not recommended".
  - **Capabilities:** `media.transcribe`, `media.speak`, `image.generate`, `video.from_image`, `video.from_text`.

Acceptance:
- On the RTX 3070 8 GB, the module installs and a short clip is generated from an image through an AEL workflow.
- An unsupported profile explains why.

### M9. Packaging, signing, updates, release (2 PRs)

- **Targets:**
  - Windows: NSIS per-user (no admin) + portable zip.
  - macOS: dmg + zip, arm64 and x64.
  - Linux: AppImage + deb + tar.gz.
  - The zip, AppImage and portable builds meet the "extract and run" ask; the first-run wizard does the rest.
- **The bundle holds:**
  - the app;
  - the engine runtime;
  - the editor server;
  - ripgrep.
  Models and modules download later. Set a size budget and track it in CI.
- **CI builds on native runners per OS.** Cross-building is unreliable; Theia's docs say the same. mac-arm64 is open: CI has no Apple Silicon runners ([decision 0001](../decisions/0001-apple-silicon-verification.md)); decide in M5a/M9. Decided in M9: cross-built on the Intel runner, opened on the owner's Mac before a release ([decision 0017](../decisions/0017-packaging-signing-updates.md), item 4). Also produce:
  - SHA-256 checksums;
  - an SBOM;
  - `THIRD_PARTY_NOTICES` covering every bundled or downloaded component.
- **Signing (D6, confirmed).** User actions, so remind the user by M2:
  - enrol in the Apple Developer Program;
  - create a Developer ID Application certificate and an App Store Connect API key for `notarytool`;
  - set up Azure Artifact Signing, or buy an OV certificate;
  - add the secrets to GitHub Actions.

  Then the agent wires up CI as follows:
  - **macOS:** Developer ID, hardened runtime and notarisation. Sign *every* Mach-O, including Python `.so`/`.dylib`, Postgres, Ollama and ripgrep.
  - **Windows:** Azure Artifact Signing or an OV certificate.
  - **Unsigned-beta instructions** go on the website, for builds made before signing is ready.
- **macOS testing:** the user runs each macOS build on their Apple Silicon Mac, following a checklist in the PR: first launch and Gatekeeper, wizard, sign-in deep link, Workspace, update.
- **Auto-update:** electron-updater from GitHub Releases. It works on Windows and macOS only with signed builds; AppImage works on Linux. Models and modules update separately, by checksum.
- `docs/RELEASING.md`, and versioning for app, engine and IR.

### M10. Hardening and beta (1–2 PRs)

- **Security review:**
  - the Electron checklist;
  - IPC and engine-API fuzzing;
  - tests for DNS rebinding, token scope, path traversal and symlink escapes;
  - **prompt injection:** content from the web, mail or the screen must never let an agent act without approval;
  - secrets never appear in logs.
- **Threat model** in SECURITY.md: a malicious web page, mail, MCP server, pack or model output, a local unprivileged attacker, a stolen laptop (keychain).
- **Performance budgets:** cold start, idle RAM, GPU contention.
- An accessibility audit.
- **Data:** backup, restore and export; uninstall leaves nothing behind.
- A privacy policy that matches the code.
- A beta checklist.

### Suggested first public beta

M0–M5, M6a–b, M7a, plus two packs: lead research and email drafts. Then M9 unsigned for Windows and Linux.

Computer use (M6c), personal connectors (M6d), media modules (M8) and macOS signing follow.

## 9. Hardware tiers and default models

Treat the model names as families. Pick exact Ollama tags at M3, after checking availability, size and licence, and record them in `catalog/models.json`.

| Tier | Typical machine | Chat / planner | Coder | Embed | Vision / computer use | Video |
|---|---|---|---|---|---|---|
| T0 | CPU only, 8–16 GB RAM | 1–4B, 4-bit | small coder | small embed | accessibility tree only | none |
| T1 | NVIDIA 6–8 GB; Apple 16 GB | 7–9B, 4-bit (dev box today: `qwen3.5:9b`) | 7B-class coder | `qwen3-embedding:0.6b` (in use today) | 3–8B VLM | Wan 2.2 5B (NVIDIA 8 GB, offload) |
| T2 | 12–16 GB VRAM; Apple 32 GB | 12–14B | 14B-class coder | same | 7–8B VLM | Wan 14B GGUF; LTX distilled |
| T3 | 24 GB+; Apple 64 GB+ | 27–32B | 30B-class coder | same | 30B-class VLM | LTX-2 family; Wan 14B fp8 |

The dev machine is T1. Its copied models (section 5.5) cover every T1 role: chat `qwen3.5:9b-q4_K_M`, extraction `qwen3:8b-q4_K_M`, coder `qwen2.5-coder:7b-instruct-q4_K_M`, vision `qwen3-vl:8b-instruct-q4_K_M`, embeddings `qwen3-embedding:0.6b`, plus small `qwen2.5vl:3b` and `qwen3:4b` for T0 testing. These are development defaults, not necessarily the shipped catalogue.

Rules:
- one large model loaded at a time, through the existing GPU semaphore;
- `num_ctx` set per role in policy;
- the planner, the coder and computer use may share a model on T0–T1.

## 10. Compliance and licence notes

| Topic | Rule | Source |
|---|---|---|
| LinkedIn | No bots, scraping, automated invites, messages or engagement, and no extensions that automate the site | LinkedIn Help: Prohibited software and extensions; Automated activity on LinkedIn |
| LinkedIn API | Posting to your own profile through Share on LinkedIn (`w_member_social`); access level differs between doc versions | Microsoft Learn: Getting access to LinkedIn APIs (**verify**) |
| Cold email (US) | CAN-SPAM: honest headers and subject lines, postal address, working opt-out honoured promptly | FTC CAN-SPAM guide (**verify** the details when writing the pack) |
| Cold email (EU/UK) | GDPR lawful basis, PECR or ePrivacy consent rules for individuals | ICO / EDPB guidance (**verify**) |
| Gmail API | `gmail.send` is sensitive (verification); read and modify scopes are restricted (verification, possibly CASA); IMAP/SMTP through OAuth needs the restricted `mail.google.com` scope | Google OAuth restricted-scope verification docs and FAQ |
| Vercel | Hobby is non-commercial personal use only | Vercel fair use guidelines |
| Supabase | Free projects pause after a week of low activity; 50,000 MAU on free | Supabase pricing and pausing docs |
| Open VSX | Use instead of Microsoft's Marketplace (whose terms limit it to Microsoft products); usage tiers for heavy organisational use | Eclipse Open VSX FAQ; The Register, March 2026 |
| ComfyUI | GPL-3.0: run unmodified as a separate process, downloaded on demand (v0.50.0, the Images and video module) | github.com/Comfy-Org/ComfyUI, LICENSE |
| SearXNG | AGPL-3.0: run unmodified, link to the source. AEL does not install it (owner, 2026-12-24): the major engines' robots.txt forbid its scraping; `web.search` can use the person's own instance | SearXNG repo; robots.txt of the engines |
| RapidOCR | Apache-2.0; with ONNX Runtime (MIT), OpenCV (Apache-2.0, wheels include LGPL FFmpeg), pypdfium2 (Apache-2.0 / BSD-3-Clause). The Linux OCR module | PyPI metadata, 2026-12-24 |
| Theia | EPL-2.0: commercial white-label products allowed | Theia FAQ, Eclipse newsroom |
| LTX-2 | LTX-2 Community License: free under USD 10M annual revenue. LTX-2.3's text encoder is Gemma 3 12B, under the Gemma Terms of Use. The Modules screen asks the person to accept before installing it (not verified, decision 0016) | Lightricks licence (github.com/Lightricks/LTX-2, LICENSE-2); ai.google.dev/gemma/terms; Hugging Face cards, 2026-12-25 |
| Wan 2.2 | Apache-2.0, TI2V 5B and I2V 14B, and Comfy-Org's and QuantStack's repackaged files (verified, as the plan asked) | Hugging Face cards of Wan-AI/Wan2.2-TI2V-5B, Wan-AI/Wan2.2-I2V-A14B, Comfy-Org/Wan-2.2, QuantStack/Wan2.2-I2V-A14B-GGUF, 2026-12-25 |
| Z-Image-Turbo | Apache-2.0 | Hugging Face cards of Tongyi-MAI/Z-Image-Turbo and Comfy-Org/Z-Image-Turbo, 2026-12-25 |
| ComfyUI-GGUF | Apache-2.0; installed only with the Wan 2.2 14B GGUF model | github.com/city96/ComfyUI-GGUF, LICENSE |
| PyTorch, CUDA | PyTorch BSD-3-Clause; NVIDIA's CUDA libraries (in the NVIDIA wheels) under the NVIDIA Software License Agreement. Downloaded on request into a module's environment, never shipped in the app | pytorch.org; NVIDIA's licence in the wheels |
| Kokoro | Kokoro-82M Apache-2.0, kokoro-onnx MIT. Its pronunciation step uses phonemizer and espeak-ng (GPL-3.0-or-later), run unmodified in the Voice module's own process, downloaded on request | hexgrad/Kokoro-82M card; PyPI metadata, 2026-12-25 |
| Whisper | Whisper models MIT (CTranslate2 conversions by Systran and Dropbox), faster-whisper MIT, CTranslate2 MIT; NVIDIA cuBLAS and cuDNN wheels under NVIDIA's licence | Hugging Face cards; PyPI metadata, 2026-12-25 |
| Ollama | MIT | Ollama repo (**verify** at use) |

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| The scope is large enough for months of work | Milestones with a beta line (section 8); every PR useful by itself; report after each |
| Theia integration problems on one OS (native modules, utilityProcess) | The M5a spike tests Windows first; option (ii), Theia's own Electron window, is the fallback |
| The agent cannot reach the user's Mac | CI smoke tests on Intel macOS runners; a manual checklist in each macOS-affecting PR, run by the user; macOS-specific code kept small and behind interfaces |
| Python bundle not relocatable or not notarisable | M1c spike in CI; sign every binary; test from a moved path |
| Embedded Postgres packaging on Windows and macOS | M3 spike with three candidates; SQLite fallback keeps Minimal working |
| Wayland blocks input or screen capture | Portal path, graceful degradation, accessibility-tree mode, a clear message |
| Google or LinkedIn app verification takes weeks | Bring-your-own OAuth client and app-password IMAP first; start verification early (the user owns those developer accounts) |
| Supabase free-tier pause locks users out | Offline grace (D7); paid plan before public launch |
| Disk use (models 5–30 GB) | Show sizes before install, a relocatable models folder, a cleanup UI |
| GPU contention (LLM, VLM, video) | The semaphore; sequential loading; media jobs unload LLMs first |
| Indirect prompt injection (web, mail, screen, repo files) | Approvals for every effectful step; untrusted-content labelling in prompts; M10 tests |
| Signing enrolment takes time | The user starts Apple and Azure enrolment by M2 (D6); unsigned betas until then |
| Disk use on the dev machine | Model weights copied once into `.data/models` (about 29 GB); `.data` excluded from git and IDE watchers |

## 12. Working agreements

- **Stacked PRs** on the new repo, one milestone sub-PR at a time. Report to the user after each PR, and wait for their go-ahead before starting the next.
- **Research at the start of every milestone:** current versions, licences, URLs, checksums. Cite sources in the PR body.
- **Folder:** everything stays in `/home/xeno/ael` (section 5.5). Source `scripts/dev-env.sh` before running tools.
- **macOS:** every PR that touches macOS behaviour includes a manual test checklist for the user's Mac.
- **Tests:** engine tests stay green. JavaScript code gets unit tests (vitest) and Electron end-to-end tests. CI runs on all three OSes.
- **Docs:**
  - every feature is documented when it lands;
  - ROADMAP and the plan's status tables are the source of truth;
  - never describe planned work as implemented.
- **Commits** end with the attribution lines the session tells you to use. PR bodies end with the generated-with line.
- **Secrets:**
  - never print or commit them;
  - the GitHub PAT lives in `/home/xeno/ai-server/.env` (`GIT_HUB_PERSONAL_ACCESS_TOKEN`);
  - never put the user's personal details in requests to outside services.

## 13. Research sources

- Theia for custom desktop products: <https://theia-ide.org/docs/blueprint_documentation>, <https://theia-ide.org/docs/faq/>, <https://eclipsesource.com/blogs/2023/09/08/eclipse-theia-vs-code-oss/>, <https://eclipsesource.com/blogs/2025/03/13/introducing-theia-ai/>
- Open VSX and Marketplace terms: <https://www.eclipse.org/legal/open-vsx-registry-faq/>, <https://www.theregister.com/2026/03/03/open_vsx_aws/>, <https://en.wikipedia.org/wiki/Open_VSX>
- Tauri vs Electron: <https://betterstack.com/community/guides/scaling-nodejs/tauri-vs-electron-vs-deno-vs-electrobun/>, <https://dev.to/hiyoyok/tauri-v2-vs-electron-after-6-months-of-real-development-my-honest-take-2ic0>
- Supabase auth for desktop: <https://supabase.com/docs/guides/auth/native-mobile-deep-linking.md>, <https://supabase.com/docs/guides/auth/oauth-server/oauth-flows>, <https://clerk.com/docs/guides/configure/auth-strategies/oauth-deep-links>, <https://blog.openreplay.com/add-authentication-electron-app/>
- Supabase limits: <https://supabase.com/docs/guides/platform/pausing-projects>, <https://supabase.com/kb/faqs/platform/free-project-pausing>, <https://supabase.com/pricing>
- LinkedIn: <https://www.linkedin.com/help/linkedin/answer/a1341387>, <https://www.linkedin.com/help/linkedin/answer/90586>, <https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access>, <https://developer.linkedin.com/documents/share-api>
- Computer-use models: <https://arxiv.org/html/2602.16855> (GUI-Owl 1.5), <https://arxiv.org/html/2501.12326v1> (UI-TARS), <https://arxiv.org/html/2601.20380>
- Wayland input and capture: <https://sources.debian.org/src/libei/1.5.0-2/README.md>, <https://github.com/emersion/xdg-desktop-portal-wlr/wiki/FAQ>
- Local video: <https://docs.comfy.org/tutorials/video/wan/wan2_2>, <https://dev.to/aitechtutorials/run-wan-22-in-comfyui-with-just-8gb-vram-full-image-to-video-ai-workflow-2gb6>, <https://www.nvidia.com/en-gb/geforce/news/rtx-ai-video-generation-guide>, <https://huggingface.co/Lightricks/LTX-2.3/blob/main/LICENSE>, <https://ltx.io/model/license>
- Embedded Postgres: <https://docs.rs/crate/pg-embed/latest>, <https://docs.rs/crate/postgresql_embedded/latest>, <https://github.com/alexpdp7/pgserver>, <https://pypi.org/project/pgbox/>, <https://github.com/boomship/postgres-vector-embedded>, <https://pglite.dev/docs/about>
- Python in Electron: <https://til.simonwillison.net/electron/python-inside-electron>, <https://docs.astral.sh/python-build-standalone/>, <https://pypi.org/project/py-app-standalone/>
- Ollama install and storage: <https://docs.ollama.com/faq>, <https://docs.ollama.com/windows>; hardware-fit reference: <https://raw.githubusercontent.com/AlexsJones/llmfit/HEAD/README.md>
- SearXNG: <https://github.com/searxng/searxng>, <https://docs.searxng.org/admin/installation-searxng.html>, <https://pypi.org/project/simplexng/>
- Signing and updates: <https://electronjs.org/docs/latest/tutorial/code-signing>, <https://www.electron.build/docs/features/code-signing/code-signing-win>, <https://azure.microsoft.com/en-us/pricing/details/artifact-signing/>, <https://developer.apple.com/support/developer-id/>, <https://developer.apple.com/forums/thread/746992>, <https://flaviocopes.com/apple-developer-free-vs-paid/>
- Google OAuth scopes: <https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification>, <https://support.google.com/cloud/answer/13463817>, <https://developers.google.com/workspace/gmail/api/auth/scopes>
- Vercel: <https://vercel.com/docs/limits/fair-use-guidelines>
