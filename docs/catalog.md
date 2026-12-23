# The catalogs

The setup wizard installs only what two pinned files in `catalog/` name. Both are bundled into
the app at build time. Nothing in them comes from a server at run time.

- `catalog/models.json`: the local models, and the model set for each hardware tier.
- `catalog/runtimes.json`: Ollama and PostgreSQL, the release asset for each target, and the
  pgvector version and commit that CI builds.

The app reads them in `app/src/main/setup/catalog.ts`, and a unit test checks them
(`app/tests/unit/setup/catalog.test.ts`). Every model must have its pins. Every tier needs both
plans, each with a default model and an embedding model. Every target needs a GitHub release
URL and a SHA-256.

## Models

Every model is from Ollama's library and pinned by tag and digest. All are Apache-2.0.

| Model | Family | Uses | Download | Licence |
|---|---|---|---|---|
| `qwen3-embedding:0.6b-q8_0` | Qwen3-Embedding 0.6B | embed | 639 MB | Apache-2.0 |
| `qwen2.5-coder:1.5b-instruct-q4_K_M` | Qwen2.5-Coder 1.5B | coder | 986 MB | Apache-2.0 |
| `qwen3:1.7b-q4_K_M` | Qwen3 1.7B | chat | 1.4 GB | Apache-2.0 |
| `qwen3.5:4b-q4_K_M` | Qwen3.5 4B | chat, vision | 3.3 GB | Apache-2.0 |
| `qwen2.5-coder:7b-instruct-q4_K_M` | Qwen2.5-Coder 7B | coder | 4.7 GB | Apache-2.0 |
| `qwen3-vl:8b-instruct-q4_K_M` | Qwen3-VL 8B | vision | 6.2 GB | Apache-2.0 |
| `qwen3.5:9b-q4_K_M` | Qwen3.5 9B | chat, vision | 6.6 GB | Apache-2.0 |
| `qwen2.5-coder:14b-instruct-q4_K_M` | Qwen2.5-Coder 14B | coder | 9.0 GB | Apache-2.0 |
| `qwen3:14b-q4_K_M` | Qwen3 14B | chat | 9.3 GB | Apache-2.0 |
| `qwen3.5:27b-q4_K_M` | Qwen3.5 27B | chat, vision | 17.5 GB | Apache-2.0 |
| `qwen3-coder:30b-a3b-q4_K_M` | Qwen3-Coder 30B-A3B | coder | 18.6 GB | Apache-2.0 |

`uses` says which roles a model can fill: `chat` (default and coder), `vision`, `coder` and
`embed`. Download sizes are decimal (1 GB = 10⁹ bytes), as Ollama shows them.
The Ollama manifest of `qwen3-embedding:0.6b-q8_0` has no licence layer. Its upstream model card
(Qwen/Qwen3-Embedding-0.6B) says Apache-2.0.

**Pins.** Each model records:

- `manifest`: the SHA-256 of the registry manifest. Ollama stores it as an extra layer of its
  local manifest, so after a pull the app can tell it got exactly this manifest.
- `weights`: the digest of the GGUF layer, for Ollama versions that do not record the manifest.
- `size_bytes`: what a pull downloads (config and every layer).

Ollama checks each blob's SHA-256 while it pulls. After a pull into AEL's own Ollama, setup
compares the stored manifest with these pins. A model that does not match is not used: the step
fails with "it may have changed upstream". An Ollama the person runs themselves is their server,
so setup only checks that the model is listed there.

## Tiers and plans

The tier comes from `ael doctor` ([engine/docs/DOCTOR.md](../engine/docs/DOCTOR.md)). Each tier
has two plans; the wizard's third, Custom, picks a model per role from the whole catalog.

| Tier | Plan | default | vision | coder | embed | PostgreSQL | Download |
|---|---|---|---|---|---|---|---|
| T0 | Recommended | `qwen3.5:4b-q4_K_M` | – | `qwen2.5-coder:1.5b-instruct-q4_K_M` | `qwen3-embedding:0.6b-q8_0` | yes | 4.9 GB |
| T0 | Minimal | `qwen3:1.7b-q4_K_M` | – | – | `qwen3-embedding:0.6b-q8_0` | no | 2.0 GB |
| T1 | Recommended | `qwen3.5:9b-q4_K_M` | `qwen3.5:9b-q4_K_M` | `qwen2.5-coder:7b-instruct-q4_K_M` | `qwen3-embedding:0.6b-q8_0` | yes | 11.9 GB |
| T1 | Minimal | `qwen3.5:4b-q4_K_M` | `qwen3.5:4b-q4_K_M` | – | `qwen3-embedding:0.6b-q8_0` | no | 4.0 GB |
| T2 | Recommended | `qwen3:14b-q4_K_M` | `qwen3-vl:8b-instruct-q4_K_M` | `qwen2.5-coder:14b-instruct-q4_K_M` | `qwen3-embedding:0.6b-q8_0` | yes | 25.1 GB |
| T2 | Minimal | `qwen3.5:9b-q4_K_M` | `qwen3.5:9b-q4_K_M` | – | `qwen3-embedding:0.6b-q8_0` | no | 7.2 GB |
| T3 | Recommended | `qwen3.5:27b-q4_K_M` | `qwen3.5:27b-q4_K_M` | `qwen3-coder:30b-a3b-q4_K_M` | `qwen3-embedding:0.6b-q8_0` | yes | 36.7 GB |
| T3 | Minimal | `qwen3.5:9b-q4_K_M` | `qwen3.5:9b-q4_K_M` | – | `qwen3-embedding:0.6b-q8_0` | no | 7.2 GB |

