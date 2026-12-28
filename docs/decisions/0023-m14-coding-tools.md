# 0023. Coding tools and the code index (M14)

- Status: items 1–3 decided by the owner on 2026-12-27; item 4 was the agent's call, told to the owner then;
  the other items are proposed by the agent in M14, for the owner to confirm. It follows the plan's M14
  ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 5 and 7, and "To decide later") and decisions D9, 0016,
  0020, 0021 and 0022. Item 9 changes a rule of decision 0021; item 15 lists what M14 does not build.
- Date: 2026-12-28

## Context

M14 asks for the code index (file hashes in a Merkle tree, tree-sitter symbols, a ranked repo map, ripgrep,
optional semantic chunks), the code, git and process tools, project scaffolds and the coding eval. It is done
when the eval has local results and a task has scaffolded, edited, tested and previewed a site.

Facts that shaped the design:

- D9, as the owner confirmed it in M5: every edit is approved as a diff, and every command unless one of the
  person's allow rules covers it. A task that builds a website from scratch would ask for dozens of diffs.
- Until M14, the coding tools worked only in the Workspace's opened folder (`[workspace]` in the policy). A
  task had no way to be given a folder to code in.
- tree-sitter's grammars come as single-language wheels (MIT). `tree-sitter-language-pack` fetches its
  grammars at run time, which AGENT_PLAN asked to verify before M14.
- TypeScript 7 (the native compiler) has its own language server, `tsc --lsp --stdio`, in a native binary
  per platform. pyright, the Python language server, is JavaScript and needs Node.js.
- A small local model (qwen3.5:9b) often puts a change in the same turn as reads. M12 refused such a turn
  whole, and the model could repeat it until its turns ran out.

## Decisions

1. **D9 for new projects: review at each command** (owner). `code.new_project` makes a project from one of
   AEL's templates in a new, empty folder after one approval that lists its files. The run's writes in that
   project then go in without a click (`approval_not_needed` events), and every command of the run waits for
   the person while the project holds changes nobody has reviewed, whatever the allow rules say. Its card
   shows every change since the last approved command (the files and one diff), so no code runs unreviewed.
   - The engine keeps the reviewed copy in `<base>/.ael/code/reviewed/<run id>/`, outside every folder the
     run may write: AEL's template files first, then what each approved command left.
   - The approval is bound to a digest of the projects. A write between the approval and the command makes
     it stale; the command does not run and the agent asks again.
   - Writes in dependency, build and `.git` folders, outside the project, while a process the task started
     runs in it, or in a project too large to copy (5,000 files or 50 MB) are approved one by one.
   - A folder that existed before the task keeps one approval per diff.
2. **The task asks for a folder** (owner). The person attaches a folder to the request marked **for code**,
   or picks one on a folder card that asks for code (`human.request_folder` with `code: true`). The grant is
   `workspace.read`, `workspace.write`, `terminal.run` and `git.commit` on that folder, for that run only,
   and never `filesystem.write`, so every change goes through the code tools under D9. The home folder and a
   whole drive are refused. A card that did not ask for code grants none, whatever the answer says.
