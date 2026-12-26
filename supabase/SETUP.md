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

- **Site URL**: the website, `https://ael.run` once it is deployed there, with no path. The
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

## 4. Email: sign-in emails, and a mailbox for ael.run

Supabase's built-in email service is only for trying things out:

- it sends only to members of the project's team;
- it sends at most 2 emails an hour;
- projects created on or after 3 June 2026 cannot edit email templates while they use it.

The default templates contain a link but no code, so the app's code box only works
once AEL's templates (step 4.5) are in place.

The setup below uses two free services on the `ael.run` domain, each for one job:

| Job | Service | Address | Free plan (checked 2026-12-24) |
|---|---|---|---|
| Sending people their sign-in emails | [Resend](https://resend.com), as Supabase's custom SMTP | `no-reply@auth.ael.run` | 100 emails a day, 3,000 a month, 3 domains |
| Receiving mail: your mailbox, support, privacy requests, DMARC reports | [Zoho Mail](https://www.zoho.com/mail/) Forever Free | for example `hello@ael.run` | 1 domain, up to 5 users, 5 GB each, no IMAP/POP |

Sign-in emails go out from the subdomain `auth.ael.run`. Both Supabase and Resend
recommend a separate subdomain for this. It keeps the sign-in emails' sending
reputation apart from your own mail. It also keeps Resend's DNS records at different
names from Zoho's, and a name may hold only one SPF record.

You can do the steps in any order. DNS changes take from a few minutes to a day or
two to be seen everywhere, so add the records early.

### 4.1 The DNS records, all together

Add these where you bought `ael.run` (or wherever its DNS is hosted). Most DNS
providers take names relative to the domain: `send.auth` means `send.auth.ael.run`,
and `@` means `ael.run` itself. The values marked "copy" are generated for your
domain: copy them from Zoho or Resend exactly, and don't type them from this table.

| Name | Type | Value | From |
|---|---|---|---|
| `@` | TXT | `zoho-verification=…` (copy) | Zoho, step 4.2 |
| `@` | MX | `mx.zoho.com` priority 10, `mx2.zoho.com` 20, `mx3.zoho.com` 50 (copy: the host depends on your Zoho data center) | Zoho, step 4.2 |
| `@` | TXT | `v=spf1 include:zohomail.com ~all` | Zoho, step 4.2 |
| `zmail._domainkey` | TXT | `v=DKIM1; k=rsa; p=…` (copy) | Zoho, step 4.2 |
| `send.auth` | MX | for example `feedback-smtp.us-east-1.amazonses.com` priority 10 (copy) | Resend, step 4.3 |
| `send.auth` | TXT | for example `v=spf1 include:amazonses.com ~all` (copy) | Resend, step 4.3 |
| `resend._domainkey.auth` | TXT | `p=…` (copy) | Resend, step 4.3 |
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@ael.run` | you, step 4.4 |

Remove any other MX records on `@`, such as a registrar's mail forwarding, and any
other SPF record on `@`. If the DNS is on Cloudflare, leave every one of these
records "DNS only" (grey cloud).

The website, once it is on `ael.run`, adds its own records for Vercel (an A or CNAME
record). They don't clash with any of these.

### 4.2 Your mailbox: Zoho Mail Forever Free

1. Open the [Zoho Mail pricing page](https://www.zoho.com/mail/zohomail-pricing.html)
   and choose **Forever Free** (sign-up:
   https://workplace.zoho.com/signup?type=org&plan=free). Zoho says the free plan is
   "available only in select data centers". If the sign-up offers you only trials of
   paid plans, the free plan is not offered where you are: see "If Zoho's free plan
   is not offered" below.
2. Add the domain `ael.run`. To prove it is yours, Zoho shows a TXT record
   (`zoho-verification=…`, name `@`). Add it, then click **Verify TXT record**. Zoho
   says this can take an hour or two to be seen.
3. Create your user, for example `hello@ael.run`. Add the addresses people will
   write to, as aliases of your user or as separate users (the free plan allows 5):
   `support@ael.run`, `privacy@ael.run` (for the privacy policy) and `dmarc@ael.run`
   (step 4.4).
4. **MX:** in the Admin Console, open **Tools & Configurations** and copy the MX
   records it shows. For the `.com` data center they are `mx.zoho.com` (10),
   `mx2.zoho.com` (20) and `mx3.zoho.com` (50). In other data centers the hosts end
   differently, so use exactly what the console shows.
5. **SPF:** a TXT record on `@`: `v=spf1 include:zohomail.com ~all`. This is the only
   SPF record on `@`. Resend's SPF record sits on `send.auth` and does not touch it.
6. **DKIM:** **Admin Console → Domains → ael.run → Email Configuration → DKIM → Add**.
   Use the selector `zmail` and a 2048-bit key. Add the TXT record Zoho shows, named
   `zmail._domainkey`. Click **Verify**, then turn DKIM on.
7. **Try it:** from another address (Gmail, for example), write to `hello@ael.run`,
   then reply from Zoho.

The free plan has no IMAP, POP or ActiveSync, so Apple Mail, Outlook and Gmail cannot
fetch this mailbox. Read it at [mail.zoho.com](https://mail.zoho.com) or in Zoho's own
mail apps.

**If Zoho's free plan is not offered:** you need only a way to receive mail. One free
option is Cloudflare Email Routing, which forwards `@ael.run` addresses to an inbox
you already have. It needs the domain's DNS on Cloudflare. It replaces Zoho's MX and
SPF records with Cloudflare's own, and Resend's records stay as they are. This guide
has not walked through that option.

### 4.3 Sign-in emails: Resend

1. Create a [Resend](https://resend.com) account. The Free plan is enough to start.
2. **Domains → Add domain**: `auth.ael.run`. For the region, pick the one closest to
   your Supabase project:
   - North Virginia (`us-east-1`);
   - Ireland (`eu-west-1`);
   - São Paulo (`sa-east-1`);
   - Tokyo (`ap-northeast-1`).

   To change it later, you delete the domain and add it again.
3. Resend shows the records to add on its **Records** tab: an MX and a TXT (SPF)
   record on `send.auth`, and a DKIM TXT record on `resend._domainkey.auth`. Copy them
   exactly, then click **Verify**. Resend says this often takes about 15 minutes and
   can take up to 72 hours.
4. **API Keys → Create API key**:
   - name it `supabase-auth`;
   - choose **Sending access**;
   - restrict it to the domain `auth.ael.run`.

   Resend shows the key once. It goes only into Supabase, in the next step. Never
   put it in this repository, in CI, in the app or in the website. If it leaks, delete
   it in Resend and make a new one.
5. In Supabase, go to **Authentication → Email** (under **Notifications**) and open
   **SMTP Settings**. Turn on custom SMTP, then fill in:

   | Field | Value |
   |---|---|
   | Sender email | `no-reply@auth.ael.run` |
   | Sender name | `AEL` |
   | Host | `smtp.resend.com` |
   | Port | `465` (TLS from the start) |
   | Username | `resend` |
   | Password | the API key from step 4 |

   Then save.
6. **Rate limits.** Turning on custom SMTP sets Supabase's limit to 30 emails an hour
   (**Authentication → Rate Limits**, "emails sent per hour"). On the free plan,
   Resend's own limit is lower: 100 a day and 3,000 a month. Past it, Resend refuses
   the email and the person receives nothing. Leave Supabase at 30 an hour. Move
   Resend to a paid plan before sign-ups come close to 100 a day. Resend's dashboard
   shows how much of the quota you have used. On the same Rate Limits page, keep
   **Minimum interval per user** at 60 seconds, the same as the app's wait and
   `config.toml`.
7. The privacy policy draft (`web/app/privacy/page.tsx`) names Resend as the email
   provider, the project's region (Frankfurt, Germany) and `privacy@ael.run` as its
   contact address (`web/lib/site.ts`). Resend receives each person's email address
   and the sign-in email itself. If you change the provider, the region or the
   address, change the policy too.

### 4.4 DMARC

DMARC tells receiving mail servers what to do with mail that claims to be from
`ael.run` but fails its checks. Add a TXT record on `_dmarc`:

```
v=DMARC1; p=none; rua=mailto:dmarc@ael.run
```

It covers `ael.run` and its subdomains, so both Zoho's mail and Resend's are
included. `p=none` only collects reports, which arrive at `dmarc@ael.run`. After a few
weeks in which the reports show mail from Zoho and Resend passing, change it to
`p=quarantine`, and later to `p=reject`.

### 4.5 Templates

Under **Authentication → Email → Templates**, set:

- **Magic link**: subject `Your AEL sign-in link`; body from `templates/magic-link.html`.
- **Confirm signup**: subject `Finish signing up for AEL`; body from `templates/confirm-signup.html`.

The templates load no images, tracking pixels or remote styles.

### 4.6 Check that it works

1. Sign up from the app with an address outside the Supabase team, such as a Gmail
   address. The email should come from `AEL <no-reply@auth.ael.run>`, with a link and
   a 6-digit code.
2. In Gmail, open the email's menu and choose **Show original**. SPF, DKIM and DMARC
   should each say `PASS`.
3. If nothing arrives:
   - in Resend, **Emails** lists every send and why it failed;
   - in Supabase, the Auth logs (under **Logs**) show what Resend answered.

Known limitation: some company mail systems open every link in an email to scan it.
That uses up the sign-in link and its code, so the person has to ask for a new email.

Sources, checked on 2026-12-24 (plans and limits change, so look again before launch):
- Resend: [pricing](https://resend.com/pricing), [sending limits](https://resend.com/docs/knowledge-base/resend-sending-limits), [Supabase SMTP](https://resend.com/docs/send-with-supabase-smtp), [SMTP](https://resend.com/docs/send-with-smtp), [domains](https://resend.com/docs/dashboard/domains/introduction), [regions](https://resend.com/docs/dashboard/domains/regions), [API keys](https://resend.com/docs/create-an-api-key), [DMARC](https://resend.com/docs/dashboard/domains/dmarc).
- Zoho Mail: [pricing](https://www.zoho.com/mail/zohomail-pricing.html), [MX](https://www.zoho.com/mail/help/adminconsole/configure-email-delivery.html), [SPF](https://www.zoho.com/mail/help/adminconsole/spf-configuration.html), [DKIM](https://www.zoho.com/mail/help/adminconsole/dkim-configuration.html), [domain verification](https://www.zoho.com/mail/help/adminconsole/domain-verification.html).
- Supabase: [custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp), [rate limits](https://supabase.com/docs/guides/auth/rate-limits).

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
- Custom SMTP through Resend is on. A test email to a mailbox outside the team passes
  SPF, DKIM and DMARC (step 4.6). Resend's plan covers the expected sign-ups a day.
- The privacy policy names the email provider, the region and a contact address that
  receives mail (step 4.3).
- The Site URL is the production website, and the website's privacy policy and
  terms are final.
- The repository variables point at the production project (step 6).
- Sign-up, sign-in, sign-out and account deletion each work once on Linux and once
  on Windows from a packaged build, through the `ael://` link.

## Running Supabase locally (optional)

`supabase start` runs the whole stack in Docker, using the ports in `config.toml`.
Its images take several gigabytes. Ask the owner before downloading them on a
development machine. The app's tests do not need the local stack.

Locally, no email leaves the machine. The CLI's mail catcher keeps every email, and
its web inbox is on port 54324 (`[local_smtp]` in `config.toml`; older CLI versions
called the section `[inbucket]`). The CLI keeps its link to your hosted project in
`supabase/.temp/`, which git ignores.
