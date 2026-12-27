# 0022. The Tasks screen (M13)

- Status: items 1–3 decided by the owner on 2026-12-27; the other items are proposed by the agent in M13, for
  the owner to confirm. It follows the plan's M13 ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 3, 4.8,
  4.9 and 7) and decisions 0014, 0015 and 0021. Item 2 changes decision 0014; item 4 changes what the
  engine checks when a run starts; item 16 lists what M13 does not build from the plan's text.
- Date: 2026-12-27

## Context

M13 asks for chat-style threads in which each request is a task: the plan card, live progress per block,
inline questions, file drops, folder picks, credential cards, approvals, queued messages, stop and pause,
and follow-up questions. It replaces the Assistant screen, and runs stay reachable. It is done when a task
goes from request to result without leaving the thread, in light and dark, by keyboard and with a screen
reader.

Facts that shaped the design:

- M12 built what a task needs in the engine: loop agents with `agent_turn.say`, `agent_plan`,
  `plan_revised`, the `human.*` questions with `GET /v1/runs/{id}` `questions`, messages delivered at an
  agent's next turn, pause and resume, and block outlines from `POST /v1/draft` with `blocks: true`.
- Keys reached the engine only in its environment at start (decision 0014), so saving one restarted the
  engine and stopped every run in it.
- The engine checked every scope a step needs against the policy before the run started. A run whose policy
  grants no files therefore failed at once, even when its only file step reads what `human.request_files`
  returns, so a task could not ask for a file under a policy that grants none.
- When a run stops to wait (for an answer, an approval or a pause), the engine marks the steps it has not
  finished as cancelled; only the step that asked is waiting.
- A message sent while a run waits is delivered at the first turn the resumed agent takes, in its task text
  (the store gives a turn the messages not yet delivered when it has none recorded).

## Decisions

1. **Plan, then Start** (owner). A request is planned, and nothing runs until the person presses Start on
   the plan card. Start is a real run (with the presence token); Dry run runs with mocks. Start grants
   nothing beyond the policy and what the person attached (item 6): a step whose scope the policy leaves
   out is marked "not allowed" on the card, and the run asks for it or stops there.
2. **Keys without a restart** (owner). `PUT /v1/keys/{name}` `{value}` and `DELETE /v1/keys/{name}`, both
   with the presence token, set or remove `AEL_APIKEY_<NAME>` in the running engine. The policy must
   already have `[keys.<name>]` (`409 no_key`); the value is 1 to 8,192 characters without line breaks or
   NUL, and is registered for redaction. The app still saves the key encrypted with the OS keychain and
   hands it over after saving the policy; an engine without the route (`404`) is restarted as before.
   Settings → API keys, MCP servers that sign in with a key, and the credential card all use it. This
   changes decision 0014, item 2 ("saving one restarts the engine").
3. **The cloud model for one task** (owner). The plan card offers a Claude model when an Anthropic key is
   saved and the task looks large: three blocks or more, or the local planner failed. Choosing it (a
   click) runs that task's `orchestrator` and `agent` roles on it (`POST /v1/runs` `cloud: {model}`); on a
   failed plan it plans the task again with it (`POST /v1/draft` `cloud`). The card, the run and the app's
   banner say that the task's data goes to Anthropic while it runs, and "Run it locally" takes it back. It
   is never chosen by itself. A follow-up about that task uses the same model for the `fast` role; any
   other task stays local. No key is `409 no_cloud_key`.
4. **A scope the run can be given counts at start.** The up-front check passes a step's scope when the
   run's start grants cover it, or when the person can grant it while the run runs: the workflow or one of
   its agents can call `human.request_permission` (for a scope it may grant), `human.request_files`
   (`filesystem.read`), `human.request_folder` (`filesystem.read` and `filesystem.write`) or
   `human.request_credential` (`web.request`). The call itself is still checked when it is made, and fails
   if the person did not grant it. Without this, a task that asks for a file could not start (see Context).
5. **Follow-ups are answered from the run's record.** After a task ends, the composer asks about it:
   `POST /v1/runs/{id}/ask` `{question}` (presence; `409 run_active` while it runs) sends the run's record
   (workflow, status, inputs, outputs, each step's state and result, the questions and their answers, the
   messages; each value cut to 800 characters and the outputs to 2,000, the record to 12,000) to the `fast`
   role, quoted as data with a
   rule never to follow it. The reply follows a schema: `route` `answer` (a few sentences from the record)
   or `new_task` (a request to do more, restated as one objective). The app shows the answer, or adds the
   objective as a new request in the same thread with the run's outputs as its context, which is planned
   and waits for Start. A follow-up is one model call with no tools; it changes nothing.
