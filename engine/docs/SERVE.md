# `ael serve`: the engine as a local service

`ael serve` runs the engine as an HTTP API on the loopback interface. The desktop app starts it
as a child process and talks to it over HTTP and Server-Sent Events (SSE). Every engine feature the
CLI offers goes through the same code paths: the checker, the compiler, the planner, the runtime,
the run store and the policy.

It is an optional extra. The standard-library core does not import it:

```bash
pip install 'ael[serve]'
```

The extra adds Starlette and uvicorn.

Events streamed by runs are described in [EVENTS.md](EVENTS.md).

## Starting it

```
ael serve --data-dir DIR --tokens-stdin
ael serve --data-dir DIR --token-file DIR/tokens.json
```

| Option | Meaning |
|---|---|
| `--data-dir DIR` | the data root; default `$AEL_DATA_DIR`. Required |
| `--profile NAME` | the profile folder `DIR/profiles/NAME` (default `default`) |
| `--host` | `127.0.0.1` (default) or `::1`. Nothing else: the server never listens beyond loopback |
| `--port` | default `0`: a free port, reported in the ready line |
| `--store URL` | run store; default the profile's `runs.sqlite3`. With `--tokens-stdin` it can come on stdin instead (below) |
| `--tokens-stdin` | read the tokens as one JSON line on stdin, and stop when stdin closes |
| `--token-file PATH` | read the tokens from an owner-only JSON file; a missing file is created with new tokens |
| `--manifest PATH` | extra capability manifests (repeatable) |
| `--allow-origin ORIGIN` | accept requests that carry this `Origin` header (repeatable). Default: none |

When the socket is listening, the server writes one line to stdout and nothing else:

```json
{"event": "ready", "url": "http://127.0.0.1:52817", "port": 52817, "pid": 4242,
 "version": "0.7.0", "ir_version": "ael-ir/1", "profile": "default", "profile_dir": "/…/profiles/default"}
```

It stops on SIGINT or SIGTERM. With `--tokens-stdin` it also stops when stdin reaches end of file:
the desktop app keeps the pipe open, so the engine exits with the app even if the app is killed.
On shutdown, runs that are executing are cancelled. They end `cancelled` and can be resumed later.

## Tokens

There are three tokens. Each is a random string of at least 32 printable ASCII characters, and
all three differ.

| Token | Held by | Grants |
|---|---|---|
| `app` | the desktop app's main process | every endpoint |
| `editor` | the editor extension | health, capabilities, check, compile, draft; mock and dry runs; reading and cancelling the runs it started |
| `presence` | the desktop app's main process, used only when the person acts | sent as `X-AEL-Presence` next to the app token. Required to decide approvals and to change the policy |

A request authenticates with `Authorization: Bearer <app or editor token>`. The presence token is
never a bearer token.

With `--tokens-stdin`, the first line on stdin is `{"app": "…", "editor": "…", "presence": "…"}`.
It may also carry `"store": "postgresql://…"`, the run store, in place of `--store`. A
PostgreSQL URL holds a password, so the desktop app sends it this way, for the same reasons as
the tokens. Giving both `--store` and a `store` on stdin is a usage error. The store must be a
`sqlite:///` or `postgresql://` URL.

Tokens never come from the environment, the command line or the URL:

- Capabilities start child processes (the code sandbox, MCP servers), which would inherit environment variables.
- Other local users can read process arguments.
- URLs end up in logs.

The server never prints or logs a token. The token file must be owner-only on POSIX, or the server
refuses it. On Windows the file gets the access rules of its folder, so keep it under your user
profile.

## Request checks

Every request passes these checks, in order, before any route runs:

1. **Host.** It must be `127.0.0.1:PORT`, `localhost:PORT` or `[::1]:PORT`, with the server's own port.
   Anything else gets `403 bad_host`, including a missing or repeated Host header. This defeats DNS
   rebinding: a web page that points its own host name at 127.0.0.1 still sends its own name.
2. **Origin.** A request with an `Origin` header that is not on the `--allow-origin` list gets
   `403 bad_origin`. The list is empty by default, so no web page can use the API from a browser.
   The server sends no CORS headers, so browsers block cross-origin reads in any case.
3. **Token.** A missing or unknown bearer token gets `401 unauthorized`. A valid token that is not
   enough for the endpoint gets `403 forbidden`, or `403 presence_required`.
4. **Body.** A body must have a `Content-Length` (`411` otherwise) of at most 4 MiB (`413`). The app's
   answers to desktop jobs (`POST /v1/desktop/jobs/{id}`, a printed PDF as base64) may be up to 48 MiB.
   JSON bodies must be objects. Unknown fields and explicit `null` values are refused with `400`.

Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and a `Content-Security-Policy` that allows nothing. It carries no
`Server` header.

uvicorn runs with HTTP/1.1 (h11) only, no websockets, no access log, and no trust in
`X-Forwarded-*` headers.

## Errors

Errors are JSON:

```json
{"error": {"status": 409, "code": "args_changed", "message": "…"}}
```

`code` is stable, so clients can match on it. `message` is meant for people. Some errors add
fields. For example, a compile error adds `"ok": false` and `"diagnostics": […]`.

## The profile

```
DIR/profiles/NAME/
    ael.toml          the profile's policy; created deny-all if missing. Relative paths are relative to this folder
    runs.sqlite3      the run store, unless --store names another
    runs.sqlite3.copied  when another store is used: records that the runs above were copied into it
    work/             the working directory of real runs that name none
    runs/<id>.json    how each run was launched (mode, mocks, who started it), so it can be resumed as it began
    tools/            saved tools: <name>.ael (the source) and <name>.json (version, ui, when it was saved)
    tools/history/<name>/  the 20 versions of each tool before its current one (<version>.ael and .json)
    packs/<id>/       installed packs (docs/PACKS.md), each checked against its manifest's hashes before it runs
    .ael/tables.sqlite3  the local tables of table.* (the Packs screen's tables)
    memory.sqlite3    the memory index, next to a SQLite run store (with PostgreSQL it is in that database)
    memory/watch/     progress of each watched folder (which files were indexed, with what content)
    .ael/mcp/         synced MCP manifests (`ael mcp sync --policy DIR/profiles/NAME/ael.toml`)
    .ael/tools-index.sqlite3  the tool index (TOOLS.md): derived from the contracts, rebuilt when missing, not backed up
```

Folders and files are created owner-only on POSIX. The policy is the only place permissions come
from, as for the CLI. See [SECURITY.md](SECURITY.md).

`ael profile backup`, `ael profile restore` and `ael profile inspect` write, put back and check one
archive of a profile, with its runs and memory from whichever store it uses and without secrets.
The desktop app's Settings → Backups runs them ([docs/backups.md](../../docs/backups.md)). Restore
needs the server stopped.

The optional modules that the desktop app installs are in `DIR/modules/`, shared by every profile ("Modules"
below).

