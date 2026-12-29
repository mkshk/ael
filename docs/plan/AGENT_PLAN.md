# AEL agent platform plan (M11–M18)

Status: a plan, built one milestone at a time (M11–M17 done, M18 in review). The **Milestone status** table in
[DESKTOP_PLAN.md](DESKTOP_PLAN.md) says what is built; this plan adds rows M11–M18 there.
Written: 2026-12-27, after M10. The owner's direction and answers of that day are in section 3;
the choices that are the agent's proposals are in [decision 0019](../decisions/0019-agent-platform.md),
for the owner to confirm.

## 0. How to use this document

- It continues [DESKTOP_PLAN.md](DESKTOP_PLAN.md). That plan's fixed constraints (its section 4 and
  the owner's handoff, [HANDOFF_PROMPT.md](HANDOFF_PROMPT.md)) still hold, unchanged.
- One PR per milestone, in order. After each PR, report to the owner and wait for the go-ahead.
- Treat it as a strong default. If a spike shows a better path, propose it with the trade-offs,
  change course only after the owner agrees, and record it in `docs/decisions/`.
- Claims marked **verify** come from secondary sources or could not be confirmed yet. Check them
  against the primary source before building on them.

## 1. The goal

The owner's words, condensed:

- **Everything is a task, and every task is a loop.** A task has a start and an end. In between,
  the agent plans, acts (calls tools), writes to memory and a scratchpad, revises the plan, and
  carries on until the task is done. AEL defines the task, and the agent follows it to the end.
- **Graph blocks.** A large task is split into blocks, each a smaller loop with its own goal.
  Blocks run in sequence or in parallel, as the task needs.
- **A vast tool roster.** About 1,000 tools across every domain, each with its protocol, its
  arguments, what it does (create, read, update, delete) and tags. They are stored in the user's
  database, indexed by keyword and by meaning, so the agent finds the right ones for each step.
- **The person in the loop.** The agent asks for what it needs: requirements, files dropped into
  the chat or picked on disk, credentials (a Vercel token, say). Some tasks cannot finish without
  the person.
- **A chat-like Tasks screen.** There are no plain messages: each request becomes a task. While it
  runs, the agent can ask back, and the person can write to it; their messages queue and reach the
  agent at its next step. After it ends, they can ask about it.
- **Strong tools in every domain:** coding tools that understand a codebase the way the best
  coding tools index it; a real browser the agent drives, in windows marked as AEL's; computer use;
  documents the agent writes like a shared document (Plate.js); spreadsheets; LLM tools wherever a
  step needs a model; MCP servers and the person's own tools alongside the built-in ones.

### The example task

> "Build me a 10K website and host it on Shopify, look at my financials, and build me a spend
> report that I will send to my external auditor."

With this plan built, it would run like this:

1. **Plan.** The orchestrator model splits it into blocks and shows a plan card: what each block
   does, the tools and permissions it needs, the credentials it will ask for, and the actions that
   will wait for approval. The person approves once, and the task starts.
2. **Brief** (asks the person): brand, pages, products, design references; files dropped into the
   chat. Each dropped file is granted to the task, read-only, by that act.
3. **Build the storefront** (coding block): scaffold a Shopify Hydrogen project, write pages and
   components with the code tools, run it and show the preview. Commands run under D9 (approve
   each, or the allowlist), and edits are diffs the person approves.
4. **Deploy** (hosting block): ask for the Oxygen deployment token in a secure card (the model never
   sees it), run `shopify hydrogen deploy` with it, and check that the site answers.
5. **Financials,** in parallel with 3 and 4: read payouts and orders through the Shopify connector,
   expenses through QuickBooks or Xero, and any statements the person points to on disk.
6. **Spend report:** categorise the spending (an LLM tool, checked by totals), build tables and
   charts, write the report as a document and a spreadsheet, and export DOCX and PDF.
7. **Hand-off:** draft the mail to the auditor. Sending it waits for approval, as every send does.

Shopify hosts custom storefronts as Hydrogen apps on Oxygen; a Next.js site would go to Vercel or
Netlify and use Shopify's Storefront API instead (Shopify CLI docs; which Shopify plans include
Oxygen: **verify**).

## 2. Where AEL is today (facts this plan builds on)

