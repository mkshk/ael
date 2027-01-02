# 0031. Accuracy, round 3 (M22)

- Status: items 1–4 decided by the owner on 2027-01-02. Items 5–14 are proposed by the agent in M22, for the
  owner to confirm. They follow decision 0030 (plan fitting, round 2, M21).
- Date: 2027-01-02

## Context

M21 (decision 0030) passed 15 of 30 runs of its held-out set (14 of 30 on M20's code), 8 of 10 runs of the example
task and 48 of 51 tasks of the eval. Of the held-out set's 15 failed runs, 7 were plans the checker refused, which
three rules added after the measurement mend (b44de62, unmeasured). Read after the measurement, the others were:

- **a wrong total** (3 runs): one block read two months of sales and added up the total itself, as 169.5, 154.5 and
  148.5 for 150.5;
- **a request read the other way** (3 runs): "list each problem that was reported in …/support.md" was read as
  the problems reported in that file, which was not there. The plans read it and wrote nothing;
- **the hours passed on as "open"** (2 runs): a library's block passed on `library_open: true`, not the Saturday
  hours the next block needed.

In the example task, the replanner rewrote the report block's objective with the four totals the financials
block gave, and the report left out the lines behind them. That held-out set is spent. M22's is new (item 5).

## Owner's decisions (2027-01-02)

1. **Scope: accuracy, round 3.** A new held-out set, written and frozen first. Then: sums are worked out by a data
   tool, not by the model; the replanner points later blocks at the result that holds the data, instead of copying
   it; each block passes on every figure a later block needs; and when a path after "in" could be read two ways,
   the plan card asks.
2. **Done when:** the new held-out set passes at least 6 more of its 30 runs than on main's code (90a6b0f, which
   also measures b44de62), both measured; the example task at least 8 of 10; and the 51-task eval at least 48 of
   51.
3. **Release:** v0.4.0 of the app, with engine 0.10.0, in M22's PR: release notes, version numbers, the tag after
   the merge, and a draft release for the owner to publish.
4. Decision 0030's items 5–22 are confirmed, and PR #34's Mac check passed.

## The agent's proposals (for the owner to confirm)

5. **The held-out set** (`engine/src/ael/task_eval_heldout_m22.json`, 10 planned tasks) was committed (11cbcfd)
   before any other change of M22's, and measured on main's code there:
   - a mileage claim at 45p a mile, from a CSV;
   - PayPal's December payments added up, refunds left out;
   - Discord's feature requests, listed "in" a file that is not there yet;
   - the deadlines in a folder of emails, soonest first;
   - a play's start time and the last bus that gets there, from two sites;
   - the prices that rose, from a CSV and a shop's page;
   - an AEL document of December's sales, with its total and two best products;
   - Pipedrive's open deals over $5,000, written and totalled;
   - GitLab's failed pipelines in a week, written and counted;
   - the person asked how many guests, then the cheapest venue that holds them.

   PayPal, Discord, Pipedrive and GitLab are in none of the eval's earlier sets. The set was
   written knowing M22's scope, as M21's was, so it has the shapes the scope is about: sums, a file after "in",
   times passed from one block to the next. Its failures are read only after M22's last measurement.
6. **`data.calculate`**, a new data tool: it works out one expression of numbers exactly (`12.4 + 7.5 + 38`,
   `round(136 * 0.45, 2)`), with the expression language `data.compute` already has (decision 0025), numbers only,
   and returns a `Float`. A currency sign is ignored; a name in it, or an expression that gives no number, is an
   error that says so. It runs no code: the engine parses the expression itself. `data.compute` needs rows and a
   column, and `code.python` a sandbox and a program, for what is one sum. Its search catalog leaves out the word
   "total": "the total" in a request is most often a figure to read (the total on an invoice), and with it the
   tool took a place in the top 20 that a planner eval task's `filesystem.copy` needs (coverage at 20 fell from
   0.755 to 0.727, under the gate's 0.75). Without it the search is as on main's code. The planner is shown
   `data.calculate` by its words, "total" among them (`CAPABILITY_WORDS`).
