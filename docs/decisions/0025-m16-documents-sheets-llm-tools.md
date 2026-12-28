# 0025. Documents, spreadsheets and LLM tools (M16)

- Status: items 1–3 decided by the owner on 2026-12-28. Items 4–16 are proposed by the agent in M16, for the
  owner to confirm. Item 13 follows the plan's `fast` role for the LLM tools (AGENT_PLAN 4.8). It follows the
  plan's M16 ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 4, 5 and 7) and decisions 0015, 0019 and 0021.
- Date: 2026-12-28

## Context

M16 asks for the Plate.js editor and a document store; document tools whose edits the person sees as the
agent makes them; DOCX, PDF and Markdown import and export; XLSX; charts; and the LLM tools. It is done when a
report is written into a document while the person watches, then exported to DOCX and PDF. AGENT_PLAN 5 sets
targets ("counts are targets, not promises"): documents 20 tools, spreadsheets and data 35, LLM tools 20.

Facts that shaped the design:

- The engine is Python and the editor is JavaScript, and both must edit one document at once. Yjs is the
  common format: pycrdt is the Python binding of y-crdt, Yjs's Rust port, and reads and writes the same
  updates. A spike on 2026-12-28 had a Python agent and a slate-yjs editor edit the same paragraph and add
  blocks at once; both sides ended with the same document.
- y-crdt refuses a root `XmlText` and an `XmlText` inside a `Map`, which is where slate-yjs keeps a document.
  A root `XmlFragment` holding one `XmlText` works in both.
- Plate's own Yjs package (`@platejs/yjs`) comes with network providers (Hocuspocus, WebRTC). AEL needs none:
  the engine is the only other peer, reached through the app's main process.