- **67 built-in capabilities** (39 read, 16 write, 9 external, 3 irreversible), plus MCP tools synced
  into contracts, saved tools and packs. Each has a contract: name, version, description, typed
  arguments, result type, effect, scopes, timeout, UI name and category.
- **Model-backed agents already loop:** each turn the model calls one tool or finishes; replies
  are constrained by JSON Schema; every call is permission-checked and checkpointed; budgets for
  tokens, tool calls and model calls; `max_iterations` 1–50; memory per agent. But an agent's tools
  are a **fixed list written at author time**, there is **one tool call per turn**, and there is
  **no way to ask the person** anything except an approval.
- **The planner** writes one workflow (no agents), choosing its catalog by keyword categories. On
  the dev box's local model (qwen3.5:9b, 8 GB GPU) it passed 7 of 12 simple tasks.
- **The language** has `step`, `let`, `if`, `for each` (bounded), `parallel`, `verify`, agents,
  sub-workflows and saved tools. It has no `while`, no routing and no recursion, on purpose.
- **Already built that this plan reuses:** the run store with checkpoints and resume; approvals
  that wait, signed with the user-presence token; the memory index (SQLite or pgvector) with a local
  embedding role; MCP in both protocol eras; `http.request` with keys the engine adds itself;
  computer use with its overlay and Stop key; `browser.fetch` in the app's own Chromium; the Workspace
  with its coding agent under D9; BYOK Anthropic roles with the banner.

## 3. Decisions

### The owner's answers (2026-12-27)

1. **How to reach about 1,000 tools:** about 300 tested built-in tools, plus operations generated
   from official APIs and the person's MCP servers, all in one searchable index. Not 1,000
   hand-written tools.
2. **Browser:** AEL's own browser inside the app first: each task gets labelled windows, sign-ins
   live in AEL's own profile, and the person can take over. Then, in the same milestone, the
   installed Chrome or Edge with a separate AEL profile.
3. **Connectors first:** Vercel, Netlify, Shopify, QuickBooks, Xero and GitHub, **and at least two
   services in every other domain** (section 6).
4. **Order:** the tool registry, then the task loop, then the chat-style Tasks screen, then coding,
   browser, documents and connectors.
5. **Documents:** Plate.js, as the owner suggested. Its core and its DOCX, Markdown and AI packages
   are MIT (npm: `platejs` 53.6.4, `@platejs/docx` 53.0.0).

### Constraints that do not change

From the handoff and DESKTOP_PLAN section 4, restated because this phase pushes on each:

- **Local first.** No new silent cloud dependency, no telemetry. Cloud models stay bring-your-own-
  key, opt-in per role, with the banner.
- **Permissions only shrink; nothing grants itself permissions.** A task's permissions are fixed when
  the person approves its plan. A tool the agent finds outside them is not callable until the person
  grants it (section 4.6).
- **Approvals and grants come only from the person,** through the user-presence token in the
  Electron main process. Messages typed into a running task carry it too (section 4.6).
- **LLM output, web pages, mail, documents and tool descriptions from MCP servers and connectors
  are untrusted input.**
- **No arbitrary generated code on the host,** except the coding agent's terminal commands under D9.
- **LinkedIn stays denied** to browser automation and computer use. Respect robots.txt and site terms.
- **Nothing large downloaded without asking first, with the size.**

## 4. Architecture

### 4.1 Tasks and the loop

A **task** is what one request in the Tasks screen becomes. Under the hood it is an AEL workflow,
written by the planner (or by hand), whose work is done by **loop agents**:

```
start ─► plan ─► ┌─────────────── loop ───────────────┐ ─► finish ─► end
                 │ think → call tools → observe        │
                 │ update plan and scratchpad          │
                 │ remember / ask the person / replan  │
                 └──── until done, or a budget ends ───┘
```

A loop agent is today's model-backed agent, extended:

- **Tools found as it goes:** besides its fixed tools, it may search the registry (section 4.4) and
  load tools, but only tools its granted permissions cover.
- **Plan and scratchpad:** structured state the runtime keeps and shows each turn (a checklist of
  steps with their status, and notes), rather than text lost in the conversation.
- **Asking the person:** questions, choices, files, folders, credentials, more permissions
  (section 4.6).
- **More than one tool call per turn** for calls that only read.
- **Longer runs within budgets:** turns, tokens, tool calls, wall time and, for cloud roles, cost.
  The limit of 50 turns becomes a default, with a higher ceiling for agents that declare budgets.
