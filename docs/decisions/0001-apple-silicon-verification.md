# 0001. Apple Silicon is verified on the owner's Mac, not in CI

- Status: accepted
- Date: 2026-12-22
- Decided by: the owner, after the M0b CI runs

## Context

The plan builds and tests on all three OSes in CI from M1 (D5). macOS has two architectures:
Apple Silicon (arm64) and Intel (x64). D5 gives arm64 priority, because the owner's Mac is Apple
Silicon.

In PR #1 the `macos-latest` jobs (GitHub's Apple Silicon pool) were cancelled twice in a row by
the runner service. The errors were "The job was not acquired by Runner of type hosted even after
multiple attempts" and "Due to capacity constraints …". The jobs never started, so nothing about
the code failed. The `macos-26-intel` job passed (441 passed, 7 skipped). The owner ran the Apple
Silicon checklist on their Mac, and it passed. They then merged.

The owner asked to keep doing it this way: the Mac is where the Apple Silicon checks run, and CI
should be a check that can pass.

## Decision

- CI runs macOS jobs on GitHub's Intel pool only (`macos-26-intel`): the engine tests and the dev
  environment bootstrap. CI has no `macos-latest` (arm64) jobs.
- Apple Silicon is verified on the owner's Mac. Every PR that touches macOS behaviour, or that
  ships something for mac-arm64, includes a short checklist. The owner runs it before merging.
  This was already the rule for builds (D5, section 12). It now covers tests too.
- The owner merges PRs.

## Consequences

- CI no longer stalls on Apple Silicon capacity. A green CI says nothing about arm64. The checklist
  in the PR is the arm64 signal, and the PR report must say what was verified there.
- **M1c (packaging spike).** The plan lists a mac-arm64 bundle built in CI. It is built on the Intel
  runner instead, cross-architecture: the python-build-standalone `aarch64-apple-darwin` build plus
  wheels resolved for arm64. The owner runs it on the Mac, including the move-to-another-path test.
  mac-x64 is built and tested natively on the Intel runner.
- **M9 (installers).** The plan says "CI builds on native runners per OS", because cross-building
  native modules (Theia) is unreliable. For mac-arm64 that conflicts with this decision. Decide in
  M5a/M9, once the editor's native modules are known. The options are:
  - cross-build on Intel with prebuilt arm64 modules;
  - build arm64 on the owner's Mac;
  - use an arm64 runner for release builds only, accepting a possible wait.

  Decided in M9 by the owner: cross-build on Intel with the prebuilt arm64 modules, and the owner
  opens the arm64 disk image on their Mac before publishing
  ([decision 0017](0017-packaging-signing-updates.md), item 4).
- `docs/plan/DESKTOP_PLAN.md` points here from D5, M1c and M9.

## Alternatives considered

- **Keep `macos-latest` in CI.** It is the native arm64 signal, but the jobs could not be scheduled,
  and the token cannot re-run jobs (Actions write is not granted). That leaves PRs blocked on
  runner capacity.
- **Larger or self-hosted arm64 runners.** Larger GitHub runners are paid. A self-hosted runner on
  the owner's Mac would run untrusted PR code on a personal machine. The repo is public and takes
  outside PRs for `engine/`. Not worth it at this stage.
