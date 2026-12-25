# MCP servers as capabilities

AEL can use the tools of [Model Context Protocol](https://modelcontextprotocol.io/)
servers. Each tool becomes an ordinary capability, with a contract, an effect, a
permission scope, approvals and checkpoints, so a workflow that uses one is
checked like any other.

> Implemented: servers over stdio and Streamable HTTP, in both eras of the
> protocol (2026-07-28 and the handshake era up to 2025-11-25); `ael mcp sync`
> and `ael mcp list`; pinned contracts, calls and drift detection; API keys and
> sign-ins held by the desktop app for HTTP servers (decision 0014).
>
> Not supported: resources, prompts, sampling, roots and elicitation. A server
> that asks for these gets "not supported", and a tool that needs them fails
> with `McpUnsupported`.

## 1. Configure the server in the policy

```toml
[permissions]
"mcp.notes" = ["*"]                       # the scope every tool of the server needs

[mcp.servers.notes]
command = ["python3", "notes_server.py"]   # program and arguments; never run through a shell
env = { NOTES_DIR = "../data/docs" }       # variables for the server
env_pass = ["GITHUB_TOKEN"]                # variables passed on from AEL's environment, by name
cwd = "."                                  # default: the policy file's directory
timeout = "10s"                            # per request (default 60s)
trust_annotations = false                  # default
effects = { search = "read" }              # your classification, which wins
```

A server gets `PATH`, `HOME`, `LANG` (and `LC_ALL`, `TMPDIR` if set), then
`env_pass`, then `env`. Nothing else from AEL's environment reaches it, so a
token in your shell is not handed to every server.

The program `ael-node` stands for the Node.js the desktop app ships, which the
app names in `$AEL_NODE` when it starts the engine: the servers that Settings →
MCP servers installs from its curated list run on it (decision 0014). An engine
the app did not start refuses to run `ael-node`.

A server over HTTP is a URL instead of a program:

```toml
[permissions]
"mcp.tracker" = ["*"]

[mcp.servers.tracker]
url = "https://mcp.tracker.example/mcp"   # https; plain http only to this computer
key = "tracker"                           # sends the key [keys.tracker] names (CAPABILITIES.md, http.request)
# oauth = true                            # or: a sign-in the desktop app holds (Settings → MCP servers)
timeout = "30s"

[keys.tracker]
urls = ["https://mcp.tracker.example"]    # the key's urls must cover the server's url
```

`env`, `env_pass` and `cwd` are for programs only; `key` and `oauth` for URLs
only, and not both. AEL follows no redirects for MCP: put the address the server
gives in the policy. A server on another computer gets the arguments of every
call to it: the policy's description says so, and the desktop app shows it in
its banner.

### Both eras of the protocol

AEL first asks `server/discover`. A server that answers it with
`2026-07-28` among its `supportedVersions` is spoken to in that revision: no
handshake, and every request carries the version, AEL's client capabilities
(none) and its name in `_meta`. Over HTTP each POST also carries
`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (for `tools/call`) and an
`Mcp-Param-<Name>` header for each argument the tool's schema marks with
`x-mcp-header` (values that are not plain ASCII go as `=?base64?…?=`). A tool
whose `x-mcp-header` annotations break the rules (a number, a clash, a bad
name) is left out of its server's tools, as the revision requires.

Any other answer means a server of the handshake era: AEL sends `initialize`
with `2025-11-25` (and accepts `2025-06-18`, `2025-03-26` or `2024-11-05`
back), then `notifications/initialized`. Over HTTP it keeps the
`Mcp-Session-Id`, starts a new session when the server answers 404, and sends
DELETE when it is done. A program that does not answer before `initialize` gets
`initialize` as well after 5 seconds, and whichever answer comes says which era
it speaks. A server that speaks only a later revision is refused
(`McpUnsupported`).

Answers may be JSON or an event stream. A request the server sends back on the
stream (sampling, roots, elicitation) is refused with "not supported"; a
2026-07-28 tool that answers `input_required` fails with `McpUnsupported`.

### Keys and sign-ins

With `key`, each request carries the key's header (`Authorization: Bearer …` by
default) from `$AEL_APIKEY_<NAME>`, which the desktop app sets. A 401 fails with
`McpRefused`; a missing key with `KeyMissing`.

With `oauth = true`, the desktop app holds the sign-in: it follows the
revision's authorization rules (protected resource metadata, PKCE, the
`resource` parameter) in the system browser and keeps the refresh token. For
each call the engine asks the app for an access token over the accounts job
stream (`{"op": "token", "kind": "mcp", "server": "tracker", "fresh": false}`)
and keeps it in memory until a minute before it expires. After a 401 it asks for
a fresh one, once. After a 403 `insufficient_scope` it asks again with the
scope the server named; the app answers with a token that has it, or says to
sign in again. Outside the app (`ael run`), an `oauth` server fails with
`McpSignIn`.

## 2. Sync

```bash
ael mcp sync
ael mcp list
```

`ael mcp sync` syncs every configured server; `ael mcp sync notes` syncs only `notes`.

`sync` connects to the server, asks for its tools (all pages of `tools/list`) and
writes `.ael/mcp/<server>.json` next to the policy. That is a normal
capability manifest. `ael check`, `ael run` and the other commands load it for
every server the policy configures.

| MCP | AEL |
|---|---|
| tool `searchNotes` of server `notes` | capability `mcp.notes.search_notes@1.0.0` |
| `inputSchema` property `maxResults` | input `max_results`, mapped back to `maxResults` when calling |
| `string`, `integer`, `number`, `boolean` | `String`, `Int`, `Float`, `Bool` |
| `array` of X | `List<X>` |
| object with only `additionalProperties: X` | `Map<String, X>` |
| anything else (objects, `anyOf`, ...) | `Any`: the server validates it |
| not in `required` | optional (`T?`); left out when not given |
| result | `McpResult {text, structured, content}`: the text parts joined, `structuredContent`, and every content item |

## 3. Effects: who decides

MCP's tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) are claims made by the server, and the MCP specification
says to treat them as untrusted. AEL therefore decides as follows:

1. If `effects` in the policy names the tool, that is its effect.
2. Otherwise, with `trust_annotations = false` (the default), the tool is `external`, which needs approval under the default policy.
3. With `trust_annotations = true`:
   - `readOnlyHint` means `read`;
   - otherwise `destructiveHint` (true unless the server says false) means `irreversible`;
   - otherwise `openWorldHint` (true by default) means `external`, and its absence means `write`.

A tool counts as idempotent only if it is `read`, or the annotations are trusted
and say so.

## 4. Use it

```ael
workflow search_notes {
  input { word: String }
  permissions { mcp.notes: ["*"] }
  step hits { use mcp.notes.search  query: input.word  max_results: 5 }
  output { hits = hits.text }
}
```

`examples/mcp/` has this example, with a small standard-library server:

```bash
cd examples/mcp && ael mcp sync && ael run search_notes.ael -i word=local
```

## Drift

The manifest records a SHA-256 of each tool's input schema. On every call AEL
compares it with what the running server reports. If the tool is gone or its
schema changed, the step fails with `McpContractChanged`, and you have to sync
and check again. A server update cannot silently change what an
already-checked workflow sends.

A compiled IR (and a stored run) pins the contracts, including the server and
tool names, so `ael resume` uses the same binding.

## Errors

| Error | When |
|---|---|
| `McpUnavailable` | the server cannot start, exits, or is not in the policy |
| `McpTimeout` | no answer within `timeout`; the server is stopped and restarted on the next call |
| `McpToolError` | the tool returned `isError: true`; its text is in the message |
| `McpError` | the server answered with a JSON-RPC error |
| `McpContractChanged` | see "Drift"; also an HTTP server's `HeaderMismatch` (-32020) |
| `McpUnsupported` | the tool needs sampling, elicitation or roots, or the server speaks only a revision AEL does not |
| `McpRefused` | an HTTP server refused the key or the sign-in (401, 403), or needs more access than the sign-in gives |
| `McpSignIn` | an `oauth` server, and the desktop app has no sign-in for it (or is not running this engine) |
| `KeyMissing` | the server's `key` is not set (`$AEL_APIKEY_<NAME>`) |

## Security

MCP servers are programs that run on your machine with your user's rights.
Configuring one in the policy is as much a decision of trust as installing a
capability implementation. AEL limits what reaches the server: only the tools a
workflow names, with checked arguments, after approval where the policy asks,
and only the environment you list. It cannot limit what the server itself does.
Run untrusted servers in a container of your own (for example
`command = ["docker", "run", "-i", "--rm", "--network", "none", "image"]`).

A remote server is someone else's computer: every argument a workflow passes
to its tools goes there. Its key or sign-in goes only to its URL, over https,
and never through a workflow, a run record or a log.

## In the desktop app

Settings → MCP servers lists the policy's servers (`GET /v1/mcp`), checks one
against its manifest (`POST /v1/mcp/{name}/check`: each tool `same`, `changed`,
`new` or `gone`) and syncs it (`POST /v1/mcp/{name}/sync`, with the
user-presence token, since syncing accepts what the server offers). Adding a
server, its effects and its grant are policy changes. See SERVE.md.