When the server starts with another run store than the profile's `runs.sqlite3` (the desktop
app's PostgreSQL), it copies the runs in that file into the store before it listens. The copy
covers each run with its nodes, events and approvals. Runs the store already has
are left alone, so copying twice changes nothing. The file stays as it was, as a backup. The
marker `runs.sqlite3.copied` records the copy, and the copy runs again only if the file changed
since. That happens when the app fell back to SQLite for a session, for instance because
PostgreSQL would not start.

## Endpoints

All paths start with `/v1`. "app" means the app token; "app + presence" adds `X-AEL-Presence`;
"both" means the app or the editor token.

### Engine and contracts

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /health` | both | | `{ok, version, ir_version, pid, profile, role}` |
| `GET /capabilities?category=` | both | | `{capabilities: [contract, …]}`: the built-in contracts, `--manifest` files, synced MCP manifests and saved tools. Each has its `ui` and `requirements` when it declares them, and a `status`: `{state, reasons}`, where `state` is `ready`, `needs_setup` or `unsupported` (CAPABILITIES.md, "Readiness"); saved tools have `"tool": true`. `category` keeps those whose `ui.category` matches; an unknown category is `400 bad_query` |
| `GET /capabilities/search?q=&limit=&domain=&verb=&effect=&source=&ready=` | both | | `{query, mode, results: [hit, …]}`, the tools that fit `q`, best first (TOOLS.md). `mode` is `hybrid` (by words and meaning), `keyword` (by words: no embed role, no embeddings yet, or the model server is away) or `list` (no `q`: the filtered tools by name). Each hit is `{name, version, title, summary, category, icon, domain, verb, effect, source, score, matched, status}`; `matched` says which rankings found it (`keyword`, `meaning`). `limit` is 1 to 100 (20); `domain`, `verb`, `effect` and `source` take one value or several, repeated or comma-separated; `ready=1` keeps only tools whose `status` is `ready`. `q` is at most 500 characters. Anything else is `400 bad_query` |
| `GET /capabilities/index` | both | | `{tools, by_source, model, embedded, synced_at, embedding: {state, error, model}}`: the index, synced with the registry; `embedding.state` is `off` (no embed role), `idle`, `running`, `done` or `failed` |
| `POST /capabilities/index` | app | | the same, after starting to embed what the index lacks, even if the last attempt failed |
| `GET /capabilities/{name}` | both | | one contract, with `ui`, `requirements`, `catalog` and `status`; `name` may carry a pin, e.g. `filesystem.scan@1` |
| `POST /check` | both | `{source, syntax_only?}` | `{ok, diagnostics}`, the same JSON as `ael check --json` (below) |
| `POST /compile` | both | `{source}` | `{ok, ir, plan: {workflow: text}, steps: {workflow: [step, …]}, diagnostics}`; `422 invalid_source` with `diagnostics` |
| `POST /draft` | both; presence for `cloud` | `{objective, context?, role?, repairs?, think?, policy_hint?, blocks?, cloud?}` | an SSE stream, below |
| `GET /doctor?ollama=URL` | app | | the machine report of `ael doctor --json` ([DOCTOR.md](DOCTOR.md)) for the data folder. `ollama` (up to 4, repeatable) adds Ollama servers to look for, as `--ollama` does. Takes a second or two |

The search syncs the tool index with the registry (built-in contracts, `--manifest` files, synced MCP
manifests and saved tools) when that changed, and starts embedding what the index lacks with the policy's
`embed` role in a background thread. A search does not wait for it. After a failed attempt the next starts
after five minutes, or at `POST /capabilities/index`. A broken policy file leaves search by words.

`steps` is the plan as data, for the plan card on the app's Tasks screen. Each step is `{id, call, kind,
effect, description, needs, approval}`; a step that calls an agent (`kind` `agent`, a task's block) also has
the agent's `objective`, as source text unless the source fixes it. `needs` lists the permissions the step uses: `{scope, target,
literal, granted}`. `target` is the argument's expression as source text, or `null` for a scope
with no target. `literal` is its value when the source fixes it, else `null`. `granted` compares
the need with the profile's policy: `granted`, `missing`, or `depends` when the target is computed
while the run runs and the policy grants the scope for some targets. `approval` is whether the
policy will pause the step for an approval. With a broken policy file, `granted` and `approval`
are `null`. The marks are a preview: the runtime checks every call again.

Each diagnostic is `{code, severity, message, line, col, end_line, end_col, hint}`. `severity` is
`error` or `warning`; `code` is stable (`E0301`, `W0202`, ...). Lines and columns are 1-based and
the end is exclusive. All four are 0 for a problem that has no place in the source. `hint` is a
suggestion or `null`.

`/draft` uses the model roles in the profile's policy: `planner` if there is one, else `default`,
unless `role` names another. It answers `409 no_models` without a `[models]` section. The stream has
these frames:

- `event: started` with `{model, role}`;
- one `event: attempt` per draft or repair, as in `ael draft --json`;
- then `event: result` with the full draft result, or `event: error` with `{type, message}`.

With `blocks: true` the task is planned as blocks, loop agents with replanning between them, as
`ael draft --blocks` does ([TASKS.md](TASKS.md)); its attempts have `mode: "blocks"`.

`cloud: {"model": ...}` drafts this one task on the person's cloud model instead (below, "The cloud model
for one task"): the drafting role, and only it, uses that model for this request. `started` names it.

The model call runs in a worker thread. If the client disconnects, that call still finishes, and
its result is discarded. Nothing the planner writes is run: running is a separate request.

### Saved tools

A saved tool is a workflow offered as a capability, `tool.<name>`. See
[CAPABILITIES.md](CAPABILITIES.md#saved-tools) and the design in [IR.md](IR.md#workflows-as-capabilities-saved-tools).

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /tools` | both | | `{tools: [tool, …]}` by name |
| `GET /tools/{name}` | both | | one tool, with its `source`; `404 no_tool` |
| `POST /tools` | app | `{name, source, version?, ui?}` | `201` when new, `200` when it replaced a tool of that name: the tool, plus `warnings`; `422 invalid_tool` with `diagnostics` |
| `DELETE /tools/{name}` | app | | `{name, deleted: true}`; `404 no_tool` |
| `POST /tools/plan` | both | `{name, source, ui?}` | what saving would do: `{name, version, previous, change}`, without saving; `422 invalid_tool` |
| `GET /tools/{name}/versions` | both | | `{name, versions: [{version, updated, current}]}`, newest first |
| `GET /tools/{name}/versions/{version}` | both | | `{name, version, source, ui, updated}`; `404 no_version` |
| `POST /tools/{name}/restore` | app | `{version}` | saves that version's source as the newest version: the tool, plus `restored` |

A tool is `{name, ref, version, ui, updated, ok, contract, problems}`. `contract` is the derived
contract, as `GET /capabilities/tool.<name>` gives it. A tool file that no longer compiles stays
listed with `ok: false`, `contract: null` and its `problems`, as diagnostics. This can happen after
an MCP manifest it used went away, or after someone edited the file by hand. Callers cannot use it
until it is fixed.

