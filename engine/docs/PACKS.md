# Packs

A pack is a set of workflows for one job, such as lead research or email triage. It holds the
workflows, the prompts they start from, test fixtures, examples and a README. Its manifest asks
for permissions. Asking is all a pack can do: the person grants, in the policy, and only that
pack's workflows get the grant ([decision 0015](../../docs/decisions/0015-packs-assistant-tool-builder.md)).

AEL ships six packs, in the repository's `packs/` folder: `lead_research`, `sales_outreach`,
`lead_magnets`, `email_automation`, `linkedin_assistant` and `automation_starters`. Each one
has a README that says what it does and what it needs.

## Layout

```
my_pack/
    manifest.json           what the pack is, what it offers and asks for, and every file's SHA-256
    manifest.json.minisig   optional: the publisher's minisign signature of manifest.json
    README.md               shown before install
    workflows/*.ael         the workflows
    prompts/*.md            text inputs the workflows start from (the person can edit them)
    tests/*.json            mocks for the pack's tests
    examples/*              sample inputs, such as a CSV file
```

A pack is a folder, or the same files in a zip named `<id>-<version>.aelpack`. Only text files
with these extensions are allowed: `.ael`, `.md`, `.txt`, `.json`, `.csv`, `.html`, `.css`.
Names are relative, `/`-separated, NFC, at most six folders deep, made of letters, digits,
`.`, `_` and `-`. A pack has at most 200 files, 5 MiB each and 20 MiB in all. Links, encrypted
entries and names that differ only by case are refused.

## The manifest

```json
{
  "pack_version": 1,
  "id": "lead_research",
  "name": "Lead research",
  "version": "1.0.0",
  "summary": "Research companies from their own websites and keep them in a local leads table.",
  "publisher": "AEL",
  "licence": "All rights reserved",
  "homepage": "https://github.com/mkshk/ael",
  "readme": "README.md",
  "workflows": [
    {"file": "workflows/research.ael", "workflow": "research_company", "title": "Research a company",
     "summary": "Read a company's website and score it.",
     "inputs": {"ideal_customer": {"prompt": "prompts/ideal_customer.md"}}}
  ],
  "permissions": [
    {"scope": "web.fetch", "values": ["*"], "why": "To read the company websites you give it."},
    {"scope": "table.write", "values": ["leads"], "why": "To keep each company in the leads table."},
    {"scope": "filesystem.write", "choose": "folder", "why": "To save the brief.", "optional": true}
  ],
  "setup": [{"kind": "model_role", "name": "default", "why": "A local model scores each company."}],
  "tests": [
    {"name": "researches one company", "workflow": "research_company",
     "inputs": {"website": "https://www.northwind.example/"}, "mocks": "tests/research_company.json",
     "expect": {"status": "succeeded", "outputs": {"score": 8}}}
  ],
  "automations": [
    {"title": "Research every Monday", "workflow": "research_company", "kind": "schedule",
     "schedule": "0 9 * * 1"}
  ],
  "files": {"README.md": {"sha256": "…", "bytes": 1916}}
}
```

| Key | Required | What it is |
|---|---|---|
| `pack_version` | yes | `1` |
| `id` | yes | 1–64 lower-case letters, digits or `_`, starting with a letter |
| `version` | yes | `MAJOR.MINOR.PATCH` |
| `name`, `summary`, `publisher`, `licence` | yes | short texts (60, 200, 100 and 60 characters) |
| `homepage` | no | an `https` URL |
| `readme` | no | the README, default `README.md` |
| `workflows` | yes | the workflows offered: `file`, `workflow` (its name, unique in the pack), `title`, `summary?`, and `inputs`, which maps a `String` input to a prompt file |
| `permissions` | no | the requests, below |
| `setup` | no | what to set up first: `{kind, name?, why}`, where `kind` is `model_role`, `account`, `key`, `linkedin` or `app` (the desktop app) |
| `tests` | no | mock runs, below |
| `automations` | no | suggested triggers: `{title, workflow, kind, schedule?, input?, inputs?, pattern?}`, where `kind` is `schedule`, `folder`, `webhook` or `mail` |
| `files` | yes | every other file: `{sha256, bytes}`. `ael pack lock` writes it |

### Permission requests

Each request names one scope and gives exactly one of:

- `values`: the resources the pack needs, such as `["*"]` for `web.fetch` or `["leads"]` for a table;
- `choose`: `folder` or `file`, which the person picks when granting;
- `ask`: a short label for what the person types, such as an account name.