The download column counts each model once. Chat roles get the tier's context size
(`chat_options.num_ctx`): 4096 for T0, 8192 for T1, 16384 for T2 and 32768 for T3. The plan's
section 9 sets the tiers.

## Runtimes

| Target | Ollama asset | Size | PostgreSQL asset | Size |
|---|---|---|---|---|
| linux-x64 | `ollama-linux-amd64.tar.zst` | 1.8 GB | `postgresql-17.12.0-x86_64-unknown-linux-gnu.tar.gz` | 40 MB |
| win-x64 | `ollama-windows-amd64.zip` | 1.8 GB | `postgresql-17.12.0-x86_64-pc-windows-msvc.tar.gz` | 49 MB |
| mac-x64 | `ollama-darwin.tgz` | 195 MB | `postgresql-17.12.0-x86_64-apple-darwin.tar.gz` | 93 MB |
| mac-arm64 | `ollama-darwin.tgz` | 195 MB | `postgresql-17.12.0-aarch64-apple-darwin.tar.gz` | 90 MB |

- **Ollama 0.40.25** (MIT), from `ollama/ollama` GitHub releases. The macOS archive is universal.
- **PostgreSQL 17.12.0** (PostgreSQL licence), the relocatable builds of
  `theseus-rs/postgresql-binaries`. These are plain archives: no installer, no service, no admin
  rights.
- **pgvector 1.0.0** (PostgreSQL licence), commit `5ffa949c3f286ec8fe3b37ec4c17dd24d2522afc`.
  The PostgreSQL archives do not include it. CI builds it for each target against the archive above
  (`scripts/pgvector/build.py`, the `pgvector` job), and the app ships it in
  `resources/pgvector/` with a `PGVECTOR.json` that records the target, versions and file
  hashes. A build whose `PGVECTOR.json` does not match is not used.

Every download is HTTPS from a GitHub release host, resumable, and checked against the SHA-256
here before it is unpacked ([desktop-app.md, Setup](desktop-app.md#setup)).

## Workspace runtimes

`catalog/runtimes.json`, `workspace`: what the Workspace's Runtimes dialog installs on request into
`<data folder>/runtimes/`. Each goes first on the editor's PATH and the coding agent's commands'
PATH only ([desktop-app.md, The Workspace](desktop-app.md#the-workspace)).

| Runtime | Licence | linux-x64 | win-x64 | mac-x64 | mac-arm64 |
|---|---|---|---|---|---|
| **Node.js 24.24.0** LTS, from nodejs.org (`/dist/`; checksums from its `SHASUMS256.txt`) | MIT | 59 MB | 38 MB | 55 MB | 53 MB |
| **uv 0.14.0**, from `astral-sh/uv` releases | MIT OR Apache-2.0 | 17 MB | 16 MB | 18 MB | 15 MB |
| **CPython 3.12.16**, python-build-standalone `20261215`, `install_only_stripped` | PSF-2.0 | 31 MB | 22 MB | 22 MB | 23 MB |

Node.js is the same release as the editor server's (`editor/workspace/node.json`), and CPython the
same as the engine bundle's (`scripts/bundle/pins.json`). nodejs.org is the downloader's only host
outside GitHub's release hosts, and only its `/dist/` path ([decision 0002](decisions/0002-editor-integration.md),
decision 6).

## Updating a pin

```
python scripts/catalog/pin_models.py
python scripts/catalog/pin_runtimes.py
python scripts/catalog/pin_models.py --check
python scripts/catalog/pin_runtimes.py --check
```

- `pin_models.py` fetches each model's manifest from `registry.ollama.ai` and fills in
  `size_bytes`, `manifest` and `weights`.
- `pin_runtimes.py` takes each asset's SHA-256 from GitHub's digest of the upload. It checks it
  against the project's own checksums (Ollama's `sha256sum.txt`, the `.sha256` file next to each
  PostgreSQL archive) and stops if they differ.
- `--check` changes nothing and fails if a pin no longer matches.

To change a version or a model, edit the name or tag, run the script, and bump `version` (the
date). A PostgreSQL major version change also needs the upgrade path described in
[desktop-app.md](desktop-app.md#postgresql-upgrades).