6. **Attachments are start grants, from the dialogs only.** Files and folders attached to a request are
   granted to that run only (`POST /v1/runs` `grants`, real runs; read-only, and a folder writable only if
   the person ticks "may write"), and again when it resumes. The main process accepts a path only if the
   person picked it in the system dialog or dropped it on the window: the preload reads a dropped `File`'s
   path with `webUtils.getPathForFile`, so the page can hand over files, never paths. The same check
   applies to the files and folder questions, which also take a drop on their card.
7. **Threads live in the app, per profile.** `tasks/threads.json` in the app's data folder (as the
   Assistant's history was), owner-only, the last 100 threads, each up to 200 entries: requests with their
   attachments, plans, run ids, messages (with the engine's sequence number) and follow-ups. The engine
   keeps the runs. The Assistant's history is moved into threads once, and the old file is kept. Reset
   deletes `tasks/`.
8. **"Do a task" plans blocks; "Build a tool" plans one workflow.** A task's request goes to the planner
   with `blocks: true` (decision 0021, item 15); a tool's as one reusable workflow, as before, with Save as
   a tool (decision 0015).
9. **What the composer writes to follows the thread.** No thread: a new task. A thread without a run: a new
   request. A run that has not ended: a message to it (`POST /v1/runs/{id}/messages`, presence). A run that
   ended: a follow-up (item 5). Enter sends and counts as the key press the presence token needs;
   Shift+Enter is a new line.
10. **The run in the thread.** Its phase is computed from the record: running; asks you something;
    waits for your approval; paused; **interrupted** (status running, but the engine no longer runs it,
    as after a crash), which Continue resumes with `force`; done, failed or stopped. Each block shows its
    agent's objective, its state, its latest line for the person, its plan checklist, the tools it used and
    an objective replanning gave it. In a waiting run, the block holding the step it waits at shows as
    waiting, and the unfinished ones as not started (see Context). Phase changes are announced in a polite
    live region.
11. **Questions and approvals are answered in the thread**, one card per question kind, each with Decline
    and a note. The credential card saves the key in Settings → API keys, adding the card's addresses to an
    existing key's (keeping its header and prefix), hands it to the engine (item 2), and answers with the
    key's name only. Approvals use the Approvals screen's decision and previews. The run page shows the
    same question cards, so runs started from the editor, packs or automations can be answered too.
12. **Messages** show "waiting for the task's next turn", then the block and turn that read them.
13. **Plan steps carry the agent's objective.** `POST /v1/compile` `steps` gives an agent step its agent's
    `objective` (as written, or as source text), and the app's run graph does the same, so a block reads
    as what it is for.
14. **`#/tasks` replaces `#/assistant`**, which now redirects. The `assistant:*` channels are replaced by
    `tasks:*`; `tools:*` stay.
15. **The PERSON.md example** now declares `filesystem.read: []`: without it, it did not check.
16. **Not built in M13:** allowing an action for one task on the plan card, so that it does not wait for
    approval each time (AGENT_PLAN 4.9: approvals stay per policy, decided in the thread); listing on the
    plan card the credentials the blocks will ask for (agents decide that while they run); revisions that
    add blocks or need more permissions.

## Consequences

- A task goes from request to result in its thread: planned, started, its questions answered, messages
  read, its result shown, and follow-ups answered or planned as new tasks.
- Saving a key no longer stops running tasks.
- A policy that grants no files still lets a task ask for one; the call is checked when it is made.
- The cloud model can reach a task's data only when the person chose it for that task.

## Results

`app/tests/e2e/tasks.spec.ts`, with a scripted model: a request planned in blocks, Start pressed with the
keyboard, the task's question answered in the thread while a message waits, the message read at the next
turn, the result, a follow-up answered from the record and one that becomes a new task, the run opened, an
old `#/assistant` link, the thread deleted; and a tool built, saved, and an old version brought back. Light
and dark screenshots of each screen are checked with axe (WCAG 2.2 A and AA). Engine:
`test_task_screen_serve.py` (keys in a running engine, start grants for one run and at resume, the cloud
model only when chosen, a run asking for a file under a policy that grants none, follow-ups) and
`test_followup.py`.