3. **Language servers as modules** (owner). Two optional modules in Settings → Modules, each installed on
   request with its size shown:
   - `typescript-lsp`: TypeScript 7.1.2's native `tsc --lsp --stdio` (Apache-2.0,
     <https://github.com/microsoft/TypeScript>), from the npm packages
     `@typescript/typescript-<linux-x64|win32-x64|darwin-x64|darwin-arm64>`. No Node.js needed.
   - `python-lsp`: pyright 1.1.414 (MIT, <https://github.com/microsoft/pyright>), run by Node.js 24.24.0
     for modules, which the app installs into `<data>/modules/.runtime/` once.
   - **Sizes, corrected.** The owner was told about 35 MB (TypeScript) and 20 MB (Python): those were the
     unpacked sizes. The downloads are 10.7–11.6 MB for TypeScript (about 31 MB unpacked) and 4.2 MB for
     pyright (19.5 MB unpacked), plus Node.js for modules, 38–58 MB depending on the platform, for the
     Python module. The Modules screen shows the Node.js download with the module's.
   - Each archive is pinned by URL, SHA-256 and size (checked against npm's published sha512). The
     modules' new runtime kind `lsp` has no Python environment ([docs/modules.md](../modules.md)).
   - Without a server, `code.definition`, `references`, `diagnostics` and `rename_symbol` answer from the
     code index (names, not types).
4. **Grammars are bundled** (the agent's call, told to the owner on 2026-12-27). The engine's `code` extra
   holds tree-sitter 0.27.0 and twelve single-language grammar wheels (Python, JavaScript, TypeScript and
   TSX, Go, Rust, Java, C, C++, C#, Ruby, PHP, Bash), all MIT, in the engine bundle. **Size, corrected:** the
   owner was told about 3.5 MB; the wheels are 2.1–3.1 MB by platform, and 24.7 MB installed on Linux (the C#
   and C++ parsers are the largest). Not `tree-sitter-language-pack`: it downloads grammars at run time.
   Nothing is fetched while the index runs.
5. **The npm registry as a download host.** The app's downloader and the module manifests accept
   `https://registry.npmjs.org/` for package tarballs only (`<package>/-/<file>.tgz`), beside Hugging Face and
   GitHub. The language servers are published there and nowhere else with a pinnable URL.
6. **Processes outlive their run.** A dev server a task started (`process.start`) keeps serving after the
   task ends, so the person can use the preview. It stops when the person presses Stop on the run card
   (`POST /v1/processes/{id}/stop`), when the task is cancelled, or when the engine stops. The engine keeps
   at most 8. A task may list, read and stop only processes in folders where it may run commands.
7. **Previews from a task open in the browser.** The run card lists the run's processes and offers
   **Open** for each local address a process printed; the app opens it in the system browser, and only for
   `localhost`, `127.0.0.1` or `[::1]`. The Workspace's preview tabs need an opened folder, which a task does
   not have, so a task's `preview.open` does not open a tab.
8. **The planner is shown the code tools for a task about code, and its outline is put the way they work.**
   Other tasks' planner prompt still leaves out `workspace.*`, `terminal.*`, `git.*`, `preview.*`, `code.*`
   (other than `code.python`) and `process.*`, to fit an 8k context. A task given folders for code
   (`code_folders` in the draft request) or whose words are about code gets the main coding tools and scopes,
   and a note asking for one block that does the whole job on the project. Then AEL narrows or joins what the
   model wrote (`for_code`, [CODE.md](../../engine/docs/CODE.md)):
   - a coding block loses the file tools that write, `filesystem.*` and `code.python`;
   - it gets the core tools of the code and process families, and of git when it names git (15 tools, about
     5,400 characters of descriptions instead of about 12,800 for all 39), and `tools.search` for the rest;
   - a coding block whose result only the next coding block uses is joined to it;
   - it gets at least 15 turns and the person's request as its context;
   - the task's file write permissions go when nothing needs them, and the folders for code get the coding
     scopes in the task's permissions. A task's permissions only narrow what the policy and the person grant.

   Each of these came from a failed run of the site task on the local model (see Results).
9. **Several calls in one turn** (changes decision 0021). A turn may still hold several calls only when every
   one reads. When it holds a change with other calls, the calls before the first change run (or the change
   alone, when it comes first), and the model is told which did not run and why. M12 refused the whole turn.
   In the coding eval, `add-peek` failed after 13 such turns in a row; it passed in 6 turns after this change.
10. **git without a click for local branch work.** `git.checkout`, `git.stash` and `git.init` have effect
    `write` and wait only if the policy's `[approvals]` asks for writes. `git switch` refuses when
    uncommitted work would be lost, and a stash can be taken back. `git.clone` and `git.pull` fetch from the
    network (effect `external`, approved by default); a pull only fast-forwards. `git.push` is always
    approved, never forced, and skips the repository's hooks; its card names the remote, its address, the
    branch and the commits. For a push or a pull, a repository whose own config names an SSH command, a
    proxy, an askpass program or a credential helper is refused, and only https, ssh and git remotes are
    used. **For the owner to confirm**: checkout without a click goes beyond "approve each diff", since it
    changes files to an earlier committed state.
11. **The coding eval runs commands only in a container.** `ael eval --set coding` (`coding_eval.json`: 10
    small Python projects, 6 bugs and 4 features, each with failing tests). Changes are approved; commands
    run in an image that is already present (`python:3.12-slim` by default; the eval never pulls), with
    `--network none` and no new privileges. A command that would run on the host is refused. Grading puts
    the original tests back and runs them in the same image.
12. **The retrieval eval accepts the code tools.** Six labelled requests about code also accept the code
    tool that answers them (`code.edit` beside `workspace.edit`, `process.start` beside `terminal.run`,
    ...). With 128 tools, by words alone: recall@1 0.629, @5 0.888, @10 0.914, MRR 0.729, tasks coverage@10
    0.672 and @20 0.766, above CI's gate (0.90, 0.87, 0.72, 0.75) by small margins. M11 had 0.922 and 0.751
    with 83 tools.
13. **Changed files are named from the project.** A command's card lists files relative to the run's
    folder, or, for a project outside it (a folder given for code), under the project's own name
    (`bakery/public/index.html`), with the project's full path above them.
14. **The static-site template's server** takes its port as an argument (`npm run dev -- 5000`), since
    commands get a clean environment without `PORT`, and starts from a folder reached through a symlink
    (macOS's `/var` is one).
15. **Not in M14.**
    - Keys as environment variables for commands, which decision 0021 moved to M14. **Proposed: M17**, with
      the connectors, where deploy commands need them.
    - The Workspace's own coding agent keeps its nine tools (the four `workspace.*`, `terminal.run`,
      `git.status`, `git.diff`, `git.commit`, `preview.open`); the new tools are for tasks.
    - A setting in the app for running a folder's commands in a container (it is written in the policy).
    - The plan's tool targets ("targets, not promises"): code 25 of 50, terminal and processes 5 of 8; git
      has 13 of 12.
    - Language servers for other languages; code actions and completions.

## Results on the dev box

AMD Ryzen 9 5900HS, RTX 3070 Laptop (8 GB), Linux; Ollama 0.40.25; qwen3.5:9b-q4_K_M with `num_ctx` 8192 for
the agent role; commands in `python:3.12-slim` with Docker.

The coding eval, `ael eval --set coding`, on 28 December 2026, with the final code: **10 of 10** (fix 6 of 6,
feature 4 of 4), 6.5 turns and 53.1 s per task on average, 531.5 s in all; the GPU went to 82 °C.

| Task | Turns | Tool calls | Seconds |
|---|---|---|---|
| fix-average | 6 | 5 | 34.7 |
| fix-slugify | 6 | 5 | 34.3 |
| fix-fizzbuzz | 5 | 5 | 39.2 |
| fix-discount | 8 | 7 | 52.1 |
| fix-duration | 5 | 5 | 37.5 |
| fix-roman | 6 | 7 | 58.9 |
| add-median | 5 | 4 | 55.2 |
| add-peek | 6 | 5 | 56.0 |
| add-word-count | 6 | 5 | 61.9 |
| rename-function | 12 | 11 | 101.0 |

A run the day before, before item 9, passed 9 of 10 (7.1 turns, 74.8 s per task): `add-peek` failed after 16
turns, 13 of them refused for holding a change with reads. Each fixture fails its tests as given. The eval set
was written for M14 by the agent; it is small, and its tasks are not an independent measure.

**A site scaffolded, edited, tested and previewed by a task**, on the local model, through the engine: the block
planner drafts the task with a folder given for code, and the run gets that folder's grants. The request was
"Make a one-page website for a small bakery called Crumb & Co in my folder: its name, opening hours (Tue-Sat
7-15) and address (12 Mill Lane). Check it works, then start it so I can see it." A script stood in for the
person: it approved the new project, and a command only when it was one of the template's own on this
computer and every change it would run was a page under `public/`. Commands ran on this computer with Node.js 26.15.1.
Six runs with item 8's final form, on 28
December 2026:

| Run | Draft (s) | Run (s) | Turns | Largest conversation (characters) | Approved | The page has |
|---|---|---|---|---|---|---|
| 1 | 12.1 | 29.4 | 7 | 13,523 | new project, `npm test`, `npm run dev` | name, hours, address |
| 2 | 13.8 | 60.2 | 6 | 13,449 | new project, `npm run dev` | name, address |
| 3 | 68.8 | 95.2 | 10 | 16,540 | new project, `npm test`, `npm run dev` | name, hours, address |
| 4 | 20.1 | 54.5 | 7 | 14,010 | new project, `npm test`, `npm run dev` | name, hours, address |
| 5 | 27.2 | 149.9 | 10 | 16,817 | new project, `npm test`, `npm run dev` | name, hours, address |
| 6 | 31.7 | 76.4 | 7 | 13,519 | new project, `npm test`, `npm run dev` | name, hours, address |

Each run planned one block, made the project from `static-site`, edited `public/index.html` without a click,
and left the page served at `http://localhost:4173/`. Run 2 did not test, and its page has no hours. One
more run's output was not kept, so its result is unknown. The GPU reached 98 °C over these runs.

Before item 8 took that form, the same task failed:
- shown no code tools, the planner wrote `filesystem.write` and `code.python`;
- shown them, it split the work into four blocks with `filesystem.*`, and the repairs failed;
- told to use the code tools, it kept `filesystem.write` in the task's permissions, which a folder for code
  does not grant, so the run stopped at its start;
- with one block, the model gave it 3 turns, and the page was not edited;
- with all 39 coding tools, the conversation passed 24,000 characters at turn 6;
- with the core tools, the objective left out "check it works, then start it", and the run did neither.

The app's E2E test (`app/tests/e2e/coding.spec.ts`, with a scripted model) checks the same flow end to end in
the app: the folder attached for code, the cards, the files on disk, the process list, Open and Stop.

## Consequences

- A task can build a site from nothing with a handful of approvals: one for the project and one per command,
  each command showing what changed. In a folder that existed before, the person still sees every diff.
- The approvals a coding task asks for carry previews the app shows: a new project's files, a command's line,
  folder, place and changes, a push's commits.
- The engine now owns long-running processes beyond a run's end, and stops them when it stops.
- Two more download hosts' worth of trust: the npm registry, for pinned tarballs only.

## Sources

- tree-sitter 0.27.0 and the grammar wheels (PyPI, MIT): <https://pypi.org/project/tree-sitter/>; the tags
  query convention: <https://tree-sitter.github.io/tree-sitter/4-code-navigation.html>.
- aider's repo map (the PageRank method): <https://aider.chat/docs/repomap.html>.
- TypeScript 7.1.2 (Apache-2.0): <https://github.com/microsoft/TypeScript>; its native packages
  `@typescript/typescript-<platform>` on <https://www.npmjs.com/>, which ship `tsc` with `--lsp`.
- pyright 1.1.414 (MIT): <https://www.npmjs.com/package/pyright>.
- Node.js 24.24.0 (MIT): <https://nodejs.org/dist/v24.24.0/>.
- ripgrep's `--files` and `.gitignore` handling: <https://github.com/BurntSushi/ripgrep/blob/master/GUIDE.md>.
