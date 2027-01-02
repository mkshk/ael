# The engine bundle

The desktop app ships the engine as one relocatable folder: a standalone CPython 3.12 with
`ael[serve,pdf,postgres,anthropic,computer,personal,code]` installed into it. This page describes that folder,
how it is built and tested, what it costs in size, and what is left for M9. It is the result of the M1c
packaging spike ([plan, M1c](plan/DESKTOP_PLAN.md)).

> Status: the folder is built and smoke-tested in CI for linux-x64, win-x64 and mac-x64. mac-arm64
> is cross-built on the Intel runner and checked on the owner's Mac
> ([decision 0001](decisions/0001-apple-silicon-verification.md)). The app runs the engine from it
> (M2/M3), and the installers carry it inside the app (M9, [RELEASING.md](RELEASING.md)). It is signed
> ad hoc on macOS until the owner adds the signing secrets
> ([decision 0017](decisions/0017-packaging-signing-updates.md)).

## Layout

```
ael-engine-<version>-<target>/
    bin/ael               launcher (bin\ael.cmd on Windows)
    python/               python-build-standalone CPython 3.12, trimmed
        bin/python3       (python\python.exe on Windows)
        lib/python3.12/site-packages/
                          the engine and its locked dependencies; no console scripts
    BUNDLE.json           what it is: versions, target, checksums, packages, entry command
    THIRD_PARTY_NOTICES.md
```

The app starts the engine with the command in `BUNDLE.json` `entry`, relative to the folder:

```
python/bin/python3 -I -B -m ael serve --data-dir <data root> --tokens-stdin
```

On Windows the interpreter is `python\python.exe`.

- `-I` (isolated) ignores `PYTHON*` variables and user site-packages, so nothing on the user's
  machine leaks in.
- `-B` writes no bytecode. Everything is precompiled (below), so the folder is never written to.
  A signed macOS app must not change after signing.

`bin/ael` runs the same command for people at a terminal.

## Building

```bash
source scripts/dev-env.sh
python scripts/bundle/engine_bundle.py build --target linux-x64
python scripts/bundle/engine_bundle.py smoke dist/ael-engine-0.10.0-linux-x64.tar.gz --serve-test
```

The other targets are `win-x64`, `mac-x64` and `mac-arm64`. `build` needs Python 3.12 and uv. It can build any target on any OS, because nothing is compiled:
every dependency is a wheel. It writes the folder, `dist/ael-engine-<v>-<target>.tar.gz`, a
`.sha256` file and a `.json` copy of the manifest with the sizes. CI uploads the tar.gz as an
artifact. GitHub zips it, and the tar.gz inside keeps its file modes and symlinks, which zipping a
folder would lose. `gh run download <run> -n <name>.tar.gz -D <folder>` unpacks the zip. It
refuses to overwrite a file that is already there, so download into a new, empty folder each
time.

**Inputs, all pinned** (`scripts/bundle/`):

