# Contributing

AEL is at an early stage and is developed in small, stacked pull requests that
follow the milestones in [docs/plan/DESKTOP_PLAN.md](docs/plan/DESKTOP_PLAN.md).

## Outside contributions

- **Issues** (bugs, questions, ideas) are welcome.
- **Pull requests to `engine/`** are welcome. The engine is MIT licensed, and by
  opening a pull request you agree that your contribution is licensed under the
  same MIT terms.
- **Pull requests to anything outside `engine/`** can't be accepted yet. Those
  parts are all rights reserved (see [LICENSE](LICENSE)). Please open an issue
  instead.

## Setup

See the [README](README.md#development-setup): `scripts/bootstrap-dev.sh` once,
then `. scripts/dev-env.sh` in every shell. Keep everything inside the checkout:
toolchains in `.tools/`, caches in `.cache/`, data in `.data/`.

## Pull requests

- One milestone sub-PR at a time. Each PR leaves the tree working and adds tests.
- Update the docs with the code, and update the **Milestone status** table in
  `docs/plan/DESKTOP_PLAN.md` (the product) or `engine/docs/ROADMAP.md` (the engine).
- Never describe planned work as implemented. The status tables are the source
  of truth.
- Record a change of direction against the plan in `docs/decisions/` (one short
  file per decision: context, options, choice, consequences).
- CI must be green on Linux, Windows and macOS (Intel). Apple Silicon is checked on the
  owner's Mac before merging ([decision 0001](docs/decisions/0001-apple-silicon-verification.md)).
- Cite sources (versions, licences, download URLs, checksums) in the PR body when
  a PR adds or updates a dependency or a downloaded component.

## New capabilities

A built-in capability needs, besides its contract and its tests:

- a `catalog` block in its manifest (domain, verb, objects, tags, the phrases people use for it, when to
  use it and when not to, example calls), which the tool index searches
  ([engine/docs/CAPABILITIES.md](engine/docs/CAPABILITIES.md), "Search metadata"); a manifest with a
  bad block does not load;
- a line or two in `engine/src/ael/tool_search_eval.json` with requests that should find it, in words
  other than its phrases. `ael tools eval` measures them, and CI fails if search by words falls below
  its gate ([engine/docs/TOOLS.md](engine/docs/TOOLS.md)).

## Engine tests

```bash
. scripts/dev-env.sh
cd engine
python -m pytest -q
```

- Docker sandbox tests run when Docker and `python:3.12-slim` are present.
- Postgres store tests run with `AEL_TEST_POSTGRES=postgresql://...` pointing at a
  throwaway database, for example a disposable `pgvector/pgvector:pg16` container.
  Never point it at a database you care about.
- The fuzz tests (`tests/test_fuzz.py`, Hypothesis) try 150 examples per property.
  `AEL_FUZZ_EXAMPLES=5000` runs a deeper search; a failure prints the smallest input
  that breaks the property.

## App tests

```bash
. scripts/dev-env.sh
pnpm install
pnpm app typecheck && pnpm app test
pnpm app build && pnpm app test:e2e
```

The third line runs the TypeScript checks and the unit tests (vitest). The fourth builds the app and
runs the Electron end-to-end tests with the real engine.

The end-to-end tests run the engine from `.venv`, or from `AEL_ENGINE_COMMAND` (a
JSON array). Every UI change adds screenshots of the light and dark themes to its
PR; the end-to-end tests write them to `app/test-results/screenshots/`.

Each screenshot is also an accessibility audit (axe-core, WCAG 2.2 A and AA), written to
`app/test-results/accessibility/`; a violation fails the test
([docs/accessibility.md](docs/accessibility.md)). `AEL_A11Y_REPORT_ONLY=1` writes the
audits without failing. `performance.spec.ts` checks the start-up and memory budgets
([docs/performance.md](docs/performance.md)); `AEL_PERF_REPORT_ONLY=1` only measures.
The IPC fuzz test (`tests/unit/ipc-fuzz.test.ts`, fast-check) runs with the unit tests.

When a test fails, the app's own logs (`app.log`, and `workspace.log` for the editor)
are copied into `app/test-results/output/<test>/app-logs/`. CI uploads `app/test-results/`
as the artifact `app-test-results-<os>`. `AEL_E2E_KEEP=1` keeps each test's whole data
folder instead.

After each test the app is closed, and the test waits until its process has exited and
nothing holds its output pipes. If the app is still there 30 seconds later, the test gets
a warning that lists the processes left in the app's process group, and they are killed.
Without this, a leftover process made the run fail with "Worker teardown timeout" after
every test had passed. Read such a warning as a bug in how AEL quits.

On CI (`CI` set) a failed test runs once more. A test that passes on that second try is
reported as flaky, not hidden: the list says "flaky", and the run carries the first
failure as an error annotation, with its app logs in the artifact. Read flaky tests as
bugs or as timing problems on the runner, never as noise. The Intel macOS runner (four
cores of a 2018 Mac mini) is the reason. There the whole end-to-end step takes about
14 minutes, against 4 on Linux, and tests stalled for tens of seconds now and then.
Spotlight indexing, the largest load on that runner besides the tests themselves, is
turned off at the start of the job.

The sign-in tests run against a fake Supabase (`app/tests/support/fake-supabase.ts`); no
Supabase project is needed. To try a real one with `pnpm app dev`, set the variables in
[supabase/SETUP.md](supabase/SETUP.md), step 6.

## Website tests

```bash
. scripts/dev-env.sh
pnpm --filter @ael/web typecheck && pnpm --filter @ael/web test
pnpm --filter @ael/web build && pnpm --filter @ael/web check:pages --shots shots
```

The second line runs the TypeScript checks and the unit tests. The third builds the site and
checks every page in Electron's Chromium, with screenshots in `web/shots/`
([docs/website.md](docs/website.md)).

## Security invariants

These hold for every change:

- Permissions only shrink. No workflow, pack, planner output or agent can grant
  itself permissions.
- Approvals and policy changes come only from the user.
- All LLM output, and all content from the web, mail, files or the screen, is
  untrusted input.
- Generated code never runs directly on the host. `code.python` runs in a Docker
  sandbox with no network.
- Local first: no telemetry, and no network traffic beyond what
  [the plan](docs/plan/DESKTOP_PLAN.md) section 4 allows.
- Web tools respect robots.txt and site terms. No automation of linkedin.com.

Please report security problems privately to the maintainer (via the GitHub
profile of [mkshk](https://github.com/mkshk)) rather than in a public issue.