- **Its context managed** (section 4.7), so a two-hour task does not outgrow the model.

Every turn is still checkpointed, so a task survives a restart and resumes where it stopped without
asking the model again, as agents do today.

### 4.2 Graph blocks and replanning

A **block** is one part of a task: a loop agent with its own objective, tools, inputs, outputs and
budget. Blocks are steps of the task's workflow, so the existing scheduler already runs them in
order of their data, and `parallel` runs independent ones together.

- **Planning.** The orchestrator role writes the block graph. Local models write AEL source poorly
  (7 of 12 in the eval) but follow JSON Schemas well, so the orchestrator fills a **block outline**
  (blocks, objectives, tool domains, inputs, outputs, dependencies) under a schema, and AEL renders
  it to source. This is the planner's existing outline path, extended to agents.
- **Replanning.** Between blocks, the orchestrator may revise the blocks not yet started. A revision
  inside the approved permissions goes ahead and shows in the thread. A revision that needs more
  pauses with the difference for the person to approve.
- **Small tasks** become one loop agent and no graph.

### 4.3 Language additions (M12)

The syntax below is a sketch; M12 fixes it, with checker rules and IR (`ael-ir/2`, reading
`ael-ir/1` unchanged).

```ael
workflow storefront_and_audit {
  description: "Build a storefront, host it on Shopify, write a spend report for the auditor"
  permissions {
    workspace.write: ["~/AEL Projects/storefront"]
    terminal.run:    ["~/AEL Projects/storefront"]
    http.request:    ["https://*.myshopify.com", "https://quickbooks.api.intuit.com"]
    documents.write: ["spend-report"]
  }

  step brief { use human.ask  question: "What should the store sell, and what should it feel like?"  form: Brief }

  parallel {
    step site  { use agent.site_builder  brief: brief }
    step books { use agent.bookkeeper    period: brief.period }
  }
  step live   { use agent.deployer       project: site.path }
  step report { use agent.report_writer  data: books }
  output { url = live.url  report = report.document }
}

agent site_builder {
  model: agent
  objective: "Build the storefront described in ${input.brief}"
  tools: [code.*, terminal.run, preview.open, search]   // search: find more, inside the permissions
  plan: true                                            // keeps a plan and a scratchpad
  ask: true                                             // may ask the person
  budget { turns: 200, tool_calls: 400, tokens: 2000000, time: 2h }
}
```

New statements, all bounded, because AEL stays free of unbounded loops and recursion:

- `loop until COND max N { ... }`: repeat a block until a condition holds, at most N times, for
  example fix, test, fix again.
- `match VALUE { "a" => { ... } "b" => { ... } else => { ... } }`: routing. Routing by meaning is
  `llm.classify` followed by `match`.
- Tool patterns in `tools:` (`code.*`) and `search`. The checker rejects a pattern the agent's
  permissions cannot cover.

### 4.4 The tool registry and search (M11)

**What a tool record holds.** Everything in today's contract, plus:

- tags: the domain (`code`, `web`, `finance`...), the objects it works on (`file`, `deployment`,
  `invoice`), and its verb: `create`, `read`, `update`, `delete`, `search`, `run`, `send` or
  `transform` (added in M11 for tools that turn one value into another);
- when to use it and when not to, in a sentence each, and 1–3 example calls;
- its source and trust: built-in, signed pack, connector, MCP server or the person's own;
- whether it is ready here, needs setup (and what), or cannot run on this computer, as the Tools
  screen shows today.

**Where it lives.** The contracts stay the source of truth (manifests, connector specs, MCP sync,
saved tools). The registry is an index derived from them in the profile's SQLite database, updated
by content hash, so only changed tools are re-indexed:

- a table of tool records;
- an FTS5 index (built into the bundled Python's SQLite, checked: SQLite 3.55.0 with `ENABLE_FTS5`)
  over the name, description, tags and example phrases, with BM25 ranking;
- an embedding per tool from the local `embed` role. With about 1,000 tools, a plain scan of the
  vectors may be fast enough without a vector extension; M11 measured it at about 20 ms for 1,000 tools
  on the dev box, so there is no extension yet ([decision 0020](../decisions/0020-m11-tool-index.md)). `sqlite-vec` (MIT or
  Apache-2.0) is the fallback, and so are shorter vectors if the embedding model supports them
  (**verify**).

**Search.** Keyword and meaning results are merged by reciprocal rank fusion, filtered to what the
agent may call (its granted scopes and effects), and ranked up when ready. Without an embedding model,
search uses keywords alone. `ael tools search`, `/v1/capabilities/search` (not `/v1/tools/search`, which would clash with saved
tools; [decision 0020](../decisions/0020-m11-tool-index.md)) and the agent's `tools.search`
all use it, and so do the planner and the Tools screen.

**Why search at all.** Tool choice degrades as the tool list grows: Anthropic's docs put the point at
30–50 tools loaded at once, and the RAG-MCP paper measured retrieval more than tripling selection
accuracy (43.13% against 13.62%). Local models are more fragile still. So the agent never sees the
whole roster: it sees a small core set and loads the rest by search.

**Measured, not assumed.** M11 adds a labelled set of queries with the tools they should find
(recall at 5 and at 10, in CI with keywords and on the dev box with embeddings). It also adds a spike
on the dev box: how often the local model picks the right tool with 5, 20, 50 and 100 tools
offered, to set the size of the core set. (M11 ran 5, 20, 40 and all 83 tools, the most there are, and
the top 10 from search; [decision 0020](../decisions/0020-m11-tool-index.md).)

### 4.5 How the model calls tools

- **Core set as real tools.** The loop tools (plan, scratchpad, search, load, ask, finish) and the
  block's most likely tools are offered as tools: as JSON-Schema-constrained replies on Ollama, as
  native tool use on Anthropic.
- **Everything else through `tools.call`.** A tool loaded by search arrives as data in a tool result
  (its schema and examples), and the model calls it with `tools.call {name, args}`. AEL checks the
  arguments against the contract, as it checks every call today. On Ollama, the reply schema is
  widened to the loaded tools so decoding stays constrained.
- **Why not the provider's own tool search.** Anthropic's tool search with `defer_loading` keeps
  deferred tools out of the model's context, but every request still carries every tool's
  definition, and it works on Anthropic only. AEL's own search works the same on every provider, keeps the catalog local, and
  `tools.call` leaves the cached prefix unchanged when a tool is loaded. To be reviewed in M12 with
  measurements.
- **As built in M12** ([decision 0021](../decisions/0021-m12-task-loop.md), item 1): a found tool is
  loaded and called by name, like the agent's own tools, and the reply schema widens to include it. The
  found tools appear in the search's result, not in the system prompt, so the cached prefix stays the
  same; there is no `tools.call` or `tools.load`.

### 4.6 The person in the loop

New `human.*` capabilities. A run waiting on one is in the state "waiting for you", like an
approval, and resumes from its checkpoint when answered:

| Tool | What the person sees | What the agent gets |
|---|---|---|
| `human.ask` | a question in the thread, free text or a small form | the answer, typed by the form |
| `human.choose` | options to pick from | the choice |
| `human.request_files` | a drop zone and a file picker | the files, each granted read-only to this task |
| `human.request_folder` | a folder picker | the folder, granted read-only (or read-write if asked and accepted) |
| `human.request_credential` | a secure card: service, purpose, fields, the hosts it will go to | a key **name**, never the value |
| `human.request_permission` | the scope, the resource and why | granted or refused |
| `human.handoff` | "Your turn": sign in, solve a check, pay, in AEL's browser | told when the person hands back |

- **Picking a file is a grant by the person,** made in the main process with the presence token, so
  "nothing grants itself permissions" holds: the agent asked, the person granted.
- **Credentials never enter the model's context, the run record or a log.** They go from the card
  to the main process and into the OS keychain, as keys do today. The engine adds them itself to
  `http.request` calls for the hosts named on the card, or, for a command on the D9 allowlist that
  the card names, as an environment variable (`VERCEL_TOKEN` for `vercel deploy`). M10's masking
  removes them from any output.
- **Messages to a running task.** What the person writes while a task runs goes to the engine
  (`POST /v1/runs/{id}/messages`, signed with the presence token, because it instructs the agent)
  and reaches the agent at its next turn. The thread shows each message as queued, then delivered.
  Stop and pause act at the next turn too.
- **After it ends,** a question about a task is answered from its run record, read-only. A request
  to change something starts a new task that continues from the old one's outputs.

MCP's elicitation (form mode for plain input, URL mode for anything secret, from spec 2025-11-25;
the 2026-07-28 revision changed URL mode) maps onto these cards when an MCP server asks the person
something.