- `name`: 1–64 lower-case letters, digits or `_`, starting with a letter.
- `version` defaults to `1.0.0` for a new tool. Saving a tool again without `version` gives it the
  next version from what changed (decision 0015, item 12). `change` says which:
  - `major`: an input was removed, an input's type changed, an input became required, the output
    changed in a way callers notice, or the tool needs more permissions or a stronger effect;
  - `minor`: an optional input or an output field was added, a required input became optional, or
    the tool needs fewer permissions or a weaker effect;
  - `patch`: only the source changed (a description, a prompt, a step);
  - `same`: nothing changed, and the version stays.
- The 20 versions before the current one are kept. Restoring one saves it as a new version, so
  versions only go up.
- `ui` takes the manifest `ui` keys. `category` defaults to `tools`.

Saving compiles the tool against the other contracts and every other saved tool. Nothing is written
when it has errors. The editor token can read tools but not change them.

Runs that used a tool carry their own copy of it in their IR. Editing or deleting a tool never
changes a stored run, its resume or its replay.

### Runs

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `POST /runs` | app; editor for `mock`, `dry_run`; presence for `grants` and `cloud` | `{source`, `ir`, `tool_ref` or `pack, workflow?, inputs?, mode?, mocks?, workdir?, grants?, cloud?}` | `202 {run_id, mode, workflow}` once the run has started |
| `GET /runs?limit=50` | app; editor sees its own | | `{runs: […]}`, newest first, with `launch_mode`, `creator`, `active`, `pending_approvals`, `pending_questions`, and `pack` (the pack's id, or `null`) |
| `GET /runs/{id}?ir=1` | app; editor its own | | `{run, launch, active, nodes, approvals, questions, messages}`; the IR only with `ir=1` |
| `GET /runs/{id}/events` | app; editor its own | | SSE: every stored event, then live ones ([EVENTS.md](EVENTS.md)) |
| `POST /runs/{id}/approvals/{node}` | app + presence | `{decision: approve or deny, args_hash, resume?}` | `{run_id, node, decision, resumed}` |
| `POST /runs/{id}/questions/{node}` | app + presence | `{answer, args_hash, resume?}` or `{decline: true, note?, args_hash}` | `{run_id, node, status: answered or declined, resumed}` |
| `POST /runs/{id}/messages` | app + presence | `{text, to?}` (1 to 4,000 characters; `to`: one agent step) | `202 {run_id, seq, status: "queued"}` |
| `POST /runs/{id}/ask` | app + presence | `{question}` (1 to 2,000 characters) | `{run_id, route: answer or new_task, answer, model, role}`, below |
| `POST /runs/{id}/pause` | app | | `202 {run_id, status: "pausing"}` |
| `POST /runs/{id}/resume` | app | `{force?}` | `202 {run_id}` |
| `POST /runs/{id}/cancel` | app; editor its own | | `{run_id, status}` |
| `POST /runs/{id}/replay` | app | | the replay report, as `ael replay --json` |
| `GET /approvals` | app | | `{approvals: […]}`: every pending request, for an inbox |
| `GET /questions` | app | | `{questions: […]}`: every question waiting for the person, except those of cancelled runs |

**Modes** (`mode`, default `run`):

| Mode | Implementations | Policy | Working directory |
|---|---|---|---|
| `run` | the real ones, with `mocks` (if given) replacing some | the profile's `ael.toml`; guarded effects pause for approval | `workdir`, or the profile's `work/` |
| `mock` | only `mocks` (required); a capability without a mock fails with `ImplementationMissing` | every scope, no approvals, no model roles | none: nothing real is touched |
| `dry_run` | synthesized samples for every capability, as `ael run --dry-run` | every scope, no approvals | none |

A `run` takes `source` or `tool_ref`. The server compiles source against its own installed
contracts and saved tools. `tool_ref` (`tool.name`, optionally pinned: `tool.name@1`) runs a saved
tool on its own, from the IR the server compiled when it loaded the tool; `404 no_tool` if no saved
tool that compiles matches. IR from a client is accepted for `mock` and `dry_run`, where nothing real
is called. The reason: an IR
document carries capability contracts and per-step effects and requirements that the runtime
trusts, so client IR could relabel an effect or drop a requirement.

`pack` names an installed pack (below). The server compiles the pack's own file, and its prompt
files fill the inputs the request leaves out. A real run of a pack's workflow gets **only the
pack's grant** (`[packs.<id>]`), never the profile's `[permissions]`; approvals stay the
profile's. It answers `409 pack_not_granted` without a grant, and `409 pack_changed` when the
installed files no longer match the manifest the grant was given for. A run started under one
grant is not resumed under another: after the pack is granted again, resuming answers
`409 pack_changed`. A pack's workflow cannot take `workdir`. `422 which_workflow` asks for
`workflow` when the pack has several.

`workdir` must be an existing directory, given as an absolute path. Only real runs started with the
app token may set it. Relative paths in workflows resolve against it. A workdir never widens the
policy, which resolves its own relative paths against the profile folder.

The server makes the run id. `POST /runs` returns once the run has started (`run_started` is
stored). Input errors end the run as `failed` with an `InputError`; they are not request errors.

**Approvals.** When a real run reaches an effect the policy guards, the runtime stores an approval
request and the run ends `waiting`. `GET /approvals` (or `GET /runs/{id}`) shows the request with
its arguments and `args_hash`. Deciding needs the presence token and the `args_hash` of the
request that was shown:

| Answer | When |
|---|---|
| `200` | decided. With `resume` (the default) and nothing else pending, the run resumes at once and `resumed` is `true`. A denial resumes too, so the run ends `failed` with `ApprovalDenied` at that step |
| `404 no_approval` | the run has no request for that node |
| `409 already_decided` | the request is no longer pending |
| `409 args_changed` | the request is now for different arguments: review it again |

The decision is recorded as `decided_by: "app-user"`. The check and the write happen in one SQL
statement, so a decision can never apply to arguments the person did not see.

**Questions** ([PERSON.md](PERSON.md)). A `human.*` step with nobody to ask stores its question and
the run ends `waiting`. `GET /questions` and `GET /runs/{id}` show it with `capability`, `request`
(what to show the person) and `args_hash`. Answering needs the presence token and that `args_hash`.
The answer is checked as in PERSON.md, "Answering":

| Answer | When |
|---|---|
| `200` | answered or declined. With `resume` (the default) and nothing else to answer or approve, the run resumes at once |
| `400 bad_field` | neither `answer` nor `decline: true`, or a `note` that is not a string or is over 2,000 characters |
| `404 no_question` | the run has no question at that node |
| `409 already_answered` | the question is no longer pending, or was answered meanwhile |
| `409 args_changed` | the question is now for other arguments: show it again |
| `422 bad_answer` | the answer does not fit the question: the message says why, for the person |

**Messages** go to a run that has not finished (`409 finished` otherwise). They are stored as written
(with secrets masked) and delivered at the next turn of a loop agent ([TASKS.md](TASKS.md)). A message
instructs the agent, so it needs the presence token, as an approval does.

**Files and folders attached to a request** (`grants`, real runs only). The desktop app's Tasks screen
lets the person attach files and folders to what they ask for; the app sends them as
`{"files": [path, …], "folders": [{"path", "write"}, …]}`, at most 100 files and 10 folders. The
engine checks them as it checks the answers to `human.request_files` and `human.request_folder`
(PERSON.md): each file and folder must exist, a relative path resolves against the run's `workdir`
(or the profile's `work/`), and a whole drive cannot be given. A list that does not pass is
`422 bad_grants` with the reason. The run may then read those files, and read (and with `write`, write)
inside those folders. The grant belongs to that run only, is stored in its launch spec (`launch.grants`),
is given again when the run resumes, and is logged as a `person_grants` event with `at: "start"`. It
needs the presence token: only the person attaches files. A dry run touches nothing, so `grants` with
`mode` other than `run` is `400`.

**Documents attached to a request** (`grants.documents`, decision 0025). The person may also attach
AEL's documents: `"documents": [id, …]`, at most 20. Each must exist (`422 bad_grants` "no document
…" otherwise). The run may read and change them as freely as the ones it creates; it asks before it
reads or changes any other document, and a delete always asks. Like the files, this is the run's only
and is given again when it resumes.

A workflow still names the scopes it uses (`permissions { filesystem.read: [] }` names a scope and grants
no path). At its start the runtime checks that the policy can allow each one. A scope the policy grants
nothing for no longer stops the run there when the person can grant it to this run: one that was
attached, or one a question in the workflow can grant by its answer (`human.request_files`,
`human.request_folder`, `human.request_credential`, `human.request_permission`, also when an agent with
`ask: true` asks it). Every call is still checked against the policy and the person's grants.

**The cloud model for one task** (`cloud: {"model": ...}`, real runs only). On the Tasks screen's plan
card the person may choose to run one task on their cloud model. The model is one of
`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` or `claude-fable-5-2` (`400` otherwise).
That task's `orchestrator` and `agent` roles then use it, through the Anthropic API with the key in
`AEL_KEY_ANTHROPIC`; every other role keeps the policy's. It needs the presence token, and answers
`409 no_cloud_key` while no Anthropic key is set. The policy file is not changed, so no other run is
affected. The choice is stored in the run's launch spec (`launch.cloud: {model, roles}`) and used again
when the run resumes. `GET /models` does not list it: the app shows its banner from the run's launch spec.

**Follow-ups.** `POST /runs/{id}/ask` answers a question about a run that has ended
(`409 run_active` while it runs, waits or pauses: send it a message instead). One model call, with the
`fast` role (falling back to `default`), reads the run record: workflow, status, inputs, outputs, error,
each step's state and result or error, the questions asked and their answers, and the messages sent. The
record is cut to 12,000 characters, with each value cut to 800 characters. The record is quoted as data,
and the reply must fit a JSON Schema: `route` is `answer` (a question about the run, answered from the
record) or `new_task` (a request to do more, restated as one objective, which the app drafts as a new
plan). No tool is offered and nothing is run. A run that used the cloud model asks the same model, and
answers `409 no_cloud_key` if the key has been removed since. A model that cannot be reached is
`502 model_error`; a reply outside the schema is `502 bad_reply`. It needs the presence token.

**Pause** asks an executing run to stop at its next quiet point (`409 not_active` if this server is not
executing it); it ends `waiting`, and `POST /runs/{id}/resume` continues it.

**Resume.** `POST /runs/{id}/resume` continues a `failed`, `cancelled` or `waiting` run from its
checkpoints, with the implementations and mocks it was launched with. It answers `409 active` when
the run is executing and `409 not_resumable` when it succeeded or is a replay. A run marked
`running` that this server is not executing (its process died) answers `409 marked_running`; resume
it with `{"force": true}` only if no other process runs it.

**Cancel** stops an executing run, or ends a `waiting` one (the desktop app's Stop for computer use
cancels the runs it stopped). It ends `cancelled`, and its checkpoints stay, so it can be resumed. A
cancelled run's pending approvals are no longer listed by `GET /approvals`; a resume reaches them and
waits for them again.

### Policy and models

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /policy` | app | | `{path, text, describe, problem, memory: {watch}}`; `problem` names an error in the file, if any, and `memory.watch` lists its watched folders |
| `PUT /policy` | app + presence | `{text}` | `{path, describe}`; `422 bad_policy` if the TOML or the policy is invalid |
| `GET /models?check=1` | app | | `{roles: [{name, model, provider, url, describe, remote, available?, problem?}], allow_remote, remote}` |
| `PUT /keys/{name}` | app + presence | `{value}` (1 to 8,192 characters, one line) | `{name, set: true}` |
| `DELETE /keys/{name}` | app + presence | | `{name, set: false}` |

`PUT /policy` validates the whole text as `ael.toml` before it writes anything. It then replaces the
file atomically, owner-only. Runs that are executing keep the policy they started with.
`?check=1` asks each model server for its model list. No model is loaded by asking.
`remote` names the roles that may send data off this machine: their server is outside it and private
networks, and the policy allows it (`allow_remote`, for the role or in `[models]`). The desktop app shows
its "data leaves this machine" banner while the list is not empty.

`PUT /keys/{name}` hands an API key the person has just saved to the running engine, so a run waiting
on a credential card can go on without a restart. The policy must already have `[keys.<name>]`, which
says where the key may be sent (`409 no_key` otherwise; save the policy first). The engine keeps the
value in its environment as `AEL_APIKEY_<NAME>` and masks it in everything it stores and logs. It is not
written to disk: the app keeps keys in the operating system's key store and passes them again when it
next starts the engine. `DELETE /keys/{name}` drops it from the running engine. Both need the presence
token.

### Memory

The memory index (CAPABILITIES.md, "Memory") and the policy's watched folders. Every endpoint needs
the app token, because memories hold the person's documents and what agents kept. Watched folders
are not changed here: they are `[[memory.watch]]` tables in the policy, changed only through
`PUT /policy` with the user-presence token.

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /memory` | app | | `{available, error, backend, collections, watches, watch_error}` |
| `GET /memory/collections/{name}?offset&limit&source` | app | | `{collection, items, offset, sources}`; `limit` is at most 500 |
| `DELETE /memory/collections/{name}` | app | | `{collection, deleted: true}` |
| `POST /memory/collections/{name}/search` | app | `{query, top_k?, source?}` | `{collection, hits}`; `top_k` 1 to 100 (default 10), a query of at most 2000 characters |
| `POST /memory/collections/{name}/delete` | app | `{ids}` or `{source}` | `{collection, deleted}` |
| `PUT /memory/collections/{name}/items/{id}` | app | `{text}` | the item, embedded again with the `embed` role |

- `backend` is `sqlite` or `postgres`. When the index could not be opened (for instance PostgreSQL without pgvector), `available` is false, `error` says why, and the other endpoints answer `503 MemoryUnavailable`.
- Each collection is `{name, model, dimensions, count, created_ms, updated_ms, agent}`; `agent` names the agent for `agent.<name>` collections.
- Each watch is `{folder, collection, pattern, recursive, key, state, error, files, pending, last_scan_ms, problems}`. `files` counts files by status (`indexed`, `skipped`, `failed`), `pending` is the number still to read, and `problems` lists up to 20 failed files with the reason. `watch_error` reports a policy file that cannot be read; the watches keep their last state until it is fixed.
- Items are `{id, text, source, metadata, created_ms, updated_ms}`, newest first, without vectors.
- Errors: `400 InvalidCollection` or `InvalidItem`, `404 no_collection` or `no_item`, `409 EmbeddingModelChanged` (the policy's embed model is not the one the collection was built with) or `ModelUnavailable`, `502 ModelError`.

**Watched folders.** While it runs, the server polls each watched folder every 5 seconds. It
indexes a file once it has not been modified for 2 seconds: it extracts the text,
chunks it (1500 characters, 200 overlapping) and embeds the chunks, with the file's path as their
source, replacing the file's older chunks. It reads at most 50 files per poll. A file that is
deleted has its items deleted. A folder that is missing (an unplugged drive) deletes nothing and
is reported until it is back. A file that cannot be indexed now, because the embed model or its
server is not available, waits and is tried again; a file that fails for its own reasons is not
tried again until it changes. Each watch keeps its progress in `memory/watch/`, which is
forgotten when the watch leaves the policy. A folder watched again is read again, but chunks that
are unchanged are not embedded again, and the items of files deleted in the meantime go. If the
collection of a watched folder is deleted, the folder is indexed again. These are not runs:
nothing appears in `GET /runs`.

### Rendering pages in the desktop app

When the desktop app starts `ael serve`, it sets `AEL_APP_RENDERER=1` and renders `browser.fetch`
pages in its own Chromium (docs/decisions/0011). The app follows a job stream; for every request
of the page it asks the call's gate, which applies the rules of `web.fetch` (SECURITY.md, "The
browser"); then it sends the page back. Every endpoint needs the app token.

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /browser/jobs` | app | | a server-sent event stream: `event: job` with `{id, gate, url, timeout_ms, max_bytes, wait_until, user_agent, allow_private}`, and a keep-alive comment every 15 s |
| `POST /browser/gate` | app | `{gate, url, method, navigation?}` | `{allow: true}`, or `{allow: false, reason}` |
| `POST /browser/jobs/{id}` | app | `{final_url, status, title, text, truncated, blocked, blocked_count}`, or `{error: {code, message}}` | `{ok: true}` |

- One app connection at a time: a newer one replaces the older, and jobs still waiting move to it.
  A job that was sent to a connection that closes fails (`FetchFailed`, retryable).
- A gate id is random and exists only while its `browser.fetch` call runs; afterwards the gate
  answers `{allow: false}` and the job's endpoint `404 no_job`.
- `error.code` is `blocked` (the page itself was refused: `PermissionDenied`), `timeout`,
  `load_failed` or `gone` (`FetchFailed`).
- What the app sends back is checked like any input: the final URL must still be granted, a
  non-2xx status fails as `HTTPError`, and the text is cut to the policy's `browser.max_bytes`.
- With `AEL_APP_RENDERER=1`, a call waits up to 15 s for the app to connect (after an engine
  restart) and never falls back to Playwright. Without it, `browser.fetch` uses Playwright unless an
  app is connected.
- When the engine stops (stdin closed, SIGTERM or Ctrl+C), it ends the job stream first. The stream
  never ends by itself, and the server would otherwise wait out its 5 s graceful timeout at every
  stop and restart.

### Computer use in the desktop app

When the desktop app starts `ael serve`, it sets `AEL_APP_COMPUTER=1` and does the `computer.*`
capabilities' work (docs/decisions/0012, SECURITY.md, "Computer use"). The app follows a job
stream like the page renderer's, with the same rules: one connection at a time, and a job sent to
a connection that closes fails (`ComputerUnavailable`, retryable). Every endpoint needs the app
token.

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /computer/jobs` | app | | a server-sent event stream: `event: job` with `{id, op, run_id, ...}`, and a keep-alive comment every 15 s |
| `POST /computer/jobs/{id}` | app | the answer, or `{error: {code, message}}` | `{ok: true}` |
| `POST /computer/status` | app | `{backend, accessibility, accessibility_note, permissions, note, error, platform, size}` | `{ok: true}` |

The jobs:
- `observe` (`scope`, `tree`, `image`, `display`): the app in front, its accessibility tree and a
  screenshot of one display that the app keeps, and with `image` the screenshot scaled to that size
  too, for the vision role. The answer's `screen` has the display's `x`, `y` and number, and
  `displays` lists them all (decision 0024);
- `target` (`x`, `y`, `scope`): who is at a point, or with no point who has the keyboard;
- `act` (`action`, `expect`, `scope`): one click, typing, key combination or scroll, or `open` with
  an `app` id from `apps`;
- `apps` (`query`): the installed apps that a name picks, best first;
- `clipboard` (`action` `read` or `write`, `text`): needs no session, as the engine asks the person
  for each one; a read answers `{text, truncated}`, or `password` when a password manager marked it;
- `end`: the run is over, and so is its session (no answer).

On Wayland (`backend: "wayland"`), the app's first job of a session makes the desktop ask the person
to share a window, and every screenshot is of that window alone.

`scope` holds the run's `computer.control` grant and the policy's deny lists, which the app's
helper checks again when it acts. The engine checks every field of an answer before it uses it.
`error.code` is `protected`, `password`, `denied` or `outside` (`PermissionDenied`), `changed`
(`TargetChanged`), `no_session` or `expired` (`SessionEnded`), `stopped` (`Stopped`),
`off_screen` or `bad_request` (`InputError`), or `permission`, `unsupported`, `failed` or `gone`
(`ComputerUnavailable`).

The app posts its helper's status when the engine starts; the Tools roster reads it (the backend,
whether accessibility is on, and on macOS whether Accessibility and Screen Recording are granted).
A run's session is an approval of its own, capability `computer.session`, path
`<node>@session<n>`, with the preview `{session: {apps, minutes, first}}`.

### Browser windows in the desktop app

When the desktop app starts `ael serve`, it does the `browser.*` tools' work in a window per run
(decision 0024, SECURITY.md, "Browser windows for tasks"). The app follows a job stream like the
computer-use one, with the same rules. Every endpoint needs the app token.

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /v1/browsing/jobs` | app | | a server-sent event stream of `job` events `{id, op, run_id, rules, ...}`, and the notices `handoff` and `end` |
| `POST /v1/browsing/jobs/{id}` | app | the step's result, or `{error: {code, message}}` | `{ok: true}` |
| `POST /v1/browsing/gate` | app | `{gate, url, method}` | `{allow, reason}`: the run's rules on one navigation |

Every job carries the run's `rules`: `gate` (the id to ask with, which exists only while the run has a
window), `cookie_hosts` (where cookies may go), `private_hosts` and `denied_hosts`. The ops are
`navigate`, `history`, `snapshot`, `read`, `inspect` (an element's facts, for the risk check), `act` (click,
type, fill, select, check, press, hover, scroll or upload, refused when the element no longer matches
`expect`), `wait`, `tabs`, `switch_tab`, `close_tab`, `close`, `screenshot` and `download` (into a folder the
engine made, which the engine then moves to the step's path). The notices: `handoff` (`node`, `args_hash`,
`reason`, `url`), when the run asks the person to take the window, and `end`, when the run is over and its
window closes. The person's Hand back answers the handoff question with the presence token
(`POST /v1/runs/{id}/questions/{node}`). `error.code` is `not_found`, `no_window`, `no_tab` or
`not_editable` (`InputError`), `changed` (`TargetChanged`), `blocked` or `refused` (`PermissionDenied`),
`taken_over` (`TakenOver`), `timeout` (`Timeout`), `closed` (`BrowserClosed`), `failed` (`BrowserFailed`),
or `gone` or `unsupported` (`BrowserUnavailable`).

### Accounts and mail in the desktop app

For mail, calendars and contacts in the person's accounts (decision 0013). Every endpoint needs the
app token; the editor server's cannot reach them.

| Method and path | What it does |
|---|---|
| `GET /v1/accounts/jobs` | A server-sent event stream of `job` events, `{"id", "op": "token", "account", "kind", "fresh"}`, which the app follows (`fresh`: the provider refused the last token, so refresh it). The app answers each with an access token for a Google or Microsoft account it holds the sign-in of. With `AEL_APP_ACCOUNTS=1` (the app sets it when it starts the engine), calls wait for the app to connect. |
| `POST /v1/accounts/jobs/{id}` | The app's answer: `{"access_token", "expires_in"}`, or `{"error": {"code", "message"}}` with code `not_signed_in`, `refused`, `gone` or `failed`. |
| (job) `{"op": "token", "kind": "mcp", "server", "fresh", "scope"?}` | The same stream asks for an access token for an MCP server with `oauth = true` (decision 0014, item 5). `scope` comes after a 403 `insufficient_scope`: answer with a token that has it, or with an error saying to sign in again. |
| `POST /v1/accounts/forget` | `{"account": name}`, `{"mcp": server}`, `{"linkedin": true}` or `{}`: drop the engine's cached access tokens, when the person signs out or changes an account. |
| (job) `{"op": "token", "kind": "linkedin", "fresh"}` | Asks for the LinkedIn sign-in (decision 0015, item 3). The app answers `{"access_token", "expires_in", "member"}`, where `member` is the OpenID Connect `sub` of the person who signed in; `linkedin.post` posts as `urn:li:person:<member>`. |
| `GET /v1/mail` | `{suppressed: [{address, since, reason, by}], sent_today: {account: n}, config: {daily_limit, postal_address, unsubscribe}}`. |
| `DELETE /v1/mail/suppressed/{address}` | Takes an address off the suppression list. Needs the user-presence token. |

Accounts, their grants and `[mail]` are policy sections: the app writes them with `PUT /v1/policy`
(presence), and `GET /v1/policy` returns them as parsed under `accounts` (`accounts`, `grants`,
`mail`). The policy holds no secrets: the app passes each account's password to the engine as
`AEL_ACCOUNT_<NAME>` when it starts it.

### MCP servers in the desktop app

For Settings → MCP servers (decision 0014, item 6; docs/MCP.md). Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/mcp` | `{servers: [{name, transport, where, remote, command, url, env, env_pass, key, oauth, trust_annotations, effects, timeout_ms, granted, synced, tools: [{capability, tool, effect, idempotent, description, schema_sha256}]}]}`, from the policy and the synced manifests. Starts nothing. |
| `POST /v1/mcp/{name}/check` | Connects and compares the server's tools with its manifest: `{era, version, server: {name, version}, synced, tools: [{tool, status}], excluded, drift}`, status `same`, `changed`, `new` or `gone`. Errors carry the MCP error type (`McpSignIn` and `KeyMissing` 409, `McpRefused` 403, `McpTimeout` 504, `McpUnsupported` 422, others 502). |
| `POST /v1/mcp/{name}/sync` | Writes the manifest from the server's tools as they are now (`ael mcp sync`). Needs the user-presence token: syncing accepts what the server offers. |

Servers, their `effects` and the `mcp.<name>` grant are policy sections, written with `PUT /v1/policy`
(presence). An HTTP server's key is `AEL_APIKEY_<NAME>`, which the app passes when it starts the engine.


### Connectors in the desktop app

For Settings → Connectors (decision 0026; CONNECTORS.md).

| Method and path | Token | Body | Answer |
|---|---|---|---|
| `GET /v1/connectors` | app | | `{services: [{service, title, domain, summary, docs, auth, fields, oauth, operations, effects, check}], accounts: [{name, service, label, settings, secrets, missing, oauth, grant, granted}], grants}` |
| `PUT /v1/connectors/{account}/secrets/{field}` | app + presence | `{value}` (1 to 8,192 characters, one line, in the field's form) | `{account, field, set: true}` |
| `DELETE /v1/connectors/{account}/secrets/{field}` | app + presence | | `{account, field, set: false}` |
| `POST /v1/connectors/{account}/test` | app + presence | | `{account, ok, operation, error?: {type, message}}` |

An account's `secrets` says only whether each secret field has a value, never the value. `missing` lists the
fields still without one; an OAuth sign-in is the app's to check. `granted` says whether the policy's
`connector.<service>` grant covers the account.

`PUT .../secrets/{field}` hands a secret field the person has just saved to the running engine, as
`PUT /keys/{name}` does for an API key. The engine keeps it in its environment as
`AEL_CONNECTOR_<ACCOUNT>__<FIELD>`, masks it from then on, and never writes it to disk. The account must be in the
policy first (`404 no_account`), and the field must be one of its service's secret fields (`400 bad_field`).
`POST .../test` runs the service's check, a cheap read, with the account's credentials. A refusal is an answer
with `ok: false` and the error, not a failed request. `409 no_check` means the service has no check.

Connecting an account is a policy change: the app writes `[connectors.<account>]` and the account's name in the
`connector.<service>` grant with `PUT /v1/policy`.

API keys (`[keys]`), MCP servers (`[mcp.servers.*]`) and their `mcp.<name>` grants, and automations
(`[[triggers]]`, `[webhooks]`) are policy sections too: `GET /v1/policy` returns them as parsed under
`integrations` (`keys`, each with `set` but never its value; `mcp`, each with its `grants`; `triggers`;
`webhook_port`). The app passes each API key to the engine as `AEL_APIKEY_<NAME>` when it starts it, and
`POST /v1/accounts/forget` with `{"mcp": name}` drops the engine's cached token for an MCP server's sign-in.

### Automations

Triggers start runs while `ael serve` runs (decision 0014, items 8-12). Each is a `[[triggers]]` table in
the policy, written by the app with `PUT /v1/policy` (presence); `[webhooks] port` sets the webhook
port (default 47100):

```toml
[[triggers]]
name = "morning-digest"
workflow = "workflows/digest.ael"   # relative to the policy file
sha256 = "<the file's SHA-256 when the person saved the trigger>"
entry = "digest"                    # the workflow in the file, when it has several
inputs = { account = "work" }       # fixed inputs
on = true
schedule = "0 8 * * 1-5"            # five-field cron, local time
# folder = "~/Inbox", input = "path", pattern = "*.pdf", recursive = false
# webhook = true, token_sha256 = "<SHA-256 of the webhook's token>"
# mail = { account = "work", folder = "INBOX" }, input = "message"
```

- A triggered run is an ordinary run under the policy's grants and approvals; its creator is
  `trigger:<name>`. One run per trigger at a time: a schedule, webhook or mail trigger that fires
  while its last run has not finished (waiting for an approval counts) is skipped, and schedules and
  webhooks record it. A file or a message that arrives meanwhile waits for the run to finish.
- If the workflow file's SHA-256 no longer matches `sha256`, or it does not compile, or its inputs do
  not fit, the trigger does not fire and says why (`problem`, `changed`).
- **Schedules** follow the local wall clock: a time a clock change skips does not run, and a time that
  repeats runs once. Times missed while the engine was not running, or the computer slept, are
  recorded as missed and not run.
- **Folders** use `ael watch`'s poller every 5 seconds. Files already in the folder when the trigger is
  first turned on are not new.
- **Webhooks** listen on 127.0.0.1 only, and only while a webhook trigger is on: `POST
  /hooks/<name>` with `Authorization: Bearer <token>`. The policy holds only the token's SHA-256; the
  app makes the token and shows it once. A request with an `Origin` header (a web page) gets 403, a
  Host other than `127.0.0.1:<port>` or `localhost:<port>` 421, a bad token 401. The body is a JSON
  object of at most 64 KiB whose keys are inputs of the workflow and not fixed by the trigger (413,
  400, 422). The answer is 202 `{run_id}`, 429 while the last run is busy, 409 when the workflow
  changed, 503 while automations are paused.
- **Mail**: IMAP IDLE (re-issued every 25 minutes) for IMAP accounts, or a check every 2 minutes
  without IDLE and for Google and Microsoft. Each message that arrives after the trigger is on starts
  one run with its id. Nothing is marked read.
- **Pause** stops every trigger. Schedule times while paused are not run; files and messages that
  arrived wait until automations resume. "Run now" works while paused.
- State (when each trigger fired, its last run, skipped and missed times, mail marks) is
  `automations/state.json` in the profile.
- A trigger whose workflow file is in an installed pack's folder runs as that pack's workflow: under
  the pack's grant only, with its prompt files as inputs. Without a grant, or after the pack
  changed, the trigger does not fire and says why.

| Method and path | What it does |
|---|---|
| `GET /v1/triggers` | `{paused, webhook_port, webhooks_listening, triggers: [{name, workflow, sha256, kind, entry, inputs, on, input, schedule, folder, pattern, recursive, webhook, mail, fired, last_fired, last_run: {id, status}, skipped, missed, problem, changed, next, listening}]}`. |
| `POST /v1/triggers/{name}/run` | Starts a schedule or webhook trigger's run now: 202 `{run_id}`; 429 while its last run is busy; 409 when it cannot run. Needs the user-presence token. |
| `POST /v1/triggers/pause` | `{"paused": true}` or `false`. Needs the user-presence token. |

### Packs

For the Packs screen (decision 0015; [PACKS.md](PACKS.md)). Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/packs` | `{packs, folder, granted_not_installed}`. Each pack is `{id, name, version, summary, publisher, sha256, signed, folder, ok, problems, workflows: [{workflow, title, summary, file}], automations, granted, grant: {version, sha256, permissions}, changed}`. `changed` is true when the installed pack is not the one granted. |
| `POST /v1/packs/inspect` | `{path}`: an absolute path to a `.aelpack` file or a pack folder. Answers the check report of `ael pack check --json`, plus `installed` (the installed pack of that id, or `null`), `granted`, `grant` and `changed`. Installs nothing. A file that is not a pack is `422 bad_pack` with `problems`. |
| `POST /v1/packs/install` | `{path, sha256}`: installs the pack, replacing an installed one of the same id. `sha256` is the manifest hash the person saw in the inspection; a pack that changed since is `409`. A pack with problems is `422 bad_pack`. Needs the user-presence token. Answers `{id, version, sha256, folder}`. |
| `GET /v1/packs/{id}` | The installed pack's check report, its folder and its grant. |
| `GET /v1/packs/{id}/files/{name}` | `{name, text}`: one of the pack's files, or `manifest.json`. |
| `POST /v1/packs/{id}/test` | `{test?}`: runs the pack's tests (all, or the one named) as mock runs: `{results: [{name, workflow, ok, status, message, outputs}], ok}`. |
| `DELETE /v1/packs/{id}` | Removes the installed pack. Its grant stays in the policy until the app removes it. Needs the user-presence token. |

Installing grants nothing. The app writes the grant with `PUT /v1/policy` (presence) after the
person picks what to grant:

```toml
[packs.lead_research]
version = "1.0.0"
sha256 = "<the manifest's SHA-256>"
permissions = { "web.fetch" = ["*"], "table.write" = ["leads"], "table.read" = ["leads"] }
```

Relative paths in a grant are relative to the policy file, as in `[permissions]`.

### Tables

For the tables of `table.*` (the Packs screen's CRM view). The rows are in the profile's
`.ael/tables.sqlite3`. Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/tables` | `{tables: [{table, rows, updated}]}`. |
| `GET /v1/tables/{name}` | `?offset=0&limit=100&order_by=&descending=true`: `{table, total, offset, rows: [{table, key, row, created, updated}]}`. `limit` is at most 1000. `order_by` names a field: numbers sort first, then text, then the rows without the field. |
| `GET /v1/tables/{name}?format=csv` | Every row as a CSV file: `key`, the fields in the order they first appear, `created`, `updated`. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet shows it as text and does not run it. |
| `PUT /v1/tables/{name}/rows/{key}` | `{row, merge?}`: adds or changes a row, as `table.upsert` does (`merge` defaults to true). |
| `DELETE /v1/tables/{name}/rows/{key}` | Deletes one row; `404 no_row`. |
| `DELETE /v1/tables/{name}` | Deletes the table's rows: `{table, deleted_rows}`. Needs the user-presence token. |

### Documents

AEL's documents (decision 0025; CAPABILITIES.md, "AEL's documents"), for the Documents screen and its
editor. They are in the profile's `.ael/documents.sqlite3`, and need the `documents` extra (pycrdt):
without it, every endpoint answers `501 no_documents`. Every endpoint needs the app token; the
editor server's token cannot reach them. A document is `{id, title, created, updated, created_by,
size}`, where `created_by` is `you` (the person) or `run:<run id>`.

| Method and path | What it does |
|---|---|
| `GET /v1/documents` | `?query=&limit=100&run=`: `{documents}`, newest first. `query` keeps the titles that contain it; `limit` is 1 to 500. With `run` (a run id), only the documents that run created or changed: the Tasks screen's run card links to them. A malformed run id is `422`. |
| `POST /v1/documents` | `{title, markdown?}`: a new document of the person's. `201 {document}`. |
| `GET /v1/documents/{id}` | `{document, markdown, blocks}`: its details, its text as Markdown, and how many blocks it has. |
| `PATCH /v1/documents/{id}` | `{title}`: renames it. |
| `DELETE /v1/documents/{id}` | Deletes it: `{deleted}`. Needs the user-presence token. |
| `POST /v1/documents/import` | `{path, title?}`: a Markdown, text, HTML, Word or PDF file the person picked (an absolute path), as a new document of theirs. `201 {document}`. |
| `POST /v1/documents/{id}/export` | `{format, page_size?}`: `{format, title, data}`, the file's bytes in base64 (`html`, `docx`, `md` or `pdf`); the app saves it where the person chose. A PDF needs the app (`409 DesktopUnavailable`). |
| `GET /v1/documents/{id}/history` | `{runs: [{run, blocks, added, first, last}]}`: the runs that changed it, with how many blocks each changed and added. |
| `POST /v1/documents/{id}/undo` | `{run}`: puts back what that run changed, as one more edit: `{undone: {removed, restored, reinserted}}`. Needs the user-presence token. |
| `GET /v1/documents/{id}/live` | A server-sent event stream for the editor: first `state` (`{state, presence, document}`: the whole Yjs document in base64, and where tasks are writing), then `update` (`{update, by}`: a Yjs update in base64, and who made it), `presence`, `meta` (a new title) and `deleted`, which ends the stream. |
| `POST /v1/documents/{id}/live` | `{update}`: the person's edit, a Yjs update in base64 (at most 16 MiB). A malformed one is `400 bad_update`. |

Errors: `404 not_found`, `413 too_large` (a document is at most 32 MiB), `409 full` (at most 10,000
documents), `422 bad_document` or `bad_request`.

### Desktop jobs

Notifications, PDF printing and pictures (decision 0015, item 10; decision 0025). The app follows the stream as it does for
pages and computer use. With `AEL_APP_DESKTOP=1` (the app sets it when it starts the engine), a PDF
export waits for the app to connect. Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/desktop/jobs` | A server-sent event stream of `job` events: `{"id", "op": "notify", "title", "body", "run_id"}`, which needs no answer; `{"id", "op": "pdf", "html", "page_size"}`; and `{"id", "op": "png", "svg", "width", "height"}`, a chart for a Word file. The app prints the HTML, or draws the SVG, in a hidden window with scripts off and every network request refused. |
| `POST /v1/desktop/jobs/{id}` | The answer to a `pdf` job, `{"pdf": base64}` (at most 32 MiB of PDF), or to a `png` job, `{"png": base64}`; or `{"error": {"code", "message"}}`. Exactly one of them. |

### Modules

These endpoints serve the Modules screen (decision 0016; [docs/modules.md](../../docs/modules.md)). The
catalogue is `AEL_MODULES_DIR`, which the app sets to the manifests it ships, or else the repository's
`modules/`. The installed modules are in `<data>/modules/`, where `<data>` is `--data-dir`. The app installs
and removes modules; the engine reads what is installed and runs it. Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/modules` | `{machine: {target, accelerator, gpu, vram_gb, memory_gb, ram_gb, free_disk_bytes}, modules, errors, modules_dir}`. Each module is `{id, version, name, summary, description, capabilities, components, fit: {state, variant, reasons}, runtime, accelerator, download_bytes, models, installed, update, running, busy}`. Each model is `{id, name, summary, capabilities, default, verified, licence, accept_licence, download_bytes, fit, installed}`. `state` is `compatible`, `slow` or `unsupported`. `errors` lists manifests that could not be read. `?refresh=1` probes the computer again; otherwise the probe is kept for ten minutes. |
| `POST /v1/modules/{id}/plan` | `{models, accept_licences}`: what an install with those models downloads and copies on this computer. It answers `{id, version, name, variant, accelerator, source, files, lock: {file, index, extra_index, download_bytes, packages}, archives, models: [{id, name, files, custom_nodes}], download_bytes, remove: {models, home}, installed, same_environment}`, and every file is pinned by URL, SHA-256 and size. Errors: `404 no_module`, `400 bad_request` for an unknown model or no model, `409 unsupported` (with the reason), `409 licence` (a model whose licence was not accepted). |
| `POST /v1/modules/{id}/release` | Stops the module's server if it runs, and forgets what the engine cached about the module, so the app can change or remove its files. Answers `{id, stopped}`. `409 module_busy` while a run is using the module. |

A module whose `runtime.kind` is `lsp` (a language server, [CODE.md](CODE.md)) has no Python environment: its
plan's `lock` is `null`, its files are the server's npm package, and `runtimes: ["node"]` says the app must also
install Node.js for modules when the server needs it.

### Processes

The dev servers and other long-running commands that tasks started (`process.start`, [CODE.md](CODE.md)). A
process outlives its run: it runs until the person stops it here, its run is cancelled
(`POST /v1/runs/{id}/cancel` stops the run's processes), or the engine stops. Every endpoint needs the app token.

| Method and path | What it does |
|---|---|
| `GET /v1/processes` | `{processes: [{id, command, cwd, run_id, where, pid, status, exit_code, urls, ports, started, lines, stopped_by?}]}`, newest first: the running ones, or with `?all=1` those that exited too; `?run_id=` for one run's. `status` is `running` or `exited`; `stopped_by` is `person`, `cancel` or `engine`; `urls` are the local addresses its output named. |
| `GET /v1/processes/{id}/logs` | The same fields and `output`, the last `?lines=` lines (200 by default, at most 2,000). `404 not_found`. |
| `POST /v1/processes/{id}/stop` | Stops it and everything it started; answers it with the end of its output. |

## Not built yet

These parts of the plan's API sketch (docs/plan/DESKTOP_PLAN.md, section 5.2) are not implemented:

- `POST /models/pull`. The desktop app's setup pulls models through Ollama itself (desktop app
  docs, "Setup");
- a free-text note on approval decisions. The run store has no column for it yet.
