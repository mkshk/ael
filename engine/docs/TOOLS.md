# The tool index

AEL keeps every tool it can call in one searchable index: the built-in capabilities, the tools of the MCP
servers the policy configures, saved tools and the capabilities of extra manifests. A search takes a request
in a person's words ("rename a file", "make a zip of my invoices") and returns the tools that fit, best first.

The index is built in M11 for the agent loop of M12, which will search it instead of showing a model every
tool (AGENT_PLAN.md, section 4.4). In M11 the desktop app's Tools screen, `ael tools search` and
`GET /v1/capabilities/search` use it. The planner (`ael draft`) still picks its tools by keyword categories
(PLANNER.md); it moves to the index in M12.

Code: `src/ael/toolindex.py` (the index and search), `src/ael/toolindex_eval.py` (the eval),
`src/ael/serve/tools_api.py` (the HTTP API).

## Records

Each tool becomes one record: its name, version, title, summary, description, effect, inputs, output and
permissions, and its catalog. A built-in contract carries a `catalog` block (CAPABILITIES.md, "Search
metadata"):

| Field | What it says |
|---|---|
| `domain` | What the tool works on: one of 36 domains, from `files` to `design` (`contract.DOMAINS`). |
| `verb` | What it does to it: `create`, `read`, `update`, `delete`, `search`, `run`, `send` or `transform`. |
| `objects`, `tags` | Short lower-case words: what it handles, and other words people use for it. |
| `phrases` | One to eight ways a person might ask for it. |
| `use_when`, `avoid_when` | When to pick it, and which tool to pick instead. |
| `examples` | Up to three calls, checked against the inputs when the manifest loads. |

A tool without a catalog (an MCP tool, a saved tool) gets one derived from its name, effect and description:
the domain `mcp` or `tools`, a verb from the words of its name (`createInvoice` is `create`) or else from its
effect, its name's words as tags, and its description's first sentence as `use_when`.

A connector's operation (CONNECTORS.md) gets its catalog from its manifest: the service's domain, the reviewed
verb and objects, its title, and the service's name and aliases as tags. Its record says which service it
belongs to.

The catalog is not part of the contract a compiled workflow pins: it can be improved without changing what any
workflow compiles to.

## The index file

`<profile>/.ael/tools-index.sqlite3` for the desktop app; for the CLI, `.ael/tools-index.sqlite3` beside the
policy file (with no policy file, the CLI keeps the index in memory and writes nothing). It holds:

- `tools`: one row per record, with the record's JSON and the SHA-256 of it;
- `tools_fts`: an FTS5 table of the name, title, phrases, tags and objects, description and `use_when`,
  tokenised by `porter unicode61` (words are stemmed, so "renaming" finds "rename");
- `embeddings`: one vector per record and embedding model, with the hash of the text it was made from.

The file holds derived data only. `sync()` compares each record's hash with the stored one: a new or changed
tool is re-indexed and its embedding made again, an unchanged one is left alone, and a tool that is gone is
removed. Deleting the file loses nothing; it is left out of backups (docs/backups.md) and stays SQLite when the
run store is PostgreSQL. An index of another schema version is dropped and rebuilt.

The index needs SQLite with FTS5. AEL's own Python (the bundle) has it, and so do the Pythons CI tests on
macOS, Windows and Linux (`test_this_python_has_fts5`).

## Search

A search ranks the tools two ways and merges the rankings:

1. **By words.** The query's words, less common words such as "the" or "my", plus a few synonyms ("remove"
   adds "delete", "spreadsheet" adds "csv"), are matched against the FTS5 table and ranked by BM25. A word in
   the name or title counts most (weights 6, 4, 3, 2.5, 1.5 and 1 for name, title, phrases, tags,
   description and `use_when`). Each word is passed to FTS5 as a quoted string, so no query is FTS5 syntax.
2. **By meaning**, when the policy has an `embed` model role and the records have been embedded: the cosine of
   the query's embedding with each record's (unit vectors in SQLite, compared in Python). For
   qwen3-embedding the query carries the instruction the model expects ("Given a task a person wants done,
   retrieve the tool that does it").

The two rankings are merged by reciprocal rank fusion (score = sum of weight / (60 + rank)). The ranking by
meaning has weight 1 and the ranking by words 0.33; without embeddings the ranking by words is the result. A
tool named in the query (`filesystem.zip`) comes first.

Filters keep only some domains, verbs, effects (`read`, `write`, `external`, `irreversible`) or sources
(`builtin`, `mcp`, `tool`, `manifest`). An empty query lists the tools the filters keep, by name.

A search never waits for a model: with no embed role, before the records are embedded, or when the model
server does not answer, it ranks by words (and says so: `mode` is `keyword`).

### Connectors

The connectors' 873 operations (decision 0026) are in a full-text table of their own, `connectors_fts`. The
ranking by words takes its 50 best candidates from each table and merges them by score, so the connectors'
rows cannot crowd the built-in tools out of the candidates. Then:

- **Only the services in use.** A task's searches (the agent loop's `tools.search` and the tools it is shown
  for each step) pass the services the person has an account with. A connector's operations are left out unless their service is one of
  them, or the query names it: by its name, its title or an alias ("qbo", "ga4", "google docs", "woo").
  `GET /v1/capabilities/search` and `ael tools search` pass none, so they search every service.
