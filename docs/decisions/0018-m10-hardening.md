# 0018. Hardening, data and the beta (M10)

- Status: the owner decided items 1–4 on 2026-12-26:
  - security reports go to security@ael.run;
  - uninstalling asks before deleting the data, and keeps it by default;
  - the privacy policy is final and in effect, and the terms stay a draft;
  - backups, exports and restores use one archive, which carries no secrets.

  The agent proposes the other items, from the plan's M10 and the review's findings, for the owner to
  confirm. Built in M10 (PR #19).
- Date: 2026-12-26

## Context

The plan's M10 asks for:

- a security review: Electron's security checklist, fuzzing of the IPC and the engine's API, tests
  for DNS rebinding, token scope, path traversal and symbolic links, prompt injection (content from
  the web, mail or the screen never lets an agent act without approval), and no secrets in logs;
- a threat model in `SECURITY.md`: a malicious web page, mail, MCP server, pack or model output; a
  local unprivileged attacker; a stolen laptop;
- performance budgets (cold start, idle memory, the GPU shared with other programs);
- an accessibility audit;
- backup, restore and export; an uninstall that leaves nothing behind;
- a privacy policy that matches the code, and a beta checklist.

Facts that shaped the design (sources at the end):

- On Windows, a directory junction is a link that Python's `Path.is_symlink()`, `os.path.islink()`
  and `os.walk(followlinks=False)` do not report as one. `os.lstat()` gives its reparse tag,
  `IO_REPARSE_TAG_MOUNT_POINT` (0xA0000003).
- NSIS's `RMDir /r` follows a junction and deletes what it points to. The first M10 CI run proved
  it: the installer check's canary outside the data folder was deleted. Windows PowerShell 5.1's
  `Remove-Item -Recurse` follows junctions too. `rd /s /q` and .NET's
  `Directory.Delete(path, true)` remove the link and leave its target.
- zod parses nested values recursively. A 200,000-deep array sent over IPC overflowed the stack, and
  the `RangeError` escaped the handler.
- `shell.openExternal` hands any URL to the operating system, which opens whatever is registered for
  its scheme: a `file:` URL can start a program. Electron's checklist (item 15) asks for no untrusted
  content there.
- A server can echo a key back in an error, and a step can print a password. The engine kept both in
  its log and in the run history, which the app shows and which goes into backups.

## Decision

1. **Security reports (the owner): security@ael.run.** `SECURITY.md` at the root gives the
   address, the supported versions (the newest 0.1.x), how AEL decides what an agent may do, and the
   threat model the plan lists, with each risk that remains. The owner adds the mail alias; no
   repository setting changes.
2. **Uninstalling (the owner): ask, and keep the data by default.** Every uninstall removes what
   AEL registered: the login item, the `ael://` link handler, the Linux autostart entry and the
   shortcuts. The Windows uninstaller asks whether to delete the data too, with its size; No is the
   default, and a silent uninstall keeps it unless given `--delete-app-data`. macOS and Linux have no
   uninstaller, so Settings → Reset removes the data, the settings and the registrations. Details in
   [desktop-app.md, "Uninstalling"](../desktop-app.md#uninstalling).
3. **Legal pages (the owner): the policy is final, the terms a draft.** The privacy policy
   (`web/app/privacy/page.tsx`) is rewritten from the code: every connection the app makes by
   itself, and every one it makes only when the person asks. It takes effect on the day it is merged
   and published, which the page shows. The terms stay marked as a draft until the owner or a lawyer
   adds limitation of liability and governing law.
4. **Backups (the owner): one archive, no secrets.** Daily backups (the newest 7 kept), **Back up
   now**, **Export…** and **Restore** all use one `.aelbackup` zip with a manifest of every file and
   its SHA-256. Secrets stay in the keychain-encrypted stores, and models, modules and runtimes stay
   out. A restore checks the archive first and keeps the current profile until the new one is in
   place. Details in [backups.md](../backups.md).
5. **Links are never followed** when AEL reads, copies or deletes its own folders. The engine's
   `ael.fslinks.is_link` counts symbolic links and Windows junctions; the tool library, packs and
   backups use it. The uninstaller deletes with `rd /s` (and removes a folder that is itself a link
   as a link), and Reset's Windows helper with `Directory.Delete`. A models folder moved to another
   drive through a junction keeps its files there.
6. **Secrets stay out of logs and the run history.**
   - The app masks every value a `SecretStore` reads or saves, in all five of its logs. A JSON
     secret (a sign-in session) is masked by its token and password fields too.
   - The engine masks the values of `AEL_KEY_*`, `AEL_ACCOUNT_*` and `AEL_APIKEY_*`, any key a policy
     names, its own API tokens and its store's password, in its log and in what the run store keeps:
     step results and errors, events, and approvals' arguments and previews (`ael.redact`). Values
     shorter than 8 characters are not masked. A run's workflow and inputs are kept as written,
     because resuming the run executes them.
7. **One guard for external links** (`app/src/main/external.ts`). It lets through `http:` and
   `https:` links with a host and without credentials, up to 8 KB, and the two macOS System Settings
   panes computer use opens. A unit test fails if any other code calls `shell.openExternal`.
8. **Fuzzing is part of the tests.** fast-check sends random and hostile arguments to every IPC
   channel; Hypothesis does the same to every engine API route, the parser, the policy loader and
   the IR validator. CI runs 150 examples per property; `AEL_FUZZ_EXAMPLES` asks for more. IPC
   arguments are measured before zod sees them: at most 64 levels deep and 200,000 values.
9. **Accessibility: WCAG 2.2 AA, checked on every photographed screen.** The end-to-end tests run
   axe-core on each screen they photograph, in both themes, and fail on any violation of its WCAG
   A and AA rules. A unit test checks the colour tokens' contrast. What automated rules cannot
   check (a screen reader pass by a person, the Theia editor, high-contrast modes) is listed as not
   checked in [accessibility.md](../accessibility.md).
10. **Performance budgets**, on a computer with 4 cores, 8 GB and an SSD: the first screen in 4 s,
    the engine ready in 10 s, and 800 MB for everything AEL started, 30 seconds after the engine is
    ready, without a model loaded. Memory is the proportional set size on Linux, where Chromium's
    zygote processes would otherwise count shared pages again, and the resident size (the working
    set) on macOS and Windows. An end-to-end test measures them on every CI run and enforces
    them, apart from the times on the Intel macOS runner, which runs about 4 times slower. The GPU
    stays shared as built in M8. Details in [performance.md](../performance.md).

## Consequences

- The review's findings are fixed and each has a test: the IPC stack overflow, ten separate
  `openExternal` checks, an unbounded mail field, a lexer crash on `²`, a policy type error that was
  not a `PolicyError`, junctions followed by the uninstaller and by Reset, and secrets in logs and
  run history. The full list is in [electron-checklist.md](../security/electron-checklist.md) and
  `SECURITY.md`.
- Risks that remain, written in `SECURITY.md`: nothing in AEL's data folder is encrypted apart from
  the secrets, so a stolen laptop needs FileVault, BitLocker or LUKS; AEL's Ollama and ComfyUI take
  no token, so another local user's program can call them; a program running as the person can read
  what they can.
- The privacy policy has to change with the code. A new connection the app makes is a change to the
  policy, and the effective date changes with it.

## Alternatives considered

- **Encrypting the whole data folder.** It would cover a stolen laptop without full-disk encryption,
  but the run store, the editor's files and PostgreSQL would each need it, and the OS already does
  it better. Not proposed for the beta.
- **Masking secrets in the run's workflow and inputs too.** Resuming a run would then execute the
  mask. The keys reach steps through the environment instead, and the workflow names the variable,
  not the value.
- **Following links inside the profile.** A pack or a tool could then plant a link to a file outside
  the profile and read it through AEL, or have a restore or an uninstall delete it.

## Sources

- Electron security checklist: <https://www.electronjs.org/docs/latest/tutorial/security>.
- Python: `os.lstat` and `st_reparse_tag`, <https://docs.python.org/3/library/os.html#os.stat_result.st_reparse_tag>;
  `Path.is_symlink`, <https://docs.python.org/3/library/pathlib.html#pathlib.Path.is_symlink>; Windows
  reparse tags, <https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-fscc/c8e77b37-3909-4fe6-a4ea-2b9d423b1ee4>.
- .NET `Directory.Delete(String, Boolean)` removes a link without its target:
  <https://learn.microsoft.com/en-us/dotnet/api/system.io.directory.delete>.
- NSIS's `RMDir /r` following a junction: observed in this repository's CI, in the Windows installer
  check (`app/scripts/check-installers.mjs`) on commit `ff62076`.
- Windows PowerShell's `Remove-Item -Recurse` following junctions: PowerShell issue 621,
  <https://github.com/PowerShell/PowerShell/issues/621>.
- fast-check 5.0.1 (MIT), <https://github.com/dubzzz/fast-check>; Hypothesis 6.179.0 (MPL-2.0),
  <https://github.com/HypothesisWorks/hypothesis>; axe-core and `@axe-core/playwright` 4.14.1
  (MPL-2.0), <https://github.com/dequelabs/axe-core> and <https://github.com/dequelabs/axe-core-npm>.
- WCAG 2.2: <https://www.w3.org/TR/WCAG22/>.
- Ollama's memory behaviour (keep-alive, queueing, CPU and GPU split): <https://docs.ollama.com/faq>.
