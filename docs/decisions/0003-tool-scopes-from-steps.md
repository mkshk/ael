# 0003. A saved tool's scopes are what its steps need, not only what it declares

- Status: proposed in PR #3 (M1b); the owner accepts it by merging
- Date: 2026-12-22
- Decided by: the agent, for the owner to confirm

## Context

The plan (M1b) says a saved tool's contract takes "its scopes [from] its declared permissions".
A caller must grant every scope in the contract.

A workflow can declare `permissions: read_only`. The checker then allows any `read`-effect step,
such as `filesystem.read`, without the workflow naming the scope. If the contract held only the
declared scopes, such a tool would show no scopes at all. A caller could compile against it
without granting `filesystem.read`, and the run would then fail with `PermissionDenied`. That
denial is still correct: the runtime narrows the tool to the caller's grants, so nothing is
exposed. But the static check, which is the point of a contract, would have missed it.

`use workflow.x` already solves this. The caller needs the scopes the callee's steps need (the
checker's `WorkflowInfo.requirements`), not the scopes it declares.

## Decision

- A tool's contract `permissions` are the scopes its steps need, the same rule as `use workflow.x`.
  - Scopes it declares but never uses are left out, so callers are not asked for them.
  - Scopes it uses under `read_only` without declaring them are included.
- A scope still gets a `target` when the tool's declared values for it are exactly `[input.x]`.
- At run time nothing changes. The tool runs with the caller's grants narrowed by its own
  `permissions` block.

The plan's M1b text and `engine/docs/IR.md` say this.

## Consequences

- Callers are asked for exactly what the tool can use. The security invariant is unchanged:
  permissions only shrink, and a tool cannot extend its caller.
- The roster shows the scopes a tool really touches, which is what a person deciding whether to
  use it needs to know.