| Input | Pin |
|---|---|
| Python | [python-build-standalone](https://github.com/astral-sh/python-build-standalone) release `20261215`, CPython 3.12.16, `install_only_stripped` builds. SHA-256 per target in `pins.json`, taken from the release's `SHA256SUMS` and cross-checked against the GitHub release asset digests |
| Dependencies | `requirements.txt`: a universal lock with hashes made by `uv pip compile`. It is installed with `--require-hashes --no-deps --only-binary :all:` |
| Wheel platforms | `x86_64-manylinux_2_17` (glibc 2.17, the same floor as the Python build), `x86_64-pc-windows-msvc`, `x86_64-apple-darwin`, `aarch64-apple-darwin` |
| uv | 0.14.0 (`pins.json`; CI installs that version) |

To update the dependencies, run `python scripts/bundle/engine_bundle.py lock`. To update Python,
change `pins.json`, with the new checksums from the release's `SHA256SUMS`.

## What makes it relocatable

- python-build-standalone distributions are built to run from any path.
- Packages go straight into the interpreter's site-packages with `uv pip install --target`.
- No console scripts are kept, because their shebangs name the build path. The launchers find
  Python relative to themselves.
- The local wheel's `direct_url.json`, which records its build path, is removed.
- Bytecode is precompiled with unchecked hash-based `.pyc` files. They are valid whatever the file
  times, which archives and installers may reset, and Python never rewrites them. Source paths in
  them are relative. Python points them at the real file when it imports them.
- The build fails if any file in the folder contains the build directory or the checkout path.

## The smoke test

`smoke` runs on the target OS. It extracts the archive, moves the folder to a different path with
spaces in it (`…/moved here/ael engine`) and deletes the original. Then it checks that:

- `bin/ael --version` works;
- with `PYTHONPATH` and `PYTHONHOME` pointing at junk, the bundled interpreter imports the
  standard library (`ssl`, `sqlite3`, `ctypes`, `decimal`, `lzma`, `bz2`, `zlib`, `zoneinfo`), the
  engine, `ael.serve`, pypdf, psycopg and the Anthropic SDK;
- the interpreter, `sys.prefix` and the engine all resolve inside the moved folder;
- psycopg uses its bundled libpq;
- the 19 built-in contracts load;
- TLS verification has a trust source (below);
- `ael check` and `ael run --dry-run` work on an example;
- with `--serve-test`, the `ael serve` acceptance test passes against the bundle. That test is
  `engine/tests/test_serve.py::test_scripted_client_runs_the_examples_through_ael_serve`, run with
  `AEL_TEST_SERVE_COMMAND` set to the bundle's entry. It drives four examples over HTTP,
  including an approval pause, a decision with the presence token and a resume;
- nothing was written inside the folder.

On macOS it also prints the interpreter's code signature.

## Size

Version 0.7.0, from the build's `.json` manifests. The CI job summary shows the same table for
every build.

| Target | Archive (tar.gz) | Extracted | Python as downloaded | Removed by trimming | site-packages |
|---|---|---|---|---|---|
| linux-x64 | 36.0 MB | 110.1 MB | 91.6 MB | 48.0 MB | 36.9 MB |
| win-x64 | 31.7 MB | 98.4 MB | 64.5 MB | 26.0 MB | 34.5 MB |
| mac-x64 | 32.4 MB | 97.8 MB | 61.8 MB | 30.4 MB | 36.8 MB |
| mac-arm64 | 32.6 MB | 98.1 MB | 63.0 MB | 30.1 MB | 35.7 MB |

"Extracted" includes the precompiled bytecode. On Linux the statically linked interpreter is
21 MB, the extension modules 10 MB, and psycopg with its vendored libraries 12.6 MB. pypdf is
4.3 MB, and the engine 1.8 MB.

The `anthropic` extra (M5) is most of site-packages: on Linux it grew from 16.3 MB to 36.9 MB, and
the archive from 27.1 MB to 36.0 MB.

The `computer` extra (M6c) adds only jeepney 0.9.0 (MIT, pure Python, 0.2 MB, 0.3 MB with its bytecode), on Linux alone:
the computer-use helper (`python -I -m ael.hands`) reads the accessibility tree over D-Bus with it.
Its input and its macOS and Windows backends use `ctypes`, which the bundle keeps
([decision 0012](decisions/0012-computer-use.md)).

The `personal` extra (M6d) adds python-dateutil 2.9.0.post0 (Apache-2.0 or BSD-3-Clause, pure Python,
230 KB wheel) and its dependency six 1.17.0 (MIT, 11 KB wheel). `calendar.events` expands repeating
events (RRULE) with it; mail, the rest of calendars, contacts and notes use the standard library
([decision 0013](decisions/0013-personal-data.md)). Hashes from the lock, checked against PyPI's
JSON API: `a8b2bc7b…7470427` (python_dateutil-2.9.0.post0-py2.py3-none-any.whl) and
`4721f391…6c3274` (six-1.17.0-py2.py3-none-any.whl).

The `code` extra (M14) adds tree-sitter 0.27.0 and twelve single-language grammars (Python, JavaScript,
TypeScript and TSX, Go, Rust, Java, C, C++, C#, Ruby, PHP, Bash), all MIT, from PyPI: 2.1–3.1 MB of wheels by
platform, 24.7 MB installed on Linux, most of it the compiled C# and C++ parsers. The code index reads symbols
with them; nothing is fetched at run time ([decision 0023](decisions/0023-m14-coding-tools.md), item 4).

**What is trimmed**, and why it is safe:

| Removed | Why |
|---|---|
| pip | Nothing installs into the app's runtime. Modules get their own environments (M8). `ensurepip` and `venv` stay. |
| Tk, IDLE, turtle | The UI is Electron. |
| lib2to3 | Deprecated, unused. |
| Headers, static libraries, `config-3.12-*`, `pkgconfig` | Only needed to compile extensions. |
| Scripts in `bin/` | Their shebangs name python-build-standalone's build path. |
| terminfo, man pages | Only the interactive REPL uses them. |
| Linux and macOS: the shared `libpython` | Both executables are statically linked; nothing loads it. The smoke test proves it on Linux and mac-x64, and the owner's Mac on arm64. Windows keeps `python312.dll`, which `python.exe` needs. |
| Linux: `_dbm` | It links Berkeley DB 6.0.19 under the Sleepycat licence, according to python-build-standalone's technical notes. AEL never uses `dbm`. |

## Findings

- **Minimum OS versions.** Linux needs glibc 2.17, from both the Python build and the
  `manylinux_2_17` wheels. macOS needs 11.0 on arm64 and 10.15 on x64; both values come from the
  build's `MACOSX_DEPLOYMENT_TARGET`, and the wheels need no more than that. Windows 8.1 or newer
  runs CPython 3.12, according to python-build-standalone's docs. Electron 45 needs more on every
  OS (macOS 13, Windows 10, glibc 2.25; see [desktop-app.md](desktop-app.md#minimum-os-versions)),
  so the app's minimums come from Electron, not from the engine.
- **TLS certificates.** Python's `ssl` uses the bundled OpenSSL, which reads `/etc/ssl/cert.pem`
  and `/etc/ssl/certs`. On Windows, Python loads the system store. The CI smoke runs measured:

  | OS | Trust source |
  |---|---|
  | Windows (CI runner) | 410 certificates loaded from the system store |
  | macOS (Intel CI runner) | 123 certificates loaded from OpenSSL's default CA file |
  | Ubuntu (CI runner and dev machine) | the hashed certificate directory `/etc/ssl/certs`; a real HTTPS request from the moved bundle succeeded |

  Linux distributions that keep their CA bundle elsewhere may need the app to set `SSL_CERT_FILE`.
  OpenSSL reads it even under `-I`. Alternatively, the engine can use the OS trust store through the
  `truststore` package. This is an open question for M2/M9; nothing is changed here.
- **Signing.** The macOS Mach-O files are as python-build-standalone and the wheels ship them.
  - The mac-x64 interpreter carries no signature at all (`codesign` in the CI smoke run).
  - Apple Silicon runs only signed code, so arm64 binaries carry at least an ad-hoc signature. The
    owner's check on their Mac shows which.

  For M9, every Mach-O file needs a Developer ID signature and notarisation: `python3.12`, every
  `lib-dynload/*.so`, psycopg's `.so` files and `.dylibs/`. Windows needs signing of
  `python.exe`, the DLLs and `.pyd` files.

## Licences

`THIRD_PARTY_NOTICES.md` in the folder lists every Python package with its licence, licence files
and source. The licence files are the ones in `.dist-info/licenses/` (metadata 2.4) and, for older
wheels such as python-dateutil, six and sniffio, the `LICENSE`-like files at the top of `.dist-info`.
Today:

- `ael` is MIT.
- anyio and h11 are MIT; click, idna, pypdf, starlette and uvicorn are BSD-3-Clause;
  typing_extensions is PSF-2.0; tzdata (Windows only) is Apache-2.0.
- **psycopg and psycopg-binary are LGPL-3.0-only.** Shipping them unmodified, as replaceable files,
  is compatible with a closed-source app. The notices must include the licence text and point to
  the source.
- psycopg-binary vendors native libraries:
  - libpq and OpenSSL on every OS;
  - on Linux also Kerberos, OpenLDAP, Cyrus SASL, libxcrypt and keyutils (the last two are LGPL);
  - on macOS also Kerberos and OpenLDAP.

  Their licence texts are not in the wheel's metadata.

The licence texts of the libraries inside the Python build (OpenSSL, SQLite, libffi, zlib, xz,
bzip2, mpdecimal, and on Linux libedit and ncurses) are not in the `install_only` archive. They are
listed in the release's full archive. CPython's own `LICENSE.txt` is in the folder.

## Left for later

- **M9 (done, [decision 0017](decisions/0017-packaging-signing-updates.md)):**
  - signing and notarisation: wired; electron-builder signs every Mach-O in the app, this folder
    included, once the owner adds the secrets, and signs the `.exe`, `.dll` and `.pyd` files on Windows;
  - complete third-party notices with every licence text, and an SBOM: `app/scripts/notices.mjs`, with
    the native libraries CPython and psycopg link listed in `app/packaging/native-components.json`;
  - a size budget checked in CI: per installer, `app/packaging/size-budget.json`;
  - installers that place this folder under `runtimes/` in the data root: not done, on purpose. The
    folder stays inside the app, where macOS's signature covers it and an update replaces it with the
    app (0017, item 14).
- **M2/M3:**
  - the app starts the engine from the folder;
  - decide the TLS trust question;
  - decide whether `postgres` stays in the default bundle, once the embedded-Postgres spike settles
    how the app runs Postgres.
- **Not in this spike:**
  - linux-arm64 and win-arm64 (python-build-standalone has builds for both);
  - a CI run on an older Linux distribution to prove the glibc floor.
