# 0030. Plan fitting, round 2 (M21)

- Status: items 1–4 decided by the owner on 2027-01-01. Items 5–22, proposed by the agent in M21, confirmed by the
  owner on 2027-01-02. They follow decision 0029 (planning reliability, M20).
- Date: 2027-01-01

## Context

M20 (decision 0029) fitted the planner's outline to the person's request. On the local model, its new held-out
set passed 14 of 30 runs (6 of 30 on M19's code) and the example task 10 of 10. The 51-task eval passed 46 of 51,
one short of its bar: its two new failures were in tasks the fitting does not reach. Read after the measurement,
the held-out failures were mostly plans again:

- 6 runs: grants the model wrote, which the fitting leaves as they are. `filesystem.write: []` failed all three of
  a task's runs before a block ran; `"output_dir/by-category.csv"` and `"index.html"`, for paths the request
  named elsewhere, had blocks write where the grant let them;
- 3 runs: the wrong WooCommerce tool;
- 2 runs: no block of AEL's documents, for a request to make one;
- 1 run each: an input named after the service (`linear_id`), data kept in the scratchpad, an output that read a
  field the block's result did not have, the wrong invoices picked, and one limit of the eval's answers.

Given the person's whole request, the example task's first block, which only reads the shop, tried to make the
site too, in 10 turns where it took 2. In the eval, `conn-qbo-send-invoice` offers `quickbooks.get_invoice` but
had no answer for it.

That held-out set is spent. M21's is new (item 5).

## Owner's decisions (2027-01-01)

1. **Scope: plan fitting, round 2.** A new held-out set, written and frozen first. Then: an empty or wrong grant
   is replaced by the paths the request names; an input typed as text and named after data a tool fetches is left
   out; a request for an AEL document gets a document block; a block gets a tighter context; and the eval answers
   `quickbooks.get_invoice`.
2. **Done when:** the new held-out set passes at least 6 more of its 30 runs than on M20's code, both measured;
   the example task at least 8 of 10; and the 51-task eval at least 47 of 51.
3. **Release:** v0.3.0 of the app, with engine 0.9.0, carrying M19, M20 and M21, in M21's PR: release notes,
   version numbers, the tag, and a draft release for the owner to publish.
4. Decision 0029's items 5–9 are confirmed, and PR #33's Mac check passed.

## The agent's proposals (for the owner to confirm)

5. **The held-out set** (`engine/src/ael/task_eval_heldout_m21.json`, 10 planned tasks) was committed (8f34087)
   before any change to the planner, and measured on M20's code there:
   - a timesheet totalled by client;
   - an AEL document from meeting notes;
   - five services not in the earlier sets: HubSpot deals, Jira bugs, Slack messages, Mailchimp campaigns and
     Plausible pages;
   - two library pages;
   - a logo chosen by the person;
   - two months of sales put together.

   A service answers with what the right call would get: the eval answers an operation the same whatever its
   arguments, so a search answers with what the right query finds. Its failures are read only after M21's last
   measurement.
6. **A file grant the model wrote is fitted to the request** (`_fit_paths` in `ael.planner.blocks`). This applies
   when the request names paths, to `filesystem.read` and `filesystem.write` grants that a block's tools need:
   - **kept:**
     - what the grant gives on the request's paths: the path, a folder it is in, a file in a folder the request
       names, or an input set to one;
     - `"*"`;
     - what cannot be known before the run: an input the person gives, or an expression;
   - **replaced or removed:**
     - a path of the model's own that is not absolute becomes the named path with its name (`"index.html"` for
       `/d/cafe/index.html`), or goes, since a run's working folder is not the request's;
     - an absolute path the request does not name goes;
   - **added:** each of the request's paths the grant does not yet cover. For `filesystem.write` these are the
     files to write; for `filesystem.read`, the others;
   - **an empty file grant that no tool needs** goes.

   This only narrows what the model wrote, or puts in what the request names. The plan card shows each grant
   before Start, and the policy stays the limit, as in 0029's item 2.
7. **An input named after a service goes.** This is an input with no default whose name starts with the name of a
   service that a block's tools come from (`linear_id`).
