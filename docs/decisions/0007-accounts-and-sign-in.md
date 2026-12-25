# 0007. Accounts: auth-js on its own, sign-in before setup, and how sign-in links come back

- Status: proposed (M4)
- Date: 2026-12-23
- Decided by: the agent, for the owner to confirm. The owner chose on 2026-12-23:
  - D7: the 30-day offline limit;
  - D12: email links only;
  - a "Delete my account" Edge Function;
  - connecting Vercel themselves.

## Context

The plan's M4a asks for:

- supabase-js in the main process with PKCE and safeStorage;
- an `ael://` deep link, with a loopback fallback;
- the D7 offline policy;
- one profile per Supabase user;
- a `supabase/` folder.

Plan §1 and §7.3 put sign-in near the end of the setup wizard. The plan also asks to verify how
Supabase matches redirect URLs. This record covers where M4 departs from the plan, and the
choices the plan left open.

## Decision 1: `@supabase/auth-js`, not the whole supabase-js

The app uses only Supabase Auth. supabase-js 2.121.0 bundles the auth client with the PostgREST,
Realtime (WebSocket), Storage and Functions clients. The app would load all of them in its most
trusted process and never call them.

`@supabase/auth-js` 2.121.0 is the same auth client that supabase-js wraps:

- the same maintainers and the same version line;
- MIT licence;
- one dependency, `tslib`.

The app calls the delete-account function with a plain `fetch`.

## Decision 2: sign-in comes before setup

Each account has its own profile: engine data, editor documents, and with PostgreSQL its own
database. Setup's per-profile work (the database, the engine launch) needs to know whose profile
it is. So sign-in is the first screen in builds that have a sign-in service, and setup follows.

What changes:

- Without a sign-in service (development, tests, builds before the owner sets up Supabase), the
  app runs as before on the `default` profile.
- Data made in `default` is not moved into an account when sign-in arrives. Nothing has shipped
  yet, so there is nothing to move.
- Shared parts stay shared between accounts on one computer: models, Ollama, PostgreSQL itself,
  the policy file and the app settings.

## Decision 3: how the link in the email comes back

Read in the Supabase Auth source (`internal/utilities/request.go`, `IsRedirectURLValid`):

- A redirect to the Site URL's own scheme, host and port is always allowed, with any path and
  query.
- A loopback IP (`127.0.0.1`, `::1`) is always allowed, on any port (RFC 8252 §7.3).
- Anything else must match the allow-list. The match is a glob over the whole URL without its
  fragment, with `.` and `/` as separators.

So the app needs no allow-list entry:

