# AEL: Agent Execution Language

AEL is a small, local-first language for agent workflows. You (or a local LLM)
write a `.ael` file. AEL validates it against a capability manifest, compiles it
to a versioned graph and runs it deterministically. Effects are permission-checked
and verified, and nothing runs that did not pass validation.

## Status

This is v0.7, an early release. What exists:

- the lexer, parser, typed AST and diagnostics;
- the type system;
- capability contracts in JSON manifests, and the registry that loads them;
- a semantic checker covering names, types, arguments and static permissions;
- lowering to a versioned JSON IR, with an execution plan and a Mermaid view;
- a runtime with retries, timeouts, verification, branches, bounded loops,
  parallelism and fail-fast cancellation;
- persistence: every run is stored (SQLite by default, Postgres optionally)
  with per-step checkpoints, so a failed or interrupted run can be resumed,
  approvals can wait, and a finished run can be replayed without side effects;
- local models through capabilities (`llm.generate`, `llm.classify`,
  `llm.embed`, `data.extract`, `vector.rank`, and text tools such as
  `llm.summarize`, `llm.translate` and `llm.answer`), served by Ollama or an
  OpenAI-compatible local server. Models are mapped to roles by the policy, and
  only local or private servers are used by default. A role can opt in to
  Anthropic with your own key (`pip install 'ael[anthropic]'`). See
  [MODELS.md](docs/MODELS.md);
- a planner: `ael draft "task"` has a local model write the workflow, checks
  it and feeds the errors back until it compiles, with a schema-constrained
  JSON fallback. `ael eval` measures it on a built-in task set, and
  `ael run --dry-run` runs a draft on synthesized results. See
  [PLANNER.md](docs/PLANNER.md);
