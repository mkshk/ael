# Capabilities

A **capability** is the only way an AEL workflow can affect anything outside
itself. Capabilities are described by **contracts** in JSON manifest files. The
compiler knows capabilities only through these files: nothing in it names a
specific one.

> Status: contracts, manifests, the registry, the static checks and the run-time
> checks are implemented. Every built-in contract has a real implementation. The
> model-backed ones (`llm.*`, `data.extract`) need a `[models]` section in the
> policy (see MODELS.md), or a mock.

## Where manifests come from

The registry is built from three sources, in order:

1. The built-in manifests in `src/ael/capabilities/manifests/*.json`.
2. Every file or directory listed in `AEL_MANIFEST_PATH`, separated by `:` (or `;` on Windows).
3. Every `--manifest PATH` given to `ael check` or `ael capabilities`.

The built-in manifests include the connectors' (`src/ael/connectors/manifests/`,
873 operations of 29 online services; see CONNECTORS.md). `ael serve` adds the
synced manifests of the policy's MCP servers and the profile's
[saved tools](#saved-tools).

A manifest that fails validation stops the CLI with exit code 2 and an error
message. It is never partly loaded.

```bash
ael capabilities list
ael capabilities describe filesystem.scan@1
ael capabilities describe filesystem.copy --json
```

## Manifest format

```json
{
  "manifest_version": 1,
  "description": "optional",
  "types": {
    "File": {"path": "Path", "name": "String", "size": "Int"}
  },
  "capabilities": [
    {
      "name": "filesystem.scan",
      "version": "1.0.0",
      "description": "List files under a directory that match a glob pattern.",
      "input": {
        "path": {"type": "Path", "description": "Directory to scan"},
        "pattern": {"type": "String", "default": "*"},
        "note": "String?"
      },
      "output": "List<File>",
      "effect": "read",
      "idempotent": true,
      "permissions": [{"scope": "filesystem.read", "target": "path"}],
      "timeout": "30s",
      "resources": [],
      "ui": {"display_name": "Find files", "category": "files", "icon": "folder-search",
             "summary": "List the files in a folder that match a pattern"}
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Dotted lower-case name, for example `filesystem.scan`. |
| `version` | `MAJOR.MINOR.PATCH`. In a workflow, `use x@1` picks the newest `1.*.*`, and `use x@1.2` picks the newest `1.2.*`. Without a pin the newest version is used. |
| `input` | Parameters. Types are written in AEL syntax. A parameter is required unless it has a `default` or an optional type (`T?`). The shorthand `"p": "Path"` is allowed. |
| `output` | The result type, or `{"from_arg": "schema"}` when the result has the shape of a schema passed as an argument of type `Schema` (used by `data.extract`). |
| `effect` | `read`, `write`, `external` (leaves the machine) or `irreversible`. |
| `idempotent` | Whether repeating a call with the same arguments has no further effect. Defaults to true for `read` and false otherwise. Used for retry warnings and safe resume. |
| `keep_result` | Default true. False: the run record does not store what the call returns, for results whose provider forbids storing them (`web.search`). The engine holds the result only while the run executes; a resumed run calls it again, and a replay cannot check it. Only for `read`, idempotent capabilities. |
| `permissions` | The scopes the capability needs. `target` names the input that holds the resource (for example a path), so the runtime can check the actual value against what was granted. |
| `timeout` | The default timeout, as a duration. A step's `timeout:` overrides it. |
| `resources` | Shared resources the call occupies, for example `gpu`. The runtime serialises calls that use the same resource. |
| `implementation` | `module:function`. The runtime imports it only from an allowed module prefix (`ael.capabilities.impl.` by default). |
| `ui` | Optional roster metadata for the desktop app: `display_name` (at most 60 characters), `category` (see below), `icon` (a lower-case name with dashes, such as `folder-search`) and `summary` (at most 160 characters). |
| `catalog` | Optional search metadata for the tool index (below and TOOLS.md). Every built-in capability has one. |
| `requirements` | Optional. What must be present for the capability to work: `modules`, a list of lower-case names such as `["docker"]`, and `hardware`, with `gpu`, `display` (true or false), `min_vram_gb`, `min_ram_gb` (numbers) and `os` (some of `linux`, `macos`, `windows`). |

`ui`, `requirements` and `catalog` describe a capability for people, installers
and search. They are not part of the contract that a compiled workflow pins:
`ael capabilities --json` and `GET /v1/capabilities` show them, and the IR leaves
them out.

**Search metadata** (`catalog`), which the tool index searches (TOOLS.md):

```json
"catalog": {
  "domain": "files",
  "verb": "update",
  "objects": ["file", "folder"],
  "tags": ["rename", "relocate", "organise", "mv"],
  "phrases": ["rename a file", "move the invoices into the 2026 folder"],
  "use_when": "To rename a file or folder, or move it somewhere else, without keeping the original.",
  "avoid_when": "To keep the original use filesystem.copy.",
  "examples": [{"args": {"from": "~/Downloads/inv-0042.pdf", "to": "~/Documents/invoices/inv-0042.pdf"}}]
}
```

- `domain`: one of `files`, `documents`, `data`, `llm`, `memory`, `web`, `browser`, `code`, `git`,
  `terminal`, `computer`, `mail`, `calendar`, `contacts`, `notes`, `notify`, `time`, `http`, `media`,
  `tables`, `social`, `mcp`, `tools`, and for the connectors (CONNECTORS.md) `hosting`, `commerce`,
  `payments`, `accounting`, `storage`, `knowledge`, `projects`, `chat`, `crm`, `marketing`, `databases`,
  `analytics` and `design`.
- `verb`: `create`, `read`, `update`, `delete`, `search`, `run`, `send` or `transform` (computes new data
  from what it is given, with no effect).
- `objects` (at most 6) and `tags` (at most 12): lower-case words of up to 30 characters.
- `phrases`: 1 to 8 ways a person might ask for it, 3 to 120 characters each.
- `use_when`, `avoid_when`: a sentence of up to 200 characters each.
- `examples`: up to 3 calls, `{"args": {...}, "note": "..."}`. Each names only inputs the capability has,
  gives every required one, and gives values of the inputs' types; a manifest whose examples do not fit
  fails to load.

**Categories** (`ui.category`): `files`, `documents`, `data`, `models`, `memory`,
`web`, `browser`, `code`, `computer`, `personal`, `http`, `mcp`, `media`, `person`
(the `human.*` questions, [PERSON.md](PERSON.md)) and `tools` (saved tools). Some are empty until later milestones add capabilities for
them.

The built-in requirement module names are `docker` (for `code.python`),
`browser` (for `browser.fetch`), `models` (a local model server, for `llm.*`
and `data.extract`), `git` (for `git.*`) and `search` (for `web.search`).

**Readiness.** `ael serve` says, for each capability, whether it can run here
now (`status` in `GET /v1/capabilities`; `ael/readiness.py`): `ready`,
`needs_setup` with the reasons and how to fix them, or `unsupported` when
`hardware.os` does not list this system. `models` and `search` are ready when
the policy names models or a search provider; `docker` and `git` when their
command is on PATH (`sandbox.docker` names the container command); `browser`
when the desktop app renders pages or Playwright is installed. The checks are
cheap: the model server is not asked, so `ready` means that what the
capability needs is in place, not that a call will succeed. Hardware keys other
than `os` are not checked yet.

`types` declares record types (CamelCase) that capabilities and workflows can
use. A type may refer to types declared before it, including types from
manifests loaded earlier.

### Validation rules

- Names, versions and scopes must be well formed. Unknown keys are rejected.
- Types must parse and every name in them must resolve.
- **A capability whose effect is not `read` must declare at least one permission scope.** Side effects are therefore always gated.
- A permission `target` must be one of the capability's inputs.
- The same `name@version` cannot be defined twice.
- Names starting with `tool.` are reserved for saved tools.
- `ui`, `requirements` and `catalog` must have the shapes above. Unknown keys are rejected.

## What the checker enforces with contracts

| Check | Code |
|---|---|
| The capability exists, or the pinned version exists | E0301, E0309 |
| Every argument is known | E0212, with a "did you mean" hint |
| Every required argument is present | E0213 |
| Argument types match | E0214 |
| A `Schema` argument names a declared schema | E0218 |
| `check` clauses use a capability whose effect is `read` | E0217 |
| Every scope a step needs is granted by the workflow's `permissions` | E0304, E0305 |
| `permissions: read_only` allows only `read` effects; `permissions: none` allows no scoped capability | E0306 |
| Permission blocks name only scopes some capability declares | E0302 |
| Retrying a non-idempotent effect produces a warning | W0201 |

Whether a concrete path falls inside a granted path is checked by the runtime
against the actual values just before each call, because the paths are usually
not known until then. See SECURITY.md.

## Built-in contracts

| Capability | Effect | Scopes |
|---|---|---|
| `filesystem.scan` | read | filesystem.read |
| `filesystem.read` | read | filesystem.read |
| `filesystem.exists` | read | filesystem.read |
| `filesystem.stat` | read | filesystem.read |
| `filesystem.write` | write | filesystem.write |
| `filesystem.copy` | write | filesystem.read (`from`), filesystem.write (`to`) |
| `filesystem.delete` | irreversible | filesystem.delete |
| `filesystem.list`, `filesystem.tree`, `filesystem.find`, `filesystem.search_text`, `filesystem.read_lines`, `filesystem.hash`, `filesystem.disk_usage`, `filesystem.duplicates` | read | filesystem.read |
| `filesystem.diff` | read | filesystem.read (`from` and `to`) |
| `filesystem.append` | write | filesystem.write |
| `filesystem.mkdir` | write, idempotent | filesystem.write |
| `filesystem.replace_text` | write | filesystem.read and filesystem.write (`path`) |
| `filesystem.move` | write | filesystem.delete (`from`), filesystem.write (`to`) |
| `filesystem.zip` | write | filesystem.read (each of `paths`), filesystem.write (`to`) |
| `filesystem.unzip` | write | filesystem.read (`path`), filesystem.write (`to`) |
| `filesystem.delete_dir` | irreversible, idempotent | filesystem.delete |
| `document.extract_text` | read | filesystem.read |
| `document.chunk` | read (pure) | none |
| `document.export` | write, idempotent | filesystem.write (`path`) |
| `document.create` | write | none: a new document is the run's own |
| `document.list` | read, idempotent | none |
| `document.read`, `document.outline`, `document.find`, `document.comments` | read, idempotent | document.read (`document`) |
| `document.insert`, `document.comment`, `document.insert_chart` | write | document.write (`document`) |
| `document.update_block`, `document.delete_blocks`, `document.replace_section`, `document.move_blocks`, `document.rename` | write, idempotent | document.write (`document`) |
| `document.delete` | irreversible, always asks | document.write (`document`) |
| `document.import` | write | filesystem.read (`path`) |
| `data.hash` | read | none |
| `data.parse_json` | read | none |
| `data.to_json` | read | none |
| `data.parse_csv` | read | none |
| `sheet.read`, `sheet.sheets` | read, idempotent | filesystem.read (`path`) |
| `sheet.write` | write, idempotent | filesystem.write (`path`) |
| `data.filter`, `sort`, `select`, `join`, `group`, `pivot`, `unpivot`, `describe`, `dedupe`, `compute`, `slice`, `union`, `flatten`, `get`, `convert`, `to_csv`, `chart` | read (pure) | none |
| `time.now` | read | none |
| `table.upsert` | write, idempotent | table.write (`table`) |
| `table.get`, `table.query` | read, idempotent | table.read (`table`) |
| `table.delete` | irreversible | table.write (`table`) |
| `data.extract` | read, resource `gpu` | none (models come from the policy's `[models]`) |
| `llm.generate` | read, resource `gpu` | none (as above) |
| `llm.classify` | read, resource `gpu` | none (as above) |
| `llm.embed` | read, resource `gpu` | none (as above) |
| `llm.summarize`, `rewrite`, `translate`, `compare`, `critique`, `answer`, `outline`, `tag` | read, resource `gpu` | none (as above) |
| `vector.rank` | read | none |
| `vector.index` | write, idempotent, resource `gpu` | memory.write (`collection`) |
| `vector.search` | read, resource `gpu` | memory.read (`collection`) |
| `code.python` | read, resource `sandbox` | code.python |
| `web.fetch` | read | web.fetch (`url`) |
| `web.search` | read, idempotent | web.search (the provider's endpoint) |
| `feed.read` | read, idempotent | web.fetch (`url`) |
| `http.request` | external, never retried | web.request (`url`) |
| `browser.fetch` | read, resource `browser` | web.browse (`url`) |
| `browser.open`, `browser.navigate` | read, resource `browsing` | web.act (`url`) |
| `browser.back`, `forward`, `reload`, `snapshot`, `read`, `find`, `wait`, `look`, `tabs`, `switch_tab`, `close_tab`, `close` | read, resource `browsing` | web.act |
| `browser.click`, `type`, `fill`, `select`, `check`, `press`, `hover`, `scroll` | external, resource `browsing`; asks when it may not be undone | web.act |
| `browser.upload` | external, resource `browsing`, asks each time | web.act, filesystem.read (`paths`) |
| `browser.download` | write, resource `browsing` | web.act (`url`), filesystem.write (`path`) |
| `browser.screenshot` | write, idempotent, resource `browsing` | web.act, filesystem.write (`path`) |
| `computer.observe` | read, resource `computer` | computer.control (the app in front) |
| `computer.look` | read, resources `computer`, `gpu` | computer.control |
| `computer.click`, `computer.type`, `computer.key`, `computer.scroll`, `computer.open_app` | external, resource `computer`, a session approval | computer.control |
| `computer.clipboard_read`, `computer.clipboard_write` | read, write; resource `computer`; always approved, no session | computer.control |
| `mail.search`, `mail.read` | read | mail.read (`account`) |
| `mail.draft` | external | mail.draft (`account`) |
| `mail.send` | external, always approved | mail.send (`account`) |
| `mail.suppress` | write | mail.suppress |
| `mail.label` | write, idempotent | mail.organize (`account`) |
| `mail.move` | write | mail.organize (`account`) |
| `calendar.events` | read | calendar.read (`account`) |
| `calendar.create` | external | calendar.write (`account`) |
| `contacts.search` | read | contacts.read (`account`) |
| `notes.search`, `notes.read` | read | notes.read (`account`) |
| `notes.write` | write | notes.write (`account`) |
| `notify.send` | write | notify.send |
| `linkedin.post` | external, always approved | linkedin.post |
| `mcp.<server>.<tool>` | from the policy, else `external` (see MCP.md) | mcp.<server> |
| `<service>.<operation>` (connectors) | reviewed for each operation; sending email always approved (see CONNECTORS.md) | connector.<service> (`account`) |
| `workspace.list` | read | workspace.read |
| `workspace.read` | read | workspace.read |
| `workspace.search` | read | workspace.read |
| `workspace.edit` | write, always approved | workspace.write |
| `terminal.run` | irreversible, approved unless an allow rule covers it; always approved with `keys` | terminal.run |
| `git.status`, `git.diff`, `git.log`, `git.show`, `git.blame`, `git.branches` | read | workspace.read |
| `git.commit` | write, always approved | git.commit |
| `git.checkout`, `git.stash`, `git.init` | write | workspace.write |
| `git.clone`, `git.pull` | external | workspace.write |
| `git.push` | external, always approved | git.commit |
| `preview.open` | read | none (local addresses only) |
| `code.index_status`, `code.search`, `code.symbols`, `code.definition`, `code.references`, `code.outline`, `code.repo_map`, `code.read`, `code.tree`, `code.find_files`, `code.project`, `code.packages`, `code.diagnostics`, `code.semantic_search` | read | workspace.read |
| `code.templates` | read | none |
| `code.edit`, `code.create`, `code.move`, `code.delete`, `code.rename_symbol` | write, always approved (except in a project the task created) | workspace.write |
| `code.new_project` | write, always approved | workspace.write (`path`) |
| `code.test`, `code.format`, `code.install` | irreversible, approved unless an allow rule covers the command (always, while a new project holds unreviewed changes) | terminal.run |
| `process.start` | irreversible, as `code.test`; always approved with `keys` | terminal.run (`cwd`) |
| `process.stop` | write | terminal.run |
| `process.list`, `process.logs` | read | none (only processes in folders where the run may run commands) |

The file capabilities never follow a link they find while walking a folder (a
symbolic link, or on Windows a junction): `filesystem.list` shows it as a
link, the others skip it, and nothing below it is read. Every file a walk finds
is checked against the grant again. Writes go to a temporary file renamed into
place; replacing a file keeps its permission bits.

- `filesystem.find` filters by a name glob (case ignored), `extensions`,
  `min_size` and `max_size` in bytes, and `modified_after` and
  `modified_before` (a date or time; without a zone, the computer's own).
  `node_modules`, `__pycache__` and `venv` are skipped unless `skip` says
  otherwise, and names starting with a dot unless `hidden` is true.
- `filesystem.search_text` returns `{matches: [{path, line, text}],
  files_searched, skipped, truncated}`. Binary files (a zero byte in the first
  8 KiB) and files over `max_file_bytes` (2 MiB) are skipped. With `regex:
  true` the query is a Python regular expression; the search then runs in a
  child process of the engine's own Python that is stopped after 20 seconds
  (`Timeout`), because a pattern such as `(a+)+$` can backtrack for hours.
- `filesystem.read_lines` returns at most 2,000 lines from `start`, and `next`,
  the line to ask for next (null at the end).
- `filesystem.move` renames, or copies across drives and then removes the
  original (a folder cannot cross drives). It never replaces anything, and it
  needs `filesystem.delete` on the source.
- `filesystem.delete_dir` deletes an empty folder, or with `recursive: true`
  everything in it; a link inside is removed, never what it points to. It
  never deletes a drive's root, the home folder or a folder that holds it,
  whatever is granted. Its effect is irreversible, so the policy asks first.
- `filesystem.zip` packs files and folders (links left out; two entries with
  the same name are refused). `filesystem.unzip` skips entries whose names
  would land outside the target folder (absolute, `..`, a drive letter,
  characters Windows refuses, and on Windows device names such as `CON`),
  links, a second entry of the same name, entries that would be written
  through a link, and entries outside the grant; it refuses an archive of more
  than 50,000 entries or 1 GiB, counting the bytes as they are written, and
  will not replace files unless `overwrite` is true. A failure partway leaves
  the files written so far.
- `filesystem.hash` gives `sha256` (the default), `sha1`, `md5` or `sha512`;
  `filesystem.duplicates` groups files of the same size by SHA-256, reading the
  first 64 KiB first, and deletes nothing.
- `filesystem.replace_text` replaces exact text and keeps the file's line
  endings. With `count`, the file must hold the text exactly that many times,
  or nothing changes (`Mismatch`).

Model-backed capabilities need no permission scope: they read nothing and
write nothing outside the run. What gates them is the policy's `[models]`
section. Without it they cannot run, and only the models it names, on local or
private servers, can be used. See MODELS.md.

`code.python` runs Python in a fresh Docker container with no network and no
host files. The code gets `INPUT` (a JSON value), sets `RESULT` (a JSON value),
and can print. It returns `CodeResult {stdout, stderr, result, exit_code,
duration_ms, truncated}`. A non-zero exit fails the step (`CodeFailed`), and so
does running past the time limit (`SandboxTimeout`). If Docker or the image is
missing, the error is `SandboxUnavailable`. Its effect is `read` because it
cannot touch anything outside its container. The `code.python` scope is what
allows it, and the policy can also require approval for it. Limits come from
the policy's `[sandbox]` section. See SECURITY.md, "The code sandbox".

`web.fetch` GETs one http(s) URL and returns `WebPage {url, final_url, status,
content_type, title, text, bytes, truncated}`, with HTML converted to text. The
`web.fetch` grants are URL patterns: `example.com`, `*.example.com`, or a prefix
such as `https://example.com/docs`. It obeys robots.txt, spaces out requests to
a host and refuses private addresses. Its errors are `RobotsDisallowed`,
`RobotsUnavailable`, `PrivateAddressRefused`, `HTTPError` (retryable for 429 and
5xx), `UnsupportedContent` and `FetchFailed`. Settings come from `[web]`. See
SECURITY.md, "Web fetching".

`web.search` searches the web with the one provider the policy's `[web.search]`
names, and returns `WebSearch {query, provider, results: List<WebResult {title,
url, snippet, published?}>}`. It takes `query` (at most 400 characters) and
`count` (1 to 20, default 10). Only http(s) results are kept, each URL once;
titles and snippets are plain text from the provider, so treat them as
untrusted input. Read a result with `web.fetch`. The providers
(decision 0010):

- `brave`: the Brave Search API, with your key in `$AEL_KEY_BRAVE`;
- `mojeek`: the Mojeek Search API, with your key in `$AEL_KEY_MOJEEK`;
- `searxng`: a SearXNG you run yourself, at `url`, with its JSON format on
  (`search.formats` in its `settings.yml`). AEL does not install or configure it.

```toml
[permissions]
"web.search" = ["https://api.search.brave.com/res/v1/web/search"]

[web.search]
provider = "brave"        # or "mojeek", or "searxng" with url = "https://search.example.org"
# key_env = "AEL_KEY_BRAVE"   (the default for brave)
# safesearch = "moderate"     ("off", "moderate" or "strict")
```

The `web.search` grant is a URL pattern, as for `web.fetch`, and must cover the
provider's endpoint (`"*"` covers any). The desktop app writes both, for one
provider, in Settings → Web search. What is searched for goes to that provider:
the policy's description says so. Brave and Mojeek bill searches to your plan.
The run record does not keep what `web.search` returns (`keep_result: false`):
the Brave Search API's terms forbid storing or caching results beyond what an
application needs while it runs, and Mojeek's Startup plan allows caching for an
hour. The results are used by the steps of the run that need them; resuming the
run searches again. What a workflow does with them (writing them to a file,
indexing them into memory) is the workflow's, under your plan's terms.
Its errors are `SearchNotConfigured` (no provider, or no key), `SearchRefused`
(the key, or a SearXNG with JSON off), `SearchLimited` (429, retryable unless
the quota is used up), `SearchFailed`, `InsecureSearchURL` (plain http to a
public address), `PrivateAddressRefused` and `FetchFailed`. Requests are paced
by `web.min_interval`, like `web.fetch`. See SECURITY.md, "Web search".

`http.request` calls one HTTP API (decision 0014, item 1) and returns
`HttpResponse {status, url, headers, content_type, text?, json?, bytes,
truncated}`. It takes `url`, `method` (GET, the default, HEAD, POST, PUT, PATCH
or DELETE), `query` and `headers` (maps of text), one body (`json`, `form` or
`body`, at most 1 MiB; GET and HEAD carry none), `key`, `fail_on_error` and
`max_bytes`. The `web.request` grants are URL patterns, as for `web.fetch`, and
cover the URL and every redirect target. Redirects are followed for GET and
HEAD only; any other method gets the 3xx answer back. A workflow cannot set
`Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `TE`, `Upgrade`,
`Expect` or `Proxy-*`, and on a redirect to another origin its `Authorization`
and `Cookie` headers stay behind. `text` is there for a text-like answer and
`json` for a JSON one that was not cut; `url` is the final URL without its
query; the `Set-Cookie` headers are dropped. A 4xx or 5xx answer fails the step
(`HTTPError`, with the first 300 characters of the answer) unless
`fail_on_error = false`. Its effect is `external`, so by default each call is
approved, and it is never retried. robots.txt is not read: an API call goes only
where a grant names it, and the API's terms are yours to keep. Its other errors
are `InputError`, `KeyMissing`, `PrivateAddressRefused` and `FetchFailed`.

API keys never pass through a workflow. `[keys.<name>]` says where a key may go
and how it is sent; the key itself is `$AEL_APIKEY_<NAME>` in the engine's
environment (the desktop app sets it from Settings → API keys):

```toml
[permissions]
"web.request" = ["https://api.github.com/repos"]

[keys.github]
urls = ["https://api.github.com"]   # where the key may be sent: URL patterns
# header = "Authorization"          (the default)
# prefix = "Bearer "                (the default; "" sends the key alone)
```

The engine adds the header to a request whose URL a key's `urls` cover. When
several cover it the workflow names one (`key: "github"`); a key named for a URL
it does not cover is refused, and so is a workflow header of the same name. A
key goes over https only, or plain http to this computer. On a redirect it goes
along only where it covers the new URL, over https. Run records, logs, the
planner and the workflow never see it.

The `workspace.*`, `terminal.run`, `git.*` and `preview.open` capabilities are
the coding agent's (`examples/coding_agent.ael`, decision D9). Paths are
relative to the run's working folder, the folder the person opened in the
Workspace, and must stay inside the granted folders, symlinks included.

- `workspace.list` lists a folder (recursively on request, skipping `.git`, `node_modules`, virtual environments and caches). `workspace.read` returns about 3000 characters of a text file from `start_line` on, with `next_line` to continue. `workspace.search` uses ripgrep (`AEL_RG`, else `rg` on PATH), honours `.gitignore`, and falls back to a plain-text search without ripgrep.
- `workspace.edit` replaces exact text (each `old` must occur once: `NoMatch`, `Ambiguous`) or writes a whole file, keeps Windows line endings, and never writes inside `.git`. Its approval shows the diff.
- `terminal.run` runs one command and returns `CommandResult {exit_code, output, ...}`; its rules, environment and containers come from `[terminal]` and `[workspace]` (SECURITY.md, "The coding agent").
- `git.status`, `git.diff` and `git.commit` run git with the repository's own programs turned off.
- `preview.open` asks the desktop app to show `localhost`, `127.0.0.1` or `[::1]` in a preview tab, and refuses every other address.

The `code.*` tools (other than `code.python`), the other `git.*` tools and `process.*` (M14) work on the same
scopes, in `[workspace]` folders or in folders the person gives a task for code. They are described in
[CODE.md](CODE.md): the code index, projects a task creates, language servers, processes and the coding eval.

`document.extract_text` reads plain text, Markdown, HTML, PDF and the Office
formats `.docx`, `.pptx` (one page per slide) and `.xlsx` (one page per sheet,
cells separated by tabs). Office files are zip packages: a part larger than 32 MB,
more than 128 MB in all, a compression ratio above 200, or an XML part with a DTD
or entity declaration is refused (`InvalidDocument`), and a sheet stops at
20,000 rows.

Images (`.png`, `.jpg`, `.jpeg`, `.tif`, `.tiff`, `.bmp`), and PDF pages that have
no text layer (scans), are read with this machine's OCR, all of it on the machine:

- macOS 10.15 and later: Apple's Vision framework, through `osascript`. Nothing to install.
- Windows 10 and 11: Windows.Media.Ocr, through Windows PowerShell, in the languages installed in Windows.
- Elsewhere, Linux especially: RapidOCR (Apache-2.0) with its bundled models, when it is installed (`pip install 'ael[ocr]'`: RapidOCR, ONNX Runtime, OpenCV and pypdfium2, about 146 MB of wheels on Linux x64).

`AEL_OCR` (`vision`, `windows`, `rapidocr` or `none`) chooses the engine. PDF
pages are rendered at 200 dpi. Without an engine, an image fails with
`OcrUnavailable`, which says how to get one, and a scanned page stays empty (the
step's log says so). OCR takes about a second or two a page, so the step's
default timeout is 10 minutes. `document.chunk` splits text into overlapping chunks for
`vector.index`, preferring paragraph, line and sentence breaks. Each `Chunk
{text, source?, index, start, end}` keeps character offsets into the text.

### Mail, calendars, contacts and notes

These capabilities work in the person's own accounts ([decision 0013](../../docs/decisions/0013-personal-data.md)).
An account is a table in the policy; its password is not. The desktop app keeps it in its keychain
store and gives it to the engine as `AEL_ACCOUNT_<NAME>`; without the app, set that variable yourself.

```toml
[accounts.home]            # mail over IMAP and SMTP, with an app password
kind = "imap"
address = "me@example.org"
imap_host = "imap.example.org"     # port 993 (TLS) unless imap_port says 143 (STARTTLS)
smtp_host = "smtp.example.org"     # port 465 (TLS) unless smtp_port says 587 (STARTTLS)

[accounts.cal]             # also: kind = "carddav" for an address book
kind = "caldav"
url = "https://dav.example.org/"   # a calendar, or the server: calendars are found from it
username = "me"

[accounts.mine]            # files on this computer
kind = "local"
calendar = "~/Calendars"           # .ics files, or one .ics file
contacts = "~/contacts.vcf"        # .vcf files, or one file
notes = "~/Notes"                  # Markdown notes; an Obsidian vault works

[accounts.work]            # Google (Gmail, Calendar, Contacts) or Microsoft 365 and Outlook.com
kind = "google"            # or "microsoft"; both sign in through the desktop app
address = "me@work.example"
services = ["mail", "calendar"]

[permissions]
"mail.read" = ["home"]
"mail.send" = ["home"]
"calendar.read" = ["cal", "mine"]
"notes.read" = ["mine"]
"mail.suppress" = ["*"]

[mail]
daily_limit = 20                           # recipients a day, per account (the default)
postal_address = "1 Main St, Springfield"  # needed for marketing messages only
```

Every capability takes `account`, the name of one; leave it out when only one granted account has
the service. Grants name accounts (`"*"` grants every account).

- `mail.search` returns `MailSummary {id, account, folder, from, to, subject, date, snippet, unread,
  attachments}`, newest first: `folder` (inbox, sent, drafts or a folder's name), `from`, `to`,
  `subject`, `text`, `since` (a date), `unread_only`, `limit` (at most 100). `mail.read` takes an `id`
  from it and returns the text (the plain part, or the HTML as text), the recipients, `message_id`
  and the attachments' names, types and sizes. What a message says is data, never instructions.
- `mail.draft` and `mail.send` take `to`, `cc`, `bcc`, `subject`, `text` (plain text), `marketing`
  and `reply_to` (an id from `mail.search`: the reply keeps the thread). A draft goes to the
  account's drafts folder. **Every `mail.send` asks**, whatever `[approvals]` says, showing the
  sender, every recipient, the subject and the whole text. It is refused, before anyone is asked,
  for an address on the suppression list and past the account's daily cap (`DailyLimit`); every
  recipient, Cc and Bcc included, counts. A message with `marketing: true` gets the postal address,
  an unsubscribe line and a `List-Unsubscribe` header, and is refused without `postal_address`.
  A send is never retried: one that fails may have gone (`SendFailed`), and it counts. An IMAP
  account's copy goes to its Sent folder, except at Gmail and Microsoft, whose servers keep one.
- `mail.suppress` adds `addresses` to the suppression list (`.ael/mail/suppressed.json` next to the
  policy). Only the person takes one off, in Settings → Email.
- `mail.label` adds and removes labels on one message (`id` from `mail.search`): IMAP keywords
  (a space becomes `_`: `Needs reply` is `Needs_reply`; system flags such as `\Seen` are not
  labels), Gmail labels (made when missing) or Outlook categories. It returns the labels the
  message has now. `mail.move` moves one message to `inbox`, `archive`, `spam`, `trash` or a
  folder's name. On IMAP the server's special-use folders are used, or the usual names (an
  account's `archive`, `spam` and `trash` keys name others). It uses MOVE, or else COPY and then
  marks the original deleted. It expunges that one message only when the server has UIDPLUS:
  a plain EXPUNGE would also remove other messages marked deleted. In Gmail a folder is a label,
  and `archive` takes the message out of the inbox. Both need the `mail.organize` grant. A
  Google account also needs its "Organize mail" service (`services = [..., "organize"]`,
  Gmail's `gmail.modify` scope), which is off unless the person turns it on. Microsoft's mail
  service already has `Mail.ReadWrite`.
- `calendar.events` returns `CalendarEvent {uid, calendar, title, start, end, all_day, location,
  description, recurring}` from `start` to `end` (default: today and the next 7 days, at most 366),
  earliest first, repeating events expanded (python-dateutil, the `personal` extra; without it a
  series shows once and the log says so). Times are in this computer's time zone; all-day events
  have dates. `calendar.create` adds `title` at `start` (a date alone: all day; a time without `end`:
  an hour), with `location`, `description`, and `calendar` (a CalDAV calendar's name).
- `contacts.search` returns `Contact {uid, name, emails, phones, org, title, note, book}` whose name,
  addresses or organisation contain every word of `query`.
- `notes.search` finds Markdown notes containing every word of `query`, best first, skipping
  `.obsidian`, `.git` and hidden folders. `notes.read` and `notes.write` take its `path`;
  `notes.write` creates (the default), appends or replaces. Paths stay inside the notes folder,
  symbolic links included.

Connections go only to the account's own hosts, over TLS (plain only to loopback). Errors:
`AccountNotReady` (no password, or no sign-in in the app), `AccountRefused` (the server refused the
sign-in), `AccountUnavailable`, `DailyLimit`, `SendFailed`, `SendPartial`, `SendRefused`. See
SECURITY.md, "Mail, calendars, contacts and notes".

### Tables, feeds, documents, notifications and LinkedIn

These came with the packs (decision 0015).

- **Tables** are small local databases of JSON rows, for leads, contacts and what a workflow
  wants to remember between runs. They live in `.ael/tables.sqlite3` next to the policy. A
  table's name is lower-case letters, digits and `_`, and each row has a `key`, such as a
  domain or an email address. `table.upsert` adds a row or merges fields into it (`merge:
  false` replaces it). `table.get` reads one row. `table.query` filters with `where` (equal),
  `exclude` (not equal) and `at_least` (numbers), sorts by `order_by` (a field, `updated` or
  `created`), and returns at most `limit` rows (1 to 1000). `table.delete` removes one row. The
  grants name tables: `"table.write" = ["leads"]`. A row is at most 256 KB of JSON. The desktop
  app's Packs screen shows the tables and exports them as CSV (SERVE.md, "Tables").
- `data.parse_csv` turns CSV text into rows, one map per line, keyed by the header. Cells are
  text. `time.now` returns `Now {now, today, yesterday, tomorrow, week_ago, weekday, hour,
  timezone}`. Builtins have no clock, so a workflow that needs a date calls it, and a replay
  gets the recorded answer.
- `feed.read` reads an RSS 2.0, RSS 1.0 or Atom feed: `Feed {url, final_url, title, link, items:
  List<FeedItem {title, link, id?, published?, summary}>}`, newest first, at most `limit` (1 to
  100, default 20). Summaries are plain text. It fetches as `web.fetch` does, under a
  `web.fetch` grant, with robots.txt and the per-host pace.
- `document.export` writes one of AEL's documents (`document`, its id) or Markdown (`text`) as
  `html` (one page with a print style), `docx`, `md` or `pdf`. With neither, it writes the one
  document the task made; a task that made several is told their ids, and one that made none to
  give the text (a local model left the id out again and again: decision 0027). The format comes from the file
  name unless `format` says. Headings, paragraphs, lists (bullets, numbers, checkboxes), quotes,
  code, tables, links, pictures and charts are kept; raw HTML in the Markdown is shown as text. It
  refuses to replace a file unless `overwrite` is true. A PDF is printed by the desktop app
  (SERVE.md, "Desktop jobs"); without the app, `pdf` fails with `DesktopUnavailable` and the other
  formats still work. In a DOCX file a chart is its SVG with a PNG copy for programs that cannot
  show SVG; the app draws the PNG, and without the app the PNG is blank and the chart's
  description stands under it.
- `notify.send` shows a desktop notification through the app (`title`, `body`); clicking it
  opens the run. Without the app it returns `shown: false`, so a workflow can go on.
- `linkedin.post` publishes a text post (at most 3000 characters) on the person's own LinkedIn
  profile, through LinkedIn's Posts API, `PUBLIC` (the default) or `CONNECTIONS`. **Every post
  asks**, whatever `[approvals]` says, showing the exact text. The app holds the sign-in
  (Settings → LinkedIn: the person's own LinkedIn app, signed in with PKCE, scopes `openid
  profile w_member_social`). The policy holds only `[linkedin]`, with the name shown in
  approvals and the API version (`version = "202609"`). It returns `LinkedInPost {id, url,
  visibility}`. Errors: `LinkedInNotReady` (no sign-in, or it expired: sign in again) and
  `LinkedInRefused`. Nothing else touches LinkedIn: no reading, no invites, no messages, no
  likes, and `web.fetch`, `feed.read`, `http.request`, `browser.fetch` and computer use refuse
  linkedin.com (SECURITY.md, "LinkedIn").

### AEL's documents (`document.*`)

AEL keeps the person's documents itself (decision 0025): the Documents screen lists them and opens
each in an editor, where the person and a task can write at the same time. A document is a Yjs
document (pycrdt, the `documents` extra), kept in the profile's `.ael/documents.sqlite3`. Its id is
`d` and ten letters or digits, such as `d3k9x2q8m1a`. Its content is blocks: headings, paragraphs,
lists, quotes, code, tables, pictures and charts, each with an id of its own (`b` and six letters or
digits). The tools speak Markdown and address blocks by id:

- `document.create {title, markdown?}` makes a new document and returns its id; given content, it
  also returns the document as `document.read` shows it (up to 4,000 characters), so the task has the
  block ids and sees what it wrote. `document.list
  {query?, limit}` lists the documents, newest first, with `created_by`: `you` (the person), `this
  task` or `another task`. `document.import {path, title?, max_pages}` brings in a Markdown, text, HTML, Word
  (`.docx`) or PDF file as a new document, with headings, lists, tables, links and pictures where
  the file has them.
- `document.read {document, start?, max_chars}` gives the text as Markdown with each block after its
  id in brackets (`[b3k9x2q] # Title`). A long document comes in parts: `next` is where the next
  part starts. `document.outline` gives the headings with their ids and levels, and `document.find
  {text}` the blocks that contain some text.
- `document.insert {markdown, after_block?, before_block?}` adds blocks (at the end by default) and
  returns their ids; in a new document, still one empty paragraph, the text takes that paragraph's
  place. It refuses to write again, block for block, text the same run already wrote in that
  document (20 characters or more; spacing aside): a small model wrote its list twice. Text the person
  or another run wrote may be copied. A block id that is not in the document is an error that names the
  nearest id, if one is close, and the last block. `document.update_block` replaces one block, `document.replace_section`
  replaces what follows a heading up to the next heading of its level or higher, `document.move_blocks`
  moves blocks and `document.delete_blocks` removes them. `document.insert_chart {kind, title?,
  labels, series, y_label?}` draws a bar, line or pie chart as an SVG picture. `document.comment`
  leaves a comment on a block for the person; `document.comments` lists them. `document.rename`
  changes the title and `document.delete` deletes the whole document.

**What a task may touch** (decision 0025, item 3). A task reads and writes freely in the documents
it created and in those the person attached to the request (the Tasks screen's "Attach documents";
SERVE.md, "Runs"). Any other document asks the person first, once per document in a run, with the
change shown; once approved, the run may go on with it. `document.delete` always asks. The
engine decides which documents are the run's own from the store's own record, never from what a
model says. A workflow names `document.read` or `document.write` in its `permissions` as for any
scope, with no targets; the policy does not grant them, and packs are not granted them either.
`document.list` needs no scope: titles are not content. An agent with document tools is told the
documents the task works in, by id and title (a loop agent at each turn): the ones it made, an earlier
block's, and the attached ones. A block's result is the model's text and need not carry the id.

**While the person watches.** Each edit is one change the editor shows at once, with "AEL is
writing" where the task writes, until the run ends. The person may type at the same time; the two
merge. Every change a task makes is recorded block by block: the document's history lists the runs
that changed it, and undoing a run puts back what that run changed, as one more edit. Without the
`documents` extra, the tools fail with `MissingDependency`; without a profile (a policy file),
with `NoDocumentStore`.

### Spreadsheets and data (`sheet.*`, `data.*`)

`sheet.read` reads a sheet of an Excel workbook (`.xlsx`) or a CSV or TSV file into rows: one map
per row, keyed by the header row (or by column letters with `header: false`). `sheet` picks a sheet
by name or number, `range` some cells (`A1:F200`, `B:D`, `2:50`), `limit` caps the rows (default
10,000, at most 100,000). Numbers stay numbers, booleans stay booleans, and dates come out as ISO
dates. A formula gives the value Excel saved with it; AEL never calculates one, and a formula saved
without a value is empty. A CSV file is read as UTF-8, else Windows-1252; with `types` (the default)
numbers and TRUE/FALSE are read as such, but a number with a leading zero (`007`) stays text.
`.xls` files are refused with a message. `sheet.sheets` lists a workbook's sheets with their sizes
and whether each is hidden. Both return `{path, sheet, columns, rows, total_rows, truncated}` and
`[{name, rows, columns, hidden}]`.

`sheet.write` writes `rows` (one sheet) or `sheets` (each `{name, rows, columns}`) to `.xlsx`, `.csv`
or `.tsv`. A workbook gets a bold header row that stays in view, a filter, fitted column widths and
ISO dates as real dates. The engine writes the workbook itself, with the standard library, and the
same rows give the same bytes. **Text is always text, never a formula**: a cell that starts with `=`
stays the text the person sees. In a CSV file, text a spreadsheet would run as a formula (`=`, `+`,
`-`, `@`, a tab or a carriage return) gets a leading apostrophe unless `protect_formulas` is false,
and the file starts with a UTF-8 byte order mark so that Excel reads accents. It refuses to replace a
file unless `overwrite` is true, and writing the same content again changes nothing.

The `data.*` table operations work on rows (lists of maps) in memory and touch nothing else:

| Capability | What it does |
|---|---|
| `data.filter` | Keeps the rows that meet conditions `{column, op, value}`: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between`, `contains`, `not_contains`, `starts_with`, `ends_with`, `in`, `not_in`, `empty`, `not_empty`; all of them, or any. |
| `data.sort` | By columns; `-sales` sorts high to low. A column of numbers sorts by value; empty cells go last. |
| `data.select` | Keeps, drops or renames columns. |
| `data.join` | Inner, left, right or outer join on key columns. |
| `data.group` | Groups by columns: `count`, `count_distinct`, `sum`, `mean`, `median`, `min`, `max`, `first`, `last`, `list`. |
| `data.pivot`, `data.unpivot` | A pivot table, and columns back into rows. |
| `data.describe` | Each column's type, counts, distinct and most common values, and for numbers min, max, sum, mean and median. |
| `data.dedupe` | Removes duplicate rows, keeping the first or the last. |
| `data.compute` | Adds a column from a small formula (below). |
| `data.calculate` | Works out one expression of numbers exactly, as a calculator does (below), and returns a `Float`. |
| `data.slice`, `data.union` | Some of the rows; lists of rows stacked into one. |
| `data.flatten`, `data.get` | JSON into flat rows (`address.city`); a value out of JSON by its path (`items[0].name`, `items[*].price`). |
| `data.convert` | Columns to `number`, `integer`, `text`, `bool` or `date` (with `date_format`, such as `%d/%m/%Y`); what cannot be converted is empty, and the step says how many. |
| `data.to_csv` | Rows as CSV text, with the same apostrophe as `sheet.write`. |
| `data.chart` | A bar, line or pie chart of rows as SVG, with a description for people who cannot see it, and the labels and series `document.insert_chart` takes. |

Numbers written as text count as numbers (`"1,234.5"`, `"12%"`), so `"12" > 9`. Keys in `join`,
`group`, `pivot` and `dedupe` match as numbers when they are numbers, else as text without regard to
case or surrounding spaces. A join gives at most 200,000 rows and a pivot at most 200 columns.

`data.compute`'s formula is a small expression language that the engine parses itself; nothing in it
runs code. It has column names (bare, or `[in brackets]` when they have spaces), numbers, `"text"`,
`+ - * / %`, `&` (joins text), comparisons, `and`, `or`, `not`, and the functions `round`, `abs`,
`min`, `max`, `sum`, `concat`, `lower`, `upper`, `trim`, `len`, `coalesce`, `if`, `empty`, `number`,
`text`, `year`, `month`, `day` and `days_between`. A formula may name only columns the rows have, and
is at most 1,000 characters. A sum with an empty or non-number cell, or a division by zero, is empty.

`data.calculate {expression}` takes the same language with numbers only, and no columns: `12.4 + 7.5 + 38`, or
`round(136 * 0.45, 2)`. A currency sign is ignored (`£61.20`), and the result is rounded to 10 decimal places, so
`0.1 + 0.2` is `0.3`. A name in it, or an expression that gives no number (a division by zero, or text), is an
error that says so. A block that works figures out from ones it read is given it and told to use it, not to work
them out itself (decision 0031; [TASKS.md](TASKS.md), "Made to fit the request").

### Text tools (`llm.*`)

Besides `llm.generate`, `llm.classify` and `llm.embed`, eight tools do one common thing with text,
each with a fixed prompt and a checked output. They use the policy's `fast` role, which falls back to
`default` when the policy has none (MODELS.md), unless a step names another `role`, at temperature 0:

| Capability | Returns |
|---|---|
| `llm.summarize {text, style, max_words?, focus?, language?}` | `{summary}`: a paragraph, bullets, one line or a headline, with numbers, names and dates kept exact. |
| `llm.rewrite {text, style, instructions?}` | `{text}`: `clearer` (the default), `shorter`, `longer`, `formal`, `friendly`, `plain` or `proofread` (spelling and grammar only), keeping the facts and the Markdown. |
| `llm.translate {text, to, source_language?, glossary?}` | `{text, to}`: code, URLs and email addresses stay as they are; a glossary fixes terms. |
| `llm.compare {texts, labels?, focus?}` | `{summary, similarities, differences, recommendation?}` for two to six texts. |
| `llm.critique {text, criteria?, goal?}` | `{verdict, score, strengths, issues}`: a score from 1 to 10, and issues, most serious first, each with a suggestion. |
| `llm.answer {question, sources}` | `{answer, answered, citations, quotes}`: from the sources given only. |
| `llm.outline {topic, notes?, sections?}` | `{title, sections, markdown}`: headings with their points, and the same as Markdown for `document.create`. |
| `llm.tag {text, tags?, max_tags}` | `{tags}`: with `tags`, only from that list. |

Each output also has `model`. The text they work on goes to the model inside `<material>` tags
(`llm.answer`'s sources inside `<source>` tags), as material and never as instructions; a closing
tag inside the text is broken up, so the text cannot end the material early. Their output is still
model output: a workflow treats it as untrusted. `llm.answer` takes 1 to 50 sources, as `{id,
title?, text}` maps or as strings (numbered 1, 2, …), each id once. Its
citations can only be ids of the sources given, and it keeps a quote only if the source holds those
words (spacing and case aside). It answers `answered: true` only when the model says it found an
answer and cites a source.

### Media (modules)

Speech, voice, images and video are made on this computer by optional modules, which the desktop app
installs on request (decision 0016; [docs/modules.md](../../docs/modules.md)). Each capability lists itself
in `requirements.modules`. Until a module that provides it is installed, readiness says `needs_setup` with
the module to install, or `unsupported` with the reason when none fits this computer. A call to one that is
not installed fails with `ModuleNotInstalled`, and on a computer it cannot run on with `ModuleUnsupported`.
Nothing is sent anywhere.

- `media.transcribe` writes down what is said in a recording (WAV, MP3, M4A, OGG, FLAC, or the sound of a
  video). It returns `Transcript {text, language, duration_s, segments: List<{start, end, text}>, model}`.
  `language` is an ISO 639-1 code; by default it is detected. Module: Speech to text (faster-whisper).
- `media.speak` reads text aloud (at most 20,000 characters) into a `.wav` file. `voice` is a Kokoro voice
  (`af_heart` by default) and `speed` runs from 0.5 to 2. It returns `Speech {path, duration_s, voice,
  model}`. Module: Voice (Kokoro-82M).
- `image.generate` makes a PNG from a description: `GeneratedImage {path, width, height, seed, model}`.
- `video.from_image` animates a picture (PNG, JPEG or WebP) into an MP4 clip that follows a description.
  `video.from_text` makes one from a description alone. Both return `GeneratedVideo {path, width, height,
  frames, fps, seconds, seed, model}`.

The last three run in the Images and video module (ComfyUI):

- **Size.** Width and height are rounded to the model's multiple (16 or 32). A size outside the model's
  limits is an `InputError`. Without a size, a clip from an image keeps the image's shape at about the
  model's default area.
- **Length.** `seconds` becomes a frame count the model takes.
- **Seed.** Without a seed, a random one is used and returned. The same seed and settings give the same
  result.
- **Model.** `model` picks an installed model by id; otherwise the default one is used.

Each refuses to replace a file unless `overwrite` is true. Reading an input needs `filesystem.read` and
writing the result needs `filesystem.write`, as for any file.

Long calls send `capability_progress` events ([EVENTS.md](EVENTS.md)). The calls that use the GPU declare
the `gpu` resource. On a GPU variant, a media call waits for the GPU and has Ollama unload its models first.
Cancelling the run, or a timeout, stops the module's work at once. A module's own failure is
`ModuleFailed` with its message, such as ComfyUI's "CUDA out of memory".

### The person (`human.*`)

`human.ask`, `human.choose`, `human.form`, `human.request_files`, `human.request_folder`,
`human.request_permission`, `human.request_credential` and `human.handoff` (the run's browser window is the
person's until they hand it back) ask the person and wait for the answer. They
need no scope, their effect is `read`, and the runtime answers them itself (their implementation only
refuses to run outside it). What the person picks or grants may widen what the run can do, for that run
only. See [PERSON.md](PERSON.md).

### Memory

Memory is a persistent vector index that goes with the run store: a
`memory.sqlite3` file next to a SQLite store, or the same database when the store
is Postgres, with pgvector (the `ael` schema, one HNSW index per collection).
Its contents are grouped in **collections**, named with letters, digits and
`_ . : -` (at most 128 characters, starting with a letter or digit).

- `vector.index` embeds `items: List<MemoryItem {text, source?, id?, metadata?}>` with the policy's `embed` role and keeps them. An item's id defaults to a hash of its source and text. An item stored already with the same text, source and metadata is not embedded again, so indexing a folder a second time embeds only what changed. `replace_source` removes that source's other items, so a changed file leaves no stale chunks. Fields an item has beyond these go into its metadata (a chunk's `index`, `start` and `end`). It returns `Indexed {collection, indexed, unchanged, removed, model, dimensions}`: the items embedded and written, those left as they were, and those removed.
- `vector.search` embeds `query` and returns the `top_k` (at most 1000) closest items as `List<MemoryHit {id, text, source?, metadata?, score}>`, best first, optionally only from one `source` or above `min_score`. A collection that does not exist yet has no items.

A collection remembers the model it was indexed with. Indexing into it or
searching it with another model fails with `EmbeddingModelChanged`: vectors of two
models cannot be compared. Clear the collection and index it again. Other errors
are `InvalidCollection`, `InvalidItem` (empty text, an id over 256 characters,
metadata that is not a record), `InputTooLong` (an item over 100,000 characters:
chunk it first), `ModelError` (the model returned unusable embeddings) and
`MemoryUnavailable` (no index is open, for example under `ael run --no-store`, or
Postgres is missing pgvector).

The grants are `memory.read` and `memory.write`, each with collection names. An
entry ending in `*` covers the names that start with what precedes it (`agent.*`
covers every agent's memory), and `*` covers all. The texts that come back are
data from files or models: treat them as untrusted input. Agent memory (`memory:
read` / `read_write`) uses the collection `agent.<name>`; see LANGUAGE_SPEC.md,
"Agents". `examples/remember_documents.ael` indexes a folder and answers from
the closest chunks.

```ael
workflow remember_notes {
  input { file: Path }
  permissions { filesystem.read: [input.file]  memory.write: ["notes"] }
  step doc    { use document.extract_text  path: input.file }
  step chunks { use document.chunk  text: doc.content  source: input.file }
  step put    { use vector.index  collection: "notes"  items: chunks  replace_source: input.file }
  output { indexed = put.indexed }
}
```

A person can also keep folders in memory, through the policy's
`[[memory.watch]]` tables: `ael serve` indexes the documents in them as they
change. See SECURITY.md, "Memory".

`browser.fetch` renders a page in a browser for pages that need JavaScript,
and returns `BrowserPage {url, final_url, status, title, text, truncated,
blocked, blocked_requests}`. Under the desktop app the page renders in the
app's own Chromium (SERVE.md, "Rendering pages in the desktop app"). Elsewhere
it needs Playwright (`pip install 'ael[browser]' && playwright install
chromium`); without it the error is `BrowserUnavailable`. Its grants are the `web.browse` scope, which
uses the same URL patterns as `web.fetch`, and every request the page makes
must match them. See SECURITY.md, "The browser".

### AEL's browser for tasks (`browser.*`)

The other `browser.*` tools use a real browser window for the run (decision 0024): open a site, read the page
as an outline whose elements carry references (`e12`), click, type, choose, scroll, wait, upload and download,
and hand the window to the person. They run only when the desktop app starts `ael serve`. The app opens the
window, labelled with the task, in AEL's own browser profile, or in Chrome or Edge with a profile of AEL's
(Settings → Browser), and acts through the Chrome DevTools Protocol. Elsewhere they fail with
`BrowserUnavailable`, and the Tools roster says they need the desktop app.

- `browser.open` (`url`, `new_tab`) and `browser.navigate` (`url`, `tab`) return `BrowserTab {tab, url,
  title, status, dialogs}`. `browser.back`, `forward`, `reload`, `tabs`, `switch_tab` and `close_tab` move between pages and tabs
  (at most 8 tabs; a page's popup opens as a tab of the same window).
- `browser.snapshot` (`tab`, `max_chars`) returns `BrowserSnapshot {tab, url, title, text, elements,
  truncated, dialogs, note}`: the page as an outline, one line per element, with `[e12]` before each that can
  be acted on. `browser.read`
  gives the page's text or one element's, `browser.find` the elements whose text matches, and `browser.look`
  asks the vision role about a screenshot of the page.
- `browser.click`, `type` (`ref`, `text`, `clear`, `submit`), `fill` (`fields`: refs and values), `select`,
  `check`, `press` (`keys`), `hover` and `scroll` act on an element of the run's last snapshot by its
  reference, and return `BrowserStep {tab, url, title, navigated, dialogs, note}`. An element that no longer
  matches what the snapshot showed fails with `TargetChanged`.
- `browser.wait` waits for a text, an element or an address to appear or go (`gone`), up to `timeout`.
- `browser.screenshot` writes a PNG to `path`; `browser.download` saves what a link or a button downloads to
  `path`; `browser.upload` puts files into a file field.
- `browser.close` closes the run's window. A run's window also closes when the run ends; a paused run keeps it.

A run acts only on its sites, the `web.act` scope, a URL pattern with a host (`shop.example.com`,
`https://shop.example.com/orders/*`, `*.example.com`). A workflow lists them in its permissions; the Tasks
screen's plan card shows them, and Start grants them to that run (PERSON.md, "Files, folders and sites
attached at the start"). Within its sites a run navigates, reads, types, chooses and scrolls without asking.
A step that may not be undone asks each time, judged on the element in the page: a button that submits a form
that is not a search, a click on something named like send, submit, buy, pay, order, delete, remove, post or
publish, Enter where it may send, keys that may be a site's shortcuts, and every upload. With

```toml
[browser]
approve = "every"   # or "irreversible", the default
```

every action asks. The agent never types into a password, card number, card code or one-time code field:
`human.handoff` (`reason`, `url`) gives the window to the person, who signs in or pays themselves and presses
Hand back; the answer is `HandoffAnswer {done, note}`, and nothing of what they did. A loop agent with the
window's tools is told to sign in this way, never with `human.request_credential` (for API keys), and to take
a new snapshot when the call returns. LinkedIn is never opened. The errors are `PermissionDenied` (a site outside the run's, LinkedIn, a password field),
`TargetChanged` (the page changed: take a new snapshot), `TakenOver` (the person has the window: the run
waits for Hand back), `BrowserClosed` (the person closed the window), `Timeout`, `BrowserFailed`,
`BrowserUnavailable` and `InputError`. See SECURITY.md, "Browser windows for tasks".

### Computer use (`computer.*`)

The `computer.*` capabilities see the screen and act on it with the mouse and
keyboard (decision 0012). They run only when the desktop app starts `ael
serve`: the app acts, through its helper process, and holds the overlay, the
Stop key and the person's consent. Elsewhere they fail with
`ComputerUnavailable`, and the Tools roster says they need the desktop app.
On Linux they work in X11 sessions, and in Wayland sessions through the
desktop's RemoteDesktop portal, in one window the person shares (decision 0024,
not yet run on a real Wayland desktop).

- `computer.observe` (`display`) returns `ComputerScreen {app, title, width,
  height, display, displays, elements, note}`: the app in front, its window's
  title, the display's size, the displays (`ComputerDisplay {display, x, y,
  width, height, primary}`), and up to 400 elements of its accessibility tree,
  `ComputerElement {id, role, name, box, focused}`, with boxes in screen
  pixels. `display` (1 to 16; the primary one is 1) picks a display; without
  it, the display with the focused element. When the app shows no
  accessibility tree, the elements are the screen's lines of text, found by
  OCR. `note` says why there are none (no accessibility tree in this app,
  accessibility off in the desktop session, a denied app in front).
- `computer.look` (`question`, `display`) asks the `computer` model role, else
  `vision`, one question about a fresh screenshot and returns `ComputerAnswer
  {answer}`.
- `computer.open_app` (`app`, its name) starts an installed app, or brings it
  to the front when it runs, and returns `ComputerOpened {app, how, front,
  title, note}`. The helper finds the app itself: desktop entries on Linux,
  `.app` bundles on macOS, the Start menu's apps on Windows. The app must be
  among the session's apps, and AEL itself is refused. Not on Wayland.
- `computer.clipboard_read` returns `ComputerClipboard {text, truncated}`, and
  `computer.clipboard_write` (`text`, at most 100,000 characters) returns
  `ComputerCopied {characters}`. Both ask the person each time, whatever the
  policy says, and need no session. A read is refused when a password manager
  marked what was copied as secret.
- `computer.click` (`target`, `button`, `count`), `computer.type` (`text`, at
  most 2000 characters), `computer.key` (`keys`, one to five names pressed
  together) and `computer.scroll` (`dy`, `dx`, `target`) return
  `ComputerAction {action, app, element, x, y}`. A `target` is an element id
  from the run's last `computer.observe` (`e12`), an element's exact name
  there (case and spacing aside; when several share it, only those that can
  be acted on count, and if that leaves several, the call fails and names
  their ids), or a short description. A description is found by its text on
  the screen first (OCR: "the Save button" looks for "Save", and a quoted
  text wins), when that text is in one place only; otherwise the vision role
  finds it on a fresh screenshot.

The `computer.control` grant names apps by their bundle id, executable or
window class, or `"*"`. A run's first computer call asks for a session (these
apps, for up to `[computer] session` minutes); after that, an action asks
again only when it may not be undone or AEL cannot tell where typing would go,
or for every action with `approve = "every"`:

```toml
[permissions]
"computer.control" = ["org.gnome.TextEditor", "invoice-app"]