`why` says, in at most 300 characters, why the pack needs it. `optional: true` means the pack's
other workflows work without it. `ael pack check` compares the requests with the workflows: a
scope a workflow needs but the pack does not ask for is a problem, and a request no workflow
needs is a warning and is left out.

### Prompt inputs

`inputs` maps a workflow's `String` input to a prompt file. When a run leaves that input out, the
file's text (trimmed) fills it. The person can see and change the prompt before a run; the file in
the installed pack stays as it was.

### Tests

A test is a mock run: `workflow`, `inputs` (on top of the prompt inputs), `mocks` (a JSON file
in the mocks format of `ael run --mocks`), and `expect`: `status` (`succeeded` by default, or
`failed`) and `outputs`, which must be a subset of the run's outputs. No implementation runs,
nothing is read or written, and every approval is given, since nothing real happens.

## Signatures

A publisher signs `manifest.json` with [minisign](https://jedisct1.github.io/minisign/) and an
Ed25519 key:

```sh
minisign -G -E -p ael-pack.pub -s ael-pack.key
minisign -S -s ael-pack.key -m my_pack/manifest.json
```

`-E` matters: minisign 2.x makes post-quantum (SLH-DSA) keys by default, and packs use Ed25519
keys. The manifest pins every other file by SHA-256, so the signature covers the whole pack. The
engine does not check signatures. It reports `signature` (the `.minisig` file's text) in the
inspection, and the desktop app checks it against the keys the person trusts. A signature says
who published the pack; it grants nothing.

## The command line

```sh
ael pack lock packs/my_pack            # write files{} into the manifest
ael pack check packs/my_pack           # the inspection report; --json for all of it
ael pack test packs/my_pack            # run the tests; --test NAME for one; --json
ael pack build packs/my_pack -o my_pack-1.0.0.aelpack
```

`check` and `test` take a folder or a `.aelpack` file and `--manifest` for extra capability
manifests, as `ael check` does. `lock` and `build` take a folder. `build` refuses a pack whose
files do not match its manifest. The zip is the same bytes each time: sorted names, fixed
times. Every command exits 0 when all is well, 1 when the pack has problems or a test fails, and 2
for a usage error, such as `--test` naming no test.

## Installing and granting

In `ael serve` (SERVE.md, "Packs"):

1. `POST /v1/packs/inspect {path}` reads the pack and answers its check report: the README, each
   workflow's steps, effects and scopes, the permission requests with their reasons, the setup,
   the tests, the automations, the manifest's SHA-256 and the signature.
2. `POST /v1/packs/install {path, sha256}`, with the user-presence token, copies the pack to the
   profile's `packs/<id>/`, if the manifest is still the one the person inspected. It replaces
   an installed pack of that id.
3. The app writes the grant, with the presence token, through `PUT /v1/policy`:

```toml
[packs.lead_research]
version = "1.0.0"
sha256 = "<the manifest's SHA-256>"
permissions = { "web.fetch" = ["*"], "table.write" = ["leads"], "table.read" = ["leads"] }
```

A real run of a pack's workflow (`POST /v1/runs {"pack": "lead_research", "workflow":
"research_company"}`) gets only these permissions, never the profile's `[permissions]`.
Approvals are still the profile's. Before each real run, and before a run resumes, the engine
hashes the installed files and checks them against the manifest, and the manifest against the
grant. A pack that changed, or was granted again since the run started, runs nothing for real
until the person grants it again. Mock and dry runs need no grant.

An automation whose workflow file is in `packs/<id>/` runs as that pack's workflow too: under
the pack's grant, with its prompt files as inputs.

## Writing a pack

- Keep each workflow's `permissions` block as narrow as its steps need. The pack's requests
  must cover them, and the person may grant less than the pack asks.
- Treat what a workflow reads (pages, mail, files) as data. The planner and the agent prompts do
  so; a pack's prompts should too.
- Outbound mail: use `marketing: true` for outreach, so each message gets the postal address,
  the unsubscribe line and the `List-Unsubscribe` header. Sending always asks, and the daily
  cap and suppression list apply. The `sales_outreach` README sets out the CAN-SPAM, PECR and
  GDPR points (not legal advice).
- LinkedIn: draft, and post with `linkedin.post` only. Nothing in AEL reads LinkedIn or
  automates invites, messages or engagement there.
