# Releasing AEL

How a version of the desktop app is built, checked, signed and published. The decisions behind it
are in [decision 0017](decisions/0017-packaging-signing-updates.md); the app's side of updates is in
[desktop-app.md](desktop-app.md#updates).

## Versions

Three things have versions, and each changes on its own:

| What | Where | Scheme | Changes when |
|---|---|---|---|
| The app | `app/package.json` `version` | [SemVer](https://semver.org); `0.x` while in beta | every release; the release tag is `v<version>` |
| The engine | `engine/pyproject.toml` and `engine/src/ael/__init__.py` (`__version__`) | SemVer; its own tags `engine-v<version>` | the engine changes; a release names the engine it bundles (`resources/build.json`, `BUNDLE.json`) |
| The IR | `engine/src/ael/ir.py` (`IR_VERSION`, now `ael-ir/2`; it reads `ael-ir/1` too) | a number that changes only on an incompatible change | the compiled form of a workflow changes so that an older runtime could not read it ([engine/docs/IR.md](../engine/docs/IR.md)) |

A new app version may bundle the same engine. A release that bundles a new engine says so in its
notes. A new IR version needs a new engine version, and an app release that carries it.

## Releasing a version

1. In a PR: set `app/package.json` `version` to the new version, update `docs/plan/DESKTOP_PLAN.md`
   and anything that names the version, and merge it once CI passes.
2. Tag the merge commit and push the tag (only the owner, or someone the owner asks):

   ```sh
   git tag v0.1.0 <merge commit>
   git push origin v0.1.0
   ```

3. CI runs every job on the tag. When all have passed, the `draft release` job checks that the
   tag matches `app/package.json`, gathers what `app installers` built for every target
   (`app/scripts/release.mjs`), and creates a **draft** release `v0.1.0` with its files and notes.
   A job that flaked can be rerun; the release job then runs, and uploads to the same draft.
4. The owner checks the draft: the notes, the files, and the [checklist below](#before-publishing)
   on their own computers. Then they publish it on GitHub.
5. Publishing makes it the "latest release": the website's download page lists it (within ten
   minutes) and copies of AEL find it at their next check.

A draft is invisible to the website and to update checks. Never edit a published release's files:
copies of AEL may have read its `latest*.yml` already. Publish a new version instead.

## What a release holds

Per target, from `app/scripts/package.mjs --installers`:

| File | What |
|---|---|
| `AEL-<v>-win-x64.exe` | Windows installer (NSIS): per user into `%LOCALAPPDATA%\Programs\AEL`, no administrator rights, Start menu and desktop shortcuts. Uninstalling leaves the data folder |
| `AEL-<v>-win-x64.zip` | Windows, portable |
| `AEL-<v>-mac-x64.dmg`, `AEL-<v>-mac-arm64.dmg` | macOS disk images, Intel and Apple silicon |
| `AEL-<v>-mac-x64.zip`, `AEL-<v>-mac-arm64.zip` | the same apps zipped; updates download these |
| `AEL-<v>-linux-x64.AppImage` | Linux, one file; electron-builder's static AppImage runtime, so no libfuse2 is needed |
| `AEL-<v>-linux-x64.deb` | Debian and Ubuntu: installs to `/opt/AEL`, with an AppArmor profile so Chromium's sandbox works on Ubuntu 24.04 and later |
| `AEL-<v>-linux-x64.tar.gz` | Linux, a folder to unpack anywhere |
| `*.blockmap` | for electron-updater's differential downloads |
| `latest.yml`, `latest-mac.yml`, `latest-linux.yml` | what electron-updater reads: version, file names, sizes, SHA-512. `latest-mac.yml` merges the Intel and Apple silicon builds |
| `AEL-<v>-<target>-THIRD_PARTY_NOTICES.txt` | every component in that download with its licence text, and what AEL downloads only on request |
| `AEL-<v>-<target>.cdx.json` | the same as a CycloneDX 1.6 SBOM (`ael:delivery` says `bundled` or `downloaded`) |
| `SHA256SUMS` | the SHA-256 of every file above (`shasum -a 256 -c SHA256SUMS --ignore-missing`) |

GitHub also shows a SHA-256 next to each file, which the website repeats. Inside every app:
`resources/build.json` (version, target, commit, engine, signing), `resources/notices/` (the
notices and the SBOM), and Electron's `LICENSE.electron.txt` with Chromium's `LICENSES.chromium.html`
(next to the program on Windows and Linux, in `AEL.app/Contents/Resources` on macOS).

The installers carry the sign-in project when the repository has its variables
(`AEL_SUPABASE_URL`, `AEL_SUPABASE_PUBLISHABLE_KEY`, `AEL_SITE_URL`; [supabase/SETUP.md](../supabase/SETUP.md),
step 6). They are variables, not secrets: the URL and the publishable key ship in the app, and the
build refuses a secret key.

## Third-party notices and the SBOM

`app/scripts/notices.mjs` writes them for each build, from:

- the npm packages bundled into the app (Vite's licence output for the main, preload and renderer
  bundles), and Electron;
- the engine bundle: CPython, the Python packages in `BUNDLE.json` with their own licence files,
  and the native libraries CPython and psycopg link, listed with versions in
  `app/packaging/native-components.json`;
- the Workspace editor: Theia, its npm packages, Node.js, ripgrep, node-pty, the VS Code plugins;
- pgvector;
- what AEL downloads on request: Ollama, PostgreSQL, the Workspace runtimes, the models, the MCP
  servers in AEL's list, and the modules' components, models and locked Python packages.

A bundled package that ships no licence text gets one from `app/packaging/licence-overrides.json`,
whose texts are in `app/packaging/licences/` with their sources and SHA-256
([its README](../app/packaging/licences/README.md)). The build fails if any bundled component is
left without a text. When a dependency changes, run the packaging locally or let CI do it: a new
package without a text stops the build, and is fixed by a text in `licences/` and a line in the
overrides.

## Signing

Signing is wired, and stays off until the secrets exist. CI passes them only to tag builds: pull
requests never see a certificate. Without one, the macOS app is signed ad hoc, with the hardened
runtime, in pull requests too (`CSC_FOR_PULL_REQUEST`, set by `package.mjs` only for an ad hoc
signature), so the checks see the signature a release gets. Add them in the repository's Settings → Secrets and variables →
Actions. Never paste them anywhere else.

**macOS** (Developer ID, hardened runtime, notarisation; electron-builder signs every Mach-O in the
app, the bundled Python and Node.js included, and staples the notarisation ticket):

| Name | Kind | What |
|---|---|---|
| `MAC_CERTIFICATE_P12` | secret | the "Developer ID Application" certificate and key, exported as `.p12`, base64-encoded |
| `MAC_CERTIFICATE_PASSWORD` | secret | the `.p12` password |
| `APPLE_API_KEY_P8` | secret | an App Store Connect API key (`AuthKey_XXXX.p8`), its whole text |
| `APPLE_API_KEY_ID` | secret | that key's ID |
| `APPLE_API_ISSUER` | secret | the issuer ID shown with it |

With the certificate only, the app is signed and not notarised. With all five, it is notarised
too, and the macOS app updates itself.

**Windows**, one of:

- Azure Artifact Signing (formerly Trusted Signing): secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
  `AZURE_CLIENT_SECRET` (an app registration with the signing role on the account), and variables
  `AEL_AZURE_ENDPOINT` (for example `https://eus.codesigning.azure.net`), `AEL_AZURE_ACCOUNT`,
  `AEL_AZURE_PROFILE` and `AEL_AZURE_PUBLISHER` (the certificate's subject, `CN=...`). All seven, or
  none.
- An OV code-signing certificate: secrets `WIN_CERTIFICATE_PFX` (the `.pfx`, base64-encoded) and
  `WIN_CERTIFICATE_PASSWORD`.

The installer, `AEL.exe`, and the `.exe`, `.dll`, `.node` and `.pyd` files inside are signed.
`app/scripts/package.mjs` (`signingPlan`) decides from what is set; `resources/build.json` records
what was done, and the release notes say whether the build is signed.

**Linux** packages are not signed. `SHA256SUMS` and GitHub's digests are the check.

Until signing is on, macOS asks the person to allow AEL in System Settings → Privacy & Security
(Open Anyway), Windows SmartScreen shows "More info → Run anyway", and Windows' Smart App Control,
when on, blocks AEL with no exception for one app. The website's download page and the release
notes say so.

## What CI checks

The `app installers` job (`.github/workflows/ci.yml`) runs on every pull request, on `main` and on
tags, for each target, and runs `app/scripts/check-installers.mjs`:

- every installer exists and fits the [size budget](#size-budget); the sizes go into the job summary;
- each `latest*.yml` names this version and the right size and SHA-512 for each file;
- what each installer puts on disk passes `check-package.mjs` (layout, fuses, `build.json`, notices,
  SBOM, no secret keys):
  - Linux: the AppImage unpacked and run; the `.deb`'s control fields, desktop entry (with the `ael://`
    handler), icons and AppArmor profile, then installed with apt, launched and removed; the `.tar.gz`
    unpacked and launched;
  - Windows: the zip unpacked and launched; the installer run silently per user (no administrator),
    its uninstall entry and Start menu shortcut checked, the result launched, then uninstalled;
  - macOS: the disk image mounted and the zip unpacked; every Mach-O signed with the hardened
    runtime (ad hoc, or by the Developer ID with notarisation stapled and Gatekeeper's assessment);
    the Intel build launched, and its engine's Python run under that signature (the Apple silicon
    one cannot run on the Intel runner);
- a launch starts the bundled engine; a build with sign-in starts and waits for sign-in instead.

The `app package` job builds the unpacked app without sign-in and checks that its bundled engine
and editor start. The end-to-end tests drive the unpacked build.

## Size budget

`app/packaging/size-budget.json` holds the most each installer may weigh, in MiB. Set it from the
measured sizes plus about 10%; raise a number only on purpose, in the same PR as the change that made
the installer grow. Sizes of `0.1.0` in CI (MiB):

| Target | Installers |
|---|---|
| linux-x64 | AppImage 253.7, `.deb` 212.1, `.tar.gz` 254.9 |
| win-x64 | setup `.exe` 219.1, portable `.zip` 273.8 (unsigned) |
| mac-x64 | `.dmg` 262.5, `.zip` 260.5 (ad hoc signature) |
| mac-arm64 | `.dmg` 253.4, `.zip` 251.4 (ad hoc signature) |

## Before publishing

On the owner's Mac (Apple silicon), with the draft's `AEL-<v>-mac-arm64.dmg`:

1. First launch from the disk image, through Gatekeeper (Open Anyway while unsigned).
2. The setup wizard to the end.
3. Sign-in by the email link: the `ael://` link opens AEL and signs in.
4. The Workspace: open a folder, run a command in the terminal.
5. Settings → Updates says this is the latest version (or, unsigned, that the macOS app does not
   replace itself).

And on Windows and Linux when there is a machine for it: install, first launch, setup, sign-in.

## Updates for people who have AEL

See [desktop-app.md, "Updates"](desktop-app.md#updates). In short: AEL asks GitHub for the latest
release when it starts and every 6 hours (unless turned off in Settings), says when a newer one is
out, and downloads and installs it only when the person clicks. Copies that cannot replace
themselves (the portable zip, the `.deb`, the `.tar.gz`, the unsigned macOS app) point to the
release page. Models and modules update on their own screens.
