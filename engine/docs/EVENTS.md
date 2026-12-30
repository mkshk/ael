# Run events

The runtime emits an event for everything a run does. The events are:

- written to the run store as they happen;
- shown as progress by `ael run`;
- listed by `ael inspect RUN --events`;
- streamed by `ael serve` at `GET /v1/runs/{id}/events` ([SERVE.md](SERVE.md)).

This document is their schema. It applies to engine v0.7 and IR `ael-ir/1`.

## Position

A run can execute more than once: the first run, then each resume. Every event has a position:

| Field | Type | Meaning |
|---|---|---|
| `execution` | int | 1 for the first execution, 2 for the first resume, … |
| `seq` | int | 0, 1, 2, … within that execution |
| `t_ms` | float | milliseconds since that execution started |
| `event` | string | the event name, below |

Positions are ordered by `execution`, then `seq`. A replay is a new run with its own id, so its
events start at execution 1 under that id.

## The SSE stream

`GET /v1/runs/{id}/events` sends every stored event of the run in order, then new ones as they
happen. Each runtime event is one SSE frame. The `id` is the position, and the `data` is the event
as JSON, including `execution` and `seq`:

```
id: 1.4
data: {"execution": 1, "seq": 4, "t_ms": 12.3, "event": "node_succeeded", "node": "files", "duration_ms": 2.1}
```

Runtime events use the default SSE event type (`message`). The server adds two kinds of frame of
its own:

- `: keep-alive`, a comment, after 15 seconds without events;
- `event: end` with `data: {"run_id": "…", "status": "succeeded"}`, the last frame, once the run has
  finished (`succeeded`, `failed` or `cancelled`) and nothing is executing it.

A `waiting` run keeps the stream open. When it resumes, the new execution's events follow on the
same stream.

**Resuming a stream.** To continue after a disconnect, send `Last-Event-ID: 1.4`, or ask
for `?after=1.4`. The stream then starts with the event
after that position. Nothing is lost, because the stream reads from the store.

## Events