### 4.7 Context, memory and the scratchpad

- A large result (a file, a page, a table) becomes an **artifact** of the run, with a handle the
  model can read in parts (`artifact.read`), instead of a 4,000-character cut.
- The plan and the scratchpad are state, shown each turn in a fixed place, not repeated history.
- When the conversation nears the role's limit, older turns are summarised into the scratchpad's
  history and dropped from the messages. The summary is checkpointed like a turn. (As built in M12,
  decision 0021, item 2: past `budget.context` characters the oldest turns become one line each, made
  by the runtime rather than a model, so they need no checkpoint; the latest 4 turns stay whole.)
- Agent memory (built) stays: what a task learns can be kept for later tasks, under its scopes.
- On Anthropic roles, the stable prefix (system prompt and core tools) is cached.

### 4.8 Models

- New roles: `orchestrator` (plans and replans), `agent` (blocks), `fast` (LLM tools), alongside
  `coder`, `computer`, `vision` and `embed`. All local by default.
- A local 8 GB model will not carry a task like the example reliably: the planner passed 7 of 12 far
  simpler tasks. The plan card says when a task looks too large for the local models, and offers to
  run its orchestrator and agent roles on the person's cloud model **for that task**, with the
  banner. It never switches by itself. (Proposal; decision 0019.)
- Quality is measured, not claimed: the task eval set (section 8) runs on the local model and, on
  the dev box with a key, on the cloud model, and each PR reports both.

### 4.9 Safety, extended

- An agent's callable tools are the registry ∩ the task's granted permissions; search never returns
  anything else as callable.
- Tool descriptions from MCP servers, connectors and the person's own tools are quoted as data and
  capped in length, against tool-description injection.
- Irreversible actions (send, publish, pay, delete, deploy to production) wait for approval unless
  the person allowed that action for that task on the plan card.
- Browser and computer use keep the deny list, the overlay or banner, and the Stop key; a task never
  types a password the person did not put in a credential card.
- Budgets stop a runaway loop; the thread shows what is spent.
- The prompt-injection tests from M10 extend to search results, documents, browser pages and
  connector responses.

## 5. Tool families (target about 300 built-in)

Counts are targets, not promises; each tool lands with its contract, tests and tags.

| Family | Examples | Today | Target | Milestone |
|---|---|---|---|---|
| Loop and memory | `plan.update`, `scratchpad.write`, `tools.search`, `artifact.read`, `memory.*` (M12: no `tools.load` or `tools.call`, decision 0021) | 3 | 15 | M11–M12 |
| Person | `human.ask`, `choose`, `request_files`, `request_folder`, `request_credential`, `request_permission`, `handoff` | 0 | 8 | M12 |
| Files | list, tree, find, read, write, append, move, copy, delete, mkdir, stat, hash, zip and unzip, watch, diff | 23 | 30 | M11 |
| Code | index status, search, symbols, definition, references, outline, repo map, read range, edit (search and replace), create, move, delete, rename symbol, diagnostics, format, test, scaffold, packages | 1 + 4 workspace | 50 | M14 |
| Git | status, diff, log, branch, checkout, commit, stash, push (approval), clone | 3 | 12 | M14 |
| Terminal and processes | run (D9), start and stop servers, read logs, ports | 1 + preview | 8 | M14 |
| Browser | open, navigate, snapshot, click, type, select, scroll, wait, read, screenshot, tabs, download, upload, handoff | 1 | 30 | M15 |
| Computer use | observe, look, click, type, key, scroll; launch and focus apps, clipboard, displays | 6 | 12 | M15 |
| Documents | create, read (Markdown with block ids), insert, update and delete blocks, replace section, comment, import and export (DOCX, PDF, Markdown) | 3 | 20 | M16 |
| Spreadsheets and data | read and write XLSX and CSV, filter, join, group, pivot, chart, JSON and CSV tools | 5 + 4 table | 35 | M16 |
| LLM tools | summarise, extract, classify, rewrite, translate, compare, critique, answer from sources, generate | 3 | 20 | M16 |
| Web, mail, calendar, contacts, notes, media, HTTP, notifications | as built in M6–M8 | 25 | 45 | as needed |

