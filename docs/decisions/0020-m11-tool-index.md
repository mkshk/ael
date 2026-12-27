# 0020. The tool index and the wider file tools (M11)

- Status: proposed by the agent in M11 (PR #22), for the owner to confirm. It follows the plan's M11
  ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 4.4 and 7) and decision 0019; items 1, 2 and 9
  differ from the plan's text.
- Date: 2026-12-27

## Context

M11 asks for tool records with tags, verbs and examples, a SQLite index with FTS5 and embeddings rebuilt
by content hash, a hybrid search used by `ael tools search`, the API and the Tools screen, a wider files
family, a retrieval eval with recall at 10 in the PR, a search time for 1,000 tools under 100 ms on the
dev box, and a spike on how many tools the local model can choose from.

Facts that shaped the design:

- `/v1/tools/{name}` already serves saved tools (M7a), so `/v1/tools/search` would read as a saved tool
  named `search`. Every capability name has a dot in it, so `/v1/capabilities/search` cannot clash with
  `/v1/capabilities/{name}`.
- The bundled Python's SQLite has FTS5, and so do the Pythons CI uses on Linux, Windows and macOS (a test
  checks it). Neither ships a vector extension.
- A plain scan of 1,000 vectors of 1,024 dimensions takes about 20 ms in Python 3.12 on the dev box
  (`math.sumprod`), and 5,000 about 100 ms ([TOOLS.md](../../engine/docs/TOOLS.md), "Search time").
- Python's `re` cannot be interrupted, and a pattern such as `(a+)+$` can run for minutes on a short line.
- Deflate can compress about 1,032 to 1, so a small archive can unpack to many gigabytes whatever ratio
  check comes first.

## Decisions

1. **The routes are `/v1/capabilities/search` and `/v1/capabilities/index`**, not the plan's
   `/v1/tools/search` (the clash above). `GET` searches or reports the index's state; `POST
   /v1/capabilities/index` (the app's token only) starts embedding.
2. **The verbs are eight, not seven:** the plan's seven and `transform`, for tools that turn one value
   into another (`data.parse_csv`, `document.chunk`, `llm.classify`, `media.transcribe`). Filing them under
   `read` or `create` made the verb filter useless for them.
3. **The search metadata lives in a `catalog` block of each contract**, checked when the manifest loads
   (36 domains, the verbs above, short lower-case words, examples checked against the inputs). Every
   built-in tool has one (a test checks). It is not part of the contract a compiled workflow pins, so
   it can be improved without changing any workflow's IR. An MCP tool or saved tool gets one derived from
   its name and description.
4. **Vectors are compared in Python, with no vector extension**, since 1,000 tools take 20 ms. At several
   thousand tools, sqlite-vec (MIT or Apache-2.0) is the next step. FTS5 is required; the index refuses
   to start without it rather than falling back to a scan of the text.
5. **The fused ranking weighs words at 0.33 against meaning at 1.** Chosen on the even-numbered half of
   the labelled requests (0.33 and 0.25 tied) and reported on the odd half. Without an embedding model, or
   when it does not answer, search ranks by words alone and says so; it never waits for a model.
6. **The index is derived data**: `<profile>/.ael/tools-index.sqlite3`, left out of backups, rebuilt when
   its schema changes, kept in memory by the CLI when there is no policy file. Embedding runs in a
   background thread of `ael serve`, and after a failure tries again after five minutes.
7. **Sixteen new file tools, with these guards:**
   - `filesystem.search_text` with a regular expression runs the match in a child Python
     (`sys.executable -I`) that is killed after 20 seconds, so a bad pattern cannot hang the engine.
   - `filesystem.move` needs `filesystem.delete` on its source as well as `filesystem.write` on its
     destination: a move deletes the source.
   - `filesystem.delete_dir` is irreversible and asks for approval as other irreversible tools do. It never
     deletes a filesystem root, the home folder or a folder that holds it, whatever is granted; it removes
     links as links and never follows them; without `recursive: true` it deletes only an empty folder.
   - `filesystem.unzip` refuses an archive of more than 50,000 entries or 1 GiB unpacked, counted while it
     streams (not from the header, which can lie), and skips entries with unsafe names, symbolic links,
     duplicates and names through a link. There is no ratio check, since the caps are what bound the damage.
8. **Files keep their mode when replaced, and new files get the usual one.** `filesystem.write`, the
   archive tools and a move across drives write through a temporary file made with mode 0o666 less the
   umask, and `filesystem.write` copies an existing file's mode to it, so replacing a script keeps it
   runnable. Before M11, every file `filesystem.write` wrote, new or replaced, was 0o600
   (`tempfile.mkstemp`); this changes that. `filesystem.copy` gives the copy its source's mode, as before.
9. **The spike offered 5, 20, 40 and all 83 tools, and the top 10 from search,** not the plan's 50 and 100:
   there are 83 tools. Results in [TOOLS.md](../../engine/docs/TOOLS.md), "How many tools a model can
   choose from".
10. **For M12: a small core set and a search per step.** In the spike, qwen3.5:9b picked the right tool 0.991
    of the time from 5 tools, 0.983 from 20, 0.957 from 40 and 0.948 from all 83, and 0.966 from the top 10 of a
    search, with a seventh of the prompt of the whole list. So the M12 agent sees a core set of at most about 10
    tools and loads the rest by searching for each step.
11. **The agent's `tools.search` waits for M12**, with the agent loop that calls it. The planner (`ael draft`)
    keeps picking its tools by keyword categories until then.

## Consequences

- The Tools screen ranks by meaning when an embed model is set up, and by words otherwise; the agent loop of
  M12 can search the same index.
- A new built-in capability needs a `catalog` block (CONTRIBUTING.md) and, if it should be found by the
  requests people use, a line or two in `tool_search_eval.json`.
- The labelled requests and the catalogs were written by the same author, which flatters the scores; the 30
  held-out tasks (planner eval and pack workflows) were written before the catalogs and give the honest
  number for whole tasks (about 0.73 of the tools a task needs in its top 10).
- Files AEL writes on Linux and macOS can now be read by other users when the umask allows it, as files
  written by other programs are.

## Alternatives considered

- **sqlite-vec now.** A native extension to bundle and load on three systems, for a scan that already takes
  20 ms. Kept for when the tool count grows.
- **A separate vector store (LanceDB, Chroma).** A new dependency and a second file for a few thousand rows.
- **Equal fusion weights.** Lower recall at 1 (0.776 against 0.871 on all requests): the keyword ranking is
  weaker on single requests and drags the fused one down.
- **A timeout thread for regular expressions.** Python cannot stop a running match from another thread; only
  a separate process can be killed.

## Sources

- SQLite FTS5 (BM25 ranking, the `porter` and `unicode61` tokenizers): <https://sqlite.org/fts5.html>.
- Reciprocal rank fusion: Cormack, Clarke and Büttcher, "Reciprocal rank fusion outperforms Condorcet and
  individual rank learning methods", SIGIR 2009, <https://doi.org/10.1145/1571941.1572114>.
- sqlite-vec (MIT or Apache-2.0), considered and not added: <https://github.com/asg017/sqlite-vec>.
- Qwen3-Embedding (Apache-2.0), the query instruction: <https://huggingface.co/Qwen/Qwen3-Embedding-0.6B>.
- Python `math.sumprod` (3.12): <https://docs.python.org/3/library/math.html#math.sumprod>; `zipfile`
  and decompression bombs: <https://docs.python.org/3/library/zipfile.html#decompression-pitfalls>.
- Deflate's maximum ratio (about 1,032 to 1): <https://zlib.net/zlib_tech.html>.