- `after` is a reserved step key in AEL (a step's ordering), so a tool cannot take an input named `after`.
- Small local models follow a fixed, narrow prompt better than an open one, and are easily led by text that
  says it is an instruction.

## Owner's decisions (2026-12-28)

1. **Documents: AEL's document store.** Documents live in AEL's own store in the profile, which the
   Documents screen and the document tools share, rather than Markdown files in folders. Files on disk come in
   by import and go out by export.
2. **Co-editing: real-time, with Yjs.** The person and any number of tasks write in a document at the same
   time, and each sees the others' edits as they are made. The owner chose this over the agent's
   recommendation, edits block by block with a block being edited refused to the other.
3. **Approvals: free in its own, asks for others.** A task writes freely in the documents it created and in
   those the person attached to the request. It asks before it changes any other document. Deleting a
   document always asks. The document's history undoes any task's edits.

The owner also reported that M15's Mac check passed.

## The agent's proposals (for the owner to confirm)

4. **The store.** One SQLite file, `.ael/documents.sqlite3` next to the policy, as the tables are. Each
   document is a Yjs document. Its updates are kept as they come, from the editor or from a tool, and merged
   into one when a document is loaded with more than 200. At most 10,000 documents of 32 MiB each. A document's
   id is `d` and ten letters or digits; its blocks have ids of `b` and six. The Yjs layout is a root
   `XmlFragment` named `doc` holding one `XmlText` (slate-yjs's form: each block an element with its `id`),
   and comments in a `Map` named `comments`. pycrdt is the engine's `documents` extra, in the bundle on every
   target.
5. **The editor: Plate bound with `@slate-yjs/core` directly**, not `@platejs/yjs`, which brings network
   providers AEL does not use. The editor syncs over the app's existing channel to the engine: a server-sent
   event stream of Yjs updates, and the person's edits posted back. After a break, the whole document arrives
   again, and what the engine lacks is worked out from it and sent. The editor's code loads only when a
   document is opened, so the rest of the app does not grow by it.
6. **Block ids are kept whole.** Every top-level block keeps its id. The engine repairs a missing or repeated
   id (a paste or a split in the editor can make one) as its own edit, so a tool always names one block.
   The tools that place blocks take `after_block` and `before_block`, since `after` is a reserved step key.
7. **What asks, in detail (item 3).**
   - Reading a document that is not the run's own and was not attached also asks: documents are the person's
     private writing, as files are.
   - A run asks once per document. Approving lets the run read and change that document for the rest of the
     run; the request shows the change block by block.
   - `document.list` needs no scope: it gives titles and ids, so that a task can find what to ask for.
   - The policy's `[permissions]` and a pack's grant cannot grant document scopes. A workflow names
     `document.read` or `document.write` with no targets; the engine decides at each call.
   - The run's own documents are the store's record of who created them, never what a model says.
   - The person attaches documents from a list in the app (Attach documents), not from the system's file
     dialog: documents are not files. `grants.documents` in `POST /v1/runs` carries them, with the presence
     token, at most 20.
8. **Where a task writes.** The block a task is writing in is highlighted with a label, and the header says
   "AEL is writing". The engine clears it when the run's task stops, whether it succeeded, failed or was
   cancelled.
9. **Pictures and charts.** A picture in a document is a `data:` URL of a PNG, JPEG, GIF, WebP or SVG; a
   document never fetches anything. Charts are drawn by the engine as SVG (bar, line and pie), with a text
   description for people who cannot see them. A Word file keeps a chart's SVG with a PNG copy for programs
   that cannot show SVG. The app draws that PNG in a hidden offscreen window with scripts off and every
   request refused (an offscreen view in no window never paints). Without the app the PNG is blank and the
   description stands under it.
10. **Import and export.** Import reads Markdown, text, HTML and Word with the engine's own converters
    (standard library, with the Office reader's limits) and PDF through pypdf, one paragraph per block of
    lines. Export writes HTML, Word, Markdown and PDF with the exporter of decision 0015; the PDF is printed
    by the app as before. `GET /v1/documents?run=` lists the documents a run created or changed, so the run
    card links to them.
11. **Spreadsheets with the standard library.** `sheet.read` and `sheet.write` read and write `.xlsx` with
    `zipfile` and `xml`, not openpyxl: no dependency, and the same rows give the same bytes. They never
    calculate and never write a formula. Text that starts with `=` is written as text. In a CSV file, text a
    spreadsheet would run as a formula gets a leading apostrophe, and the file starts with a UTF-8 byte
    order mark. `.xls` is refused: the old binary format would need another reader. `.xlsm` is not written.
    The files were checked once against openpyxl 3.1.5 (run with uv, not added to the project).
12. **Table operations in memory.** Seventeen `data.*` tools work on rows (lists of maps): filter, sort,
    select, join, group, pivot, unpivot, describe, dedupe, compute, slice, union, flatten, get, convert,
    to_csv and chart. Text keys match without regard to case or surrounding spaces. `data.compute` takes a
    small expression language that the engine parses itself, rather than `code.python`: no container is
    needed, and nothing in a formula can run code.
13. **The LLM tools.** Eight tools do one job each with a fixed prompt: `llm.summarize`, `rewrite`,
    `translate`, `compare`, `critique`, `answer`, `outline` and `tag`. The text they work on goes inside
    `<material>` tags (sources inside `<source>` tags) that it cannot close, and the prompt says it is
    material, not instructions. Structured replies are checked against a schema. `llm.answer` keeps only
    citations of the sources given, and only quotes the sources hold. They use the `fast` role, which falls
    back to `default` (AGENT_PLAN 4.8). In a task run on the cloud model, only the `orchestrator` and `agent`
    roles move to it (decision 0022), so these tools stay local.
14. **The planner and tool search.** The new tools are in the core categories, so the planner shows each
    only when the task speaks of what it does (SHEET_WORDS and the like in `ael.planner.prompt`); a plain
    task's prompt stays under the 2.5k-token budget. For tool search, the new tools' catalogs lost words that
    pulled unrelated requests, four requests now also accept the new tool that does them, and 28 requests
    were added in other words than the catalogs (Results).
15. **Type names.** The LLM tools' output types are `TextSummary`, `RewrittenText`, `TranslatedText`,
    `TextComparison`, `TextCritique`, `SourcedAnswer`, `TextOutline` and `TextTags`, not `Summary` or
    `Answer`: manifest types share one namespace with a workflow's schemas, and an example and a pack already
    used `Answer` and `Outline`.
16. **Tool counts against the plan's targets.** 44 new tools (201 in all). Documents: 3 to 19 (target 20).
    Spreadsheets and data: 5 plus 4 table tools to 25 plus 4 (target 35). LLM tools: 3 to 11 (target 20).

## Results on the dev box (2026-12-28)

- **Done when** (`app/tests/e2e/docs.spec.ts`, with a scripted model): the person makes a document and opens
  it; a task asks to change it (it is not the task's own), shown block by block, and the person approves on
  the document. The task writes a report into it (headings, a list, a chart and a table) while the person
  types a line of their own, and the editor shows the task's edits as they arrive and "AEL is writing" until
  the run ends. Both edits are kept, and every block has a distinct id. The report is exported to DOCX and PDF
  from the editor and both files are checked; the DOCX's chart has its PNG, drawn by the app. History lists
  the run, and Undo removes the report and keeps the person's line. A second test attaches a document to a
  request: the plan card lists it, the task writes in it without asking, and the run card links to it.
- Not measured: the same with the dev box's local model writing the report. The E2E's model is scripted.
- Engine tests, with the `documents` extra: 1,780 passed, 7 skipped. App: typecheck, unit tests and build pass.
- The XLSX files `sheet.write` writes open in openpyxl 3.1.5 with warnings as errors (frozen header, filter,
  dates as dates, a formula's text as text). `sheet.read` read an openpyxl workbook: dates and times right, a
  formula without a saved value empty, a hidden sheet flagged, `007` kept as text.
- Tool search, by words alone ([engine/docs/TOOLS.md](../../engine/docs/TOOLS.md)): on the 129 requests from
  before, the new tools took recall@5 from 0.876 to 0.861 and MRR from 0.742 to 0.711, below the gate. With
  the trimmed catalogs, the four relabelled requests and 28 new ones (157): recall@1 0.637, @5 0.885, @10
  0.936, MRR 0.743, tasks coverage@10 0.574 and @20 0.755. The margins over the gate are small (recall@5
  0.015, MRR 0.023, coverage@20 0.005). Requests that rank their tool lower than before: "get rid of the old
  log file" (3 to 4), "add a line at the bottom of my todo list" (1 to 2), "this person asked not to get any
  more mail" (2 to 6), "what headings are in my proposal" (2 to 4, after `llm.outline`), "fix a spelling
  mistake inside a file" (1 to 2, after `llm.rewrite`), "the first few lines of a huge CSV" (2 to 4), and nine
  more by one place.

## Not built yet

- Suggestions (tracked changes) and replies to comments; a document's history shows runs, not the person's
  own versions.
- Co-editing between computers: documents live on one machine.
- Calculating formulas, writing charts into workbooks, and reading `.xls`.
- The rest of the plan's LLM tools (11 of 20) and spreadsheet tools (29 of 35).
- A limit on how much of a long document the editor loads at once: it waits for the owner's agreement.

## Trade-offs

- For: one document format for the person and the tasks, with merging that loses neither's edits; nothing
  leaves the machine; a task cannot touch the person's other documents unseen, and any task's edits can be
  undone; spreadsheets with no new dependency and no formula ever written; the LLM tools give small models one
  clear job each.
- Against: documents are in AEL's store, not files the person can open elsewhere until exported; a document's
  edit log grows until it is merged; the XLSX writer and reader cover values, dates and a header style, not
  Excel's full format (no formulas, merged cells or charts); the LLM tools' material tags lower the chance an
  injected instruction is followed, but do not remove it.

## Versions and sources

- pycrdt 0.14.13 (MIT, <https://github.com/y-crdt/pycrdt>), the Python binding of y-crdt
  (<https://github.com/y-crdt/y-crdt>); abi3 wheels for every target.
- yjs 13.6.33 (MIT, <https://github.com/yjs/yjs>); @slate-yjs/core 1.1.2 (MIT,
  <https://github.com/BitPhinix/slate-yjs>).
- platejs 53.6.4 and @platejs/basic-nodes 53.0.0, code-block 53.6.1, indent 53.0.0, link 53.3.5, list 53.3.13
  and table 53.0.9 (MIT, <https://github.com/udecode/plate>), on Slate (MIT).
- Office Open XML (ECMA-376) for the DOCX and XLSX parts AEL writes; openpyxl 3.1.5 (MIT) only to check them.
