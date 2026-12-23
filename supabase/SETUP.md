# Setting up AEL's sign-in service

AEL uses Supabase for sign-in only. Supabase stores each account's email address,
user id and sign-in history. It stores no workflows, documents, settings or model
data; those stay on the person's computer (plan §4). This folder holds what the
hosted project needs:

| Path | What it is |
|---|---|
| `config.toml` | The project's auth settings, written down. It is also used by `supabase start` and `supabase functions deploy`. |
| `functions/delete-account/` | The "Delete my account" Edge Function. |
| `templates/` | The sign-in emails. Each has a link and a code. |
| `migrations/` | Empty on purpose: AEL keeps no tables in Supabase. |

The app's tests never contact Supabase: they use a fake auth server
(`app/tests/support/fake-supabase.ts`). You need a project for real sign-ins and
for release builds.

## 1. Create the project

1. In the [Supabase Dashboard](https://supabase.com/dashboard), create a project
   called `ael`. Pick the region closest to most users and save the database
   password in your password manager. AEL never uses that password.
2. The Free plan is enough while you build. **Move to Pro before launch.** Free
   projects pause after a week without activity. While a project is paused, nobody
   can sign in or create an account. People who are already signed in keep working
   offline for up to 30 days (decision D7). Free allows 50,000 monthly active users;
   Pro starts at $25 a month.
3. Under **Project Settings → JWT Keys**, check that the project signs tokens with
   **JWT signing keys** (asymmetric). If the page shows only a legacy JWT secret,
   create a signing key and rotate to it. The delete-account function checks tokens
   against the project's public keys and refuses legacy HS256 tokens.

## 2. URLs

Under **Authentication → URL Configuration**:

- **Site URL**: the website, for example `https://ael.example`, with no path. The
  email link brings people to the site's `/auth/callback` page, and that page opens
  the app.
- **Redirect URLs**: leave the list empty. Supabase always allows links back to the
  Site URL's own host, and it always allows `http://127.0.0.1:<any port>`. The app
  uses that loopback address when a build has no website. The app's `ael://` link is
  opened by the website, not by Supabase, so it needs no entry.
- If you test a build against a Vercel preview instead of the real site, add the
  preview pattern, for example `https://*-<your-team>.vercel.app/**`, and remove it
  afterwards.

## 3. Sign-in methods

Under **Authentication → Sign In / Providers**:

- **Email**: on. Turn on **Allow new users to sign up**. Leave **Confirm email** on
  or off: in both cases the first email contains a link and a code.
- **Email OTP length**: 6, which matches `config.toml`. The app accepts codes of 6 to
  10 digits.
- **Email OTP expiration**: 3600 seconds (one hour).
- Leave **Phone**, **Anonymous sign-ins** and every social provider off. The owner
  chose email links only (decision D12).

## 4. Email delivery and templates

Supabase's built-in email service is only for trying things out:

- it sends only to members of the project's team;
- it sends at most 2 emails an hour;
- projects created on or after 3 June 2026 cannot edit email templates while they use it.

The default templates contain a link but no code, so the app's code box only works
once the templates below are in place.

For real use:

1. Under **Project Settings → Authentication → SMTP Settings**, turn on custom SMTP
   with an email provider of your choice. Send from a domain you control, with SPF
   and DKIM set up. Custom SMTP is available on the Free plan too.
2. Under **Authentication → Rate Limits**, raise **emails sent per hour** to the
   volume you expect. The app already waits 60 seconds before it offers another email.
3. Under **Authentication → Emails → Templates**, set:
   - **Magic link**: subject `Your AEL sign-in link`; body from `templates/magic-link.html`.
   - **Confirm signup**: subject `Finish signing up for AEL`; body from `templates/confirm-signup.html`.

The templates load no images, tracking pixels or remote styles.

Known limitation: some company mail systems open every link in an email to scan it.
That uses up the sign-in link and its code, so the person has to ask for a new email.

## 5. Attack protection

Leave CAPTCHA off. hCaptcha and Turnstile both need a third-party script on the
sign-in screen, and AEL loads no third-party code. Abuse is limited by Supabase's
email rate limits (step 4) and by the app's 60-second wait between emails.
Decision 0007 records this.

## 6. Keys for the app and CI

Under **Project Settings → API Keys**, copy the **publishable** key. It starts with
`sb_publishable_`. A desktop app can safely carry it.

**Never use the secret key** (`sb_secret_...`) or the legacy `service_role` key in
the app, in CI or in the website. The app build stops with an error if it is given
a secret key, a `service_role` key or a legacy `anon` key.

In GitHub, under **mkshk/ael → Settings → Secrets and variables → Actions →
Variables**, add three repository **variables**. Use variables, not secrets: the
values ship inside every copy of the app.

| Variable | Value |
|---|---|
| `AEL_SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `AEL_SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_...` |
| `AEL_SITE_URL` | The website, the same as the Site URL in step 2 |

Package builds in CI bake these into the app. If they are not set, builds have no
sign-in and run as before on the `default` profile.

To try a real project from a development checkout, export the same three names
before `pnpm dev` in `app/`. Unpackaged runs read them from the environment.

## 7. Deploy "Delete my account"

Settings → Account → **Delete my account** calls the `delete-account` function. The
function deletes the caller's own Supabase user; it takes no user id from the
request. Supabase gives the function its secret key, and the key never leaves
Supabase. Until the function is deployed, the app says that deletion is not set up
yet.

Deploy it with the Supabase CLI (3.8.0, MIT). Run these from the repository root:

```sh
npx --yes supabase@3.8.0 login
npx --yes supabase@3.8.0 functions deploy delete-account --project-ref <project-ref>
```

`config.toml` keeps `verify_jwt = true` for the function, so Supabase rejects calls
without a valid user token before the function runs. Inside the function,
`@supabase/server` 1.10.0 (MIT) checks the token again. The function's logic is
tested in `app/tests/unit/auth/delete-account.test.ts`.

Deleting an account removes it from Supabase only. The person's local data stays on
their computer under `profiles/<user id>/`. Reset removes it.

## 8. Before launch

- The project is on Pro (step 1).
- Custom SMTP is on, and a test email arrives in a mailbox outside the team (step 4).
- The Site URL is the production website, and the website's privacy policy and
  terms are final.
- The repository variables point at the production project (step 6).
- Sign-up, sign-in, sign-out and account deletion each work once on Linux and once
  on Windows from a packaged build, through the `ael://` link.

## Running Supabase locally (optional)

`supabase start` runs the whole stack in Docker, using the ports in `config.toml`.
Its images take several gigabytes. Ask the owner before downloading them on a
development machine. The app's tests do not need the local stack.
