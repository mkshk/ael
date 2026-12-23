# 0006. First-run setup: PostgreSQL from theseus-rs with pgvector built in CI, and how setup changes the policy and resets

- Status: proposed (PR #8, M3)
- Date: 2026-12-23
- Decided by: the agent, for the owner to confirm

## Context

The plan's M3 asks for:

- an app-managed PostgreSQL with pgvector, after a spike between three candidates;
- a cluster with a SCRAM password kept in the keychain, scheduled `pg_dump` and a documented
  upgrade path;
- Reset and uninstall that "remove everything under the data root".

It also says the setup wizard proposes the `[models]` roles. The security invariants say policy
changes come only from the owner, through the user-presence token.

## Decision 1: PostgreSQL 17 from theseus-rs, pgvector built by AEL's CI

The spike looked at the candidates the plan names, plus pgvector itself, on 2026-12-23:

| Candidate | Targets | Latest release | Licence | Verdict |
|---|---|---|---|---|
| pgserver (PyPI) | wheels for macOS x64 and arm64, Linux x64, Windows x64 (CPython 3.10–3.12) | 0.1.4, 2024-06-08 | none declared on PyPI | no release in 2.5 years; no licence on the package |
| pgbox (PyPI) | macOS universal2 and Linux x64 wheels; **no Windows** | 0.1.3, 2026-03-29 (its only release) | Apache-2.0 | no Windows; one release |
| @boomship/postgres-vector-embedded (npm) | full builds for macOS and Linux; Windows only as a "lite" build | 0.3.1, 2026-09-07 | MIT | no full Windows build; a small project (2 stars) |
| **theseus-rs/postgresql-binaries** | Linux, Windows and macOS x64 and arm64, and more; relocatable archives | 17.12.0 | PostgreSQL | **chosen** |

The two Python wheels would also have tied the database to the engine's Python. Both npm and
Python packages would have put a second packaging system in the app.

theseus-rs publishes plain archives: no installer, no service, no admin rights. They run from
any folder and carry a `.sha256` file next to each asset. The `postgresql_embedded` Rust crate
uses the same builds. The archives do not include pgvector, so AEL builds it:

- `scripts/pgvector/build.py` downloads the pinned PostgreSQL archive and checks its SHA-256. It
  clones pgvector v1.0.0 and checks the commit (`5ffa949c3f28…`), then builds against that
  archive's `pg_config`:
  - `make` on Linux and macOS;
  - `nmake /f Makefile.win` from the Visual Studio developer environment on Windows;
  - for mac-arm64, `clang -arch arm64` on the Intel runner, since CI has no Apple Silicon jobs
    ([decision 0001](0001-apple-silicon-verification.md)). `lipo` checks the architecture.
- The CI job `pgvector` runs it for all four targets. Its output, `vector.so`/`.dylib`/`.dll`,
  the control file and the SQL scripts, ships inside the app under `resources/pgvector/`. A
  `PGVECTOR.json` there records the target, the pgvector and PostgreSQL versions, the archive's
  SHA-256 and every file's hash. The app uses a build only if it matches.
- PostgreSQL 17 rather than 18: theseus-rs and pgvector 1.0.0 both support it, and it meets the
  plan's "PG ≥ 16, pgvector ≥ 0.8".

**Verification:** the CI job `provision` installs and starts the real PostgreSQL with
pgvector on linux-x64, win-x64 and mac-x64. It creates the profile database with
`CREATE EXTENSION vector`, checks `SELECT extversion` is `1.0.0`, runs setup again (nothing
changes), restarts, takes a backup and resets. The owner checks mac-arm64 on their Mac.

## Decision 2: the passwords are encrypted with safeStorage, in an owner-only file

The admin password and each profile's password are random (32 bytes). They are encrypted with
Electron's `safeStorage`, whose key lives in the OS keychain, and stored in
`<settings>/secrets.json` (owner-only). The cluster uses SCRAM-SHA-256 and listens on 127.0.0.1
only, with no Unix socket.

The engine needs its profile's URL, password included. It gets the URL on the stdin launch line
next to its tokens, never in arguments (other local users can read them) or the environment
(child processes inherit it). Both logs mask the URL and the password.

Not built from the plan's section 5.3: where Linux has no keyring, `safeStorage` falls back to a
fixed key. Settings says so ("not protected by a keyring"), but the passphrase the plan offers
for that case is not built yet.

## Decision 3: setup proposes the `[models]` change, and a click applies it

Installing models changes nothing in the policy. The wizard shows the profile's `[models]`
section before and after, and **Apply** writes it through `PUT /v1/policy` with a presence grant:
the same rule as approvals ([decision 0004](0004-user-presence-for-approvals.md)). A call to
`setup:applyPolicy` without a click or key press in the app just before is refused
(`presence_required`), and the end-to-end test checks this. The section names roles, models and
the model server's URL. It grants no permissions, and `allow_remote` stays as it was.

## Decision 4: Reset deletes only what AEL made

The plan says Reset removes "everything under the data root". On Linux with the default folders,
the data root is `~/.local/share/ael`. But `AEL_DATA_DIR` can point anywhere, and the models
folder can be any folder the person chose. Deleting a whole folder AEL did not create would
delete things that are not AEL's. So Reset:

- deletes `bin/`, `pg/`, `ollama/`, `downloads/` and the models folder only if they carry the
  `.ael-owned` marker, which AEL writes in the folders it creates;
- deletes the profiles, the editor's documents, `setup.json`, `secrets.json`, AEL's own log
  files and the cache folder;
- leaves anything else, and lists it as kept;
- deletes Electron's profile with a small helper process after the app has exited, because a
  running Chromium holds files open in it (Windows refuses to delete them).

On a profile that only AEL used, nothing is left. The E2E test and the `provision` CI job check
that, and the local acceptance run below does too.

"Uninstall" in the plan means Reset followed by removing the app. Installers and their
uninstallers come in M9, and whether an uninstaller also offers Reset's deletion is decided there.

## Consequences

- PostgreSQL major upgrades need `pg_upgrade` (documented in
  [desktop-app.md](../desktop-app.md#postgresql-upgrades), not built). The catalog pins one
  major version.
- The CI matrix grows by a `pgvector` job (four targets, about a minute each) and a `provision`
  job (three targets). Each `provision` run downloads Ollama and PostgreSQL from GitHub (about
  2 GB on Linux and Windows) and one small model (639 MB) from Ollama's registry.
- A pgvector build is tied to one PostgreSQL version. Bumping either means a new CI build. The
  app refuses a mismatched `PGVECTOR.json`, and setup then offers plans without PostgreSQL.

## Sources

- theseus-rs/postgresql-binaries releases: <https://github.com/theseus-rs/postgresql-binaries/releases/tag/17.12.0>
- pgvector v1.0.0: <https://github.com/pgvector/pgvector/tree/v1.0.0>
- pgserver on PyPI: <https://pypi.org/project/pgserver/>; pgbox on PyPI: <https://pypi.org/project/pgbox/>
- @boomship/postgres-vector-embedded: <https://www.npmjs.com/package/@boomship/postgres-vector-embedded>,
  releases at <https://github.com/boomship/postgres-vector-embedded/releases>
- Electron safeStorage: <https://www.electronjs.org/docs/latest/api/safe-storage>
