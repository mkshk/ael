# Notes for coding agents

- Read [docs/plan/DESKTOP_PLAN.md](docs/plan/DESKTOP_PLAN.md) first. Its
  **Milestone status** table says what is built; the plan's sections 3–4 hold the
  decisions and fixed constraints. The owner's original handoff instructions are in
  [docs/plan/HANDOFF_PROMPT.md](docs/plan/HANDOFF_PROMPT.md); they still apply. From M11 on, the
  milestones are planned in [docs/plan/AGENT_PLAN.md](docs/plan/AGENT_PLAN.md).
- Work in milestone order, one stacked sub-PR at a time. Report to the owner after
  each PR and wait for their go-ahead.
- Source `scripts/dev-env.sh` before running anything. Keep toolchains, caches,
  data and model weights inside the checkout (`.tools/`, `.cache/`, `.data/`,
  `.venv/`). No sudo and no system-wide installs; ask before large downloads.
- Engine tests: `cd engine && python -m pytest -q`.
- Never print, log or commit secrets. Never describe planned features as implemented.
