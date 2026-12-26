# 0017. Packaging, signing, updates and the first release (M9)

- Status: the owner decided items 1–4 on 2026-12-25:
  - signing: an unsigned beta, wired so that signing switches on when the owner adds the secrets;
  - updates: check, then ask;
  - the release: a draft v0.1.0 for the owner to publish;
  - Apple silicon: cross-build on Intel, with the owner running the release checklist on their Mac.

  Item 4 closes the M9 question left open in [0001](0001-apple-silicon-verification.md). The agent
  proposes the other items, from the plan's M9 and the facts below, for the owner to confirm.
  Item 14 changes a plan made in [engine-bundle.md](../engine-bundle.md). Built in M9 (PR #15).
- Date: 2026-12-25

## Context

The plan's M9 asks for:

- installers: Windows NSIS per user (no administrator) and a portable zip, macOS dmg and zip for arm64
  and x64, Linux AppImage, deb and tar.gz, each holding the app, the engine runtime, the editor server
  and ripgrep;
- a size budget tracked in CI;
- CI builds on native runners, with SHA-256 checksums, an SBOM, and third-party notices for every
  bundled or downloaded component;
- signing per D6 (Developer ID, hardened runtime and notarisation for every Mach-O; Azure Artifact
  Signing or an OV certificate on Windows), with instructions for an unsigned beta on the website;
- auto-update with electron-updater from GitHub Releases, apart from models and modules;
- `docs/RELEASING.md`, and versioning for the app, the engine and the IR.

Facts that shaped the design (sources at the end):

- electron-updater updates the NSIS installer, the macOS zip and the AppImage. On Linux it also
  updates deb and rpm packages, by running the package manager through `pkexec` or `sudo`, that is
  with an administrator prompt. It does not update portable zips or tar.gz archives.
- On macOS, electron-updater hands the update to Squirrel.Mac, which accepts only an app whose code
  signature satisfies the running app's designated requirement. An ad hoc signature's requirement is
  its own code hash, which every new build changes. So an unsigned (ad hoc) app cannot update itself.
- macOS 15 and later no longer open an unsigned app on Control-click. The person opens System
  Settings → Privacy & Security and clicks **Open Anyway**, which shows for about an hour after the
  attempt.
- Windows SmartScreen warns about apps without reputation ("More info", then "Run anyway"). Smart
  App Control, when it is on, blocks unsigned apps, and Microsoft says there is no way to make an
  exception for one app.
- electron-builder 26.18.0's default AppImage runtime is the older type-2 runtime, which needs
  libfuse2. Ubuntu 22.04 and later do not install libfuse2 by default. The `toolsets.appimage`
  option `1.0.3` uses the static runtime from AppImage's type2-runtime project, which needs no
  libfuse2. electron-builder's schema labels it beta.
- The NSIS installer that electron-updater starts for an update waits about a second. Then it stops
  every process running from the install folder, the engine's Python and the editor's Node.js
  included.
- GitHub's "latest release" (`/releases/latest`) never returns a draft or a prerelease.
- electron-updater makes its requests through its own Electron session (partition
  `electron-updater`). The app hardens every session it creates, and limits requests to the app's own
  origin.

## Decision

1. **Signing (the owner): an unsigned beta for now.** The build signs with a certificate when the
   secrets exist, which CI passes to release tags only: pull requests never see one. It works out
   what to do from them (`app/scripts/package.mjs`, `signingPlan`):
   - macOS: a Developer ID with the hardened runtime, every Mach-O signed. With an App Store Connect
     API key too, the app is also notarised and stapled. Without the certificate, every Mach-O is
     signed ad hoc, with the hardened runtime, in pull requests too. electron-builder skips signing in
     pull requests unless `CSC_FOR_PULL_REQUEST` is set; `package.mjs` sets it only for an ad hoc
     signature, which uses no certificate, so the checks see what a release gets.
   - Windows: Azure Artifact Signing when all seven of its settings exist, else an OV certificate.
     Without either, the build is unsigned.

   `resources/build.json` records what was done, and the release notes say it. The secret names are
   in [RELEASING.md](../RELEASING.md#signing).
2. **Updates (the owner): check, then ask.** AEL asks GitHub when it starts (after 10 seconds) and
   every 6 hours; Settings turns this off. It says when a newer version exists, downloads it on a
   click, and installs it on restart: **Restart now**, or the next time AEL quits.
3. **The release (the owner): a draft.** Pushing the tag `v<version>` runs CI. When every job has
   passed, CI drafts the GitHub Release with every installer, the update files, `SHA256SUMS`, and the
   notices and SBOM for each target. The owner checks it and publishes it. The first release is
   v0.1.0; the agent pushes its tag after the owner merges M9.
4. **Apple silicon (the owner): cross-built on the Intel runner**, like the engine bundle since
   M1c. The editor's native modules come prebuilt for arm64. The owner opens the arm64 disk image on
   their Mac before publishing ([RELEASING.md, "Before publishing"](../RELEASING.md#before-publishing)).
5. **Installers and names.** The plan's set, named `AEL-<version>-<target>.<ext>`, which the
   website already reads (it learned the Windows portable zip in M9).
   - Windows: a one-click NSIS installer, per user, into `%LOCALAPPDATA%\Programs\AEL`. Elevation is
     never allowed. It adds Start menu and desktop shortcuts. Uninstalling keeps the data folder.
     electron-builder would name a per-user folder after package.json's `name` (`@aelapp`), so
     `app/packaging/installer.nsh` renames it to `AEL` on a first install (an earlier install keeps
     its folder, and `/D=` still wins).
   - Linux deb: Maintainer `AEL <support@ael.run>`, the project address from
     [supabase/SETUP.md](../../supabase/SETUP.md), never a personal one.
6. **The static AppImage runtime** (`toolsets.appimage: '1.0.3'`). The AppImage then starts on
   Ubuntu 22.04 and later without asking people to install libfuse2, which needs administrator rights.
   It ran on the dev box (WSL2 Ubuntu, no libfuse2), and CI runs it on every build. If it causes
   trouble, the fallback is the default runtime with a note about libfuse2.
7. **AEL's own update check; electron-updater only downloads and installs.**
   - AEL asks GitHub's API itself (`main/updates/manager.ts`). That way every copy works the same,
     the notify-only copies included, and the card has the release's notes. The request carries
     only `User-Agent: AEL/<version>`.
   - electron-updater (`autoDownload` off, no prereleases, no downgrades) is used only after the
     person clicks Download. Its session may reach only this repository's release files on
     `github.com` and the two hosts GitHub redirects downloads to (`main/updates/updater.ts`).
   - These copies only point to the release page: the portable zip, the `.tar.gz`, the unsigned
     macOS app (item 1's facts), and the `.deb`. A `.deb` update would ask for an administrator
     password from inside AEL, against the plan's rule of no system-wide installs without a prompt
     the person expects.
   - The release page is built from the version, never taken from GitHub's answer. The notes are
     shown as plain text.
8. **A clean stop before installing.** **Restart now** first closes the Workspace editor (asking
   about unsaved changes). Then it stops the engine, Ollama and PostgreSQL as quitting does, and only
   then runs the installer. Otherwise the installer would kill them mid-write.
9. **Notices and SBOM from the build.** `app/scripts/notices.mjs` writes `THIRD_PARTY_NOTICES.txt`
   and a CycloneDX 1.6 SBOM for each target, into the app and the release. They cover:
   - what is bundled: the npm packages, Electron, CPython and the engine's packages, the native
     libraries CPython and psycopg link (`app/packaging/native-components.json`), the editor, and
     pgvector;
   - what AEL downloads on request.

   Licence texts that packages do not ship are kept in `app/packaging/licences/`, each with its
   source and SHA-256. A bundled component without a text fails the build. Three packages (use-composed-ref,
   lazy-val, font-awesome) declare MIT, or MIT and OFL-1.1, but ship no text, and neither do their
   repositories. They get the standard texts from SPDX, with a note saying so.
10. **A size budget per installer** (`app/packaging/size-budget.json`, in MiB). Each number is the
    measured size plus about 10%. CI fails a build that goes over, and writes the sizes to the job
    summary.
11. **Installers with sign-in.** When the repository has the sign-in variables, the installers
    carry them (the URL and the publishable key ship in the app anyway). This applies to pull
    requests too, so the owner checks what people will get.
    - A build with sign-in starts no engine until someone signs in. So its launch check is that the
      app starts and waits for sign-in.
    - The `app package` job keeps building without sign-in, and checks that the bundled engine starts.
    - The `app installers` job replaces 0007's `app package with sign-in`.
12. **macOS entitlements: electron-builder's defaults**, for the app and everything inside it:
    `allow-jit` and `allow-unsigned-executable-memory` for V8, and `disable-library-validation`.
    With the ad hoc signature and the hardened runtime they work: CI launches the Intel app, whose
    editor starts, and runs the engine's Python with its native modules inside it. They have not
    been tried with a real certificate. M10 hardening revisits them, starting with
    `disable-library-validation` once every library is signed by the same team.
13. **On Windows, sign the `.dll`, `.node` and `.pyd` files too**, not only `.exe` files. Smart App
    Control and SmartScreen judge every binary that loads.
14. **The engine bundle stays inside the app.** [engine-bundle.md](../engine-bundle.md) planned for
    installers to copy it to `runtimes/` in the data folder. They do not:
    - on Windows the app's folder is already per user;
    - on macOS the bundle is part of the signed app, and moving it would break the signature;
    - an update replaces it with the app, so the engine and the app always match.

    This changes engine-bundle.md's plan.

## Consequences

- People can download AEL from the draft release once the owner publishes it. Until signing is on,
  macOS and Windows warn before the first launch. The website's download page and the release notes
  walk through it. Smart App Control blocks AEL outright.
- The unsigned macOS app does not update itself. Signing the next release fixes that for the copies
  installed from it. Copies of the unsigned beta still point to the release page, since their own
  signature never matches.
- Every CI run builds every installer, about 2.5 GB of artifacts, kept for 7 days (30 for tags).
- Not built: signing with real certificates (wired, off), delta updates (blockmaps are published;
  never tried), rpm and other Linux packages, Windows on arm64.
- Not verified: a whole update (download and install) between two published releases. The pieces are
  unit-tested with fakes, and the end-to-end test covers a notify-only copy against a stand-in for
  GitHub's API. Also: the Windows and macOS installers outside CI, the arm64 disk image (the owner's
  Mac), and the `.deb` on distributions other than Ubuntu.

## Alternatives considered

- **Wait for certificates before a first release.** The owner chose an unsigned beta.
- **electron-updater's own check, with `autoDownload`.** Fewer lines of code. But it cannot tell a
  notify-only copy from one that updates itself, and it would download without asking, which the
  owner did not choose.
- **Updating the `.deb` from inside AEL.** It needs an administrator prompt; see item 7.
- **Building arm64 on an arm64 runner for releases only.** Jobs could not be scheduled
  ([0001](0001-apple-silicon-verification.md)), and the owner chose the cross-build.
- **The default AppImage runtime.** It needs libfuse2, which is missing on current Ubuntu by default.

## Sources

- electron-builder 26.18.0, as installed: `app-builder-lib/scheme.json` (`toolsets.appimage`,
  `azureSignOptions`, `signExts`, `notarize`),
  `templates/nsis/include/allowOnlyOneInstallerInstance.nsh` (stopping processes in the install
  folder), `out/codeSign/macCodeSign.js` (`isSignAllowed`: no signing in pull requests without
  `CSC_FOR_PULL_REQUEST`), `out/targets/targetUtil.js` (`getWindowsInstallationDirName`: a per-user
  one-click install folder is named after package.json's `name`), `templates/nsis/installer.nsi`
  (`customInit` runs after the install folder is chosen) and `out/electron/ElectronFramework.js`
  (`retainElectronLicenseFiles`: Electron's `LICENSE` and Chromium's `LICENSES.chromium.html` stay in
  every package). <https://www.electron.build/docs/features/auto-update>,
  <https://www.electron.build/docs/appimage>, <https://www.electron.build/configuration/deb>,
  <https://www.electron.build/docs/win>, <https://www.electron.build/mac>.
- electron-updater 6.8.11, as installed: `out/electronHttpExecutor.js` (the `electron-updater`
  partition), `out/providers/GitHubProvider.js` (`releases.atom`, `/releases/latest`, downloads under
  `/releases/download/`), `out/main.js` (the updater per platform and `package-type`).
- Apple: <https://support.apple.com/en-us/102445> and
  <https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unknown-developer-mh40616/mac>
  (Open Anyway); <https://developer.apple.com/support/developer-id/>.
- Microsoft: <https://support.microsoft.com/en-us/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003>
  and <https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/overview>
  (no exception for one app);
  <https://learn.microsoft.com/en-us/windows/security/operating-system-security/virus-and-threat-protection/microsoft-defender-smartscreen/>.
- GitHub REST API, "Get the latest release": drafts and prereleases are left out
  (<https://docs.github.com/en/rest/releases/releases#get-the-latest-release>).
