# Models

AEL calls language models only through capabilities: `llm.generate`,
`llm.classify`, `llm.embed` and `data.extract`. A workflow names a **role**
(`role: "embed"`), never a model or a server. The trusted policy file maps
roles to models. Which model runs, and where, is therefore the operator's
decision, like permissions.

> Implemented in PR 7: roles in `ael.toml`, an Ollama client and a client for
> OpenAI-compatible local servers (llama-server, vLLM, LM Studio), the
> capabilities above, `vector.rank`, and `ael models`.
>
> PR 9 added model-backed agents, which use the same roles (see "Agents" below).
>
> The desktop app's M5 added the Anthropic provider (bring your own key, below) and `allow_remote` for
> one role.
>
> The desktop app's M6a added a persistent vector index: `vector.index` and `vector.search` embed with the
> `embed` role (CAPABILITIES.md, "Memory"). `vector.rank` still ranks only the vectors it is given.

## Configuration

```toml
[models]
provider = "ollama"               # or "openai": any OpenAI-compatible server; or "anthropic" (below)
url = "http://127.0.0.1:11434"
options = { num_ctx = 8192 }      # sent with every request, as is
seed = 0                          # decoding seed; a retry adds the attempt number
timeout = "300s"                  # per request
max_input_chars = 24000           # longer input is refused, not truncated
# allow_remote = true             # needed for a server that is not local or private

[models.roles]
default = "qwen3.5:9b"
embed = { model = "qwen3-embedding:0.6b", options = {} }
extract = { model = "qwen3:8b", think = false }
```

