# The person in the loop (`human.*`)

A task often needs something only the person can give: a choice, a file, a folder, a permission it lacks,
an API key, or their own hands in a browser window. The eight `human.*` capabilities ask for it. They are ordinary steps in AEL, and loop agents with
`ask: true` may call them as tools.

```ael
workflow monthly_report {
  permissions { filesystem.read: [] }
  step month { use human.choose question: "Which month?" options: ["October", "November", "December"] }
  step books { use human.request_files purpose: "the month's bank statements" extensions: ["csv"] }
  step text  { use filesystem.read path: books[0].path }
  output { month = month  text = text.content }
}
```

`filesystem.read: []` names the scope and grants no path: the file the person gives is what this run may read. A workflow names every scope its steps use (until M13 this example left the block out, and it did not check).

## What can be asked

| Capability | Arguments | The step's result |
|---|---|---|
| `human.ask` | `question`, `details?`, `multiline = false` | the answer, a `String` (at most 20,000 characters) |
| `human.choose` | `question`, `options` (2 to 12, all different), `details?` | the option picked |
| `human.form` | `question`, `fields: List<FormField>` (1 to 12) | `Map<String, Any>`: each field's value, `null` for an optional field left empty |
| `human.request_files` | `purpose`, `extensions?`, `max_files = 20` (at most 100) | `List<PickedFile>` (`path`, `name`, `size`) |
| `human.request_folder` | `purpose`, `write = false`, `code = false` | `PickedFolder` (`path`, `write`, `code`?) |
| `human.request_permission` | `scope`, `resource`, `purpose` | `Bool`: granted or not |
| `human.request_credential` | `service`, `purpose`, `key`, `urls`, `help_url?` | `KeyAnswer` (`key`, `set`): never the key itself |
| `human.handoff` | `reason`, `url?` (http or https) | `HandoffAnswer` (`done`, `note`): only that the person is done |

A `FormField` has a `name` (letters, digits and `_`), a `kind` (`text`, `long_text`, `number`, `yes_no`,
`date`, `choice` with 2 to 12 `choices`), an optional `label` and `required` (default true).

