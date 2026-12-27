# 0021. The task loop and the language (M12)

- Status: proposed by the agent in M12, for the owner to confirm. It follows the plan's M12
  ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 4.1–4.3, 4.5–4.7 and 7) and decisions 0019 and 0020;
  items 1, 2, 4, 5 and 6 differ from the plan's text, and items 9 and 15 add guards it did not have.
- Date: 2026-12-27

## Context

M12 asks for loop agents (tools found by search, a plan and a scratchpad, several reads per turn, budgets,
context management, artifacts), the `human.*` tools, messages to a running task, `loop`, `match` and tool
patterns, block outlines and replanning, `ael-ir/2`, and the task eval set. It is done when the eval set's
local results are in the PR and a run resumes after a restart in the middle of a task.

Facts that shaped the design:

- Every agent turn is already a checkpoint keyed by the role, the conversation and the schema. Whatever
  goes into the conversation must therefore be the same on resume, or the model is asked again. Results
  in checkpoints are stored as canonical JSON, with keys sorted.
- On Ollama the reply schema is the request's `format`, not part of the prompt, so widening it does not
  change the cached prompt prefix.
- In the M11 spike, qwen3.5:9b picked the right tool 0.966 of the time from the top 10 of a search, and
  about as well from 20 tools (decision 0020, item 10).
- The app reads node states through a map and run statuses through a list; an unknown state shows as
  pending, and an unknown run status as failed.

## Decisions

