# 0029. Planning reliability (M20)

- Status: items 1–4 decided by the owner on 2026-12-31. Items 5–9, proposed by the agent in M20, confirmed by the
  owner on 2027-01-01. They follow decisions 0021 (loop agents and blocks), 0027 and 0028.
- Date: 2026-12-31

## Context

No plan document goes past M19. M19 (decision 0028) met two of its three criteria: the example task passed 10 of
10 runs on the local model and the 51-task eval 48 of 51, but its held-out set passed 8 of 30 runs against 7 of 30
on M18's code. Read after that measurement, the held-out failures were nearly all in the plans the planner wrote,
not in the loop:

- three of the ten tasks failed before a block ran, in every run: two plans declared no permissions and stayed
  so through three repairs (E0305), and one made the QuickBooks report an input, named after the tool that fetches
  it, which no one gave (InputError);
- four failed in blocks that lacked what their part needed: a block to read a folder of notes with no tool to list
  it, a block to write a page that was never told the page's path, a block to write a clean file with no tool that
  writes files and a record where the request asked for a number, and a block to ask the person with no way to.

That set is spent: its failures were read. M20's is new (item 3).

## Owner's decisions (2026-12-31)

1. **Scope: planning reliability.** A new held-out set written and frozen first, before any change to the planner
   or the loop. Then plans that compile and fit the request: the permissions a plan needs, its inputs, the output
   the request asks for (a count, a file, a document), and asking the person when the request says to.
2. **A plan's missing permissions: AEL adds them.** For each scope a block's tools need that the plan does not ask
   for, the plan asks for it, limited to the folders, files and sites the request names. The person sees each on
   the plan card before Start, and the policy stays the limit, as for connectors (decision 0027).
3. **Done when:** the new held-out set (about 10 tasks, 3 runs each) passes at least 6 more of its 30 runs than on
   M19's code, both measured; the example task stays at 8 of 10 or better; and the 51-task eval at 47 of 51 or
   better.
4. **The review is a policy setting, on by default** (`[tasks] review`), to turn off on a machine where each review
   takes too long. On the local model in M19 it sent back 16 finishes, 14 of which came back unchanged.

## The agent's proposals (confirmed by the owner on 2027-01-01)

5. **The held-out set** (`engine/src/ael/task_eval_heldout_m20.json`, 10 planned tasks: a CSV totalled by
   category, an AEL document from notes, five services (Stripe refunds, Linear issues, WooCommerce orders, GitHub
   pull requests, Xero invoices), a page from a menu, two web pages compared, and a choice asked of the person) was
   committed (40b3ae9) before any change to the planner, and measured on M19's code there. Its answers come back
   through each operation's real call path, as recorded answers do. Its failures are read only after M20's last
   measurement.
