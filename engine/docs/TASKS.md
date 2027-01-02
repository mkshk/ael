# Tasks: loop agents, blocks and replanning (M12)

A task is a workflow whose work is done by **loop agents**: agents that work toward an objective in turns,
keep a plan, find the tools they need, and ask the person when they must. A large task is split into
**blocks**, one loop agent each, which run in the order of their data and may be **replanned** between them.
This page describes what the engine does; the app's Tasks screen, which shows a task from its request to
its result, is in [docs/desktop-app.md](../../docs/desktop-app.md#the-tasks-screen-and-the-tool-builder).
What is not built yet is listed at the end.

## Loop agents

An agent is a loop agent when it has `plan: true`, `ask: true` or `search` among its tools (ael-ir/2):

```ael
agent bookkeeper {
  model: agent                              # falls back to the default role until the policy names one
  objective: "Sort the receipts in ${input.dir} by month and total each month"
  instructions: "Amounts are in euros."
  tools: [filesystem.*, data.parse_csv, search]
  plan: true                                # a plan and a scratchpad, shown every turn
  ask: true                                 # the human.* tools (PERSON.md)
  permissions { filesystem.read: ["*"] }    # a tool pattern needs the agent's own permissions
  input { dir: Path }
  output: Map<String, Float>
  budget { turns: 30  time: 10m  context: 16000  tool_calls: 60 }
}
```

- **`tools`** holds capability names, saved tools, **patterns** (`filesystem.*`: every capability under that
  name that the agent's own permissions cover, checked when the workflow is checked) and `search`.
- **Budgets**: `turns` (1 to 1,000; 50 by default for a loop agent, where `max_iterations` is 3 for others),
  `time`, `tool_calls`, `model_calls`, `tokens`, `context`: the characters of conversation kept before
  older turns are compacted (default 20,000, at least 4,000), and `retries`: the tries after the first when a
  try ends without a result (0 to 3, default 1; "Another try" below). `turns`, `time`, `context` and `retries`
  are for loop agents only (E0233), and each try has the whole budget.

### A turn

Each turn the model replies with one JSON object under a JSON Schema the model server enforces:

```json
{"say": "Reading the receipts folder", "action": "call",
 "calls": [{"tool": "filesystem.list", "args": {"path": "/home/me/receipts"}},
           {"tool": "plan.update", "args": {"steps": [{"step": "list receipts", "status": "doing"}]}}]}
{"say": "Done", "action": "finish", "result": {"October": 412.5}}
```

- `say` is one line for the person (`agent_turn` events carry it).
- **Several calls in one turn only when every one of them reads** (at most 4). A tool with any other effect is
  the only call of its turn, so an approval or a failure is never hidden among others: a turn that sends one with
  others runs only the calls before it (or it alone, when it comes first) and tells the model which calls did not
  run, to send them again (M14; before, the whole turn was refused, and a small model could repeat it until its
  turns ran out). Read calls of one turn run at the same time.
- Every call is checked against its contract and runs as a step (`<agent>/tool<turn>`, or
  `tool<turn>-<k>` for several), with the same permission checks, approvals and checkpoints as any step.
  A failure or a denial goes back to the model as the call's result.
- **A turn that repeats the turn before is refused**: the same calls with the same arguments, when the person
  has not written in between. The model is told the result is already above and to take the next step or
  finish, or, when the call failed, to change what its error says; the refused turn still counts. In the eval, the local model, wanting a tool it did not have, wrote
  the same file again and again, and each write would have asked for its own approval.
- **A call that failed twice is refused** (M19): the same tool with the same arguments, after two failures with
  no call that changes something (an effect other than `read`) succeeding since, and the person not having
  written. The model is told not to send it again, and to do it another way or finish with what it has and say
  what could not be done. A command that exits with an error is a result, not a failure, so a test can be run
  again and again. In the eval, a block went round "a folder, a PDF export (which needs the desktop app), a
  question the eval declined" for 40 turns, until its conversation was too long.
- **A file written with no content is refused** (M20): a `filesystem.write` whose content is empty or only
  spaces, unless the block's objective asks for an empty or blank file. The model is told to write the whole
  content the objective asks for, or to finish and say what it does not have. In development, a block that had
  nothing to write wrote an empty `index.html` over the page the block before it had made. Reading a folder with
  `filesystem.read` now says that it is a folder and names the files in it to read (up to 20, by their whole
  paths), not "file not found": an agent told that of its notes folder listed the folder above, which it could
  not read, and told only to list the folder, listed the one above again.
- **A refused path names the granted one it may mean** (M21): when a call needs a file scope on a path that is
  not granted, and one granted path differs from it only in the folders before it (a granted file with its
  name, or a granted folder with the name of the folder it is in), the error ends "did you mean ...? That path is
  granted". In M20's eval, the local model wrote a task's long path with one of its folders left out, and then
  asked for a permission and a folder, which the eval does not give. The path was already in the error's
  "granted" list, so this shows the model nothing it could not see.
- **A reply cut off again is told what a result needs** (M21): a reply cut off at the turn's 2048 tokens is not
  accepted, and the model is told to reply more briefly. From the second in a row, it is also told that a result
  needs only what the objective asks for, not all that the tools returned: a block that put every invoice a
  tool gave into its result was cut off 27 times in a row, and used 283,000 tokens. The review is told the same:
  a result need not repeat all that the tools returned.
- **A result that is a type's name is sent back once** (M21): a finish whose result is only the word `Any`,
  `String`, `Int` or another type's name is not accepted the first time in a try, and the model is told to give
  the value itself. Told only that its result "must be: Any", the local model finished with the word `Any`, in 3
  of 10 tasks of a development run; a block whose result is of any type is now told that it is what its
  objective asks for, as any JSON value. A second such finish is accepted, as the word may be the value.
- The last turn, or a spent `tool_calls` budget, offers only `finish`.

### Before a finish is accepted (M19)

A finish whose result fits the output type is checked before it is accepted. A check that fails goes back to the
model as the reason the finish was not accepted, in the same conversation, so the agent fixes it with everything
it has read; the refused turn counts (`agent_check` event: `files`, `paths`, `links`, `tools`, `figures` or
`review`, and the message). In order:

1. **The files its objective names.** A path in the objective (`/home/me/report.md`, `C:\out\totals.csv`) that
   did not exist when the agent's first try started, and that the agent or the person's grants may write, must
   exist and not be empty. Folders, versions and links are not taken for paths.
2. **The paths in its result.** A value of type `Path` in the result (a site's folder, say) must be one that
   the inputs or a tool's results gave, or that a call which succeeded was given, or a folder that holds one,
   or inside one. Relative paths are not judged, and the disk is not looked at. A block gave a site's folder
   that had lost two of the real one's parts, and the deploy could not read it.
3. **Its links.** A link in the result, or in text the agent wrote with a tool (40 characters or more of an
   argument of a call that is not a read), on a host that the task's inputs or a tool's results gave links on,
   must be one of those links or the start of one. A Buy link the model makes up for a store
   (`https://shop.example/buy/1002`) is refused; the store's own links, other hosts and the store's home page
   are not.
4. **Its tools, once a try.** A finish before any of the block's tools was called (other than the person's
   `human.*` tools and its own plan, notes and search) is sent back once: call them if the objective needs what
   they give, or finish again with the same result. A block told to make figures up finished on its first turn
   with none of its QuickBooks tools called.
5. **Its figures, once a try** (M22, decision 0031). A block told to work its figures out with `data.calculate`
   (see "Made to fit the request") whose finish gives a figure that none of its inputs or tools gave, with no
   call to a tool that works figures out (`data.calculate`, `data.group`, `data.describe`, `data.pivot`,
   `data.compute`), is sent back once: work each figure out with `data.calculate`, or finish again with the same
   result if it was read just as it is. The figures are those in its result and in what it wrote with a tool;
   whole numbers below 100 (a count, a day, a list's numbering), dates, times and versions are left out. In M21's
   held-out runs, a block that read two months of sales added up the total itself, wrong in three runs of six.
6. **A review, once a try.** The `review` role (which falls back to `agent`) reads the objective, the result, a
   line for each call and what the agent wrote, and replies `{ok, missing}`. When it finds something missing, the
   agent is told what and to fix it if that is right, or to finish again with the same result if it already meets
   the objective. Its next finish is not reviewed again, so the review alone never keeps a block from finishing.
   A tool's limit stands: the review is told that when a tool said it cannot do something, the nearest thing is
   ok, and never to ask for what a tool cannot do (measured in M19, the local model asks all the same). On the
   local model the review seldom changes a result, and adds 5 to 14 seconds a block (decision 0028, "Results").
   A review that fails, or a reply it cannot read, accepts the finish (`agent_review` event). It is a model turn
   of its own (`<agent>/review<turn>`), checkpointed like a turn; on the local model it takes 5 to 20 seconds.
   `RunOptions(review=False)` turns it off, and so does the policy's `[tasks] review = false` (decision 0029),
   for a machine where each review takes too long; it is on unless the policy says so.

A finish refused on the agent's last turn gets one more turn to fix what the check found. A check that refuses
three finishes in a row, with no tool call that succeeded between them, ends the try (`LimitExceeded`), so the
next try starts afresh, told why: a block that had emptied the file it was to write finished 22 times, each
refused, until the model server failed.

A model call that the server fails with a 5xx or a 429 (a crashed runner, a model being loaded again) is sent
again after 3 seconds, then after 15 (`capability_log`: "model call failed, sent again").

### Another try

A loop agent that stops without a result (its turns, tool calls or tokens spent, or its conversation grown past
what its role takes in even compacted, so `LimitExceeded`) is tried again, `budget.retries` times (0 to 3; default 1). The next try is told why the last stopped, a line for each of
its calls, and the calls with an effect that stay done, and has the agent's whole budget again. Its turns are
numbered on from the last try's (`agent_turn` events carry `attempt`), so each try has its own checkpoints and a
resumed run takes the same tries (`agent_retry` event: `attempt`, `why`, `asked`).

When the try did something that cannot be taken back (a call whose effect is external or irreversible: sent,
deployed, paid), the person is asked first, in the task's thread: the question (`<agent>/retry<n>`, a
`human.choose` between "Try it again" and "Stop here") lists what it did. Until they answer, the run waits; a run
with no one to ask pauses, as for any question ([PERSON.md](PERSON.md)). "Stop here" fails the block as it was.
A dry run is not tried again.

### The agent's own tools

The runtime answers these itself; they are not steps and need no permission:

| Tool | With | What it does |
|---|---|---|
| `plan.update` | `plan: true` | replaces the plan: 1 to 20 steps, each `todo`, `doing`, `done` or `dropped` (`agent_plan` event) |
| `scratchpad.write` | `plan: true` | appends to the scratchpad or replaces it (at most 4,000 characters) |
| `tools.search` | `search` | finds tools for what it needs next and loads them (below) |
| `artifact.read` | always | reads more of a large result |

The plan, the scratchpad, the tools found and the turns left are shown **after the latest result** every turn,
not left behind in the conversation.

### Finding tools

`tools.search {"query": "read a PDF"}` searches the tool index (ael.toolindex, [TOOLS.md](TOOLS.md)) and loads
up to 8 tools a search, 24 in all; the agent then calls them by name. A tool is found only if this agent could
call it: an effect its workflow allows (not a write in a `read_only` agent), every scope it needs granted by
the workflow and the agent or by the person to this run, an implementation to bind, and not a saved tool or a
`human.*` tool (`ask` gives those). Descriptions of tools that are not built in (MCP, saved, connectors) are
cut to 300 characters and shown as data. A search is a checkpointed step (`<agent>/search<turn>`) that keeps
the contracts it found, so a resumed or replayed run loads the same tools. `ael run` uses the policy folder's
index, keyword search alone when there is no `embed` role; `ael serve` uses the profile's.

### Large results and long conversations

- A result longer than 2,500 characters becomes an **artifact** of the run: the first 1,200 characters are
  shown with its id, and `artifact.read` reads on (at most 4,000 characters a time). Artifacts are kept in
  memory and rebuilt from the steps' checkpoints when a run resumes.
- When the conversation grows past `budget.context` characters, the oldest turns are **compacted** to one line
  each (what was said, which tools were called, whether they worked; `agent_compacted` event). The latest 4
  turns stay whole, unless the conversation is then still more than the role takes in
  (`models.max_input_chars`): then they are compacted too, all but the last (a coding agent's last four turns,
  each a whole file it read or wrote, once came to more). The digest is made by the runtime, not by a model,
  so it costs nothing and is the same on resume.

### Messages from the person

The person can write to a running or waiting task: `POST /v1/runs/{id}/messages` (with the presence token) or
`ael message RUN TEXT`. A message is delivered at the start of the next turn of a loop agent (`to` names one
agent step), recorded in the store with the turn it was delivered at, and shown to the model as the person's
words, which instruct it, unlike tool results. A resumed run finds each message at the same turn, and a replay
uses those of the run it reproduces.

### Pausing

`POST /v1/runs/{id}/pause` (the app's token) asks a running task to stop at its next quiet point: the start of
a loop agent's next turn, or before the next step of a workflow starts. Running steps finish, and the run
stops as **waiting** with nothing to answer (`run_paused` event). `POST /v1/runs/{id}/resume` or
`ael resume RUN` continues it from its checkpoints. Take over in a run's browser window pauses it this way,
and Hand back resumes it (decision 0024). A paused run keeps its browser window and its computer-use
session; a run that ends closes them.

### After a task ends

What the person writes in a finished task's thread is a follow-up. `POST /v1/runs/{id}/ask` (with the presence
token) asks the `fast` role, under a JSON Schema, whether it is a question about the task or a request to do
more. A question is answered from the run record (its inputs, outputs, error, steps, questions and messages,
quoted as data and cut to 12,000 characters), and no tool is offered. A request comes back restated as one
objective, and the desktop app drafts it as a new plan in the same thread, so nothing runs until the person
presses Start. A task that ran on the person's cloud model asks that model ([SERVE.md](SERVE.md)).

### Restarts

Every turn is a checkpoint (the role, the conversation and the schema, hashed), and so is every tool call and
search. A task whose process died stays marked running; it is resumed with `ael resume RUN --force`, or
`POST /v1/runs/{id}/resume` with `{"force": true}`. The engine does not resume such runs by itself after a
restart. The turns already taken are answered from their checkpoints, and the model is asked again only from
the turn that was interrupted. A test kills `ael run` in the middle of a loop agent's third turn and resumes
it (tests/test_loop_agents.py).

## Blocks and replanning

A **block** is one part of a task: a loop agent step. Blocks run in the order of their data, and blocks with no
dependency between them run at the same time, as any steps do. A workflow with `replan: <role>` is replanned
between its blocks:

```ael
workflow monthly_books {
  replan: orchestrator
  step statements { use agent.find_statements dir: input.dir }
  step totals     { use agent.total_by_month files: statements }
  step report     { use agent.write_report totals: totals }
}
```

At each quiet point of the workflow's own graph (no step running, a block finished since the last look,
blocks still to start), the role is shown each block's objective as planned (with its latest revision, if any)
and state, the blocks whose results each block not started yet reads, the finished blocks' results
(cut to 1,500 characters, as data) and the blocks not started yet. It may **rewrite the objectives of blocks
not started yet**, and nothing else: not their tools, permissions, inputs or order, and not finished or running
blocks. So a revision never needs the person's approval. It shows as a `plan_revised` event and in the block's
prompt ("the task's plan was revised: ..."). A block that needs more than it was given asks for it with
`human.request_permission`. The role is told to start from the block's objective as planned and keep all of it,
every step and what its result must give. Since M22 (decision 0031) it is shown which blocks each block not
started yet reads, and told that a block already has the whole results of those blocks, so an objective it
rewrites names the block whose result holds the data and never copies the data: in M21, a rewrite of the example
task's report block gave the four totals alone, and the report left out two of the lines the financials block had
given. The local model copies all the same, so a rewritten objective of a block that reads finished blocks ends
with "Your inputs hold the whole results of financials: take the data from them, not only what this objective
says of it." A revision keeps what the block is for: it never tells a
block to skip its work, leave out its tools, or use placeholder or made-up values (M19: a local model, after an
unrelated declined permission, revised the financials block of the example task to "skip querying QuickBooks"
and the report block to use the placeholders). The checks of a block's finish hold it to its objective as
planned: the files it names, and the review, which also sees the revision. The replanning call is checkpointed (`replan#<n>`), so a resumed or replayed run
gets the same revisions. Without a model, or with an unusable reply, the plan stays as it is
(`replan_skipped`).

### Planning blocks: `ael draft --blocks`

`ael draft --blocks "TASK"` (and `POST /v1/draft` with `"blocks": true`) asks the model for a **block outline**
under a JSON Schema: the task's inputs and permissions, and up to 8 blocks, each with an objective, the tools it
starts with (names or patterns), whether it may search and ask, the earlier blocks whose results it needs
(`after`), its output type and its turns (3 to 100: the last turn only finishes, so fewer would leave a block
no turn to call a tool and look at the result). AEL renders the outline to source and checks it, and sends the
errors back for up to two repairs. In the rendered source:

- each block is a loop agent (`model: agent`, `plan: true`) whose inputs are the task's inputs and the
  results of its `after` blocks;
- each block's agent declares only the scopes its tools need, as `scope: ["*"]` (within them it has what the
  task grants; agent permissions always narrow the workflow's), unless it may search, when it has all the
  task's;
- two blocks or more get `replan: orchestrator`;
- a file permission's resource that starts with an input's name is that input (`dir/**` becomes `input.dir`,
  `dir/list.txt` becomes `join_path(input.dir, "list.txt")`): a folder covers everything in it, and as a
  literal the name would grant a folder that does not exist;
- the model's text never becomes source as it is: what is not an expression over the task's names is quoted.
  An output that is not such an expression is an error (P0004) sent back for repair, not a string; one
  written as a lone `$block.field`, `${block.field}` or `blocks.block.field` is taken as `block.field`, when
  `block` is one of the task's blocks (a small model wrote each of these again in every repair). A type
  written as prose ("Report containing the summary") becomes `Any`, and a permission whose scope is not a
  scope name (a model told the granted folders once wrote a folder there) is left out: it granted nothing;
- a block that works in AEL's documents gets the person's request as its context (a small model's objective
  left out the chart the person asked for), and with `document.*` among its tools it declares the document
  scopes: what they give is decided at each call, the documents the task made and the ones attached
  ([CAPABILITIES.md](CAPABILITIES.md), "AEL's documents"). A document block that only the next document block
  uses is joined to it, as coding blocks are, even when an output names it (the output then names the joined
  block): a small model wrote the report in one block and its chart in the next, and given the whole request
  each put in the chart. Document blocks that stay apart (neither waits for the other) are each told what the
  others do;
- a block that uses a connector's tools names them as they are named, grants accounts rather than what the tools
  act on, and starts with at most 6 of a service's operations, searching for the others; a block with no tools
  whose objective names a connected service gets its tools ([CONNECTORS.md](CONNECTORS.md), "Use it in a
  workflow");
- the planner is shown a connected service's tools when the request names the service, and also when it speaks
  of the service's domain: "look at my financials" with a QuickBooks account connected shows QuickBooks' reports
  (`DOMAIN_WORDS` in `ael.planner.prompt`, decision 0027);
- a block that deploys a folder (`vercel.create_deployment`) gets what it needs and a small model leaves out:
  `workspace.read` on `"*"` when the task has no read grant (the folder given for code, or the one the person
  picks), for its check of the new site `web.fetch` on `*.vercel.app`, and how to call the deploy (the folder
  itself, `target: "production"`); the coding block it comes after gives the site's folder in its result, a
  `SiteFolder` record (`folder`, `summary`) that the loop checks before the block may finish (`for_hosting`);
- a coding block with no folder for code is told to ask the person for one (`human.request_folder`) before it
  makes the project;
- a coding block that comes after the store's products (`shopify.list_products`) writes each product with a Buy
  link to the store's cart into its page, and the block that read them gives each link in a `StoreProducts`
  record, so the site needs no storefront key;
- when the person will send the document to someone ("my auditor", "I'll send it to"), a block that can export
  it sets `ask`, to ask where to save the file, and the task gets `filesystem.write` on `"*"`: only the folder
  the person picks is granted.

**Made to fit the request (M20).** Last, the outline is fitted to the person's request (`for_request`, decision
0029). In M19's held-out runs 7 of 10 tasks failed in the plan: three before a block ran (no permissions, three
repairs of three; an input named after a tool), four in blocks that lacked what their part needed. This adds to
what the model wrote, and takes away only inputs no one could give; the one thing it changes is the type of a
result the request asks to be a number:

- **permissions.** A scope that a block's named tools need and the task does not ask for, the task asks for on
  what the request names: `filesystem.read` on its paths (files and folders), `filesystem.write` on those it says
  to write to ("to", "into", "as", "at" a path; else on all its paths), `filesystem.delete` only when it says to
  take files away, and `web.fetch` on its sites. A scope with nothing named for it stays missing, for the repair.
  None of this grants anything: the plan card shows each before the task starts, and the policy decides;
- **inputs no one gives.** An input with no default that a person could not give on the plan card (a `Map`, a
  `List`, a record, or one named after a tool, such as `quickbooks_report_profit_and_loss`) goes: it is data a
  block's tools fetch;
- **tools.** A block whose objective reads a file or a folder gets `filesystem.read` when it has no tool that
  reads files, and a block with `filesystem.read` gets `filesystem.list`; a block whose objective writes a file,
  or names a path the request writes to, gets `filesystem.write` when it has no tool that writes files (not a
  block of AEL's documents, of code or of the browser); a file to write with no block that can goes to the last
  block. A block whose objective names one of the request's files by its name alone ("the list in
  `projects.json`") counts as reading it, or as writing it when the request writes to it;
- **asking.** A block whose objective asks the person sets `ask`; when the request says "ask me" and no block may
  ask, the first may;
- **the request as context.** Every block has the person's request as its context, and what the other blocks
  do, as coding, browser and document blocks had: a small model's objective left out the path to write to;
- **what a block passes on.** A block that other blocks come after is told that its result is all they get from
  it, so it gives the data they need, not an account of what it did (not a coding or browser block, whose result
  is set by their own passes). In development, blocks kept what they found in their scratchpad and passed on
  "I have extracted names and roles". M21 took out the "every name, figure and line" and the "not a summary" that
  M20 wrote: the review took a right list of overdue invoices for a summary, and asked for all the raw data;
- **a number asked for.** When the request asks for a number as the answer ("answer with the number", "how
  many ...?"), the task's result is a number: an `Int` for a count ("how many", "count", "number of"), else a
  `Float` (a net income of 11,839.50 is not 11,839).

In M20's held-out runs, 6 of the 16 failures were grants the model wrote, which the fitting then left as they
were. M21 (decision 0030) fits those too, and four other shapes from the same runs:

- **a file grant the model wrote.** When the request names paths, a `filesystem.read` or `filesystem.write`
  grant that a block's tools need keeps what it grants on them: the path, a folder it is in, a file in a folder
  the request names, or an input set to one; `"*"` and what cannot be known before the run (an input the person
  gives, an expression) stay too. A path of the model's own that is not absolute becomes the named path with
  its name (`"index.html"` for the request's `/d/cafe/index.html`), or goes, since a run's working folder is not
  the request's. An absolute path that the request does not name goes. Then each path still not covered is
  added: the files to write for `filesystem.write`, the others for `filesystem.read`. `filesystem.write: []`
  failed all three of a task's runs before a block ran. An empty file grant that no tool needs goes;
- **an input named after a service.** An input with no default whose name starts with the name of a service a
  block's tools come from (`linear_id`, `linear_title`) goes, as data the tools fetch;
- **one of AEL's documents asked for.** When the request asks for an AEL document and no block writes one, the
  block whose result is the task's (else the last) gets `document.*` and is told to make it, with the title the
  request gives. Two plans for "Make an AEL document titled ..." had one block, which read the notes and
  returned them;
- **a block that only fetches.** A block whose tools only read from connector services, and that other blocks
  come after, gets the request without the other blocks' parts, and is told that its part is to fetch and
  finish. Given them, the example task's shop block tried to make the site, and took 10 turns where it took 2;
- **an output that reads a field no result has.** An output `write_csv.result`, where the block's result is not
  a record with a `result` field, is the block's result: the run failed at its output after the right file was
  written.

And four found in M21's development runs, on M20's spent held-out set:

- **the number asked for, of several outputs.** When the request asks for a number and the plan has several
  outputs, the one whose block's name or objective speaks of it (a count, or a sum when no count is asked for)
  comes first, as the task's result, and is a number. "Answer with how many" and "say how many" ask for a
  number too. A Linear task's count came second to the file block's output, which was the task's result;
- **a sum is not an Int.** An `Int` in the result of a block that adds up (a sum, a total, an average; not "the
  number of"), or in a record's field for an amount (`total`, `amount`, `price`, `cost` ...), is a `Float`. A
  block typed the expenses by category `Map<String, Int>`, and 199.80 came out as 199;
- **a service's list tool for what the request names.** A block with a service's tools gets the service's
  `list_` tool for a word of the request (`woocommerce.list_orders` for "my WooCommerce orders"), unless one of
  its tools for the service is already named for it (`linear.my_issues` for "issues") or it has them all. For
  the customer who spent the most across the orders, the plan had only `get_sales_totals`, which gives no
  customer;
- **asking which.** An objective that says to "ask which" or "ask whether" asks the person too. "Present the two
  quotes to the user and ask which one they prefer" was not taken for asking, and its block could not ask.

And three from M21's final held-out runs, built after its measurement. Each mends a plan the checker refuses, so a
plan that checks is rendered as before:

- **an input named in a grant without `input.`** is read through it: `"${scratchpad_path}"` is
  `"${input.scratchpad_path}"`. The name was unknown (E0205), and three repairs kept it;
- **a date given for a text input is text.** A `String` or `Path` input's default made only of numbers and
  operators is quoted: `start_date: String = 2026-12-01` was the number 2013 (E0214);
- **any field of a result with none.** An output `b.field`, where `b`'s result is a `String`, a number, a `Bool`
  or a `Path`, or a record without that field, is `b`: `sort_and_format.output` of a `String` did not check
  (E0207). A field of `Any` or of a `Map` stays.

M22 (decision 0031) adds three from M21's held-out runs, and one from its own development round:

- **a figure worked out by a tool.** A block whose name or objective speaks of working a figure out (a sum, a
  total, an average, a difference, a percentage, "how much", "work out"; not "the number of"), else the block
  whose result is the task's when the request does, gets `data.calculate` and is told to work each figure out
  with it, not in its head (not a coding or browser block). `data.calculate` works out an expression of numbers
  exactly (`round(136 * 0.45, 2)`), with no column and no code. Its finish is then checked for figures no tool
  gave (see "Before a finish is accepted"). The sales task's block added up two months itself: 169.5, 154.5 and
  148.5 for 150.5;
- **what a block passes on** names the dates and times too, and says that a yes or no is not the data: the
  library's block passed on `library_open: true` for its Saturday hours, which the next block needed;
- **a file after "in".** In a sentence that lists or writes something, a file named after "in" at the end of the
  sentence or of a clause ("list each problem that was reported in /d/support.md") can be the file to read or the
  file to write. The planner looks whether it is there: when it is not, it is the file to write, and the planner
  is told so. When it is, the plan is drafted as the model reads it, and the plan card asks whether to read it or
  write the result to it, replacing what it holds; the answer is added to the task's context and the plan is
  drafted again (`question` in the draft's result, and the app's `tasks:clarify`). Every plan of M21's for that
  request read the file, which was not there, and wrote nothing;
- **a site grant the model wrote** gets each page the request names that it does not cover: a library's plan
  granted `web.fetch` on its hours page alone, and the block for its events page could not fetch it (found in
  M22's development round).

A task about code, or one given folders for code, is planned with the coding tools and put the way they work
(one block for the project, its core tools, the person's request as its context): see
[CODE.md](CODE.md), "How a task about code is planned".

The result is source for the person to review, never a run.

## Roles

The task loop uses the roles `orchestrator` (replanning, block outlines), `agent` (loop agents), `review` (the
review of a loop agent's finish) and `fast`. Until the policy names them, `review` falls back to `agent`, and the
others to `default` ([MODELS.md](MODELS.md)).

## The task eval set

`ael eval --set tasks` runs 51 tasks for real, each in a folder of its own made from its fixture files, on
the configured model: files (11), documents (8), data (8), the person with scripted answers (7), messages
(2), outlines of several blocks with replanning (4), tasks the planner splits into blocks itself (4),
connectors (6) and the example task of AGENT_PLAN section 1 (1). A task passes when its checks pass: the
result's value, the files it should have written, the person tools it should have called, the connector
operations it should and should not have called, the ones that should have asked, what one call of an
operation should have sent (a deploy's `index.html` and its target), and the AEL documents it should have
written.

A task with connector accounts (`connectors`) runs with them in its policy, granted. Its calls are built and
checked as real ones are (the account, the hosts, the permissions, a deploy's folder), then answered from the
task's own answers (`services`, by operation), and nothing leaves the machine: a call it has no answer for
gets a 404. A task with `pages` has `web.fetch` answer from them, under its grants. The eval approves every
approval and notes it, but never a command on this computer: its policy has no allow rules, so each command
asks, and one outside a container is refused (D9). `human.request_folder+code` and `+write` in `answers`
answer a folder request that asked for that. Tools are searched by keyword only, so only the chat model is needed. `--only` picks
tasks or categories, `--keep DIR` keeps the folders and run stores, `-o FILE` writes the report, and
`--repeat N` runs the set N times (each round in its own folder) and reports each task's passes out of N. The
set is `src/ael/task_eval.json`; `--tasks FILE` runs another; the runner is `ael.taskeval`. When a block asks
whether to try again after something that cannot be taken back, the eval answers "Try it again". A task's
`services_after` answers an operation anew once another has been called, as the service's state would change (an
invoice fetched after it was sent says so; M21). A
scripted `human.choose` answer picks the one option that holds it, as a person picks "Brightline Signs (1,480
GBP)" for "Brightline" (M20); with no such option, or more than one, the answer stays as written.

**The held-out set** (`src/ael/task_eval_heldout.json`, 10 tasks, M19) measures whether a change to the loop helps
tasks it was not made for. Its tasks were written and committed before M19's work on the loop began, and are
never changed to make them pass: files, a document, a GitHub triage, a store's low stock, a share of the
profit and loss, a team page, a comparison from two web pages, de-duplicated contacts, a question to the person,
and the latest deployment. `ael eval --set tasks --tasks src/ael/task_eval_heldout.json --repeat 3`. Its
failures were read after M19's measurement (decision 0028, "Results"), so a change made since needs a new
held-out set to be measured.

**M20's held-out set** (`src/ael/task_eval_heldout_m20.json`, 10 tasks) was written the same way, and committed
before M20's work on the planner began: a CSV totalled by category, an AEL document from notes, five services
(Stripe refunds, Linear issues, WooCommerce orders, GitHub pull requests, Xero invoices), a page from a menu, two
web pages compared, and a choice asked of the person. `ael eval --set tasks --tasks
src/ael/task_eval_heldout_m20.json --repeat 3`. Its failures were read after M20's measurement (decision 0029,
"Results"), so it is spent too.

**M21's held-out set** (`src/ael/task_eval_heldout_m21.json`, 10 tasks) was written the same way, and committed
before M21's work on the planner began: hours totalled from a timesheet, an AEL document for a planning meeting,
five services (HubSpot deals, Jira bugs, Slack messages, Mailchimp campaigns, Plausible pages), a library's
Saturday from its web pages, a logo the person picks, and two months of sales joined. `ael eval --set tasks
--tasks src/ael/task_eval_heldout_m21.json --repeat 3`. Its failures were read after M21's measurement (decision
0030, "Results"), so it is spent too.

**M22's held-out set** (`src/ael/task_eval_heldout_m22.json`, 10 tasks) was written the same way, and committed
before M22's other work began: a mileage claim at a rate, PayPal's December payments added up, Discord's feature
requests listed in a new file, the deadlines in a folder of emails, a play's time and the last bus there, prices
that rose, an AEL document of December's sales, Pipedrive's big deals totalled, GitLab's failed pipelines counted,
and a venue for the number of guests the person gives. `ael eval --set tasks --tasks
src/ael/task_eval_heldout_m22.json --repeat 3`. Its failures were read after M22's measurement (decision 0031,
"Results"), so it is spent too. In any set, a task's `plan` answer picks the option of the plan card's question
(decision 0031), as its `human.*` answers answer a block's questions.

### Results on the dev box

Measured 2027-01-02 (M22) with the same model and machine as below, on M22's code (decision 0031, "Results"): all
51 tasks, **48 of 51 passed**, 4.0 turns a task on average, 33 minutes in all; the example task alone, 8 of 10
runs; M22's held-out set, 21 of 30 in 3 rounds (12 of 30 on main's code).

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 5/8 |
| data | 8/8 |
| the person | 7/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 4/4 |
| connectors | 6/6 |
| the example task | 1/1 |
| **all** | **48/51** |

Two failures are the counting tasks below, again. The third, `doc-spend-report`, wrote the right total as
"$6,410.50", and its check looks for "6410". `draft-replicas` passed. In the held-out set, the sums that had come
out wrong on main's code (the sales, PayPal, the mileage) passed in all nine runs, each with `data.calculate`. Of
its 9 failed runs, 4 were plans with an input no block gives, 3 fetched Pipedrive's deals with a tool that gives
only their summary, 1 had two blocks that each took on the other's part, and 1 gave a bus's arrival for its
departure. In the example task's two failures the deploy block was not told which folder the site was in. The
review sent back 11 finishes in 11 tasks, all of which passed.

Measured 2027-01-01 (M21) with the same model and machine as below, on M21's code before its last three fitting
rules (decision 0030, "Results"): all 51 tasks, **48 of 51 passed**, 4.1 turns a task on average, 52 minutes in
all; the example task alone, 8 of 10 runs; M21's held-out set, 15 of 30 in 3 rounds (14 of 30 on M20's code).

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 6/8 |
| data | 8/8 |
| the person | 7/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 3/4 |
| connectors | 6/6 |
| the example task | 1/1 |
| **all** | **48/51** |

Two failures are the counting tasks below, again. In the third, `draft-replicas`, the block gave the whole file it
read, not the number of replicas: "return how many" does not ask for a number under the fitting's words. Of the
held-out set's 15 failed runs, 7 were plans that did not check, which the last three rules mend; 3 read "list each
problem … in support.md" as the problems in that file; 3 added up a total wrong; and 2 passed on that a library was
open, without its hours. The review sent back 11 finishes in 10 tasks, all of which passed.

Measured 2026-12-31 (M20) with the same model and machine as below, on M20's code (decision 0029, "Results"):
all 51 tasks, **46 of 51 passed**, 4.7 turns a task on average, 47 minutes in all; the example task alone, 10 of
10 runs; M20's held-out set, 14 of 30 in 3 rounds (6 of 30 on M19's code).

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 6/8 |
| data | 8/8 |
| the person | 5/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 4/4 |
| connectors | 5/6 |
| the example task | 1/1 |
| **all** | **46/51** |

Three failures are M19's: the two counting tasks below and `person-request-file`. The two new ones are single loop
agents, which the plan fitting does not reach (neither loop fix came into play), and each passed in M19. In `person-ask-month` the model wrote `month.txt` to the
task's path with one of its folders left out, and then asked for a permission and a folder, which the eval does
not give. In `conn-qbo-send-invoice` the invoice was sent, but the eval has no answer for `quickbooks.get_invoice`,
which the task offers: the review sent the finish back over that 404, and the agent fetched the invoice again and
finished saying it was not found. The review sent back 21 finishes in 19 tasks, and 18 came back with the result
first given.

Measured 2026-12-30 (M19) with the same model and machine as below, on M19's code (decision 0028, "Results"):
all 51 tasks, **48 of 51 passed**, 4.3 turns a task on average, 50 minutes in all; the example task alone, 10 of
10 runs (3 of 10 on M18's code); the held-out set, 8 of 30 in 3 rounds (7 of 30 on M18's code: not clearly
more; 3 of its 10 tasks fail in planning, before a block runs).

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 6/8 |
| data | 8/8 |
| the person | 6/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 4/4 |
| connectors | 6/6 |
| the example task | 1/1 |
| **all** | **48/51** |

Two failures are the counting tasks below, again. In the third, `person-request-file`, the agent parsed a CSV
text it made up instead of the file it had asked for; the review said so, and the agent finished again with the
same result. The review sent a finish back in 15 of the 51 tasks, and 14 of those came back with the result
first given; with its turns, the set took 50 minutes against M18's 33.

Measured 2026-12-29 (M18) with the same model and machine as below, all 51 tasks: **45 of 51 passed**, 3.5 turns a
task on average, 33 minutes in all.

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 4/8 |
| data | 8/8 |
| the person | 6/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 4/4 |
| connectors | 6/6 |
| the example task | 0/1 |
| **all** | **45/51** |

Two failures are the counting tasks below, again. The spend report (it left out the total) and the example task
(it deployed the project's folder; such a project now deploys its `public/`) passed when run again. The HTML
export and a folder request failed again; each run twice more passed 1 of 2 and 2 of 2, and on M17's code 0 of 2
and 2 of 2. The example task alone passed 3 of 15 runs while M18 was built, each failure a different step
([decision 0027](../../docs/decisions/0027-m18-multi-domain-tasks-and-beta-2.md), "Results"). The nine tasks
added since M12 are the ones M18 was built against, so they are not an independent measure.

Measured 2026-12-27 (M12) with `qwen3.5:9b-q4_K_M` on Ollama 0.40.25 (`num_ctx` 8192, no thinking), on an RTX 3070
Laptop GPU (8 GB, 32 of 33 layers on the GPU), the 42 tasks of then:

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 5/7 |
| data | 8/8 |
| the person | 7/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 3/3 |
| **all** | **40/42** |

3.4 turns a task on average; 30 minutes in all (43 s a task). The GPU ran at 80–100 °C and was throttled for
most of the run (210–1,290 MHz of 2,100), so these times are slower than a cool machine's.

- **The two failures** are the model counting by eye: 5 second-level headings where there are 4 (it counted a
  `###` heading too), and 6 words where there are 7. Both read the file with one call and answered wrong. A tool
  that counts would fix them.
- **What the runs changed.** The first run, before the guard against repeated turns, had the local model write
  the same file again and again (10 turns in two tasks). The next run, with the guard, passed 36 of 42: none of
  the three planner-drafted tasks passed, for three reasons the renderer and the loop now handle:
  - a block given 1 turn, which, since the last turn only finishes, could only guess (now at least 3);
  - an input's name granted as a literal path, so the block could read nothing (now the input);
  - an output written as `$block.result.x`, quoted into a string (now sent back for repair, P0004).

  Those three tasks are the ones that showed the problems, so their 3 of 3 is not an independent measure. The
  other 39 tasks did not change between the two runs except for one files task, which failed in one run and
  passed in the other.

## Not built yet

- Allowing an action for one task on its plan card, so that it does not wait for approval each time
  (AGENT_PLAN 4.9), and revisions that add blocks or need more permissions.