8. **A document block when the request asks for one.** When the request asks for an AEL document ("an AEL
   document", "a document in AEL") and no block writes one, the block whose result is the task's gets `document.*`
   (or the last plain block, when the task's result is not a plain block's). It is told to make the document with
   `document.create`, under the title the request gives ("titled ...", "called ...").
9. **A block that only fetches gets only its part.** A block whose tools only read from connector services, and
   that other blocks come after, gets the request but not the other blocks' objectives. It is told that its part
   is to fetch, give the data in its result, and finish. Blocks that write, ask or act keep the whole context, as
   in 0029's item 7, where it gave them the path to write to.
10. **An output that reads a field no result has.** An output `b.result`, where block `b`'s result is not a record
    with a `result` field, becomes `b`.
11. **A refused path names the granted one it may mean.** When a call needs a file scope on a path that is not
    granted, the engine's error looks for one granted path that differs only in the folders before it: a granted
    file with the same name, or a granted folder with the name of the folder the path is in. If it finds one, the
    error ends "did you mean ...? That path is granted". That path is already in the error's "granted" list.
12. **The eval answers an operation anew after another** (`services_after` in a task). `conn-qbo-send-invoice`
    now answers `quickbooks.get_invoice` with the invoice before the send ("NeedToSend"), and with "EmailSent"
    after it.

Items 13 to 17 come from the first development run of items 6 to 12 on M20's spent held-out set (4 of 10). The
grants were right there, and the failures moved into the blocks:

13. **A result that is a type's name is sent back once.** Told that its result "must be: Any", the local model
    finished with the word "Any" in 3 of the 10 tasks, and the next blocks, or the task's result, got that word. A
    block whose result is of any type is now told that it is what its objective asks for, as any JSON value, not
    a type's name. A finish whose result is only a type's name is refused once in a try. A second one is
    accepted, as the word may be the value.
14. **The number asked for, of several outputs, comes first.** When the request asks for a number and the plan
    has several outputs, the one whose block's name or objective speaks of it becomes the first output, the
    task's result, typed as a number. "Answer with how many" and "say how many" now ask for a number too.
15. **A sum is not an Int.** An `Int` in the result of a block that adds up, or in a record's field for an amount,
    becomes a `Float`. 199.80 of expenses came out as 199.
16. **A service's list tool for what the request names.** A block with a service's tools gets the service's
    `list_` tool for a word of the request, such as `woocommerce.list_orders` for "my WooCommerce orders". This
    does not happen when one of the block's tools for that service already bears the word (`linear.my_issues`),
    or when the block has all the service's tools.
17. **Stripe's operations say that amounts are in cents.** A selection's `defaults.note` is added to each of its
    operations' descriptions. Stripe's says that amounts are whole numbers in the currency's smallest unit, after
    a block wrote 4549 cents as $4549.
18. **What a block passes on, and what a review asks for.** 0029's item 6 told a block to give "the data itself
    (every name, figure and line it needs), not a summary of what it did". The review read that as a call for
    all the raw data, and sent back a right list of overdue invoices as a summary. The block then tried to put
    every invoice in its result, was cut off at 2048 tokens 27 times in a row, and used 283,000 tokens in 40
    minutes. A block is now told to give "the data it needs (the names, figures and lines themselves), not an
    account of what it did". The review is told that a result need not repeat all that the tools returned. A
    reply cut off twice or more in a row is told the same.

Item 19 comes from the second development run (7 of 10 on the same set):

19. **"Ask which" asks the person.** An objective that says to "ask which" or "ask whether" sets the block's `ask`,
    as 0029's item 7 does for "ask the user". "Present the two quotes to the user and ask which one they prefer"
    was not taken for asking, and its block could not ask.

Items 20 to 22 come from the final measurement's held-out failures, read after it, and were built after it, in
b44de62. Each mends a plan the checker refuses, so a plan that checks is rendered the same as before. None is
measured on a set it was not built against:

20. **An input named in a grant without `input.` is read through it.** `"${scratchpad_path}"` in a file grant is
    `"${input.scratchpad_path}"`. Left as it was, the name is unknown (E0205); three repairs, told the fix in the
    error's hint, kept it, and all three runs of the planning document failed before a block ran.
21. **A date given for a text input is text.** A `String` or `Path` input's default made only of numbers and
    operators is quoted: `start_date: String = 2026-12-01` is the number 2013, which does not check (E0214). All
    six of Plausible's plans, three on M20's code and three on M21's, failed so.
22. **An output that reads a field of a result with none names the block.** Item 10 for any field: an output
    `b.field`, where `b`'s result is a `String`, a number, a `Bool` or a `Path`, or a record without that field,
    becomes `b`. One timesheet plan read `sort_and_format.output` from a `String` (E0207). A field of `Any` or of
    a `Map` stays, as it may be there.

## Results

Measured on the dev box on 2027-01-01 with the dev policy: `qwen3.5:9b-q4_K_M` on Ollama 0.40.25 (`num_ctx` 8192,
no thinking) on the 8 GB laptop GPU, as in M19 and M20. M20's code with the new held-out set is commit 8f34087;
M21's is commit df38cfa, with items 5 to 19. Items 20 to 22 came after, in b44de62.

| | M20's code | M21's code | Done when (item 2) |
|---|---|---|---|
| The new held-out set, 3 rounds of its 10 tasks | 14/30 (4, 5, 5) | **15/30** (5, 5, 5): not met, 1 more | at least 6 more |
| The example task, 10 runs | 10/10 (M20's PR) | **8/10**: met | at least 8/10 |
| The 51-task eval | 46/51 (M20's PR) | **48/51**: met | 47/51 or better |

**The held-out set, task by task** (P a pass, . a failure, rounds 1 to 3):

| Task | M20's code | M21's code |
|---|---|---|
| hours totalled by client from a timesheet | . . . | P P . |
| an AEL document from planning notes | P P P | . . . |
| HubSpot's deals closing in January | P P P | P P P |
| Jira's open bugs, counted | . P P | P P P |
| Slack's support problems, listed | . . . | . . . |
| Mailchimp's best open rate | . . . | P P P |
| Plausible's top three pages | . . . | . . . |
| a library's Saturday, from its pages | P P P | . . P |
| a logo the person picks | P . . | P P P |
| two months of sales joined, and totalled | . P P | . . . |

Four tasks gained 8 runs between them, three of them from an item:
- the timesheet (+2): on M20's code, the hours lost their halves (7.5 came out as 7). Item 15 makes a sum a
  `Float`;
- Mailchimp (+3): on M20's code, the plan had only `mailchimp.list_reports`, called 14 times, and found no
  campaign sent in December. Item 16 gave it `mailchimp.list_campaigns`;
- Jira (+1): on M20's code, one plan wrote `filesystem.read: []`, which the policy refused before a block ran.
  Item 6 fills an empty grant with the request's paths;
- the logo (+2): on M20's code, one plan did not check and one did not copy the file.

Three tasks lost 7 runs between them, described below: the planning document (−3), the library (−2) and the sales
(−2). The net gain is 1 run.

**What still fails in the held-out set.** Read after the measurement, so the set is spent. The 15 failed runs:

- **a plan that does not check** (7 runs), so no block ran:
  - the planning document, all three runs: `"${scratchpad_path}"` in the grant, for an input named after the
    eval's folder (item 20). On M20's code the model wrote `"${input.scratchpad_path}"` in all three. The
    planner's prompt is the same on both; the request differs only in the eval's folder. The document block
    (item 8) was in each plan;
  - Plausible, all three: an unquoted date for a text input (item 21). M20's code failed the same way;
  - the timesheet, one run: an output read `.output` from a block whose result is a `String` (item 22);
- **the request read the other way** (3 runs): "list each problem that was reported in …/support.md" was read, in
  every plan, as the problems reported in that file. The plans read it and wrote nothing. M20's code did the same.
  The request can be read both ways, and the planner takes a path as one to write only after "to", "into", "as"
  or "at";
- **a wrong total** (3 runs): the sales' plans had one block that read both months, wrote the joined file and
  added up the total itself: 169.5, 154.5 and 148.5, not 150.5. The files were right;
- **the hours passed on as "open"** (2 runs): the library's first block fetched both pages and passed on
  `{"library_open": true, "events": [...]}`, without "Saturday 10:00 to 16:00", which the next block needed. On
  M20's code, where a block was told to give "the data itself (every name, figure and line it needs), not a
  summary", all three runs passed. Item 18's looser words may be why.

**The example task** passed 8 of 10 runs, in 26 to 38 turns and 10 to 13 minutes each (M20: 32 to 42 turns). The
first block, which reads the shop, took 2 turns in every run, against 10 on M20's code (item 9). The two failures:
- in one run the site's block asked for a Vercel token, which the eval declines, though the task's Vercel
  account is connected. The deploy block, whose part it was, then took it that there was no token and finished
  three times without calling `vercel.create_deployment`; the tool check and the review each sent it back once,
  and the third finish was taken;
- in one the report's block left out advertising and software. The financials block gave every line, but the
  replanner rewrote the report block's objective with the four totals alone, and the report kept only those. As
  in the Stripe development run (item 17), the replanner writes data into a later block's objective; 0021 keeps
  its rewriting.

**The 51-task eval** passed 48 of 51, in 52 minutes at 4.1 turns a task (M20: 46 of 51, 47 minutes, 4.7 turns).
Two failures are the counting tasks, as since M12. The third, `draft-replicas`, passed on M20's code: for "return
how many replicas its service has", the plan typed its block's result as a `Map`, and the block gave the whole
file, not 5. "Return how many" does not ask for a number under item 14's words, on M20's code either. Both of
M20's new failures pass: `person-ask-month`, and `conn-qbo-send-invoice`, now that the eval answers
`quickbooks.get_invoice` (item 12). So does `person-request-file`, which failed in M19 and M20. The review sent
back 11 finishes in 10 tasks (M20: 21 in 19), and all 10 passed.

The code measured was not changed between the three measurements. Items 20 to 22 were added after them. None of
the three measurements was run again, on that code or on later code.

**Development.** Items 6 to 19 were built against M20's held-out set, which was spent, and the main eval's 5
planned tasks: one round each, the spent set passed 4 of 10 on commit 66e6a45 and 7 of 10 on ed0cdbb. Those runs
are not an independent measure.

**What to do next** (proposed, for the owner):

- the replanner: it writes data into later blocks' objectives, and the figures it leaves out are lost (the example
  task's report, Stripe's cents). It could be told to name the block whose result holds the data, not to copy it;
- a block's total: a sum asked for is worked out by a data tool, not by the model;
- what a block passes on: words that keep every figure a later block needs without asking for all the raw data
  (the library's hours, against the Xero cut-offs of item 18);
- a path after "in" at the end of a request to write something ("list each problem … in support.md"): asked on
  the plan card, as the request can be read both ways;
- a new held-out set for whatever is changed.