- **A named service first.** An operation of a service the query names gets 1 / 61 more.
- **The person's own tools before other services.** Any other connector operation's score is multiplied by
  `UNNAMED_CONNECTOR` (0.35), unless it matches more of the query's words than the best built-in tool does. So
  "list my invoices" ranks `mail.search` before Xero's invoices, while "merge the pull request" ranks GitHub's
  merge first when GitHub is connected.

## Using it

```
ael tools search rename a file
ael tools search --domain files --effect irreversible delete
ael tools describe filesystem.unzip
ael tools index --embed          sync the index, and embed what it lacks with the embed role
ael tools eval --packs ../packs  measure retrieval (below)
```

Each takes `--json`, `--policy FILE` and `--manifest PATH`. `search` takes `--limit`, `--domain`, `--verb`,
`--effect` and `--source` (repeatable), `--embed` and `--keyword-only`.

`ael serve` (SERVE.md) has `GET /v1/capabilities/search`, `GET /v1/capabilities/index` and
`POST /v1/capabilities/index`. It syncs the index with the registry before each search and embeds in a
background thread; after a failure it tries again after five minutes, or when the app asks.

## How well it finds tools

`ael tools eval` measures two sets (`src/ael/tool_search_eval.json`, `toolindex_eval.py`):

- **157 labelled requests** (116 when the first table below was measured), each with the tools that would do it. Recall at k is the share of requests with
  an expected tool in the top k; MRR is the mean of 1 / the rank of the first expected tool.
- **30 held-out tasks**: the 12 planner eval tasks and the 18 pack workflows, which were written before the
  catalogs. A task needs several tools; coverage at k is the share of them in the top k.

The labelled requests and the catalogs were written by the same author, in different words, which flatters
the scores; the held-out tasks were not written for this. The fusion weight was chosen on the even-numbered
half of the requests (0.33 and 0.25 tied there) and is reported on the odd-numbered half.

Measured on the dev box (AMD Ryzen 9 5900HS, RTX 3070 Laptop, Linux), 83 tools, embed model
qwen3-embedding:0.6b on Ollama, 27 December 2026:

| Ranking | Requests | recall@1 | recall@5 | recall@10 | MRR | tasks coverage@10 | coverage@20 |
|---|---|---|---|---|---|---|---|
| words only | all 116 | 0.655 | 0.897 | 0.922 | 0.751 | 0.716 | 0.774 |
| meaning only | all 116 | 0.879 | 0.983 | 0.991 | 0.927 | 0.695 | 0.816 |
| fused, equal weights | all 116 | 0.776 | 0.974 | 0.974 | 0.866 | 0.716 | 0.861 |
| fused, words 0.33 (shipped) | held-out half, 58 | 0.845 | 0.966 | 1.000 | 0.902 | 0.727 | 0.867 |
| fused, words 0.33 (shipped) | all 116 | 0.871 | 0.966 | 0.991 | 0.918 | 0.727 | 0.867 |

CI runs the eval by words alone (it has no model) and fails below recall@10 0.90, recall@5 0.87, MRR 0.72 or
coverage@20 0.75 (`test_keyword_retrieval_meets_the_gate`).

With M14's 38 code, git and process tools (128 in all), by words alone on 28 December 2026: recall@1 0.629,
@5 0.888, @10 0.914, MRR 0.729, tasks coverage@10 0.672 and @20 0.766. Six requests about code now also accept
the code tools that answer them (`code.edit` beside `workspace.edit`, for example). The margins over the gate
are small (MRR 0.009, coverage@20 0.016). The fused ranking was not measured again.

With M15's browser, handoff, app and clipboard tools (157 in all) and four more requests (120: opening an
app, switching windows, reading and writing the clipboard), by words alone on 28 December 2026: recall@1
0.625, @5 0.875, @10 0.917, MRR 0.731, tasks coverage@10 0.663 and @20 0.774. The margins over the gate stay
small (recall@5 0.005, MRR 0.011, coverage@20 0.024). The fused ranking was not measured again.

With M16's document tools (173 in all) and nine more requests (129) about AEL's documents, by words alone on
28 December 2026: recall@1 0.643, @5 0.876, @10 0.915, MRR 0.742, tasks coverage@10 0.648 and @20 0.755.

With M16's spreadsheet, table and text tools (201 in all; decision 0025), by words alone on 28 December 2026:

| Requests | recall@1 | recall@5 | recall@10 | MRR | tasks coverage@10 | coverage@20 |
|---|---|---|---|---|---|---|
| the 129 from before, as labelled before, 173 tools | 0.643 | 0.876 | 0.915 | 0.742 | 0.648 | 0.755 |
| the same 129 with the 201 tools | 0.605 | 0.861 | 0.915 | 0.711 | 0.574 | 0.755 |
| all 157 (shipped: 28 new, 4 relabelled) | 0.637 | 0.885 | 0.936 | 0.743 | 0.574 | 0.755 |