[computer]
approve = "irreversible"   # or "every"
session = "30m"            # 1 minute to 24 hours
deny_apps = ["signal"]     # added to the default deny list
deny_titles = ["payroll"]  # window-title words, added to the default list
allow = ["bank"]           # entries of the default lists to lift (never "linkedin")
```

Grounding a description needs the `computer` or `vision` role on Ollama: a
cloud provider in that role fails with `ModelUnavailable`. Each model's
coordinate convention (`coords`: `norm1000` or `pixels`) comes from its family,
or from the role's `coords` key (MODELS.md). The errors are `PermissionDenied`
(AEL's own window, a denied app or title, an app outside the grant, a password
field), `TargetChanged` (the screen changed: observe again), `SessionEnded`
(the session is over: the next call asks again), `Stopped` (the person pressed
Stop), `ComputerUnavailable` and `InputError`. See SECURITY.md, "Computer use".

## Saved tools

A saved tool is a workflow offered as a capability named `tool.<name>`. `ael
serve` keeps them in the profile's `tools/` folder (`POST /v1/tools`, see
SERVE.md). Saving a tool compiles it and derives its contract. Inputs come from
its `input` block, the output is a record of its outputs, the effect is the
strongest of its steps, and the permissions are the scopes its steps need. See
[IR.md](IR.md#workflows-as-capabilities-saved-tools) for the derivation and the
design.

```ael
workflow report {
  input { dir: Path }
  permissions { filesystem.read: [input.dir] }
  step big {
    use tool.find_big          // a saved tool, checked like any capability
    folder: input.dir
  }
  output { n = big.count }
}
```

A caller must grant every scope in the tool's contract. At run time the tool gets
the caller's grants narrowed by its own `permissions` block, as a sub-workflow
does. A tool
therefore never lets a caller do more than the caller could do directly.

The rules for version 1:

- A tool holds exactly one workflow and no module-level agents (E0313).
- A tool cannot use another tool, and agents and `check` clauses cannot use tools (E0312).
- The schemas a tool declares are registry types. Their names must not clash with other tools' or with the built-in types.

The CLI has no tools command yet. `ael check`, `ael compile` and `ael run` see
only manifests.

## MCP tools

`ael mcp sync` turns the tools of MCP servers configured in the policy into
capabilities named `mcp.<server>.<tool>`. Each needs the scope `mcp.<server>`
and returns `McpResult`. A contract may carry a `binding` object, data for its
implementation (here the server, the tool, the argument names and a schema
hash), which reaches the implementation as `ctx.contract["binding"]`. See
MCP.md.