About 285 built-in in all, from 67 today. Connectors (section 6) and MCP servers bring the rest.

## 6. Connectors (M17)

**How.** A generator turns an official API description into tools: OpenAPI where the service
publishes one, a curated list of GraphQL operations where it uses GraphQL (Shopify, Linear). Every
generated tool gets a short description, its verb and effect (from the HTTP method, then reviewed),
the host scope, the auth it needs, and tests against recorded responses. Nothing is generated at run
time: connectors ship as reviewed, versioned manifests like packs.

**Auth.** A personal or scoped token where the service offers one (the person pastes it into a
credential card), and OAuth with PKCE where it does not, with a client ID the owner registers with
the service. Which services need the owner's registration is listed per connector in M17 (QuickBooks
and Xero do: **verify** each).

**Services, two or more per domain** (owner: "at least a couple for every domain"; the choice
within each domain is a proposal):

| Domain | Services |
|---|---|
| Hosting | Vercel, Netlify, Cloudflare (Pages, DNS) |
| Commerce | Shopify (Admin API, Hydrogen on Oxygen), WooCommerce |
| Payments | Stripe, PayPal |
| Accounting | QuickBooks Online, Xero |
| Code | GitHub, GitLab |
| Files and storage | Google Drive, Dropbox |
| Docs and knowledge | Notion, Confluence |
| Projects and issues | Linear, Jira |
| Team chat | Slack, Discord |
| CRM | HubSpot, Pipedrive |
| Email marketing and sending | Mailchimp, Resend |
| Databases and back ends | Supabase, Neon |
| Analytics | Plausible, Google Analytics |
| Design | Figma, Canva (**verify** Canva's API terms) |

About 20–40 operations each, around 700 in all: with about 300 built-in, the roster reaches about
1,000. Google and Microsoft mail, calendars and contacts are already built (M6d).

## 7. Milestones

| Milestone | Scope | Done when |
|---|---|---|
| **M11** Tool registry and search | Tool records with tags, verbs, examples and trust; the SQLite index with FTS5 and embeddings, rebuilt by hash; hybrid search; `ael tools search`, `/v1/capabilities/search`; search on the Tools screen; all 67 tools and MCP tools tagged; the files family widened; the retrieval eval and the tool-count spike | recall at 10 measured and in the PR; search time for 1,000 tools measured on the dev box (target under 100 ms) |
| **M12** The task loop and language | Loop agents (tools found by search, plan and scratchpad, several reads per turn, budgets, context management, artifacts); `human.*`; messages to a running task; `loop`, `match`, tool patterns; block outlines and replanning; `ael-ir/2`; the task eval set | the eval set's local results in the PR; resume after a restart mid-task |
| **M13** The Tasks screen | Chat-style threads: each request a task, the plan card, live progress per block, inline questions, file drops, folder picks, credential cards, approvals, queued messages, stop and pause, follow-up questions. It replaces the Assistant screen; runs stay reachable | a task from request to result without leaving the thread, in light and dark, keyboard and screen reader |
| **M14** Coding tools | The code index (file hashes in a Merkle tree, tree-sitter symbols, a ranked repo map, ripgrep, optional semantic chunks), the code, git and process tools, project scaffolds, the coding eval | the eval's local results; a site scaffolded, edited, tested and previewed by a task |
| **M15** Browser and computer use | AEL's browser: windows per task, labelled, its own profile, driven through Chrome DevTools Protocol via Electron, page snapshots with element references, take-over and hand-back, downloads and uploads limited to grants; then the installed Chrome or Edge with a separate profile; computer use gaps from M6c | a sign-in by the person and a form filled by the agent on a local test site, on Linux, Windows and macOS |
| **M16** Documents, spreadsheets, LLM tools | Plate.js editor and document store; document tools with live agent edits; DOCX, PDF and Markdown import and export; XLSX; charts; the LLM tools | a report written into a document while the person watches, exported to DOCX and PDF |
| **M17** Connectors | The generator, the auth, the services in section 6, recorded-response tests | about 1,000 tools in the registry; each connector's read operations run against its sandbox or a recording |
| **M18** Multi-domain tasks and beta 2 | The example task end to end (with test accounts), the eval across domains, performance, docs, a release | the example task's run in the PR; the release built |

Each milestone ends with tests, docs, screenshots for UI changes, the status table, and a report
with a check for the owner's Mac.

## 8. Evaluation

- **Retrieval set** (M11): queries and the tools they should find; recall at 5 and 10.
- **Task eval set** (from M12): about 40 tasks across files, documents, code, web, data, the person in
  the loop (scripted answers) and connectors (recorded responses). A task passes when its checks pass,
  not when it "looks done". Run on the local model in each PR, and on the cloud model when the dev box
  has a key.
- **Coding eval** (M14): small repositories with failing tests to fix and features to add.
- Numbers go in each PR, with the model, the hardware and the date, as the planner's results do.

## 9. For the owner

To confirm (decision 0019, items 6 onward):

- the architecture in section 4: loop agents with search, blocks as steps, block outlines, the
  `human.*` tools, messages signed with the presence token (M12 built these; decision 0021 records where
  they differ from this plan: found tools called by name rather than through `tools.call`, mechanical
  compaction, replanning of objectives only, `human.form`);
- the per-task offer to use the cloud model for large tasks;
- the services within each domain in section 6.

To decide later, when each milestone needs it:

- **D9 for new projects (M14).** Approving every diff of a website AEL writes from scratch is many
  approvals. One option: approve a block's changes to a project the task created together, as one
  reviewed diff. D9 stays as it is unless you choose this.
- **Downloads (M14, M15).** Language servers and tree-sitter grammars for the code index (sizes
  measured in M14); nothing for AEL's browser, which uses the app's own Chromium.
- **OAuth registrations (M17):** for services without personal tokens, you register AEL's client
  with the service (QuickBooks and Xero at least).
- **Test accounts (M18)** for the example task: a Shopify development store, a QuickBooks or Xero
  sandbox, a Vercel or Netlify account.

## 10. Sources

- Anthropic, tool search tool: <https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool>,
  and "Advanced tool use": <https://www.anthropic.com/engineering/advanced-tool-use> (selection
  degrades past 30–50 tools; their internal numbers with search).