- agents: a local model works toward an objective with a fixed set of tools.
  Every tool call is checked and recorded like a step, within budgets for turns,
  tool calls and tokens. An agent can pause for approval and resume, and with
  `memory: read_write` it can keep what it learns for later runs. See
  [RUNTIME_SPEC.md](docs/RUNTIME_SPEC.md#agents);
- memory: `vector.index` and `vector.search` keep texts in a persistent vector
  index next to the run store (SQLite, or Postgres with pgvector), grouped in
  collections that are granted by name. `document.chunk` splits documents for it,
  and `document.extract_text` also reads Word, PowerPoint and Excel files, and
  images and scanned PDF pages with local OCR (macOS Vision, Windows OCR, or
  RapidOCR with `pip install 'ael[ocr]'`). `ael serve` can keep folders the
  policy names indexed. See
  [CAPABILITIES.md](docs/CAPABILITIES.md#memory);
- `code.python`: Python in a fresh Docker container with no network, no host
  files and resource limits, never on the host; and `web.fetch`, which obeys
  robots.txt, spaces out requests and refuses private addresses. See
  [SECURITY.md](docs/SECURITY.md#the-code-sandbox);
- `web.search`: a web search through the one provider the policy names, the
  Brave Search API or the Mojeek Search API with your own key, or your own
  SearXNG. The query goes to that provider. See
  [CAPABILITIES.md](docs/CAPABILITIES.md#built-in-contracts);
- the desktop app's coding agent (`examples/coding_agent.ael`): workspace, terminal and git
  capabilities confined to the folders the policy grants, with every edit and commit, and every
  command no allow rule of yours covers, waiting for your approval. See
  [SECURITY.md](docs/SECURITY.md#the-coding-agent-decision-d9);
- the coding tools (M14): a code index per project (file hashes in a Merkle tree, tree-sitter symbols
  with `pip install 'ael[code]'`, a ranked repo map, ripgrep, optional semantic search), 25 `code.*` tools,
  13 `git.*` tools, dev servers as processes (`process.*`), AEL's project templates, optional language
  servers, and `ael eval --set coding`. A task may write without a click in a project it created, and
  each command then shows those changes before it runs. See [CODE.md](docs/CODE.md);
- MCP servers: `ael mcp sync` turns their tools into checked capabilities,
  with effects you decide and schemas pinned against drift. See
  [MCP.md](docs/MCP.md);
- `ael watch DIR FILE`, which runs a workflow for each new or changed file, and
  a browser for pages that need JavaScript (`browser.fetch`: the desktop app's
  own Chromium, or else optional Playwright) that applies the web rules to every
  request a page makes;
- `ael serve`, an optional local HTTP and SSE API over all of the above, for the
  desktop app. It listens on loopback only, needs a token for every request,
  checks the Host and Origin headers, and decides approvals only with a separate
  user-presence token. Install it with `pip install 'ael[serve]'`. See
  [SERVE.md](docs/SERVE.md) and [EVENTS.md](docs/EVENTS.md);
- saved tools: through `ael serve`, a workflow can be saved as a capability,
  `tool.<name>`, that other workflows call like any other. Its contract is
  derived from the workflow, and callers must grant every scope it needs.
  Capabilities carry roster metadata (`ui`, `requirements`). See
  [CAPABILITIES.md](docs/CAPABILITIES.md#saved-tools).
- the tool index: every tool the engine can call (built-in, MCP, saved, extra
  manifests) in one SQLite file, searched by words (FTS5) and, with an `embed`
  model role, by meaning, the two merged by reciprocal rank fusion. `ael tools
  search "rename a file"`, `GET /v1/capabilities/search`. See
  [TOOLS.md](docs/TOOLS.md);
- tasks: loop agents (`plan: true`, `ask: true`, `search`) that keep a plan and a
  scratchpad, find the tools they need in the tool index, call several read tools
  in a turn, keep long results as artifacts and compact old turns; the person's
  messages reach them at the next turn, and a run can be paused. A task can be
  split into blocks that are replanned between them (`ael draft --blocks`), and
  `ael eval --set tasks` measures it on 42 tasks run for real. The language adds
  `loop until` and `match` (ael-ir/2). See [TASKS.md](docs/TASKS.md);
- the person in the loop: `human.ask`, `human.choose`, `human.form` and requests for
  files, a folder, a permission or a key. A run waits for the answer (`ael answer`,
  or the desktop app), and what the person gives is granted to that run only. See
  [PERSON.md](docs/PERSON.md).

The commands are `ael check`, `ael ast`, `ael capabilities list|describe`,
`ael builtins`, `ael compile`, `ael ir`, `ael plan`, `ael visualize`, `ael run`,
`ael policy`, `ael models`, `ael draft`, `ael eval`, `ael runs`, `ael inspect`, `ael approve`, `ael answer`,
`ael message`, `ael resume`,
`ael replay`, `ael mcp`, `ael watch`, `ael tools` and `ael serve`.

Real filesystem and document capabilities run under a trusted policy file
(`ael.toml`), which permissions can only narrow. Actual paths are checked before
every call, and irreversible effects need approval. See
[SECURITY.md](docs/SECURITY.md).

**Not implemented yet:**

- MCP over HTTP, and MCP resources and prompts.

See [docs/ROADMAP.md](docs/ROADMAP.md) for the PR-by-PR plan and the research
behind it.

## Try it

From a checkout of [mkshk/ael](https://github.com/mkshk/ael) (for the full development
environment, see the repository [README](../README.md)):

```bash
cd engine
python -m venv .venv && . .venv/bin/activate
pip install -e '.[test]'
ael check examples/summarize_documents.ael
ael check examples/triage_invoices.ael --json
ael capabilities describe filesystem.scan
ael plan examples/summarize_documents.ael
ael visualize examples/compare_sources.ael
```

Runs go from `examples/`, whose `ael.toml` lets them read `data/` and write `out/`. The first
writes `out/report.md`:

```bash
cd examples
ael run summarize_documents.ael -i directory=data/docs
ael run compare_sources.ael -i left=data/compare/left.txt -i right=data/compare/right.txt
ael run triage_invoices.ael -i invoice=data/invoices/acme-2026-11.txt --mock mocks/data_extract.json
ael run ask_documents.ael -i question="What is local-first?" --mock mocks/ask_documents.json
ael run web_answer.ael -i question="Why do cats purr?" --mock mocks/web_answer.json
ael watch data/invoices triage_invoices.ael --file-input invoice --once --mock mocks/data_extract.json
```

After adding `[models]` to `ael.toml`, check the models; the `--mock` flags above can then go.
`research_agent` is an agent and needs `[models]`; `page_report` uses `web.fetch` and
`code.python` and needs Docker; `search_notes` uses an MCP server's tools:

```bash
ael models --check
ael run research_agent.ael -i question="What does local-first mean here?"
ael run page_report.ael -i url=https://example.com/
(cd mcp && ael mcp sync && ael run search_notes.ael -i word=local)
```

Runs are stored in `.ael/runs.sqlite3`. `ael runs` lists them, `ael inspect` shows a run's nodes,
results and approvals, and `ael replay` re-runs it from its checkpoints, calling nothing:

```bash
ael runs
ael inspect <run-id>
ael replay <run-id>
cd .. && ael ast examples/compare_sources.ael | head
pytest
```

A run that fails can be fixed and continued with `ael resume <run-id>`: steps
that already succeeded with the same arguments are not run again. A step that
needs approval when nobody is at a terminal pauses the run (exit code 3) until
`ael approve <run-id> <node>`.

The core needs Python 3.11+ and nothing else. For PDF text,
`pip install -e '.[pdf]'`; for AEL's documents (`document.create` and the other
tools that edit them), `pip install -e '.[documents]'`; for a Postgres run store,
`pip install -e '.[postgres]'` and `--store postgresql://...` (or `$AEL_STORE`).

## A taste

```ael
workflow summarize_documents {
  input { directory: Path  report: Path = "report.md" }
  permissions { filesystem.read: [input.directory]  filesystem.write: [input.report] }

  step files {
    use filesystem.scan@1
    path: input.directory
    verify { expect len(files) > 0, "nothing in ${input.directory}" }
  }
  for each file in files limit 100 {
    step text { use document.extract_text  path: file.path  retry: 3  timeout: 30s }
  }
  step saved { use filesystem.write  path: input.report  content: join(text.content, "\n\n") }

  output { report = saved.path }
}
```

## Docs

- [ROADMAP.md](docs/ROADMAP.md): the plan, the research and what is done.
- [ARCHITECTURE.md](docs/ARCHITECTURE.md): stages, diagnostics, the IR, the runtime and the security model.
- [LANGUAGE_SPEC.md](docs/LANGUAGE_SPEC.md): syntax, types, scoping and error codes.
- [CAPABILITIES.md](docs/CAPABILITIES.md): the manifest format and the checks made with it.
- [IR.md](docs/IR.md): the compiled form the runtime executes.
- [MCP.md](docs/MCP.md): MCP servers' tools as capabilities.
- [RUNTIME_SPEC.md](docs/RUNTIME_SPEC.md): scheduling, states, retries, verification, errors, bindings, persistence, resume and replay.
- [SECURITY.md](docs/SECURITY.md): trust boundaries, policy, permissions and approvals.
- [MODELS.md](docs/MODELS.md): model roles, what is sent to the server, structured output, errors.
- [PLANNER.md](docs/PLANNER.md): drafting workflows with a local model, the repair loop, the fallback, the eval set.
- [SERVE.md](docs/SERVE.md): `ael serve`, the local HTTP API: tokens, request checks, endpoints, run modes, approvals.
- [EVENTS.md](docs/EVENTS.md): the schema of run events, and how they stream over SSE.
- [TOOLS.md](docs/TOOLS.md): the tool index, its search, the retrieval eval and the measurements.
- [TASKS.md](docs/TASKS.md): loop agents, blocks and replanning, messages, pausing, the task eval set.
- [CODE.md](docs/CODE.md): the code index, the code, git and process tools, projects a task creates, language
  servers, the coding eval.
- [PERSON.md](docs/PERSON.md): the `human.*` questions, answers and what they grant.
