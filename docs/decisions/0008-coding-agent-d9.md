# 0008. The coding agent (D9), and cloud providers with your own key (D8)

- Status: D9's two choices confirmed by the owner on 2026-12-23; the deviations below are proposed (M5c)
- Date: 2026-12-23
- Decided by: the owner chose, for D9:
  - commands: "Approve each + my allowlist";
  - edits: "Approve each diff";
  - containers: in M5.

  The agent chose the rest, for the owner to confirm.

## Context

The handoff rules out running generated code on the host, with one planned exception: the coding
agent's terminal commands, under D9, once the owner confirms D9 in M5. The plan's M5c lists the
agent's tools (`workspace.list` / `read` / `search` / `edit`, `terminal.run`, `git.status` /
`diff` / `commit`, `preview.open`, `web.fetch` for docs) and BYOK (D8): Settings → Models →
"Cloud providers", OpenAI-compatible and a new Anthropic client, keys in the keychain passed to
the engine at spawn, the banner on every screen.

The rules themselves are in the engine's `docs/SECURITY.md`, "The coding agent (decision D9)", and
the desktop side in `docs/desktop-app.md`, "The coding agent" and "Cloud providers". This record
says why they are so, and where they depart from the plan.

## Decision 1: approvals in the engine, which the policy cannot turn off

`Policy.needs_approval` makes every `workspace.edit` and `git.commit` wait, and every
`terminal.run` that no allow rule covers, whatever `[approvals]` says. A workflow, a pack, the
planner or the agent cannot change that, since none of them can write the policy; and the person
cannot switch it off by accident with a broad `[approvals]`. Allow rules are the only way past an
approval, and only for commands of plain words, so an operator or a quoted string never rides
along with an allowed command on any shell, cmd.exe included.

The approval of an edit carries its diff (`preview`, a new column of the run store). The engine
computes it from the arguments before anyone is asked, and an edit that cannot apply fails before
anyone is asked.

## Decision 2: the agent gets a folder, not a path list

A `[workspace]` folder grants exactly the agent's four scopes (`workspace.read`,
`workspace.write`, `terminal.run`, `git.commit`). The app writes it when the person clicks "Let
the agent work in this folder", with the presence token. The home folder and a disk's root are
refused there. Commands get an allowlisted environment, so no engine variable, model key or
token reaches them.

## Decision 3 (proposed): no `web.fetch` in the agent

The plan gives the agent `web.fetch` for docs. It is left out:

- **Exfiltration.** An agent that reads the workspace and can fetch a URL it chose can leak what
  it read in that URL, even under robots.txt and without any approval: a `read` effect is not
  approved by default. Prompt injection from a repo file is a test case the plan itself asks for.
- **Every run failed.** A workflow that lists a tool needs the policy to grant it. With no
  `web.fetch` grant, a standard policy, the agent could not start at all ("needs 'web.fetch', but
  the policy grants nothing for it").

The person can still look things up, and paste them into a request. If the owner wants it back,
the safer form is `web.fetch` limited to documentation hosts listed in `[workspace]`, with its
calls approved. That is a small change.

## Decision 4: git cannot run the repository's programs

A repository's own `.git/config` can name programs git runs on `status` and `diff` (fsmonitor,
filters, diff drivers, hooks on commit). A folder from an untrusted archive could carry one. Every
git call of the agent turns those off, and refuses a repository whose config git cannot be told
to ignore (filters, includes, `core.worktree`, a `.git` file pointing elsewhere). The person's own
global git config still applies.

## Decision 5: containers through the policy only

`[[terminal.containers]]` runs a folder's commands in a fresh container of an image that is
already present (AEL never pulls), with that folder alone mounted. This is in M5, as the owner
chose. The app has no setting for it yet: it is written in the policy. Approvals and allow rules
are the same as on the host.

## Decision 6: the Anthropic client is the official SDK, as an optional extra

The engine's core uses only the standard library, and Ollama and OpenAI-compatible servers stay
that way. The Anthropic client uses the official `anthropic` Python SDK 2.25.0 (Apache-2.0), an extra
like `serve` and `postgres`, imported only when a role uses it. The engine bundle includes it.

It brings 11 packages with it, all in `scripts/bundle/requirements.txt` with their hashes:
annotated-types 0.8.0 (MIT), docstring-parser 0.18.0 (MIT), httpcore2 2.18.2 and httpx2 2.18.2
(BSD-3-Clause), jiter 0.21.0 (MIT), opentelemetry-api 1.46.2 (Apache-2.0), pydantic 2.14.4 and
pydantic-core 2.50.5 (MIT), sniffio 1.3.1 (MIT OR Apache-2.0), truststore 0.10.5 (MIT),
typing-inspection 0.4.5 (MIT).

- The client passes the key from the role's `api_key_env` itself. With an explicit key the SDK
  reads no credential from the environment and runs no credential chain, so an `ant` profile or
  an `ANTHROPIC_API_KEY` on the machine is never used.
- It removes the SDK's platform headers and `ANTHROPIC_CUSTOM_HEADERS`, and turns off its
  OpenTelemetry spans and trace propagation. Only the OpenTelemetry API is installed, no SDK
  or exporter, and with tracing off nothing is recorded either way.
- Structured output uses the API's JSON Schema enforcement where the schema allows it, and the
  prompt otherwise, so map types and bounds keep working.
- Server-side refusal fallbacks are on by default for the models that offer them (Opus 5.5 and
  5, Sonnet 5.5, Fable 5.2 and 5.1). Anthropic then answers a declined request with a model it
  picks for that kind of refusal. The reply names the model, and `options = { fallbacks = false }`
  turns it off. The data goes to the same provider either way.

## Decision 7: `allow_remote` for one role

The plan keeps the engine's `allow_remote` check. Until now it was one switch for every role. A
role can now carry its own `allow_remote = true`, and that is what the app writes when the person
switches a role to Anthropic. A role that names another provider than the shared one also no
longer inherits the shared `url`, so an Anthropic role on a policy whose `[models]` points at
Ollama goes to Anthropic, not to Ollama.

## Decision 8 (proposed): Settings offers Anthropic only, for now

The plan lists an OpenAI-compatible provider in Settings too. The engine's OpenAI-compatible
client was written for local servers. It sends `temperature`, `seed`, `max_tokens` and, to turn
reasoning off, `chat_template_kwargs`, and current OpenAI reasoning models refuse some of those.
Offering it in Settings now would make the most obvious choice fail. Such a service still works
through the policy file. A proper OpenAI client, then the Settings option, is a follow-up for the
owner to schedule.

## Decision 9 (proposed): a cloud role is switched for the profile, not per workspace

D8 says BYOK is opt-in per model role and per workspace. It is per role: Settings switches one
role, such as `coder`, to a cloud model, and that role then sends data off the machine in every
workspace and run of the profile, which the banner shows on every screen. A per-workspace switch
would need the engine to pick a role's model by folder, which the policy cannot express yet. If
the owner wants it, the smallest form is a `[workspace]` entry that names the folders a cloud role
may serve, with the agent refused elsewhere.

## Consequences

- The engine bundle grows by the SDK and its dependencies (pydantic-core and jiter are compiled
  wheels per target): about 9 MB per archive, and about 33 MB unpacked, bytecode included
  ([engine-bundle.md, "Size"](../engine-bundle.md#size)).
- A change of the Anthropic API that the SDK hides behind a version bump needs a pin bump and a
  new lock (`python scripts/bundle/engine_bundle.py lock`).
- The coding agent works from the workspace alone. Docs it needs come from the person.