More tools crowd the old requests: on those alone recall@5 and MRR fall below the gate. Three things were
done, and are counted here. The new tools' catalogs lost words that pulled unrelated requests ("table",
"keep", "score", headings and plans in `llm.outline`). Four requests now also accept the new tool that does
them: `llm.summarize` for "condense this article to three bullet points", `llm.translate` for "translate
the letter into Spanish", `sheet.read` for "the first few lines of a huge CSV", and `sheet.sheets` and
`sheet.read` for "count the rows in a spreadsheet". And 28 requests for the new tools were added, written in
other words than their catalogs. The margins over the gate are small: recall@5 0.015, MRR 0.023,
coverage@20 0.005. Coverage@10 fell from 0.648 to 0.574: the table and text tools now share the top 10 of
the pack tasks that work on rows. The fused ranking was not measured again.

With M17's 873 connector operations (1,074 tools in all; decision 0026), by words alone on 29 December 2026:

| Requests | recall@1 | recall@5 | recall@10 | MRR | tasks coverage@10 | coverage@20 |
|---|---|---|---|---|---|---|
| the 157, no account connected | 0.637 | 0.885 | 0.936 | 0.743 | 0.574 | 0.755 |
| the 157, all 29 services connected | 0.631 | 0.885 | 0.936 | 0.736 | 0.574 | 0.755 |

With no account the built-in requests rank as they did with M16's 201 tools. With every service connected, five
requests get a connector's operation first, such as Figma's project files for "is there a file called config.toml
in this project" and Stripe's customers for "biggest customers first". CI checks the built-in gates in both
cases.

A third set, `src/ael/connector_search_eval.json`, has 153 requests for the connectors. 127 name their service
and are searched with no account connected; 26 do not ("refund the charge for order 1042") and are searched with
their service connected:

| Requests | recall@1 | recall@5 | recall@10 | MRR |
|---|---|---|---|---|
| all 153 | 0.850 | 0.974 | 0.980 | 0.905 |
| the 26 that do not name the service | 0.731 | 0.885 | | 0.808 |

CI fails below recall@1 0.82, @5 0.95 or MRR 0.88 on all of them, and below @5 0.84 or MRR 0.77 on the 26. A
search by words takes 1.0 ms on average with no account and 1.5 ms (p95 2.0 ms) with all 29 services.

What it shows: on single requests, meaning finds more than words, and the fused ranking with a lower weight
for words keeps most of that. For whole tasks, about a quarter of the tools a task needs are not in its top 10:
"keep it in the leads table" names a table but not `table.upsert`, and "your day in one note" does not say
`time.now`. One search per task is not enough; M12's agent loop searches for each step as it plans.

### Search time

The same box, Python 3.12, synthetic tools (copies of the built-in records under new names, 1,024-dimension
vectors), 348 searches each, the query's embedding not included:

| Tools | By words: mean, p95 | Fused: mean, p95 | Sync, all new | Sync, unchanged |
|---|---|---|---|---|
| 1,000 | 0.8 ms, 1.3 ms | 20 ms, 22 ms | 54 ms | 28 ms |
| 5,000 | 4.6 ms, 7.4 ms | 98 ms, 110 ms | 323 ms | 145 ms |

Embedding the query with qwen3-embedding:0.6b on the GPU adds about 18 ms. At 1,000 tools a fused search is
well under the 100 ms target; the comparison of vectors in Python is what grows, and at several thousand tools
a vector extension (sqlite-vec, MIT or Apache-2.0) would be the next step.

### How many tools a model can choose from

The spike behind the index (AGENT_PLAN.md, section 4.4): the local model is offered the labelled request and a
list of tools (the expected ones plus random others, shuffled) and must answer one name, constrained to the
list. Model qwen3.5:9b (Q4_K_M) on the dev box's Ollama, no thinking, temperature 0:

| Tools offered | Picked right (of 116) | Prompt tokens, mean |
|---|---|---|
| 5 | 0.991 (115) | 208 |
| 20 | 0.983 (114) | 693 |
| 40 | 0.957 (111) | 1,336 |
| all 83 | 0.948 (110) | 2,716 |
| the top 10 of a fused search | 0.966 (112) | 371 |

The right tool is always among the 5, 20, 40 or 83 offered; among the top 10 of a search it may be missing (recall@10
is 0.991). Even so, the top 10 of a search does better than the whole list, with a seventh of the prompt. Accuracy
falls as the list grows, slowly up to 20 tools and faster after. The requests are the labelled ones, so these are
single, clear requests; a task's steps are harder. The times are not comparable across sizes, since part of the
model ran on the CPU beside the embedding model.

What it suggests for M12, for the owner to confirm: offer the model a core set of at most about 10 tools, plus the top
10 of a search for each step, rather than a long fixed list.

## Limits

- Brute-force vector comparison in Python: fine to a few thousand tools (above).
- One embedding model at a time is cached in memory; changing the embed role embeds every record again.
- The derived catalog of an MCP tool is only as good as its description.
- No tool `tools.search` that a workflow or an agent can call yet: that comes with the agent loop (M12).
