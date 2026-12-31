# 0028. Task reliability (M19)

- Status: items 1–5 decided by the owner on 2026-12-30. Items 6–20 are proposed by the agent in M19, for the
  owner to confirm. They follow decisions 0021 (loop agents), 0022 and 0027. Of item 4's three criteria, the
  example task and the 51-task eval are met, and the held-out set is not ("Results").
- Date: 2026-12-30

## Context

The plans end at M18. Asked what M19 should be, the owner chose task reliability: M18's example task passed 3 of
15 runs on the local model, and the 51-task eval 45 of 51.

Facts that shaped the work:

- A loop agent's finish was accepted when its result fitted the output type. In M18's runs, blocks finished
  without writing the file their objective named, and with Buy links the model made up (`/buy/1001`) next to
  the store's real `cartUrl` links.
- A block that spent its turns failed the task. The engine's step `retry` is off for agents
  (`retryable=False`), because their tools may have had effects, so nothing tried a block again.
- A model's review of a result costs a model call: on the dev box's `qwen3.5:9b`, 5 to 20 seconds a block. A 9B
  model asked whether a result meets its objective can reject a right one.

## Owner's decisions (2026-12-30)

1. **Scope: task reliability.** Retries, checks of a block's result, and measured pass rates.
2. **A retry after an act that cannot be taken back asks first.** A block that fails after an external or
   irreversible act (sent, deployed, paid) is tried again only after the person says so in the task's thread,
   with what it did listed, and the next try is told what was done. A block with no such act is tried again
   once by itself, told what went wrong.
3. **Checks: AEL's own, and also a model's review.** The agent proposed mechanical checks only and warned of
   the review's time and false rejections. The owner chose both. The review is built so that it alone cannot
   keep a block from finishing (item 11).
4. **Done when:** the example task passes at least 6 of 10 runs on the local model; a held-out set of about 10
   multi-step tasks, written first and never tuned on, passes clearly more often than on M18's code; and the
   51-task eval stays no worse than 45 of 51. All three measured.
5. **Replanning keeps rewriting objectives** (decision 0021, item 4, stands). Asked whether a revision should be
   a note added to the block's planned objective instead, after it harmed 3 of 5 baseline runs of the example
   task (item 17), the owner chose to keep rewriting, with the safeguards of item 17 only.

## The agent's proposals (for the owner to confirm)

6. **Checks inside the loop.** A finish whose result fits the output type is checked before it is accepted. A
    check that fails is the reason the finish was not accepted, given to the model in the same conversation, so
    it fixes what was found with everything it has read; the refused turn counts. Each refusal is an
    `agent_check` event (`files`, `paths`, `links`, `tools` or `review`). Checking after the block ended would lose its context.
7. **The files its objective names.** A path in the objective that did not exist when the block's first try
    started, and that the block or the person's grants may write, must exist and not be empty before the block may
    finish. Folders, versions (`1.2.3`) and links are not taken for paths. A path the block may not write is left
    alone: it is something to read, or to ask for. A later try is held to the files the first was.
8. **Links come from the tools.** A link in the result, or in text the block wrote with a tool (an argument of
    40 characters or more of a call that is not a read), is refused when its host is one that the inputs or a
    tool's results gave links on and it is neither one of those links nor the start of one. Hosts no tool spoke
    of are not checked: a block may link to sites it knows.
9. **A path in a result comes from the inputs or the tools.** A value of type `Path` in a block's result must be
    one that its inputs or a tool's results gave, or that a call which succeeded was given, or a folder that holds
    one, or inside one (`agent_check` `paths`). Relative paths are not judged, and the disk is not looked at, so
    nothing is learned of paths the task may not read. In a baseline run of the example task, the site's block
    gave as its folder a path that had lost two of the real one's parts, and the deploy block could not read it.
