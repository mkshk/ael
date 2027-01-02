# AEL

AEL (Agent Execution Language) is a local-first language and runtime for AI-agent
workflows:

1. An LLM, usually a local one, writes a workflow in AEL.
2. The checker validates it against typed capability contracts and the policy.
3. The runtime executes it, enforcing permissions, approvals and checkpoints.
   Permissions can only shrink, and effectful steps pause for approval as the
   policy says.

## Status

| Part | State |
|---|---|
| **Engine** (`engine/`) | **Works.** v0.10.0, a Python package and the `ael` CLI: language, checker, IR, runtime, policy, SQLite/Postgres store with checkpoints and resume, local models via Ollama (and, opt-in with your own key, Anthropic), planner, agents, the coding agent's workspace, terminal and git capabilities, sandboxed `code.python`, `web.fetch`, MCP bridge, `ael serve`, a local HTTP API for the desktop app (optional extra) with saved tools (workflows offered as capabilities, with versions), and `ael doctor`, which reports what the machine can run. Since M6 and M7 also: documents and a memory index, web search, mail, calendars, contacts and notes in your own accounts, `http.request` with API keys, MCP over HTTP, automations, local tables, feeds, document export, posting to your own LinkedIn profile, and packs (`ael pack`, [engine/docs/PACKS.md](engine/docs/PACKS.md)). Since M8: transcription, speech, images and video through installed modules (`media.*`, `image.generate`, `video.*`, `ael modules`). Since M11: one searchable index of every tool, ranked by words and, with an embedding model, by meaning (`ael tools search`, [engine/docs/TOOLS.md](engine/docs/TOOLS.md)), and 23 file tools. Since M14: a code index (file hashes, tree-sitter symbols, a ranked repo map), 25 code tools, 13 git tools, dev servers as processes, project templates, optional TypeScript and Python language servers, and a coding eval ([engine/docs/CODE.md](engine/docs/CODE.md)). Since M15: 25 more browser tools for a real browser window per task, `human.handoff`, and in computer use opening apps, the clipboard, targets found by OCR, several displays and Wayland through the desktop's portal ([engine/docs/CAPABILITIES.md](engine/docs/CAPABILITIES.md)). Since M16: AEL's own document store (Yjs documents) with 16 document tools that edit by block, Word, PDF, HTML and Markdown import and export, charts, XLSX and CSV reading and writing, 17 table operations, and 8 text tools (summarise, rewrite, translate, compare, critique, answer from sources, outline, tag). Since M17: connectors for 29 services (873 operations), with accounts in the policy and their secrets kept by the app ([engine/docs/CONNECTORS.md](engine/docs/CONNECTORS.md)). Since M18: a site's folder deployed to Vercel, the planner shown a connected service when a request speaks of its domain, and connector tasks in the task eval, which answers their calls on the machine. Since M19: a task's step checked before its finish is accepted (the files it was to make, the paths and links it gives, its tools, a model's review), and the person asked before another try after a call that cannot be taken back. Since M20 and M21: plans fitted to the request, with the permissions its paths and sites need, the inputs someone can give and the tools its objectives name, measured on held-out task sets ([engine/docs/TASKS.md](engine/docs/TASKS.md)). Since M22: sums worked out by a tool (`data.calculate`), plans revised by adding to them, and a file the request names after "in" asked about when it could be read or written. See [engine/README.md](engine/README.md). |
| **Desktop app** (`app/`) | **Beta (v0.2.0 published, v0.3.0 built; M22 goes into v0.4.0).** An Electron shell that starts and supervises the engine. Sign-in by email link or code, with one profile per account, the `ael://` link and 30 days offline, once the owner's Supabase project is set up ([supabase/SETUP.md](supabase/SETUP.md)); without one, the app runs without sign-in. A setup wizard sizes local models to the machine and installs Ollama, the models and PostgreSQL with pgvector into the app's data folder, or uses an Ollama already running. An AEL editor checks workflows as you type and runs or dry-runs them. Screens show runs (graph, steps, live timeline), approvals decided in the app, tools, and settings, with Reset. The Workspace opens a folder in a Theia editor with terminals, managed Node.js and Python runtimes, a Servers panel and preview tabs, and a coding agent whose edits, commits and commands wait for approval (decision D9). Settings can switch a model role to Anthropic with your own key, and a banner then says that data leaves the machine. The tool roster (M6) adds Memory, web search, rendered pages, computer use, mail and calendar accounts, API keys, MCP servers and Automations. M7 adds the Assistant (an objective in, a checked workflow out, which can be saved as a versioned tool), packs with per-pack grants and signatures, six built-in packs, local tables, and Settings → LinkedIn. M8 adds Modules, installed on request when the computer can run them: speech to text, voice, images and video through ComfyUI, and OCR on Linux ([docs/modules.md](docs/modules.md)). M9 adds the installers for Windows, macOS and Linux, third-party notices and an SBOM, and Settings → Updates, which checks GitHub Releases and installs a new version when you agree ([docs/RELEASING.md](docs/RELEASING.md)); the installers are not signed yet. M10 adds Settings → Backups (daily backups, export and restore, without secrets), an uninstaller that asks before deleting your data, the security review and threat model ([SECURITY.md](SECURITY.md)), accessibility audits and performance budgets. M11 and M12 add the tool index and the task loop in the engine, and M13 replaces the Assistant with the Tasks screen: chat-style threads in which each request is planned in blocks, started from its plan card, and followed to its result, with the task's questions, messages and follow-ups in the thread. M14 lets a task work on code in a folder given to it for code, or in a project it creates (whose changes each command shows before it runs), and lists the dev servers a task started in its run. M15 gives a task a browser window of its own, in AEL's own profile or in Chrome or Edge with a profile of AEL's: the sites on its plan card, the person signing in themselves, and steps that may not be undone asking first (Settings → Browser). M16 adds Documents: AEL's own documents in an editor where the person and a task write at the same time, with the task's edits shown as it makes them, its history undone in one click, documents attached to a request, and export to Word and PDF. M17 adds Settings → Connectors: 29 services a task can use, where reads and ordinary changes run once the service is on the plan card and deletes, sends, payments and deploys ask each time. M18 plans and runs tasks across services, such as a site for a Shopify store hosted on Vercel and a spend report from QuickBooks, on the local model. M19 to M21 check each step's work before a task goes on, ask before another try after a step that cannot be taken back, and fit plans to the request, with the folders, files and sites it names on the plan card. In M22 the plan card asks whether a file the request names is to be read or written, when it could be either. See [docs/desktop-app.md](docs/desktop-app.md). |
| **Website** (`web/`) | **Built, not deployed.** Next.js pages: home, download (from GitHub Releases, with first-launch steps for the unsigned beta), docs, the privacy policy, draft terms, and the sign-in hand-off page. See [docs/website.md](docs/website.md). |

