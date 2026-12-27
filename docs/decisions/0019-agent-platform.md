# 0019. The agent platform: tool registry, task loop, person in the loop (M11–M18)

- Status: the owner decided items 1–5 on 2026-12-27:
  - about 300 tested built-in tools plus operations generated from official APIs and MCP servers,
    in one searchable index, to reach about 1,000;
  - AEL's own browser first, then the installed Chrome or Edge with a separate AEL profile;
  - connectors first for Vercel, Netlify, Shopify, QuickBooks, Xero and GitHub, and at least two
    services in every other domain;
  - the order: tool registry, task loop, the chat-style Tasks screen, then coding, browser,
    documents and connectors;
  - documents in Plate.js (the owner's suggestion).

  The agent proposes items 6–15, from the research in [AGENT_PLAN.md](../plan/AGENT_PLAN.md), for
  the owner to confirm. Nothing here is built yet.
- Date: 2026-12-27

## Context

After M10 the owner asked for AEL to do multi-domain tasks end to end: about 1,000 tools found by
search, every task a loop (plan, act, remember, revise, finish), large tasks split into blocks run in
sequence or in parallel, the person in the loop for requirements, files and credentials, a chat-style
Tasks screen, and strong coding, browser, document and connector tools. The plan is
[AGENT_PLAN.md](../plan/AGENT_PLAN.md).

Facts that shaped the proposals (sources in the plan's section 10):

- Tool selection degrades as tools are added: Anthropic's docs put it at 30–50 tools loaded at once,
  and the RAG-MCP paper measured retrieval raising selection accuracy from 13.62% to 43.13%.
- AEL's planner on the dev box's local model (qwen3.5:9b, 8 GB GPU) passed 7 of 12 simple tasks; its
  JSON outline path did most of the work. Local models follow schemas better than they write source.
- AEL agents already loop with checkpoints, permission checks and budgets, but their tools are fixed
  when the workflow is written, they make one call per turn, and they cannot ask the person anything.
- The bundled Python's SQLite (3.55.0) has FTS5. Plate's core and its DOCX, Markdown and AI packages
  are MIT. Since Chrome 136, remote debugging does not open on Chrome's default profile.

## Decisions

1–5. The owner's answers above.

6. **The registry is an index derived from the contracts,** kept in the profile's SQLite database and
   updated by content hash: tool records, an FTS5 keyword index with BM25, and one embedding per tool
   from the local `embed` role, merged by reciprocal rank fusion. No vector extension until a
   measurement asks for one (`sqlite-vec` is the fallback). Without an embedding model, search uses
   keywords alone.
7. **An agent sees a small core set and finds the rest by search,** inside its granted permissions
   only. A tool found by search arrives as data and is called through `tools.call {name, args}`,
   checked against its contract like every call. AEL's own search is used with every provider,
   instead of Anthropic's server-side tool search, so the catalog stays local and the behaviour is the
   same on Ollama and Anthropic. Measured again in M12.
8. **A task is a workflow whose blocks are loop agents.** The orchestrator fills a block outline under
   a JSON Schema, and AEL renders it to source, as the planner's outline path does today. Between
   blocks it may replan: a revision inside the approved permissions goes ahead, and one that needs more
   waits for the person.
9. **The language stays bounded:** `loop until COND max N`, `match` for routing, and tool patterns and
   `search` in an agent's `tools`. No `while` without a limit and no recursion. `ael-ir/2` reads
   `ael-ir/1` unchanged.
10. **The person in the loop through `human.*` tools.** A file or folder the person picks or drops is a
    grant the person makes, in the main process, with the presence token. A credential goes from a
    secure card to the OS keychain and is never in the model's context, the run record or a log. The
    engine adds it to `http.request` for the hosts on the card, or as an environment variable to a
    command on the D9 allowlist that the card names.
11. **Messages typed into a running task are signed with the presence token,** because they instruct
    the agent, and they reach it at its next turn. The thread shows them as queued, then delivered.
12. **Context is managed, not truncated:** large results become run artifacts read in parts, the plan
    and the scratchpad are state shown each turn, and older turns are summarised (and checkpointed)
    when the conversation nears the role's limit.
13. **Models:** new roles `orchestrator`, `agent` and `fast`, local by default. When a task looks too
    large for the local models, its plan card offers the person's cloud model for that task's
    orchestrator and agent roles, with the banner. AEL never switches on its own.
14. **Connectors ship as reviewed, versioned manifests** generated from official OpenAPI descriptions
    or curated GraphQL operations, with each tool's verb, effect and host scope reviewed and tests
    against recorded responses. Nothing is generated at run time. Personal tokens where the service has
    them, OAuth with PKCE and an owner-registered client where it does not.
15. **AEL's browser is driven through Chrome DevTools Protocol over Electron's `webContents.debugger`,**
    in windows labelled per task with their own session partition, with no Playwright download. The
    installed Chrome or Edge is started with a separate `--user-data-dir` and
    `--remote-debugging-pipe` (a pipe, not an open port).

## Consequences

- The Assistant screen is replaced by the Tasks screen in M13; runs, approvals and packs stay.
- Permissions keep their rule: an agent can never call a tool outside what the person granted, and
  every new grant is the person's act.
- The eval sets (retrieval, tasks, coding) become part of every milestone's report, with both local
  and, where the dev box has a key, cloud results.
- Downloads beyond the app (language servers, tree-sitter grammars) are asked for with their sizes
  when M14 needs them.
- Open for later decisions by the owner: D9 for projects a task creates (M14), OAuth registrations
  (M17), test accounts (M18). See the plan's section 9.
