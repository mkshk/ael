# 0031. Accuracy, round 3 (M22)

- Status: items 1–4 decided by the owner on 2027-01-02. Items 5 onward are proposed by the agent in M22, for the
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
    first block took November's campaign for one of December's. This round is not an independent measure.

## Results

To be measured on the dev box on M22's code, after a development round on M21's spent held-out set.