- Gan and Sun, "RAG-MCP: Mitigating Prompt Bloat in LLM Tool Selection via Retrieval-Augmented
  Generation", arXiv:2505.03275 (43.13% against 13.62%).
- Cursor, "Secure codebase indexing": <https://cursor.com/blog/secure-codebase-indexing> (Merkle
  tree, syntactic chunks, cached embeddings).
- Aider's repo map (tree-sitter tags and PageRank), as described at
  <https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping> (**verify** against aider's source).
- Chrome, "Changes to remote debugging switches to improve security":
  <https://developer.chrome.com/blog/remote-debugging-port> (from Chrome 136, no remote debugging of
  the default profile).
- Electron `Debugger` (Chrome DevTools Protocol over `webContents.debugger`):
  <https://www.electronjs.org/docs/latest/api/debugger>.
- MCP elicitation, form and URL modes:
  <https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation>.
- Plate: npm `platejs` 53.6.4, `@platejs/docx` 53.0.0, `@platejs/markdown` 53.5.10, `@platejs/ai`
  53.6.1, all MIT (npm registry, 2026-12-27). Tiptap's DOCX export is a paid Pro extension
  (<https://tiptap.dev/docs/conversion/export/docx/editor-extension>); BlockNote's DOCX exporter is
  GPL-3.0 or commercial (<https://www.blocknotejs.org/legal/blocknote-xl-commercial-license>).
- SQLite FTS5 and reciprocal rank fusion with sqlite-vec:
  <https://simonwillison.net/2024/Oct/4/hybrid-full-text-search-and-vector-search-with-sqlite/>;
  `sqlite-vec` 0.1.9, MIT or Apache-2.0 (PyPI).
- `tree-sitter` 0.27.0 for Python, MIT (PyPI). `tree-sitter-language-pack` 2.3.0 has wheels of about
  2.7 MB, so its grammars may be fetched separately: **verify** before M14.
- Shopify, `hydrogen deploy` and Oxygen deployment tokens:
  <https://shopify.dev/docs/api/shopify-cli/hydrogen/hydrogen-deploy>.
- Vercel REST API, deployments: <https://vercel.com/docs/rest-api/reference/endpoints/deployments/create-a-new-deployment>.
- LangGraph's interrupts, as a reference design for pausing a graph for a person:
  <https://docs.langchain.com/oss/python/langgraph/interrupts>.