7. **A block that works a figure out is given `data.calculate`** (`for_request`). A block whose name or objective
   speaks of a sum, a total, an average, a difference, a percentage, "how much" or "work out" (not "the number
   of"), else the block whose result is the task's when the request does, gets the tool and is told to work each
   figure out with it, not in its head, and to give the number it returns. Coding and browser blocks are left
   as they are.
8. **A figure no tool gave is sent back once** (the loop agent's `figures` check, before the review). A block told
   to use `data.calculate` that finishes with a figure none of its inputs or tool results hold, with no call to a
   tool that works figures out (`data.calculate`, `data.group`, `data.describe`, `data.pivot`, `data.compute`),
   is told to work it out with `data.calculate`, or to finish again with the same result if it read the figure
   just as it is. The figures are those in its result and in what it wrote with a tool. Whole numbers below 100
   (a count, a day, a list's numbering), dates, times and versions are not taken for figures. Once a try, so it
   never keeps a block from finishing.
9. **The replanner names the block that holds the data.** It is shown, for each block not started yet, the blocks
   whose results it reads, and told that a block already has those whole results: an objective it rewrites never
   copies their data (names, figures, lines), as a copy leaves things out, and names the block whose result holds
   it. The replanner still rewrites objectives (decision 0021, item 4; decision 0028, item 5). A first version
   added the revision beside the planned objective, which is the note form the owner declined in M19; it was
   taken out before any measurement (8640043). In the development round (item 14) the local model copied data
   into both revisions that had any all the same, so a rewritten objective of a block that reads finished blocks
   now ends with a sentence of the engine's: "Your inputs hold the whole results of financials: take the data
   from them, not only what this objective says of it."
10. **What a block passes on names dates and times, and not a yes or no.** Decision 0030's item 18 told a block
    to give "the data they need (the names, figures and lines themselves), not an account of what it did". It
    now says "the data they need as you read it (the names, figures, dates and times themselves), not an account
    of what it did, nor a yes or no in its place".
11. **A file after "in".** In a sentence that lists or writes something ("list", "note", "record", "collect",
    "write", "put", "set out"), a file named after "in" that ends the sentence or a clause can be the file to read
    or the file to write. The planner looks whether the file is there (`readings` in `ael.planner.blocks`):
    - **not there:** it is the file to write. The planner is told so ("… does not exist yet: it is the file to
      write the result to, not a file to read"), and the plan is fitted as for a file after "to";
    - **there:** the plan is drafted as the model reads it, and the draft's result carries a `question` for the
      plan card: "support.md is there already. Should the task read it, or write its result to it, replacing
      what it holds?", with "Read support.md" and "Write to support.md". An answer is added to the task's
      context, and the plan is drafted again with it (`tasks:clarify`); it stays with the plan, and the card
      shows what was chosen. A plan that has run is not drafted again: the person asks anew.

    The look is whether the path exists, on a path the person typed, before any grant. Nothing is read from it,
    and the model is told only that a file is not there yet. The grants are still those on the plan card, which
    the person approves with Start: the answer changes only what the planner is told. The eval answers the
    question with the task's `plan` answer.
12. **A sentence added to an objective follows a full stop.** The fitting passes add sentences to objectives; an
    objective the model wrote with no full stop ran into them ("Write the spend report The person will send it
    …").

13. **A site grant the model wrote gets the request's pages.** A `web.fetch` grant that a block's tools need gets
    each page the request names that it does not cover (an empty one gets them all; a host, `"*"` or a pattern
    that covers them stays as it is). This is 0030's item 6 for sites: a library's plan granted its hours page
    alone, and the block for its events page could not fetch it.
14. **A development round** on M21's spent held-out set (once) and the main eval's five planned tasks, on M22's
    code before items 9's sentence and 13 (29f1686): M21's set passed 8 of 10 (M21's code: 5, 5 and 5), and the
    planned tasks 5 of 5, the example task in 18 turns. The sales, the support problems and the timesheet passed.
    The two failures: the library, whose events block had no grant on its page (item 13), and Mailchimp, whose
    first block took November's campaign for one of December's. With item 9's sentence and item 13 (d08f95b),
    the library and the example task were run once more, and both passed. This round is not an independent
    measure.

## Results

Measured on the dev box on 2027-01-02 with the dev policy: `qwen3.5:9b-q4_K_M` on Ollama 0.40.25 (`num_ctx` 8192,
no thinking) on the 8 GB laptop GPU, as in M19 to M21. Main's code with the new held-out set is commit 11cbcfd
(90a6b0f and the set); M22's is commit d08f95b, with items 6 to 13.

| | Main's code | M22's code | Done when (item 2) |
|---|---|---|---|
| The new held-out set, 3 rounds of its 10 tasks | 12/30 (4, 4, 4) | **21/30** (7, 6, 8): met, 9 more | at least 6 more |
| The example task, 10 runs | 8/10 (M21's PR) | **8/10**: met | at least 8/10 |
| The 51-task eval | 48/51 (M21's PR) | **48/51**: met | at least 48/51 |

**The held-out set, task by task** (P a pass, . a failure, rounds 1 to 3):

| Task | Main's code | M22's code |
|---|---|---|
| a mileage claim at 45p a mile | P P . | P P P |
| PayPal's December payments added up | . . P | P P P |
| Discord's feature requests, listed "in" a file | . . . | P . P |
| the deadlines in a folder of emails | P P P | P P P |
| a play's start and the last bus there | . P P | P . P |
| the prices that rose | . . . | . P P |
| an AEL document of December's sales | . . . | P P P |
| Pipedrive's open deals over $5,000 | P . . | . . . |
| GitLab's failed pipelines in a week | P P P | P P P |
| the guests asked, then the cheapest venue | . . . | . . . |

Five tasks gained 10 runs between them:
- **the sums** (+6): on main's code, the model added up the figures itself: December's sales came to 248, 227
  and 227 for 271.5, PayPal's payments to 474.74 and 520.24 for 565.74, and the mileage claim to £60.30 for
  £61.20. On M22's code, all nine runs called `data.calculate` (items 6 and 7): 1 to 3 calls in the mileage and
  PayPal runs, and 5, 6 and 25 in the sales document's;
- **the prices that rose** (+2): on main's code, all three plans granted their workflow `web.fetch` on
  `"new_prices_url"`, the name of an input, and the policy refused them before a block ran. Item 13 adds the
  page the request names;
- **Discord** (+2): on main's code, all three runs failed before a block ran (below), and two of the plans read
  requests.md, which is not there, with no grant to write it. On M22's code the planner is told that it is the
  file to write (item 11), and all three plans had the grant.

Pipedrive lost a run, and the play and its bus passed two runs on both (below). The net gain is 9 runs.

**What still fails in the held-out set.** Read after the measurement, so the set is spent. The 9 failed runs:

- **an input no block gives** (4 runs), so no block ran:
  - the venue, all three runs: in one, the plan gave the workflow an input `guest_count`, which the person is to
    be asked for, so the run had none to start with. In the other two, types were written as names
    (`output: result_text`, an input typed `cheapest_venue`), which does not compile, and two repairs did not
    mend it. Main's code failed all three in the same two ways;
  - Discord, one run: the workflow's inputs `server_id` and `channel_name` had no value. In the two runs that
    passed, the model gave them one (`"#feedback"`, "the first Discord server the bot is in"). Main's code
    failed all three runs on `server_id` before any block ran;
- **a wrong tool** (3 runs): for Pipedrive, all three plans fetched the deals with
  `pipedrive.get_deals_summary`, which gives counts and values by currency, not the deals, and which the eval
  has no answer for. The block's call failed, it finished with no data, and the next block, with no input,
  failed. Main's code chose that tool in two of its three runs, and `pipedrive.list_deals` in the one that
  passed;
- **two blocks that took on each other's part** (1 run): the prices' two reading blocks ran at once. The review
  read each objective's last sentence, that its result is all the comparing block gets from it, as asking for
  all the data that block needs ("the result is missing the old prices"), and each block then tried the other's
  part: the block for the shop's page tried to fetch the CSV with `web.fetch`, which has no grant on it, and
  finished saying it had no old prices. The replanner took that as true and told the last block to report that
  the comparison could not be made, which it did;
- **the bus's other time** (1 run): the play's block chose the right bus and gave 19:02, when it gets to the
  Theatre Royal, not 18:35, when it leaves Market Square.

The `figures` check (item 8) did not send a block back in any run of the held-out set, the example task or the
eval. In the nine runs that had sums, the blocks called `data.calculate` without it.

**The example task** passed 8 of 10 runs, in 19 to 27 turns and 6 to 8 minutes each (M21: 26 to 38 turns, 10 to 13
minutes). The replanner still copied data into 10 of its 31 revisions in the 10 runs (the report's figures in 8,
the shop's products in 2), and the engine's sentence of item 9 was added to 12. Each copy held every line, and
every report passed its checks (in M21 one report kept only four totals). The two failures were both at the deploy
block, which was told to deploy "the folder the block before gives". The site's block did not say which folder it
made, and the deploy block gave one it made up (`/workspace/static-site`, `/workspace/populated-static-site`),
which the task may not read:
- in one run it made the call once, tried it twice more the same way (the loop refuses a repeat), and finished
  without a deployment. The review sent it back once;
- in the other it tried other paths for the folder, deployed with no folder, and then deployed a page of its
  own, "Placeholder", 34 times under 34 names, until its 50 turns ran out. Each of those 35 deployments asked to
  be approved, and the eval approves every request. In the app the person would have been asked each time.

**The 51-task eval** passed 48 of 51, in 33 minutes at 4.0 turns a task (M21: 52 minutes, 4.1 turns). Two failures
are the counting tasks, as since M12 (a section count of 5 for 4, a word count of 6 for 7). The third,
`doc-spend-report`, passed in M21. This time its document gave the right total as "$6,410.50", and the eval's
check looks for "6410". `draft-replicas`, which failed in M21, passed. The review sent back 11 finishes in 11
tasks (M21: 11 in 10), and all 11 passed.

The code measured was not changed between the three measurements. None of them was run again, on that code or on
later code.

**Development.** Items 6 to 13 were built against M21's held-out set, which was spent, and the main eval's five
planned tasks (item 14). Those runs are not an independent measure.

**What to do next** (proposed, for the owner):

- **an input no block gives:** a workflow input with no value, or one the person is to be asked for, could be
  dropped by the checker, or taken from the block that asks. A type written as a name could be mended to `Any`;
- **a block that finishes with nothing:** a block whose result is empty after its tool failed could fail there,
  with the tool's error, rather than the block after it failing for want of an input. Pipedrive's plans could also
  be pointed at `pipedrive.list_deals` for "which deals";
- **the folder to deploy:** the block that makes a site could give its folder in its result, and the deploy block
  read it from there, as item 9 does for data. A deploy block that deploys a page it wrote itself could be stopped;
- **what a block passes on, in the review:** the sentence that a block's result is all a later block gets could
  say "from your part", so that neither the block nor the review takes the later block's other inputs as its
  own;
- **the replanner's copies:** it still copies data into a third of its revisions. The copies held every line this
  time; the engine could also take the data out of a revision itself;
- **the eval's figure checks:** `doc-spend-report` could accept a figure written with a thousands comma. That is a
  change to the eval, for the next measurement, not this one;
- a new held-out set for whatever is changed.