- **With a website**, `emailRedirectTo` is `<site>/auth/callback?lb=<port>`. That page opens
  `ael://auth/callback?code=...` and offers the loopback address as a fallback
  ([docs/website.md](../website.md#the-sign-in-hand-off)). A browser opens custom schemes more
  reliably from a page than from a redirect, and the page can explain what is happening.
- **Without a website**, it is `http://127.0.0.1:<port>/auth/callback` directly.

Either way, the PKCE flow makes the code worthless without the verifier the app keeps for that
sign-in. A code that arrives by a forged link or an old email does nothing. The code typed from
the email (`verifyOtp`) works from any device.

Known limitation: mail scanners that open every link use up the sign-in link, and with it the
code. The person then sends a new email.

## Decision 4: registering `ael://`

The plan has Linux register the scheme through the `.desktop` file of the AppImage and the deb.
Those installers come in M9. Until then, and for AppImages that are never installed, a packaged
app registers itself when it sends a link:

- **Windows:** Electron's `setAsDefaultProtocolClient` (current user, `HKCU`).
- **macOS:** the same call. `electron-builder` also writes `CFBundleURLTypes` into `Info.plist`
  (`protocols` in `scripts/package.mjs`).
- **Linux:** a hidden `ael-url-handler.desktop` in `$XDG_DATA_HOME/applications`, made the
  `x-scheme-handler/ael` default in `$XDG_CONFIG_HOME/mimeapps.list`, the freedesktop location
  that GIO and KDE read. The app writes that line itself. `xdg-mime` can be missing (minimal
  desktops, WSL), and with no desktop running it exits 0 without writing there (seen on CI). The
  app also runs `xdg-mime` for desktops with their own store. It uses `$APPIMAGE` when the app
  runs from one. An end-to-end test opens the link with `gio`, as a browser does, and checks that
  it reaches the running app.

Reset removes the registration. Unpackaged apps register only with `AEL_REGISTER_PROTOCOL=1`, so
development never takes over the scheme by accident.

## Decision 5: tokens, and Linux without a keyring

The auth-js session (access and refresh token, and the PKCE verifier while a sign-in waits) is
kept in `<settings>/auth.json`:

- through the same safeStorage cipher as the database passwords (decision 0006);
- owner-only, written atomically;
- with the account record (user id, email, dates), validated on read.

Where Linux has no keyring, safeStorage cannot encrypt. As in M3, the sign-in screen and
Settings say so, and the file relies on its permissions. The plan's passphrase option is not
built yet.

## Decision 6: staying signed in

D7 is built as follows:

- The app confirms the session at start and every four hours.
- Each check first makes a quick request to `/auth/v1/health` (5 seconds). auth-js retries a
  failed refresh with back-off for up to 30 seconds, and being offline should show at once.
- Network errors and server errors count as offline.
- Refusals (a revoked session, a deleted account) sign the person out.
- 30 days after the last confirmation, the profile closes until the service confirms again.
  Local data is never deleted.

## Decision 7: CAPTCHA off

Supabase's CAPTCHA options are hCaptcha and Cloudflare Turnstile. Both need a third-party script
on the sign-in screen. The app's Content-Security-Policy and the local-first rule (no
third-party code, no traffic the person did not ask for) rule that out.

Abuse is limited by:

- Supabase's email rate limits;
- the app's 60-second wait between emails;
- links that work only for the app that asked.

## Decision 8: keys

The app takes only a new-format publishable key (`sb_publishable_...`). The build and the package
check refuse:

- secret keys (`sb_secret_...`) and `service_role` JWTs, which must never ship;
- legacy `anon` JWTs. Supabase is retiring them, and `@supabase/server`, which the delete-account
  function uses, does not accept them.

## Decision 9: deleting an account

The `delete-account` Edge Function (`supabase/functions/delete-account/`):

- uses `withSupabase({ auth: 'user' })` from `@supabase/server` 1.10.0 (MIT);
- checks the caller's JWT against the project's signing keys;
- deletes that user with the admin client Supabase provides to Edge Functions. The secret key
  stays inside Supabase.

The function takes no user id from the request. `verify_jwt` stays on. In the app, Delete
account needs the user-presence click and the email typed out. The local profile stays on the
computer until Reset.

## Decision 10: CI builds with sign-in separately

The `app package` launch check waits for the bundled engine. A build with sign-in starts no
engine until someone signs in, so the check could not pass on it. Two jobs keep both covered:

- The existing jobs build without sign-in and keep the launch check.
- A second job, `app package with sign-in`, runs once the repository variables exist. It builds
  Linux, Windows and Apple Silicon packages with the project built in, checks their layout, fuses
  and secret scan, and uploads them for trying the `ael://` link. (M9: the `app installers` job took
  its place, building every installer with the project built in; [decision 0017](0017-packaging-signing-updates.md), item 11.)

## Consequences

- Without a Supabase project, the app behaves exactly as in M3.
- The acceptance tests with a real project need the owner to set it up
  ([supabase/SETUP.md](../../supabase/SETUP.md)).
- A later "sign-in optional" or "never expire offline" choice changes only the `AuthManager`
  policy and the gate in the router.
- Adding password or Google sign-in later needs:
  - Supabase settings;
  - a form on the sign-in screen;
  - for Google, the same redirect path.

## Sources

- Supabase Auth source, `internal/utilities/request.go` (`IsRedirectURLValid`) and
  `internal/api/magic_link.go`, read 2026-12-23.
- npm: `@supabase/auth-js` 2.121.0 (MIT), `@supabase/supabase-js` 2.121.0, `@supabase/server`
  1.10.0 (MIT), `supabase` CLI 3.8.0 (MIT), read 2026-12-23.
- `@supabase/server` README and `docs/auth-modes.md` ("Legacy keys and JWTs are not supported").
- Supabase docs, read 2026-12-23:
  - Edge Functions environment;
  - API keys (publishable and secret keys; legacy keys being retired);
  - custom SMTP: the built-in service sends only to team members, 2 an hour, and projects from
    3 June 2026 cannot edit templates with it;
  - email templates;
  - plans: Free pauses after a week and allows 50,000 MAU; Pro from $25 a month.
- RFC 8252 (OAuth 2.0 for Native Apps), §7.3, loopback redirects.