The plan and its milestone status table are in
[docs/plan/DESKTOP_PLAN.md](docs/plan/DESKTOP_PLAN.md). That table is the source of
truth for what is built; anything it does not mark done does not exist yet. The next phase
(M11–M18: a searchable roster of about 1,000 tools, tasks run as loops, the person in the
loop, a chat-style Tasks screen) is planned in [docs/plan/AGENT_PLAN.md](docs/plan/AGENT_PLAN.md);
M11 to M15 are built and M16 is in review; the rest is not yet.

## Repository layout

```
engine/      the AEL engine: Python package `ael`, its docs (engine/docs/) and tests
app/         the desktop app: Electron main process, preload, React renderer, tests
web/         the website: Next.js (docs/website.md)
editor/      the Workspace editor: the Theia application (editor/workspace) and the AEL extension (editor/ael-theia)
supabase/    the sign-in service's setup, email templates and delete-account Edge Function
docs/plan/   the desktop product plan and its milestone status
docs/decisions/  changes of direction against the plan, one file each
docs/engine-bundle.md  the relocatable engine folder the app ships
docs/desktop-app.md    the desktop app: processes, screens, the editor, the Workspace and its coding agent, cloud providers, the tool roster, the Tasks screen, packs, setup, accounts, security settings, IPC, engine supervisor
docs/website.md        the website: pages, the sign-in hand-off, deploying on Vercel
docs/catalog.md        the pinned models and runtimes the setup wizard and the Workspace install
docs/modules.md        the optional modules: the catalogue, the manifest, installing, running, the GPU
catalog/     models.json, runtimes.json and mcp.json, the pinned catalogs
packs/       the built-in packs the app ships (engine/docs/PACKS.md)
modules/     the optional modules' manifests, locks, runners and ComfyUI graphs (docs/modules.md)
scripts/     development environment scripts; scripts/bundle/ builds the engine bundle,
             scripts/pgvector/ builds pgvector, scripts/catalog/ pins the catalogs,
             scripts/modules/ pins the modules
.github/     CI
```