10. **A finish with none of its tools called is sent back once a try.** A block whose tools (other than the
    person's `human.*` tools and its own plan, notes and search) were not called before it finishes is told so,
    and to call them if the objective needs what they give, or finish again with the same result (`agent_check`
    `tools`). In 5 of 10 baseline runs of the example task, the financials block, revised to make figures up
    (item 17), finished without calling QuickBooks; this check does not depend on the review's model.
11. **The review.** A role of its own, `review`, which falls back to `agent`. It reads the objective, the result,
    a line for each call and what the block wrote, and replies `{ok, missing}` (300 tokens at most). It runs once
    a try, after the mechanical checks: when it finds something missing, the block is told what, and to finish
    again with the same result if it already meets the objective, and the next finish is not reviewed. A review
    that fails, or a reply it cannot read, accepts the finish. It is checkpointed like a turn
    (`<agent>/review<turn>`). The trade-off: on the local model a block that finishes takes 5 to 20 seconds more.
    The review is told that a tool's limit stands: when a tool said it cannot do something, the nearest thing is
    ok. In a run of the example task, the review sent back an HTML export because the objective asked for a PDF,
    which the CLI cannot make (item 20). Measured, that sentence did not stop it ("Results").
12. **A turn to fix what the last turn's check found.** A finish refused on the block's last turn gets one more
    turn, once.
    A check that refuses three finishes in a row, with no tool call that succeeded between them, ends the try
    (`LimitExceeded`), so that another try starts afresh, told why: in a held-out run, a block that the review had
    sent back emptied the file it was to write, and then finished 22 times, each refused by the files check, until
    the model server failed. The files check now says whether a file is missing or empty, and the review's
    message says to keep what was done and written.
13. **Another try.** A loop agent whose try ends without a result (`LimitExceeded`: turns, tool calls or tokens
    spent, or a conversation that even compacted is more than the role takes in) is tried again, `budget.retries` times (0 to 3, default 1; E0232). The next try is told why the last
    stopped, a line for each of its calls, and the calls with an effect that stay done, and gets the whole budget
    again. Its turns are numbered on from the last try's, so each try has its own checkpoints and a resumed run
    takes the same tries. Other failures (a denied permission, a model that is not there) are not tried again:
    another try would meet the same. A dry run is not tried again.
14. **A model call the server failed is sent again.** A 5xx or a 429 from the model server (Ollama's runner
    crashed with a CUDA error in a held-out run, which ended the block's try) is sent again after 3 seconds, then
    after 15, without holding the GPU while it waits.
15. **What asks first.** A call whose effect is `external` or `irreversible` (decision 0026's effects: a sent mail,
    a deploy, a payment, a deleted file) makes the next try ask: a `human.choose` at `<agent>/retry<n>`, "Try it
    again" or "Stop here", that lists those calls. It waits, pauses and resumes like any question. A `write`
    (a file, a draft, an issue) does not ask: it can be undone, and the next try is told it is there.
16. **The eval.** The task eval answers the retry question "Try it again", and `ael eval --set tasks` gains
    `--repeat N` (each round in its own folder, each task's passes out of N). The held-out set
    (`task_eval_heldout.json`, 10 tasks across the domains) was committed before M19's work on the loop began
    (commit 8bb6512) and its tasks are not changed to make them pass; the baseline is the same set on M18's
    code with that file added.
17. **Replanning keeps what a block is for.** In 6 of the 10 baseline runs of the example task on M18's code,
    the local model's replanning harmed the run. Five times it rewrote the financials block's objective to "skip
    querying QuickBooks due to missing connector/permissions" and make placeholder figures, and the report block's
    to use them (in two of them at least, the site's block had just asked for a permission the eval declined): no block had said
    QuickBooks was missing. Once, its rewrite of the site's objective dropped the planner's "its result's folder is
    the path of the folder that holds the site's index.html", and the deploy sent the person's folder. Within
    decision 0021 (item 4: replanning rewrites objectives; item 5 above), the role is now told to start from the
    block's objective as planned and keep all of it, every step and what its result must give; never to tell a
    block to skip its work, leave out its tools or use made-up values, nor to assume a tool or an account is
    missing. It is shown each block's
    objective as planned, with its latest revision beside it, so revisions do not pile up; and a block's checks
    hold it to its objective as planned: the files it names, and the review, which sees the revision too and is
    told a revision may add specifics but not drop what the planned objective asks.
18. **A deploy with no home page fails.** `vercel.create_deployment` given a folder with no `index.html`,
    `package.json` or `vercel.json` at its top fails, and names the folders whose `index.html` it found (up to
    three) to deploy instead. In a baseline run of the example task, the site's block and the deploy block both
    deployed the folder the person gave, whose project's page was in `<project>/public/`; the deploy went ahead
    without a home page. An error the block can act on, rather than a guess at which folder is the site.
19. **What the person sees.** A block's card in the Tasks thread shows which try it is on and why the last
    stopped, and, while it runs, the latest check that sent its finish back.
20. **A call that failed twice is refused.** The same tool with the same arguments, after two failures and no
    call that changes something succeeding since, is refused unless the person has written; the block is told to
    do it another way, or finish with what it has and say what could not be done. A command that exits with an
    error is a result, not a failure, so tests can be run again. In the run of item 11, the block then went round
    "a folder, a PDF export, a question" for 36 turns (14 PDF exports in all), until its conversation, compacted to
    a line a turn, passed the policy's 24,000 characters; the existing rule against repeats sees only the turn
    before. That failure was not tried again either: a model turn's `LimitExceeded` reached the retry as another
    kind of error. It now starts another try (item 13).

## Where M19 differs from the plans

- Neither plan has an M19; its scope is the owner's (item 1).

## Results

Measured on the dev box on 2026-12-30 with the dev policy: `qwen3.5:9b-q4_K_M` on Ollama 0.40.25 (`num_ctx` 8192,
no thinking, 24,000 characters a request at most) on the 8 GB laptop GPU. M18's code is commit 8bb6512 (`main`
and the held-out set); M19's is commit 44a8037. Later commits change only comments and docs.

| | M18's code | M19's code | Done when (item 4) |
|---|---|---|---|
| The example task, 10 runs | 3/10 | **10/10**: met | at least 6/10 |
| The held-out set, 3 rounds of its 10 tasks | 7/30 (3, 2, 2) | **8/30** (3, 3, 2): not met | clearly more |
| The 51-task eval | 45/51 (M18's PR) | **48/51**: met | 45/51 or better |

**The example task.** All 10 runs passed, in 24 to 33 turns and 8 to 12 minutes each (M18's 3 passes: 25 or 26
turns, 7 to 11 minutes). No run had a second try or a model call sent again. Replanning revised the financials
block once in each of 4 runs (M18's: twice in each of its 10), and no revision of any block spoke of skipping
QuickBooks (M18's: 15 revisions, in every run; in 5 the financials block was told to make its figures up and
did). The baseline's failures did not come back: the 5 runs harmed so (item 17), the 2 that deployed the
person's folder with the site's page two levels down (items 17, 18) and the site folder made up (item 9). No
files, paths, links or tools check sent a finish back in these runs; the review sent back two in every run, and
the failed-call rule refused 3 calls in 2 runs.

**The review, measured.** On this model the review changed few results, and costs about 10 seconds a block:

- In the example task it sent back the same two finishes in all 10 runs. The financials block's ("keep every
  figure read line by line"): in 9 runs the block finished again with the same result, in 1 it read the lines
  again and gave them as a list. The export block's, for its HTML export, asking for the PDF the CLI cannot
  make: telling the review that a tool's limit stands (item 11) did not stop it. The block then tried the PDF
  again or exported a DOCX too, and finished saying why there is no PDF. What kept it from going round, as it
  did in a run on commit 58b21db, is that the review advises once a try, and the failed-call rule (item 20): in
  one run, after two failed PDF exports, a third was refused.
- In the 51-task eval it sent back 16 finishes in 15 tasks. 14 came back with the result first given (the
  other 2 are the example task's above); 14 of the 15 tasks passed. The one it was right about
  (`person-request-file`: the agent parsed a CSV text it made up instead of the file it had asked for) still
  failed: the agent finished again with the same result, and a second finish is accepted.
- Each review took 5 to 14 seconds. The 51 tasks took 50 minutes against M18's 33, and 4.3 turns a task against
  3.5; the reviews, and the turn after each one that sends a finish back, are part of that.

The owner chose the review (item 3), and it is on by default. In the example task, what changed the result is
what keeps a run from going wrong (replanning's safeguards, the loop's rules), not a check sending a finish back:
the review changed the financials block's result in one run, and the export block's message (and a DOCX besides
the HTML) in nine. `RunOptions(review=False)` turns the review off; a policy setting for it is
not built. Whether it stays on by default is the owner's call, on these numbers.

**The 51-task eval: 48 of 51.** The failures: the two counting tasks known since M12, and `person-request-file`
above. Documents 6/8, the person 6/7, every other category all.

**The held-out set: 8 of 30, against 7 of 30.** That is not clearly more: the second criterion of item 4 is not
met, and what M19 did for the example task did not carry over to tasks it was not made for. By task, over the 3
rounds: the GitHub triage and the store's low stock passed 3 of 3 on both codes, the latest deployment 2 of 3 (1
of 3 on M18's), and the other 7 tasks 0 of 3 on both, each failing the same way every time:

- 3 never reach a loop agent, so nothing M19 changed acts on them. Every draft of the planner's blocks for
  `ho-owed-by-client` and `ho-compare-laptops` declares no permissions for its tools (E0305), and the repair does
  not add them; its plan for `ho-qbo-rent-share` takes an input named after a tool
  (`quickbooks_report_profit_and_loss`) that nothing gives.
- 4 run, and are wrong. The action items document and the team page lack what the files hold; the project's
  status is written, or not, without asking the person which project; the de-duplicated contacts give a record
  where the count is asked, and in 2 rounds the file is not written. The review sent back finishes in 3 of
  them and the tools check in 2; neither changed the outcome.

The 3 rounds took 121 minutes, against 66 on M18's code. After the final measurement the agent read these
failures, as above, to report them: the set is no longer held out, and a change made for them needs a new
held-out set to be measured.

**How it was measured, and what was seen of the held-out set.** The baseline (M18's code) ran first: the
held-out set 3 times, the example task 10 times. A first version of M19 (commit 5c2b17f) ran the held-out set
once, 1 of 10: a block refused by the files check 22 times in a row, then a model-server error that ended the
try. To find that, the agent read what those runs' loops did (their checks, refusals and errors), not what the
tasks asked; the fixes (items 12 and 14) are general, and no held-out task, check or answer was changed. That run
was stopped. A second version (commit 58b21db) passed the example task 9 of 10 times; its failure (item 20)
changed the code again, so its held-out round was stopped 4 minutes in, unread, and its 51-task eval never ran.
The final code ran the 51-task eval, then the example task 10 times, then the held-out set 3 times.