Optional fields are marked `?`. `node` is a node path: for example `files`, `for#1[2]/text` (loop
iteration 2), `call/inner_step` (inside a sub-workflow) or `q/turn1` (an agent's turn). See
RUNTIME_SPEC.md, "Node paths". An `error` is `{type, message, step, attempt}`.

### Run

| Event | Fields |
|---|---|
| `run_started` | `run_id`, `workflow`, `ir` (the IR version), `mode` (`run`, `resume` or `replay`), `execution`, `parent_run_id`? (replays: the run being reproduced) |
| `permissions` | `workflow`, `prefix` (`""` for the top workflow, else the calling step's path and `/`), `granted`: `{scope: [values]}` after narrowing |
| `run_finished` | `status` (`succeeded`, `failed`, `cancelled` or `waiting`), `error`? |
| `run_paused` | `node` (where the pause was taken: an agent step, or the graph prefix, `""` for the top). The person asked for a pause; the run ends `waiting` with nothing to answer |

### Nodes

| Event | Fields |
|---|---|
| `node_started` | `node`, `kind` (`step`, `let`, `verify`, `if`, `foreach`, …), `call`? (steps: the capability ref, or `workflow.NAME` or `agent.NAME`) |
| `node_succeeded` | `node`, `duration_ms`?, `restored`? (`true`: taken from a checkpoint, not executed), `branch`? (`if`: the branch taken), `iterations`? (`foreach`), `attempts`? |
| `node_failed` | `node`, `error`, `duration_ms`?, `continued`? (`true`: the step is `on_failure: continue`, so the run goes on), `restored`? (a replay reproducing a recorded failure) |
| `node_retry` | `node`, `attempt` (the attempt that failed), `error`, `delay_ms` (the wait before the next attempt) |
| `node_skipped` | `node` (a branch that was not taken) |
| `node_cancelled` | `node`, `duration_ms`? |
| `loop_again` | `node` (a `loop#N`), `iteration` (the pass that just ended; its condition did not hold) |

### Approvals

| Event | Fields |
|---|---|
| `approval_requested` | `run_id`, `node`, `capability`, `effect`, `args` (long values shortened to 200 characters), `args_hash` (SHA-256 of the full canonical arguments), `reason`? (why a resumed step needs approval again) |
| `approval_pending` | `node`. Nobody can answer now. The request is stored, and the run ends `waiting` |
| `approval_granted` | `node`, `by`? (who decided), `stored`? (`true`: the decision came from the store) |
| `approval_denied` | `node`, `by`?, `stored`? |
| `approval_not_needed` | `node`, `capability`, `why` (`new_project`), `project`: a change in a project the run created went in without a click; the run's next command shows it (CODE.md) |

### The person

| Event | Fields |
|---|---|
| `question_asked` | `node`, `capability` (a `human.*` name), `request` (what the person is shown: the arguments, long strings cut to 2,000 characters, and `kind`) |
| `question_pending` | `node`. Nobody can answer now: the question is stored and the run ends `waiting` ([PERSON.md](PERSON.md)) |
| `question_answered` | `node`, `by`? (`asker`, or who answered), `stored`? (`true`: the answer came from the store), `granted`? (`{scope: [values]}` the answer grants this run) |
| `question_declined` | `node`, `by`?, `stored`? |
| `message_delivered` | `node` (the loop agent), `turn`, `seq` (the message's number in the run) |

### Agents

| Event | Fields |
|---|---|
| `agent_started` | `node`, `agent`, `role` (model role), `tools` (names), `max_turns`, `loop`? (`true`: a loop agent, [TASKS.md](TASKS.md)) |
| `agent_turn` | `node`, `turn`, `action` (`call`, `finish` or `invalid`), `tokens` (total so far), `tool`? (the tool called), `args`? (its arguments, with strings over 300 characters and lists over 10 items shortened), `problem`? (why the reply was rejected). A loop agent's turn has `say` (its line for the person) and `calls`? (`[{tool, args}]`) instead of `tool` and `args`, and `attempt` on a try after the first |
| `agent_finished` | `node`, `turns`, `tool_calls`, `tokens` |
| `agent_plan` | `node`, `turn`, `steps` (`[{step, status}]`, status `todo`, `doing`, `done` or `dropped`) |
| `agent_notes` | `node`, `turn`, `chars` (the scratchpad's length; its text is not sent) |
| `tools_loaded` | `node`, `turn`, `tools` (the names a search loaded) |
| `agent_artifact` | `node`, `artifact` (its id, such as `a1`), `chars` (a result too long to show whole) |
| `agent_compacted` | `node`, `turns` (how many of the oldest turns are now one line each) |
| `agent_check` | `node`, `turn`, `check` (`files`, `paths`, `links`, `tools` or `review`), `message` (what the agent is told to fix: a loop agent's finish that was not accepted, [TASKS.md](TASKS.md)) |
| `agent_review` | `node`, `turn`, `ok`, `missing`? (what the `review` role found missing in a finish) |
| `agent_retry` | `node`, `attempt` (the try that starts: 2 or more), `why` (why the last stopped), `asked` (`true`: it had done something that cannot be taken back, and the person said to try again) |
| `plan_revised` | `node` (the block, a step not started yet), `objective` (the new one), `why`, `by` (the `replan#N` that revised it) |
| `replan_skipped` | `node`, `error` (replanning failed or gave nothing usable; the plan stays as it was) |

### Logs

| Event | Fields |
|---|---|
| `capability_log` | `node`, `message`, and fields the implementation adds. A model call adds `role`, `model`, `input_tokens` and `output_tokens` |
| `capability_progress` | `node`, `fraction` (0 to 1, or null while it cannot be told) and `message`. A long capability (a module transcribing a recording or making a video, [modules](../../docs/modules.md)) sends at most two a second, and one more whenever its message changes |

## Compatibility

Clients must ignore events and fields they do not know. New events and new optional fields may be
added in any engine release. Renaming or removing an event or a field, or changing its meaning,
needs a new major version of this schema, recorded here.
