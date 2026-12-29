# Coding tools and the code index

M14 gives tasks the tools to work on code: an index of each project, tools that read, change, test and
serve it, git, long-running processes, AEL's project templates, optional language servers, and an eval.
Decisions: [0023](../../docs/decisions/0023-m14-coding-tools.md). Security: [SECURITY.md](SECURITY.md),
"The coding agent (decision D9)". Every tool's contract is in `capabilities/manifests/code.json`, `git.json`
and `process.json`; [CAPABILITIES.md](CAPABILITIES.md) lists their effects and scopes.

## Where the tools may work

The code, git and command tools need the coding agent's scopes on a folder: `workspace.read`,
`workspace.write`, `terminal.run` and `git.commit` (`policy.WORKSPACE_SCOPES`). Three things grant them:

- a folder in the policy's `[workspace]` section (the Workspace screen's "Let the agent work in this folder");
- a folder the person attaches to a task's request marked "for code", for that run only;
- a folder the person picks on a folder card (`human.request_folder` with `code: true`), for that run only.

A folder given for code grants no `filesystem.write`: every change goes through the code tools, under D9. The
home folder and a disk's root are refused.

## How a task about code is planned

The block planner (`ael draft --blocks`, `POST /v1/draft` with `"blocks": true`) is shown the coding tools only
for a task about code: one given folders for code (`code_folders` in the draft request, which the app fills with
the folders attached for code), or one whose words are about code ("build me a website", "the failing tests",
"my repo"). Otherwise its prompt leaves them out, to fit an 8k context. For a task about code:

- the prompt adds the main coding tools and scopes, and asks for one block that does the whole job on the
  project, with `code.*` and `process.*`. It names the folders given for code; with none, that block asks the
  person for one (`human.request_folder` with `code: true`).
- AEL then puts the model's outline the way the coding tools work (`ael.planner.blocks.for_code`). It narrows
  or joins what the model wrote. It never widens what the run is granted: a task's permissions only narrow the
  policy's and the person's grants.
  - A block with coding tools loses the file tools that write, `filesystem.*` and `code.python`. Its changes
    go through `code.edit` and `code.create`, under D9.
  - For the code and process families, and git when the block names it, the block gets the family's core
    tools (`CODING_CORE`, 15 tools, about 5,400 characters of descriptions) and `tools.search` for the rest.
    The descriptions of all 39 come to about 12,800 characters, more than half of the 24,000 a local model
    takes in by default (`models.max_input_chars`).
  - A coding block whose result only the next coding block uses is joined to it. qwen3.5:9b splits "make it,
    test it, start it" into three blocks.
  - A coding block gets at least 15 turns, and the person's request as its context: a small model's objective
    can leave parts of the request out ("check it works, then start it").
  - The task's file write permissions go when no block still needs them. Each folder given for code gets
    `workspace.read`, `workspace.write` and `terminal.run` in the task's permissions.

## The code index