1. **No `tools.call` wrapper.** A tool found by `tools.search` is loaded into the agent's tools and called
   by name, like its own tools. The reply schema widens to include it, so decoding stays constrained. The
   plan (4.5) and decision 0019 (item 7) proposed `tools.call {name, args}` to keep the cached prefix
   unchanged. Calling by name has one call form for the model instead of two, the prefix is unchanged
   anyway (the found tools appear in the search's result, not in the system prompt), and the arguments
   are checked against the contract either way.
2. **Old turns are compacted mechanically, not summarised by a model.** Past `budget.context` characters
   (default 20,000, at least 4,000), the oldest turns become one line each: what the agent said, which
   tools it called, whether they worked. The latest 4 turns stay whole. It is deterministic, costs no
   model call, and needs no checkpoint of its own to come out the same on resume. The cost is detail: the
   agent is told to keep what it needs in its scratchpad. The plan (4.7) and 0019 (item 12) said
   summarised and checkpointed.
3. **Large results become artifacts.** A result over 2,500 characters is kept whole in memory; the first
   1,200 characters are shown, and `artifact.read` reads on, at most 4,000 at a time. Artifacts are
   rebuilt from the tool calls' checkpoints on resume, so they are not stored twice.
4. **Replanning rewrites objectives only.** In a workflow with `replan: <role>`, at a quiet point after a
   block finishes, the role may rewrite the objectives of blocks not started yet. It cannot add or remove
   blocks, or change their tools, permissions, inputs or order. So a revision never needs approval, and a
   block that needs more asks for it (`human.request_permission`). The plan (4.2) and 0019 (item 8) allowed
   a revision needing more, paused for the person; that waits for the plan card (M13). A failed or unusable
   replanning leaves the plan as it is (`replan_skipped`). The call is checkpointed (`replan#<n>`).
5. **`human.form` is its own tool,** instead of `human.ask` with a `form:` schema (the plan's example): one
   result type per tool, and a loop agent cannot pass a schema name as an argument. Fields have six kinds
   (text, long text, number, yes/no, date, choice).
6. **Deferred: `human.handoff`** to M15, with AEL's browser, and **keys as environment variables for
   terminal commands** to M14, with the coding tools. A credential answer in M12 names a key the person
   has saved in Settings → API keys (the engine restarts with it), as decision 0014 set up; the card for it
   is M13.
7. **The person's grants.** Files, a folder, one permission on one resource, and a key's URLs are granted
   to that run only, stored with the answer, and rebuilt from the stored answers on resume. They are the
   only way a run's permissions grow while it runs. They never cover everything (`*`), a whole drive, a
   LinkedIn address, `linkedin.post` or `computer.control`. A folder is writable only if the call asked
   and the person agreed.
8. **A question that waits is `WAITING_FOR_ANSWER`,** a new node state beside `WAITING_FOR_APPROVAL`, and the
   run is `waiting` with `pending_questions`. A pause also ends `waiting`, with nothing to answer: no new
   run status, so the app's list of statuses still holds. The app maps the new node state to "waiting",
   and says "Waiting for you" instead of "Waiting for approval", since a run now also waits for an answer
   or after a pause. Until the Tasks screen (M13) answers questions, a run waiting for an answer says so on
   its page and offers Cancel, not Resume. The run graph draws `loop` and `match`.
9. **Several calls in one turn, up to 4, only when every one only reads.** An effect is alone in its turn,
   so an approval is never one of a batch, and a failure is never hidden among others. **A turn that
   repeats the turn before** (the same calls, the same arguments, no message from the person in between)
   **is refused** without running. The first eval run showed why: in two tasks the local model wanted to
   read back a file it had no tool to read, and wrote it again for ten turns instead. Each write would have
   asked for an approval under "Approve each". The plan did not have this guard.
10. **The core set.** Following 0020 (item 10), an agent starts with the tools it names and its own four
    (`plan.update`, `scratchpad.write`, `tools.search`, `artifact.read`), and a search loads at most 8
    tools, 24 in all. A block in a block outline names at most 12. A search offers only tools the agent
    could call: scopes granted by the workflow and the agent or by the person, an allowed effect, an
    implementation to bind, and never a saved tool or a `human.*` tool.
11. **Found tools are kept as the checkpoint keeps them** (canonical JSON), so their arguments are listed
    in name order, not in the manifest's order. Otherwise a resumed run would show them differently and
    ask the model again from that turn (a test caught this).
12. **The language.**
    - `loop until COND max N { }`: `max` is required (1 to 1,000); the condition is checked after each
      pass; `previous` holds the pass before's values, typed `Any`. A loop whose condition never holds
      fails (`LimitExceeded`), as a `for each` over its limit does, instead of going on silently.
    - `match VALUE { "a", "b" => { } else => { } }`: literal cases of `String`, `Int` or `Bool`, compared
      by type and value.
    - A tool pattern (`filesystem.*`) needs the agent's own permissions (E0244), since they decide what the
      pattern gives.
    - `ask: true` gives all seven `human.*` tools.
    - Loop agents default to 50 turns, up to 1,000 with `budget.turns`.
    - The new parser errors are E0128–E0130 and the new checker errors E0244–E0248.
13. **`ael-ir/2` is written only when needed.** The compiler writes `ael-ir/1` unless the document uses a
    `loop`, a `match`, `replan`, a loop agent, a pattern or a `human.*` capability, so documents an older
    engine runs stay readable by it. The runtime reads both.
14. **Roles.** `agent`, `orchestrator` and `fast` fall back to `default` until the policy names them.
15. **Block outlines.** `ael draft --blocks` and `/v1/draft` with `blocks: true` take up to 8 blocks under a
    JSON Schema. Each block becomes a loop agent with `plan: true`, whose inputs are the task's inputs and
    its `after` blocks' results. It declares only the scopes its tools need, as `scope: ["*"]` (within
    them it has what the task grants), unless it may search; two blocks or more get
    `replan: orchestrator`. Agent permissions cannot name the task's inputs, which are checked later. A
    block may take 3 to 100 turns: in the first full eval run the planner gave a block 1 turn, which,
    since the last turn only finishes, left it no turn to call a tool, and it guessed.
16. **Terminal answers.** `ael run` and `ael resume` ask in a terminal; `ael answer` answers a stored
    question; `ael message` writes to a task. A key asked for in a terminal is read without echo and kept
    in memory for that run only. The planner's free-form prompt shows the `human.*` tools only when the
    task says it needs the person, to stay inside an 8k context.
17. **The task eval set has 42 tasks:** files 11, documents 7, data 8, the person 7 (scripted answers),
    messages 2, block outlines 4, planner-drafted blocks 3. Code, web and connector tasks come with their
    tools (M14–M17). The eval searches tools by keyword only, so it needs only the chat model on the dev
    box's 8 GB GPU.

## Consequences

- M13 can build the Tasks screen on what is here: `agent_turn.say`, `agent_plan`, `tools_loaded`,
  `question_*`, `message_delivered`, `run_paused`, `plan_revised`, `GET /v1/questions`, and the answer,
  message and pause routes.
- A task survives a restart: the turns, searches and tool calls already done are taken from their
  checkpoints.
- Not built in M12: the plan card, where the person approves a task's permissions before it starts, and the
  per-task offer of a cloud model (M13); revisions that add blocks or need more permissions.

## Results

The task eval set on the dev box, 2026-12-27, `qwen3.5:9b-q4_K_M` on Ollama, `num_ctx` 8192: **40 of 42**
(files 11/11, documents 5/7, data 8/8, the person 7/7, messages 2/2, block outlines 4/4, planner-drafted
blocks 3/3), 3.4 turns a task. The two failures are the model counting headings and words by eye. Items 9
and 15 come from the runs before this one, and the drafted blocks' 3 of 3 is on the tasks that showed those
problems. Details in [TASKS.md](../../engine/docs/TASKS.md#results-on-the-dev-box).

A run resumes after its process is killed in the middle of a task:
`test_a_task_resumes_after_its_process_is_killed` kills `ael run` while the model is answering a loop agent's
third turn, and `ael resume --force` finishes the task. The first two turns and their tool calls come from the
checkpoints; only the third turn is asked again.