- A role is a model name, or a table with `model` plus any of `provider`, `url`, `options`, `think`, `max_input_chars`, `timeout`, `api_key_env`, `allow_remote` and `coords`. Its keys override the shared ones. A role's `options` **replace** the shared `options` rather than merging with them. A role on another provider than the shared one does not take the shared `url`: it gets its own provider's default unless it names one.
- `allow_remote = true` on a role lets that role, and no other, use a server outside this machine and private networks.
- `llm.generate`, `llm.classify` and `data.extract` use the role `default` unless the step passes `role:`. `llm.embed` uses `embed`.
- The task loop's roles ([TASKS.md](TASKS.md)): `agent` (loop agents), `orchestrator` (block outlines and replanning), `review` (the review of a loop agent's finish, before it is accepted) and `fast` (follow-up questions, and the text tools `llm.summarize`, `rewrite`, `translate`, `compare`, `critique`, `answer`, `outline` and `tag`). Until the policy names one, `review` falls back to `agent`, and the others to `default`.
- Computer use (CAPABILITIES.md) asks the role `computer`, else `vision`, which must be on Ollama. `coords` says how that model gives a point: `norm1000` (0 to 1000 of the image's width and height: Qwen3-VL, Qwen3.5) or `pixels` (in the image it was given: Qwen2.5-VL). Without it, AEL goes by the model's name: `qwen2.5vl` is `pixels`, everything else `norm1000`.
- `api_key_env` names an environment variable holding a key, for a server that wants one. Keys never go in the policy or the workflow.
- `ael models` lists the roles. `ael models --check` asks each server whether it has the model. That request loads nothing.
- Without a `[models]` section, model capabilities fail with `ModelUnavailable` and nothing is called.

## What is sent

Each request carries exactly:

- the model;
- the messages;
- the role's `options`;
- `temperature`, `seed` and the token limit;
- for structured output, a JSON Schema (Ollama `format`, OpenAI `response_format`);
- `think`.

Nothing else is sent. In particular there is no `keep_alive`, and no context
size unless `options` sets one.

**Sharing a server with other apps.** Ollama reloads a model when a request
asks for a different `num_ctx` than it is loaded with, which costs the next
user a cold start. On a shared server, set the role's `options` to what the
other apps send for that model. `ael models` shows the options each role uses.

## Anthropic (bring your own key)

```toml
[models.roles]
coder = { model = "claude-opus-5-5", provider = "anthropic", api_key_env = "AEL_KEY_ANTHROPIC",
          allow_remote = true, options = { effort = "high" } }
```

The role's data goes to Anthropic, so it needs `allow_remote`, and a key in the
environment variable `api_key_env` names (the desktop app passes the key it
keeps in the OS keychain as `AEL_KEY_ANTHROPIC`). `url` defaults to
`https://api.anthropic.com`. It needs the optional `anthropic` package
(`pip install 'ael[anthropic]'`; the desktop app's engine includes it), the
official Anthropic Python SDK (Apache-2.0).

- Current models: `claude-opus-5-5` (the default in the desktop app), `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`. Any model ID the API knows works.
- `options` takes only `effort` (`low`, `medium`, `high`, `xhigh`, `max`; the model's default if unset) and `fallbacks` (below). A role on Anthropic needs its own `options`, so the shared Ollama options are not inherited by mistake.
- The model chooses its own sampling and reasoning: `temperature`, `seed` and `think` are not sent. Reasoning counts toward the token limit, so a request asks for at least 16000 tokens whatever the step says. Ask for brevity in the prompt.
- Structured output: a JSON Schema whose objects are all closed (`additionalProperties: false`) and that has no numeric or length bounds is enforced by the API. Any other schema, and one the API refuses, is given to the model in the system prompt instead, and the reply is checked as usual.
- An agent's conversation is sent with prompt caching on, so each turn re-reads the earlier ones from Anthropic's cache.
- **Refusal fallbacks.** For `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5-5`, `claude-fable-5-2` and `claude-fable-5-1`, requests ask for Anthropic's server-side fallbacks (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`): if the model declines a request, Anthropic answers it with a model it picks for that kind of refusal, and the reply's `model` says which. Set `options = { fallbacks = false }` to turn this off. A refusal that stands is `ModelRefused`.
- No embeddings: keep the `embed` role local.
- **What is sent:** the model, the system prompt and messages, the token limit, `effort` and the schema, the key as a bearer token, and the SDK's name and version. The SDK's own credential search is not used (not `ANTHROPIC_API_KEY`, not an `ant` profile). Its platform headers (operating system, architecture, Python version), any `ANTHROPIC_CUSTOM_HEADERS`, and its OpenTelemetry spans and trace propagation are turned off.
- Errors: a refused key (401, 403) is `ModelUnavailable`, an unknown model `ModelNotFound`, 429 and 5xx a retryable `ModelError` (after the SDK's own two retries).

**For one task.** The desktop app's Tasks screen can offer to run one task on the person's Anthropic model
(the plan card's cloud offer). The app then sends `cloud: {"model": ...}` with that task's draft, its run and its
follow-up questions ([SERVE.md](SERVE.md)). For that task only, the engine puts the drafting role, the `orchestrator`
and `agent` roles, and the follow-up's `fast` role on that model with `AEL_KEY_ANTHROPIC` and `allow_remote`. The
policy file does not change, and every other role and run stays local.

An OpenAI-compatible cloud service works the same way through `provider = "openai"`, `url`,
`api_key_env` and `allow_remote`, but that client sends `temperature`, `seed`, `max_tokens` and, for
`think`, `chat_template_kwargs`, which some services refuse. The desktop app's Settings offers
Anthropic only for now.

## Determinism and recording

- Decoding is greedy (`temperature` 0) with a fixed seed. A retry uses `seed + attempt - 1`, so it can produce a different answer.
- Reasoning mode (`think`) is **off** unless the step or the role turns it on. For models without a reasoning mode, the flag is dropped.
- Every result is checkpointed (see RUNTIME_SPEC.md). `ael resume` does not call the model again for a step that already succeeded with the same arguments, and `ael replay` reproduces a run without calling a model at all.
- Each call logs a `capability_log` event with the role, the model and the token counts.

## Structured output

`data.extract` turns its schema argument into a JSON Schema, which the server
enforces while decoding:

- Fields with a default, and optional fields, are not required.
- Field descriptions (`total: Float "amount due"`) are included.
- Records referenced by the schema are expanded inline.

AEL then checks the reply again. Unknown fields are dropped, defaults are
filled in, and `3.0` becomes `3` for an `Int`. A reply that still does not fit
is a retryable `ModelOutputInvalid`: it is never passed on. AEL never invents a
value for a required field.

`llm.classify` constrains the reply to its labels the same way.

## Errors

| Type | Retryable | When |
|---|---|---|
| `ModelUnavailable` | yes when the server is unreachable; no for an unknown role or no `[models]` | |
| `ModelNotFound` | no | the server does not have the model (`ollama pull NAME`) |
| `ModelError` | yes for 5xx and 429 | the server failed or returned something unusable |
| `ModelOutputInvalid` | yes when the reply is not valid JSON or does not fit; no when it was cut off by the token limit | |
| `InputTooLong` | no | input over `max_input_chars` |
| `RemoteModelRefused` | no | the server resolves to a public address and `allow_remote` is not set |
| `ModelRefused` | no | an Anthropic model declined the request (its category, when the API gives one, is in the message) |

`llm.generate` returns text cut off by its token limit with `finished: false`.
If the model produced no text at all before the limit (for example, it spent
the budget reasoning), the step fails with `ModelOutputInvalid`.

## Capabilities

| Capability | Input | Output |
|---|---|---|
| `llm.generate@1` | `prompt`, `system?`, `role = "default"`, `max_tokens = 1024`, `temperature = 0.0`, `think?` | `Generation {text, model, input_tokens, output_tokens, finished}` |
| `llm.classify@1` | `text`, `labels: List<String>`, `instructions?`, `role` | `Classification {label, model}` |
| `llm.embed@1` | `texts: List<String>`, `role = "embed"` | `Embeddings {vectors: List<List<Float>>, model, dimensions}` |
| `data.extract@1` | `text`, `schema: Schema`, `instructions?`, `role`, `max_tokens = 2048` | the schema's record |
| `vector.rank@1` | `query: List<Float>`, `vectors: List<List<Float>>`, `top_k = 5`, `min_score?` | `List<Match {index, score}>`, best first; ties keep index order |
| `vector.index@1` | `collection`, `items: List<MemoryItem>`, `replace_source?`, `role = "embed"` | `Indexed {collection, indexed, unchanged, removed, model, dimensions}` |
| `vector.search@1` | `collection`, `query`, `top_k = 5`, `min_score?`, `source?`, `role = "embed"` | `List<MemoryHit {id, text, source?, metadata?, score}>`, best first |

All are `read` effects except `vector.index`, which writes to the memory index.
The model capabilities hold the `gpu` resource, so by default one model call runs
at a time (`[resources] gpu = 1`).

`vector.index` embeds up to 64 texts per request, each request within the
role's `max_input_chars`. A collection records the embed role's model (its
`model` setting, as written in the policy). If the policy later names another
embedding model, the collection can no longer be searched or added to
(`EmbeddingModelChanged`) until it is cleared and indexed again: vectors from two
models are not comparable. The desktop app keeps the embed role local, and a
cloud provider never serves it.

`examples/remember_documents.ael` indexes `data/docs` into the collection
`notes` and answers a question from the closest chunks. With qwen3-embedding:0.6b
and qwen3.5:9b on Ollama (RTX 3070), the first run took 75 s, most of it loading
both models. A second run took 9 s: it embedded no chunk again (3 unchanged).

`examples/ask_documents.ael` puts them together: it embeds documents and a
question, ranks them, classifies the question and answers from the best
document.

## Agents

A model-backed agent (`agent x { model: local.default  objective: ... }`)
uses the role its `model` names: `local.default` and `default` both mean the
role `default`. Each turn is one chat request to that role, with the same
options, seed and reasoning setting as `llm.generate`, a JSON Schema in
`format` (Ollama) or `response_format` (OpenAI-compatible), and `num_predict` /
`max_tokens` 2048. Turns hold the `gpu` resource. The schema uses `anyOf` and
`const`, which Ollama and llama.cpp grammars support. How the loop works:
RUNTIME_SPEC.md, "Agents".

`examples/research_agent.ael` has an agent list a directory, read what looks
relevant, and answer with its sources. With qwen3.5:9b on Ollama
(RTX 3070) it took 3 turns and 3.9 s for a question the files answer. For
one they do not answer, it read every file and replied that the files do not
mention it, in 5 turns and 4.2 s.
