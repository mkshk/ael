# 0009. Memory: the vector index, agent memory and watched folders (M6a)

- Status: proposed (M6a); the agent chose these, for the owner to confirm
- Date: 2026-12-24

## Context

The plan's M6a asks for:

- more document formats, and OCR for images;
- a persistent vector index: `vector.index` and `vector.search` in pgvector, with SQLite-vec or
  plain SQLite for the Minimal plan;
- watched folders that feed auto-ingest through the PR 11 watcher;
- agent `memory: read | read_write`, with the Memory screen.

The rules are in the engine's `docs/CAPABILITIES.md` ("Memory"), `docs/SECURITY.md` ("Memory"),
`docs/RUNTIME_SPEC.md` ("Agents") and `docs/SERVE.md` ("Memory"), and the app side is in
`docs/desktop-app.md` ("Memory"). This record says why they are so, and where they depart from
the plan.

## Decision 1: the index follows the run store, and Minimal uses plain SQLite

The memory index lives where the runs do:

- with a SQLite run store, in a `memory.sqlite3` file next to it, owner-only;
- with PostgreSQL, in the same database, using pgvector 1.0.0, which setup already installs.
  There is one HNSW index per collection, a partial index cast to the collection's dimensions.

The Minimal plan uses **plain SQLite, not SQLite-vec**. Vectors are float32 blobs, and a search
ranks every item of the collection in Python. SQLite-vec would be another native extension to
build and sign for each platform, and it has not reached 1.0. Brute force is exact and fast
enough at personal scale. On this machine (Ryzen 9 5900HS, 1024 dimensions, the size
qwen3-embedding:0.6b makes) a search took 0.2 s over 10,000 items and 1.0 s over 50,000.
Collections far larger than that belong on the PostgreSQL backend.

Search orders by distance alone in PostgreSQL. A tie-break on `id` made the planner skip the HNSW
index (`EXPLAIN` showed a sequential scan), so ties are broken in Python after the query.

## Decision 2: collections are granted by name, with prefix patterns

`memory.read` and `memory.write` are the scopes, and their resources are collection names.
`vector.index` needs `memory.write` on its collection, and `vector.search` needs `memory.read`.
For these scopes only, an entry ending in `*` covers the names that start with what precedes it
(`agent.*`). Narrowing keeps the narrower of two entries, so permissions still only shrink.
Collection names cannot contain `*`, so a name is never mistaken for a pattern.

## Decision 3: agent memory is two ordinary steps

An agent's memory is the collection `agent.<name>`.

- **Recall.** Before the first turn, the runtime runs `vector.search` as the step `<step>/memory`,
  with the objective, context and inputs as the query. The memories found go into the first
  message to the model, quoted as JSON, under a heading that calls them data, not instructions,
  that may be wrong or out of date.
- **Remember.** `read_write` adds the tool `memory.remember {text}`, a `vector.index` step.

Both are checked, approved and checkpointed like any step, so the grants above apply and resume
reuses the recall. If the recall fails, the agent fails with that error, because the workflow
asked for memory. A deterministic agent (`workflow:`) cannot have memory: it has no model to show
memories to, and its workflow can call the capabilities itself (E0243).

Whether an agent remembers something is up to the model. With qwen3.5 9B, an instruction to
remember was ignored in two of three runs, and followed when the objective itself asked for it.

## Decision 4: watched folders are the person's policy, not workflow runs (deviation)

The plan has watched folders feed auto-ingest through the PR 11 watcher. They do use that
watcher, but they are not workflows started by `ael watch`. They are `[[memory.watch]]` tables in
the policy, which `ael serve` follows in a thread.

- A watch is the person's decision, written by the app after the system folder dialog and a real
  click (the presence token), or by the person in the file. It reads only its folder (no symbolic
  links, no hidden files) and writes only its collection. It grants workflows nothing.
- Ingest is not a run: a folder of a thousand files would bury the Runs screen, and there is no
  choice in it to record. The fixed pipeline is extract, chunk (1500 characters, 200 overlapping)
  and embed with the `embed` role. Its progress is on the Memory screen instead, with the reason
  for each failed file.