6. **The eval's person picks the option that holds its answer.** A scripted `human.choose` answer that was not word
   for word one of the options the model wrote ("Brightline" among "Brightline Signs (1,480 GBP)" and "Oakmark
   Print (1,325 GBP)") was refused as a bad answer; a person picks the option that says it. Only when exactly one
   option holds it; otherwise the answer stays as written and is refused, as before. Changed with the held-out set,
   before both measurements.
7. **The plan is fitted to the request, last** (`for_request` in `ael.planner.blocks`). It adds to what the model
   wrote, from the request and the tools the model chose, and takes away only inputs no one could give; the one
   thing it changes is the type of a result the request asks to be a number:
   - **permissions** (item 2): a scope that a block's named tools need and the task does not ask for is asked for
     on what the request names: `filesystem.read` on its paths, files and folders; `filesystem.write` on those it
     names as somewhere to write ("to", "into", "as" or "at" the path), else on all its paths; `filesystem.delete`
     on its paths only when it says to take files away (delete, remove, move, rename, clean up, tidy); `web.fetch`
     on its sites. A scope with nothing named for it stays missing, and goes to the repair as before. Patterns
     (`filesystem.*`) are narrowed to what the task grants, as before, so they add nothing;
   - **inputs no one gives**: an input with no default that a person could not give on the plan card (a `Map`, a
     `List`, a record, `Any`, or one named after a tool) is left out: it is data a block's tools fetch;
   - **tools**: a block whose objective reads a file or a folder gets `filesystem.read` when none of its tools
     reads files, and a block with `filesystem.read` gets `filesystem.list`; a block whose objective writes a file,
     or names a path the request writes to, gets `filesystem.write` when none of its tools writes files; when the
     request names a file to write and no block can write files, the last block gets it. A block whose objective
     names one of the request's files by its name alone ("the list in projects.json") counts as reading it, or as
     writing it when the request writes to it. Blocks of AEL's documents, of code and of the browser are left as
     their own passes make them;
   - **asking**: a block whose objective asks the person sets `ask`; when the request says "ask me" (or "check
     with me", "let me choose") and no block may ask, the first block may;
   - **the request as context**: every block has the person's request as its context, and what the other blocks
     do, so that it does only its part. Coding, browser and document blocks had this since M14–M16;
   - **what a block passes on**: a block that other blocks come after is told that its result is all they get
     from it, so it gives the data itself, not a summary of what it did (not a coding or browser block). In
     development, three blocks kept what they had found in their scratchpad and passed on a sentence ("Writing
     the restock list to the file."), and the block after them had nothing to write;
   - **a number asked for**: when the request asks for a number as the answer ("answer with the number", "tell me
     how many", a closing "how many ...?"), the task's result is a number: an `Int` for a count ("how many",
     "count", "number of"), else a `Float`. The first version made every such result an `Int`, and a net income of
     11,839.50 came back as 11,839 in development.

   None of this grants anything: the plan card shows each permission before the task starts, and the policy
   decides what it gets. Model output stays untrusted input: the outline is fitted, rendered and checked as before.
8. **`[tasks] review = false`** (item 4) turns the review off for every task the engine runs; `RunOptions(review=
   False)` still does for one run. Any other key in `[tasks]`, or a value that is not true or false, is an error.
   It is a section of its own because setup rewrites `[models]` whole.
9. **Two fixes in the loop's tools**, from development runs on M19's spent set:
   - **a file written with no content is refused**: a loop agent's `filesystem.write` whose content is empty or
     only spaces, unless the block's objective asks for an empty or blank file. A block that had nothing to write
     wrote an empty `index.html` over the page the block before it had made. The rule depends only on the model's
     reply and the objective, so a resumed or replayed run refuses the same calls;
   - **reading a folder says it is a folder**: `filesystem.read` (and `filesystem.read_lines`) of a folder fails
     with "is a folder, not a file: read its files one by one:" and the files in it (up to 20, by their whole
     paths), not "file not found". An agent told that of its notes folder listed the folder above, which it could
     not read, and gave up; told only to list the folder, it listed the one above again. Reading a path needs the
     same grant as listing it, so the names show nothing the block could not see.

## Results

Measured on the dev box on 2026-12-31 with the dev policy: `qwen3.5:9b-q4_K_M` on Ollama 0.40.25 (`num_ctx` 8192,
no thinking) on the 8 GB laptop GPU, as in M19. M19's code with the new held-out set is commit 40b3ae9; M20's is
commit 3be0ded. Later commits change only docs.

| | M19's code | M20's code | Done when (item 3) |
|---|---|---|---|
| The new held-out set, 3 rounds of its 10 tasks | 6/30 (1, 4, 1) | **14/30** (5, 6, 3): met, 8 more | at least 6 more |
| The example task, 10 runs | 10/10 (M19's PR) | **10/10**: met | at least 8/10 |
| The 51-task eval | 48/51 (M19's PR) | **46/51**: not met, one short | 47/51 or better |

**The held-out set, task by task** (P a pass, . a failure, rounds 1 to 3):

| Task | M19's code | M20's code |
|---|---|---|
| expenses totalled by category | . . . | P . . |
| a standup summary as an AEL document | . . . | . . P |
| Stripe's refunds | . P . | . . . |
| Linear's issues not done | . P . | P P . |
| WooCommerce's best customer | . . . | . . . |
| a café's menu page | P P . | P P . |
| two plans compared from their pages | . . . | P P P |
| a quote chosen by the person | . . . | P P P |
| GitHub's oldest pull requests | . P P | . P . |
| Xero's overdue invoices | . . . | . P . |

M20's code passed 8 of the 10 tasks at least once (M19's, 4), and 2 in every round (M19's, none). Two passed less
often than on M19's code: Stripe's refunds (below) and GitHub's pull requests.

**What still fails in the held-out set.** Read after the measurement, so the set is spent. The 16 failed runs:

- **a grant the model wrote, empty or wrong** (6 runs). The fitting (item 7) adds a scope the model left out, but
  leaves one it wrote, and the model wrote some that grant nothing the request needs: `filesystem.write: []` in
  all three of Stripe's plans, so each run failed before a block ran, as a missing permission did in M19;
  `"output_dir/by-category.csv"` in both failed runs of the expenses, and `"index.html"` for a page the request
  puts at `cafe/index.html` in one run of the café's, so the blocks wrote where the grant let them, not where the
  request said. Empty lists are common in the model's grants (`filesystem.read: []` too, where nothing is read);
- **the wrong tool** (3 runs): for WooCommerce's best customer, every plan chose `woocommerce.get_sales_totals`,
  the store's totals, which name no customers. It got a 404 (the task answers its orders), and the blocks after
  it had nothing to go on;
- **no AEL document** (2 runs): for "Make an AEL document titled 'Standup summary'", two plans had a single block
  that read the notes and returned them, and no block of AEL's documents;
- **an input no one gives, typed as text** (1 run): Linear's `linear_id` and `linear_title`, as `String`s. Item 7
  leaves out only inputs that a person could not type;
- **the data kept in the scratchpad** (1 run): told that its result is all the next block gets (item 7), GitHub's
  first block still wrote the pull requests to its scratchpad and finished with an empty list;
- **the output read from a block with no result** (1 run): Xero's blocks wrote the right CSV, then the run failed
  on its output, `write_csv.result` ("cannot read field 'result' of Any");
- **the wrong invoices** (1 run): Xero's first block listed the invoices and picked two, one of them not overdue;
- **the service's order trusted** (1 run): GitHub's block asked for the oldest first (`sort=created`,
  `direction=asc`) and took the first three. The eval answers an operation the same whatever its arguments, so
  they were the newest. Against GitHub the call would have been right: a limit of the eval's answers, not of the
  plan.

**The example task.** All 10 runs passed, in 32 to 42 turns and 10 to 14 minutes each (M19's: 24 to 33 turns, 8 to
12 minutes). The turns added are nearly all in the first block, which reads the shop: 10 or 11 turns in every run,
against 2 on M19's code. Given the person's request as its context (item 7), it tried to make the site's folder
and page itself, which is the next block's part, until the repeated-turn rule and the review stopped it, and it
finished with its own part done. "Do only yours" in the context did not hold the local model back.

**The 51-task eval** passed 46 of 51, in 47 minutes at 4.7 turns a task (M19: 48 of 51, 50 minutes, 4.3 turns).
Three failures are M19's: the two counting tasks, as since M12, and `person-request-file`. The two new ones are in
tasks that M20's changes did not reach: each is one loop agent, which the planner does not plan, neither of the
loop's two fixes (item 9) came into play, and each passed in M19:

- `person-ask-month`: the model wrote `month.txt` to the task's path with one of its folders left out, was
  refused, and then asked for a permission and a folder, which the eval does not give. In M19's run its first two
  turns were the same, with the path right;
- `conn-qbo-send-invoice`: the task offers `quickbooks.get_invoice`, but the eval has no answer for it, so each
  call gets a 404. The agent sent the invoice ("EmailSent"); the review sent that finish back, for the invoice it
  could not fetch, and the agent fetched it again and finished saying it was not found. In M19's run the same
  review came and the agent kept its result.

The review sent back 21 finishes in 19 tasks; 18 came back with the result first given, two with more figures, and
one, the invoice's, wrong.

The code was not changed after these measurements, and the eval was not run again on it: a run that passed would
not say more than this one.

**Development.** The changes of items 7 and 9 were made against M19's held-out set, which was spent, and the main
eval's 5 planned tasks: one round each, the spent set passed 8 of 10 on commit 705b3ef, 6 of 10 on bf8749f and 9
of 10 on edf13e9. Those runs are not an independent measure.

**What to do next** (proposed, for the owner):

- a grant the model wrote that is empty, or names no path the request names where the request names one for that
  scope, is replaced by the request's paths (the 6 runs above);
- an input typed as text and named after data a tool fetches is left out as well, and a request for an AEL
  document gets a document block;
- a block given the request as its context is told plainly what it must not do (the example task's first block);
- the eval answers `quickbooks.get_invoice` in `conn-qbo-send-invoice`, as it answers the send; and a write refused
  for a path whose folders differ from a granted one by a folder left out says which granted path it may mean;
- a new held-out set for whatever is changed.