`ael.code.index` keeps one SQLite file per project folder, `<base>/.ael/code/<key>.sqlite3` (the key is a hash
of the folder's real path; the file is readable by its owner only), next to the policy. Every tool that uses
it brings it up to date first:

- **Files.** ripgrep lists them (`rg --files`: it skips what `.gitignore` ignores without running git, so a
  repository's own config runs nothing). Without ripgrep, a walk reads the top `.gitignore`. Dependency and
  build folders (`node_modules`, `.venv`, `dist`, ...) are skipped either way, and so are links that lead
  outside the folder. At most 50,000 files.
- **Hashes and the Merkle tree.** A file whose size and modification time are unchanged is not read again. One
  that changed is hashed (SHA-256) and parsed again only if its hash changed. Each folder's hash covers its
  entries' names and hashes, so the root hash names the whole snapshot (`code.index_status` reports it).
- **Symbols.** Files in a language with a grammar are parsed with tree-sitter. The grammar's tags query gives
  what a file defines (name, kind, lines, first line) and the names it uses. Files over 1 MB, binary files and
  files that are not UTF-8 are listed but not parsed.
- **Chunks for semantic search.** Each definition (cut into parts past 80 lines), and text files without
  definitions in parts of 60 lines, are embedded on the first `code.semantic_search` of a project, at most
  1,500 per call, with the policy's `embed` role. Without an embedding model the tool says so.

**Grammars** are Python wheels in the engine's `code` extra, bundled with the app (nothing is downloaded at run
time): tree-sitter 0.27.0 with Python, JavaScript, TypeScript and TSX, Go, Rust, Java, C, C++, C#, Ruby, PHP
and Bash, all MIT: 2.1–3.1 MB of wheels by platform, 24.7 MB installed on Linux. Without the extra, the index
keeps files and hashes only.

**The repo map** (`code.repo_map`) uses the method aider made known: files are nodes, a file that uses a name
another defines gets an edge to it, PageRank ranks the files, and each file's rank is shared among its
definitions that others use. The map lists the best ones with their first lines within a budget (6,000
characters by default). `focus` files and `mention` names weigh more.

## The tools

**Reading** runs nothing of the project's: `code.index_status`, `search` (ripgrep, with context lines),
`symbols`, `definition`, `references`, `outline`, `repo_map`, `read` (lines, or one definition by name),
`tree`, `find_files`, `project`, `packages`, `diagnostics`, `semantic_search`, `templates`; `git.status`,
`diff`, `log`, `show`, `blame` and `branches`; `process.list` and `process.logs`.

**Changes** are approved as diffs, one by one (D9), except in a project the task created (below):
`code.edit` (replacements of exact text, or the whole file), `create`, `move`, `delete` (never a folder that
holds a git repository) and `rename_symbol`. None writes inside `.git`.

**Commands** run as `terminal.run` runs them and are approved the same way, unless one of the person's allow
rules covers the command line: `code.test`, `code.format` and `code.install` (the command is worked out from the
project's own files by `ael.code.project`: `package.json` and its lock file, `pyproject.toml`,
`requirements.txt`, `setup.py`, `go.mod`, `Cargo.toml`), and `process.start`. The approval card shows the
command line, the folder, and where it runs (this computer, or a container).

**Keys in commands** (decision 0026, item 4). `terminal.run` and `process.start` take `keys`: the names of saved
API keys the command needs, at most 8. A key goes into the environment variable its `[keys.<name>]` table names
with `env` ("Commands get it as" in Settings → API keys). A key without one cannot be given to a command. A command
with keys always waits for approval, even under an allow rule. Its card names each key and its variable. The
value goes only into the command's environment: never into the command line, the model's context, the run's
record or the log. In a container it is passed by name (`--env GITHUB_TOKEN`). The command's output is masked
where it holds a key's value, and a run that resumes checks that the keys are still the ones approved
(`ApprovalStale`). AEL refuses variables it keeps for itself: `PATH`, `HOME`, `SHELL`, `LD_PRELOAD`,
`NODE_OPTIONS`, `PYTHONPATH`, `GIT_SSH_COMMAND` and others, and names that start with `AEL_`, `LD_`, `DYLD_` or
`BASH_FUNC_`.

```toml
[keys.github]
urls = ["https://api.github.com"]
env = "GH_TOKEN"            # a command you approve may get it as $GH_TOKEN
```

**git.** `git.commit` and `git.push` are always approved; the push card names the remote, its address, the
branch and the commits it sends. `git.clone` and `git.pull` fetch from the network (effect `external`,
approved by default). `git.pull` only fast-forwards and a push is never forced. `git.checkout` (git refuses
when uncommitted work would be lost), `git.stash` and `git.init` have effect `write`, so they wait only if the
policy's `[approvals]` asks for writes. Every git call turns off the repository's own programs. A repository
whose config defines filters, includes another file or moves its work tree is refused. Before a push or a
pull, so is one whose config names an SSH command, a proxy, an askpass program or a credential helper. Only
https, ssh and git remotes are used.

**Processes.** `process.start` starts a command that keeps running, such as a dev server, and returns when it
prints a local address (`http://localhost:5173/`), opens `ready_port`, exits, or `wait_s` passes. The engine
keeps at most 8 and the last 2,000 lines of each one's output. A process belongs to the engine, not to the
run: it keeps serving after the task ends, until the person stops it (the run card's Stop, or
`POST /v1/processes/{id}/stop`), the task is cancelled, or the engine stops. A task may see, read and stop
only the processes in folders where it may run commands.

## Projects a task creates (D9, decision 0023 item 1)

`code.new_project` makes a project from one of AEL's templates in a new, empty folder, after one approval
that lists the files it will write:

| Template | What it is | Needs | Tests | Serves |
|---|---|---|---|---|
| `static-site` | HTML, CSS and JavaScript in `public/` (the folder to deploy) with a small Node.js server, no packages | Node.js 20 | `npm test` (`node --test`) | `npm run dev` (port 4173, or `npm run dev -- <port>`) |
| `node-library` | a JavaScript module, no packages | Node.js 20 | `npm test` (`node --test`) | none |
| `vite-react` | a React 19 app in TypeScript with Vite and Vitest | Node.js 22.12, and the network for `npm install` (about 60 MB of packages) | `npm test` | `npm run dev` (port 5173) |
| `python-package` | a Python package, no packages | Python 3.10 | `python -m unittest discover -s tests` | none |

After that, the task's writes in the project go in without a click, and the engine emits
`approval_not_needed` for each (EVENTS.md). Instead, every command of the run, wherever it runs, waits for the
person while the project holds changes nobody has reviewed, whatever the allow rules say. Its card shows every
change since the last command the person approved (`changes`: the files and one diff). The rules, in
`ael.code.rule` and `ael.code.review`:

- The engine keeps a copy of each project as last reviewed in `<base>/.ael/code/reviewed/<run id>/`, outside
  every folder the run may write: first AEL's template files, then what an approved command left behind.
- The approval is bound to the projects as they were shown (a digest). A write between the approval and the
  command makes the approval stale: the command does not run, and the agent asks again.
- Writes in dependency, build and git folders, writes outside the project, and writes while a process runs in
  the project (a dev server may load what is written) are approved one by one, as everywhere else. So are
  writes in a project of more than 5,000 files or 50 MB, which cannot be copied whole.
- In a folder that existed before the task, every diff is approved, as before.

## Language servers (decision 0023 item 3)

Two optional modules in Settings → Modules give `code.definition`, `references`, `diagnostics` and
`rename_symbol` answers from the types; without them, these tools answer from the code index (names, not
types):

| Module | Server | Languages | Download |
|---|---|---|---|
| `typescript-lsp` | TypeScript 7.1.2's native `tsc --lsp --stdio` (Apache-2.0) | TypeScript, TSX, JavaScript | 10.7–11.6 MB per platform (about 31 MB unpacked) |
| `python-lsp` | pyright 1.1.414's `langserver.index.js --stdio` (MIT) | Python | 4.2 MB (19.5 MB unpacked), plus Node.js 24.24.0 for modules once (about 38–58 MB) |

Both are fetched from the npm registry (`registry.npmjs.org`, tarballs only) and checked against pinned
SHA-256 hashes. A server starts per project folder and language on first use and stops 10 minutes after its
last use. It reads the project's files and runs none of its code.

## The coding eval

`ael eval --set coding` runs `coding_eval.json`: 10 small Python projects (6 bugs to fix, 4 features to add),
each with failing tests. The agent gets a block with the code tools and a folder of its own. Its changes are
approved, and its commands run only in a container (`--image`, by default `python:3.12-slim`, which must be
present already: the eval never pulls; `--network none`, no new privileges, the folder mounted). Grading puts
back the original tests and runs them in the same image. The eval reports passes, turns and time per task and
category. Results on the dev box are in decision 0023.

## Not built yet

- Language servers for other languages, and code actions or completions from a server.
- A setting in the app for running a folder's commands in a container (it is written in the policy,
  `[[terminal.containers]]`).
- Templates beyond the four above; a template from a URL.
- More of the plan's tool targets: 25 code tools of 50, and 5 terminal and process tools of 8. Git has 13 of
  12.