- A missing folder (an unplugged drive) deletes nothing. A file that cannot be indexed because
  the model or the index is down waits, and is not marked failed.

## Decision 5: a collection keeps one embedding model, and unchanged chunks are not embedded again

A collection records the model it was built with. Indexing into it or searching it with another
model fails with `EmbeddingModelChanged`, rather than mixing vectors that cannot be compared.
Nothing is re-indexed behind the person's back. They clear the collection, and a watched folder
then fills it again.

`vector.index` skips items stored already with the same text, source and metadata, and returns
them as `unchanged`. Indexing a folder again, or watching it again, therefore embeds only what
changed. In `examples/remember_documents.ael` on real models, a second run embedded no chunk
again: all three were unchanged.

## Decision 6: Office formats are read with the standard library

`.docx`, `.pptx` and `.xlsx` are read with `zipfile` and `xml.etree`, with no new dependency.

- A part over 32 MB, more than 128 MB in all, or a compression ratio over 200 is refused, so a
  zip bomb stops at a limit.
- XML with a DTD or an entity declaration is refused, which Office files never contain.
- A sheet stops at 20,000 rows.

Older binary formats (`.doc`, `.xls`, `.ppt`) and OpenDocument files are not read.

## Decision 7: OCR uses the OS where it has one, and RapidOCR on Linux

The owner chose this on 2026-12-24.

- **macOS:** Apple's Vision framework, through a fixed JavaScript for Automation script run by
  `osascript`. It is part of macOS 10.15 and later, so there is nothing to download, Intel Macs
  included.
- **Windows:** Windows.Media.Ocr, through a fixed Windows PowerShell 5.1 script passed as an
  encoded command, so no script file and no execution policy is involved. It reads the languages
  installed in Windows. After rendering PDF pages, PowerShell can crash while it shuts down
  (0xC0000005, seen as exit code 5 through WSL), after the answer is written. The script therefore
  ends with `[Environment]::Exit(0)`.
- **Linux, and anywhere it is installed:** RapidOCR 3.10.1 (Apache-2.0) with ONNX Runtime 1.32
  (MIT), OpenCV headless 5.1 (Apache-2.0; its wheels include FFmpeg, LGPL) and pypdfium2 5.16
  (Apache-2.0 or BSD-3-Clause) to render scanned pages. The `ocr` extra is about 146 MB of wheels
  on Linux x64, and the dev venv grew by 378 MB. The models are in the RapidOCR wheel. AEL refuses
  RapidOCR's attempt to download them again if one is damaged.

RapidOCR is not used on macOS and Windows: their own OCR needs no download, and ONNX Runtime has
had no Intel macOS wheel since 1.24. Tesseract was not chosen because it is a native program to
build or fetch for each platform. The app's installer for the Linux module comes with the Modules
screen (M8), which also has to add the module's licence notices.

Measured: RapidOCR read the test scan exactly, offline, in 1.3 s after a 1.2 s start on the Ryzen 9
5900HS. Windows OCR read it exactly in 1.3 s on the owner's Windows, through WSL. Vision is checked
in CI on Intel macOS, and on the owner's Mac.

## Decision 8: the planner's prompt shows the capabilities a task needs

The new capabilities pushed the planner's system prompt past its limit of 10,000 characters. The
prompt now always lists the core categories (files, documents, data, models), saved tools, MCP
tools and any capability the task names, plus the categories whose words appear in the task
(engine `docs/PLANNER.md`). Without a task it lists every category. A task that needs a
category it does not name loses that part of the catalog; the checker's errors and the repair
loop still apply.

## Consequences

- In the app, workflows and agents still need `memory.read` and `memory.write` grants written in
  `ael.toml` by hand. The app writes only `[[memory.watch]]` tables, and editing the policy in
  Settings is not built yet.
- The index holds the text of everything indexed, so the run store's advice applies: treat it
  like the documents.
- Searching plain SQLite slows down in proportion to the size of a collection.
