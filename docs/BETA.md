# The beta checklist

What to check before inviting people to the beta, and before each beta release. Releasing itself
(the tag, CI, the draft, publishing) is in [RELEASING.md](RELEASING.md); this list is the rest. The
decisions behind it are in [decision 0018](decisions/0018-m10-hardening.md).

## Before inviting testers

Once, before the first invitation:

- [ ] **security@ael.run and privacy@ael.run deliver.** Send a mail to each from another account.
      `SECURITY.md` and the privacy policy name them.
- [ ] **The privacy policy's date** is the day it was published: `EFFECTIVE` in
      `web/app/privacy/page.tsx`. Change that line if the policy was merged later than the date it
      shows.
- [ ] **The terms.** They stay marked as a draft until limitation of liability and governing law
      are written and reviewed. Decide whether the beta opens with the draft.
- [ ] **Supabase is on Pro.** A Free project pauses after a week without activity, and then nobody
      can sign in or create an account ([supabase/SETUP.md](../supabase/SETUP.md), step 1).
- [ ] **Sign-in mail.** The magic links go out through Resend. Check that the plan's sending limit
      covers the number of testers, and send yourself a link from the website.
- [ ] **Where testers report problems.** Put it on the website: GitHub issues, a mail address, or
      both. A security problem goes to security@ael.run, never to a public issue.
- [ ] **The website** lists the latest published release, and its unsigned-beta instructions
      (Open Anyway on macOS, "More info" then "Run anyway" on Windows) match what testers see.

## Before each beta release

- [ ] **Electron is on the newest patch of its line**, and the line is still supported. AEL is on
      Electron 45 (45.8.2 in M10). The schedule at <https://releases.electronjs.org/schedule> shows
      the line's end of support (27 April 2027 for 45); move to a newer major before then. Change
      `electron` in `app/package.json`, run `pnpm install`, and let CI check it.
- [ ] **Known advisories.** Read what these report and update any affected package:

      ```sh
      cd "$(git rev-parse --show-toplevel)"
      pnpm audit --prod
      ```

      For the engine, check the bundle's lock, `scripts/bundle/requirements.txt`
      ([engine-bundle.md](engine-bundle.md)), and the modules' locks in `modules/*/locks/` against
      <https://osv.dev>, for example with `uvx pip-audit -r scripts/bundle/requirements.txt`. To
      update the bundle's lock, run `python scripts/bundle/engine_bundle.py lock`.
- [ ] **The privacy policy still matches the code.** A new connection the app makes by itself, or
      a new place data can go, is a change to the policy and to its date. List the addresses the
      code gained since the last release, and check each is in the policy:

      ```sh
      cd "$(git rev-parse --show-toplevel)"
      git diff "$(git describe --tags --abbrev=0)" -- app/src engine/src editor | grep -E '^\+.*https?://' | grep -v -E '127\.0\.0\.1|localhost'
      ```

- [ ] **CI passed on the release commit**, every job: the installers, the end-to-end tests with
      their accessibility checks ([accessibility.md](accessibility.md)), the performance budgets
      ([performance.md](performance.md)), the fuzzing and the size budget.
- [ ] **The release notes** say the build is unsigned (while it is), and name anything the plan's
      status table marks as not verified that a tester could meet.
- [ ] **[RELEASING.md, "Before publishing"](RELEASING.md#before-publishing)** on the owner's Mac,
      and on Windows and Linux when there is a machine for it.

## What testers should know

Put these in the invitation or on the website:

- The build is unsigned: macOS and Windows warn before the first launch, and the macOS app does not
  replace itself with an update (it points to the download page instead).
- AEL keeps everything on their computer. Only secrets are encrypted by AEL (with the OS keychain);
  the rest of the data folder relies on the disk's encryption (FileVault, BitLocker or LUKS).
  `SECURITY.md`, "A stolen laptop".
- Settings → Backups makes a daily backup, and **Export…** saves one elsewhere. Backups carry no
  keys or passwords: after a restore on another computer, they enter them again.
- Uninstalling keeps their data unless they choose to delete it ([desktop-app.md,
  "Uninstalling"](desktop-app.md#uninstalling)).