`human.handoff` gives the run's browser window to the person (decision 0024). The window shows the reason,
and opens `url` first when given. The person signs in, pays or solves a check themselves, and presses Hand
back, which answers the question (with the presence token: a click in the window's bar), and the call
returns: the window is the agent's again. The agent never sees what they typed. The answer is `{"done": true}` and an optional note of at most 2,000 characters. It
grants nothing. The agent never types into a password, card or one-time code field itself.

The question is checked before anyone is asked. A `human.choose` with one option, a form with two fields of
the same name, a permission for `linkedin.post` or `computer.control`, or a credential whose `urls` include a
LinkedIn address fails the step with `BadQuestion`.

## How a run asks

- **With an asker** (an interactive `ael run` or `ael resume` in a terminal, or a test): the question is
  shown, the answer read, checked and used at once. `ael run` asks in the terminal when standard input is a
  terminal; otherwise there is nobody to ask there.
- **With a run store and no asker** (the desktop app, `ael serve`, `ael run` in a script): the question is
  stored with the run (`questions` table), the run stops as **waiting**, and other branches finish what they
  were doing. Steps with no dependency between them are asked at the same time. The run continues from its
  checkpoints once every question in its way is answered: `ael serve` resumes it by itself, and in a terminal
  `ael resume RUN` does.
- **With neither**, the step fails with `NobodyToAsk`.
- **In a dry run**, nobody is asked: the step returns a synthesized sample, like every other step.

An answer is kept with the run: a resumed or replayed run uses the stored answer and does not ask again,
unless the step's arguments changed (then it asks again). Declining (`decline`, with an optional note) fails the
step with `Declined`, and `on_failure: continue` lets the workflow go on with `null`. A loop agent reads the
failure as the tool's result and decides what to do next.

## Answering

| Where | How |
|---|---|
| Terminal, while the run runs | `ael run` asks: type the answer, a number for a choice (a choice that is not one of the options is asked again, up to three times), paths for files. An empty answer declines. |
| Terminal, later | `ael answer RUN` lists what is waiting; `ael answer RUN [NODE] --text ...`, `--choice`, `--files F...`, `--folder DIR [--write]`, `--grant` / `--deny`, `--key NAME`, `--json VALUE` (a form), or `--decline [--note]`; then `ael resume RUN`. Without NODE, the one question that the option given answers. |
| The app's Tasks screen, and the Approvals screen | `GET /v1/questions` and `GET /v1/runs/{id}` (its `questions`), then `POST /v1/runs/{id}/questions/{node}` with `{"answer": ..., "args_hash": ...}` or `{"decline": true, "note": ...}` and the presence token ([SERVE.md](SERVE.md)). |

Every answer is checked on the engine's side, the same way wherever it comes from (`ael.person.check_answer`):
a choice must be one of the options; a form's values must fit their kinds (a number, `true` or `false`, a
date as `YYYY-MM-DD`, one of the choices) and name no other field; files must exist, be files, have one of the
extensions asked for and number no more than `max_files`; a folder must exist and not be a whole drive. A bad
answer is refused (`422 bad_answer`, or the CLI's message) and the question stays open.

## What an answer grants

These grants are the only way a run's permissions grow while it runs. They are made by the person, belong to
that one run, are stored with the answer, and are rebuilt from the stored answers when the run resumes.

| Answer | Grant |
|---|---|
| files | `filesystem.read` on each file given, and nothing else |
| a folder | `filesystem.read` on it; `filesystem.write` too only if the call asked to write **and** the person agreed |
| a folder for code | `filesystem.read` and the coding scopes on it (`workspace.read`, `workspace.write`, `terminal.run`, `git.commit`; [CODE.md](CODE.md)) only if the call asked for code **and** the person agreed; never `filesystem.write`, the home folder or a whole drive |
| a permission, granted | that scope on that one resource. Never on everything (`*`), never a whole drive, never a LinkedIn address, never `linkedin.post` or `computer.control` |
| a key | `web.request` on the URLs the card named (the key itself is added by `http.request`, [decision 0014](../../docs/decisions/0014-integrations-and-triggers.md)) |

The grants widen what the run may do beyond the workflow's own `permissions`, which is the point: a task asks
for a file instead of being given a whole folder up front. They never widen the policy for other runs, and an
agent's tool search offers a found tool only if its scopes are granted by the workflow, the agent or the
person ([TASKS.md](TASKS.md)).

### Files, folders and sites attached at the start

The desktop app's Tasks screen lets the person attach files and folders to a request before it runs. The
engine checks them as it checks answers to `human.request_files` and `human.request_folder`, and grants them
the same way, from the run's start (`POST /runs` with `grants`, [SERVE.md](SERVE.md)). They are stored in the
run's launch spec and given again when it resumes. A folder attached with `"code": true` grants the coding
scopes, as a folder card answered for code does, and its `write` is ignored.

The plan card lists the sites the workflow's browser tools may act on (its `web.act` permissions,
decision 0024). Start grants them to that run (`grants.sites`), and nothing else: a site the workflow does not
list is refused (`422 bad_grants`). A site is a host or a URL pattern with a host; a wildcard may stand only
for a site's subdomains (`*.example.com`, never `*.com`), LinkedIn is refused, and a plan lists at most 20.

A workflow still names each scope its steps use. When the policy grants nothing for a scope, the run's
start check lets it through only if the person can grant it to this run: it was attached, or one of the
workflow's questions (or an agent's, with `ask: true`) can grant it by its answer. Every call is still
checked, so a scope the person has not granted is refused at the call.

## Keys

`human.request_credential` never carries a key. The person saves the key in the app (the operating system's
key store; the app hands it to the running engine, which sets `AEL_APIKEY_<NAME>` without a restart,
`PUT /keys/{name}` in [SERVE.md](SERVE.md)) and answers with the key's name only. On the Tasks screen the
credential card saves the key and answers in one step. The engine accepts the answer only if the policy has `[keys.<name>]`, the key has a value in
the engine's environment, and the key's `urls` cover every URL on the card. In a terminal, `ael run` asks for
the key without echo when the policy names it but has no value, and keeps it in memory for that run only,
masked in the log and the run store; `ael answer --key NAME` expects `AEL_APIKEY_<NAME>` to be set in the
shell, and so does the `ael resume` after it.

## Security

- Model output never answers a question: the asker is the terminal or a test, and the API needs the
  user-presence token that only the app's main process holds ([SECURITY.md](SECURITY.md)).
- A question's text, details and options come from the workflow or the agent and are shown as such; the
  app shows them as the task's words, not the app's.
- Stored questions keep arguments up to 2,000 characters each; the answer is checked against the stored
  question, and `args_hash` makes sure the person answers the question they saw.