Further folders arrive with the milestones that need them. The JavaScript side is a pnpm workspace (`package.json`,
`pnpm-workspace.yaml` and `pnpm-lock.yaml` at the root).

## Development setup

Everything for development stays inside the checkout: toolchains in `.tools/`,
the engine virtualenv in `.venv/`, caches in `.cache/`, dev data and model weights
in `.data/`. All four are gitignored. Nothing is installed system-wide and nothing
needs sudo.

Requirements: Linux or macOS (on Windows, use WSL2), `bash`, `curl`, `tar`, and
Python 3.12 (if it is missing, uv downloads a standalone build into `.tools/`).

```bash
scripts/bootstrap-dev.sh
. scripts/dev-env.sh
cd engine && python -m pytest -q
cd .. && pnpm install
pnpm app build && pnpm app test:e2e
pnpm app dev
```

In order, these:
1. install Node.js LTS, uv, ripgrep and pnpm (all pinned and checksum-verified), plus `.venv` with the engine;
2. set PATH, caches and data folders (do this in every new shell);
3. run the engine tests;
4. install the app's JavaScript dependencies;
5. build the desktop app and run its Electron tests;
6. run the app with hot reload.

The code blocks in these docs hold commands only, so they paste cleanly into zsh. zsh passes a
trailing `# comment` to the command unless `setopt interactivecomments` is on.

Notes:

- The official Node.js 26 Linux build needs the `libatomic1` system library. If
  it is missing, the bootstrap script says so and finishes everything else.
  Install it yourself (`sudo apt-get install libatomic1` on Debian/Ubuntu); the
  script never uses sudo.
- The `code.python` sandbox tests run only if Docker and the `python:3.12-slim`
  image are present. The Postgres store tests run only when `AEL_TEST_POSTGRES`
  points at a throwaway database.
- `dev-env.sh` points Ollama at a private dev instance (`OLLAMA_HOST=127.0.0.1:11435`,
  models in `.data/models`). `scripts/dev-ollama.sh install` downloads the pinned
  Ollama into `.tools/` (Linux; about 1.8 GB), and `scripts/dev-ollama.sh serve`
  runs it with its own files kept inside the checkout. Then `ollama pull <model>`.
- Electron on Linux needs `libnss3`, `libnspr4` and `libasound2`
  (`sudo apt-get install libnss3 libasound2t64` on Ubuntu 24.04). Electron itself
  downloads on first use into `.cache/electron` (about 120 MB). See
  [docs/desktop-app.md](docs/desktop-app.md).
- `python scripts/bundle/engine_bundle.py build --target linux-x64` builds the
  relocatable engine folder into `dist/`, and `... smoke <archive>` moves it and runs it.
  See [docs/engine-bundle.md](docs/engine-bundle.md).
- Setup with PostgreSQL needs a pgvector build for this OS in `app/build/pgvector`. CI builds it
  (the `pgvector` job), or run `python scripts/pgvector/build.py --target linux-x64`, which needs
  a C compiler and `make`. Without it, the wizard offers plans without PostgreSQL.
  See [docs/catalog.md](docs/catalog.md).

See [CONTRIBUTING.md](CONTRIBUTING.md) for how work is organised.

## Licence

- `engine/` is MIT licensed: [engine/LICENSE](engine/LICENSE).
- Everything else in this repository is © 2026 mkshk, all rights reserved, for
  now: see [LICENSE](LICENSE).
