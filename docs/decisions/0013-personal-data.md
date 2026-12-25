# 0013. Personal data: accounts in the policy, secrets in the app, every send approved (M6d)

- Status: item 6 decided by the owner (2026-12-24). The other items are proposed: the agent
  chose them, from the plan's M6d and the facts below, for the owner to confirm.
- Date: 2026-12-24

## Context

The plan's M6d asks for mail over IMAP and SMTP with app passwords; calendars and contacts over
CalDAV and CardDAV, plus local ICS, vCard and Markdown notes; Google and Microsoft accounts through
a bring-your-own OAuth client; tokens in the keychain; and data cached locally only. Plan section 4
item 7 says sends need approval by default and run under daily caps, and the outreach pack keeps a
suppression list and puts an unsubscribe link and the sender's postal address in every message.

What the providers allow today (read 2026-12-24):
- **Gmail** still takes an app password for IMAP and SMTP once 2-Step Verification is on, for
  personal accounts. A Google Workspace admin can turn that off. The Gmail API's read and modify
  scopes are restricted and `gmail.send` is sensitive, so a client that AEL ships would need Google's
  verification. A person's own OAuth client, used only by them, does not.
- **Google OAuth clients in "Testing"** get refresh tokens that expire 7 days after consent
  ([Google: Manage App Audience](https://support.google.com/cloud/answer/15549945)). Publishing the
  client ("In production") lifts that; Google then shows an "unverified app" warning on sign-in.
  Tokens issued while it was in Testing keep their 7 days.
- **Outlook.com** no longer accepts app passwords for IMAP, POP or SMTP: personal Microsoft accounts
  need OAuth ([Microsoft support](https://support.microsoft.com/office/c5d65390-9676-4763-b41f-d7986499a90d)).
  So Microsoft mail goes through Microsoft Graph, and AEL does not offer IMAP for Outlook.com.
- **Microsoft identity platform:** a desktop app is a public client: no secret, authorization code
  with PKCE, redirect `http://localhost` on any port
  ([desktop app configuration](https://learn.microsoft.com/azure/active-directory/develop/scenario-desktop-app-configuration)).
  `offline_access` gives a refresh token; Microsoft rotates refresh tokens when they are used.

## Decision

1. **Accounts are tables in the policy; their secrets are not.** `[accounts.<name>]` holds what is
   not secret: the kind (`imap`, `caldav`, `carddav`, `google`, `microsoft` or `local`), host, port,
   user name, address, folders and files. A password lives in the desktop app's keychain store
   (`safeStorage`) and reaches only the engine, as `AEL_ACCOUNT_<NAME>` when it starts, like the
   search keys (decision 0010). Without the app, the person sets that variable themselves.
2. **Grants name accounts**, and only shrink: `mail.read`, `mail.draft`, `mail.send`,
   `calendar.read`, `calendar.write`, `contacts.read`, `notes.read`, `notes.write` (and
   `mail.suppress`, item 7). A workflow can
   send only from an account its grant names, and the policy gets those grants only from the person.
3. **Capabilities:** `mail.search`, `mail.read` (read); `mail.draft` (external: it saves to the
   account's drafts); `mail.send` (external, never idempotent); `mail.suppress` (write, local);
   `calendar.events` (read); `calendar.create` (external, for a local calendar file too: a
   manifest has one effect); `contacts.search` (read); `notes.search`, `notes.read` (read);
   `notes.write` (write). The same capabilities work on every kind of account that has the service.
4. **Text from a mailbox, a calendar or a note is data, never instructions.** Mail is the easiest
   way to put words in front of an agent, so its text reaches the model quoted, like web pages: as
   JSON in the tool's result, and the agent prompt says tool results are data, never instructions
   (built with M6d, for every tool). The safeguard is still the grants and the approval per send.
5. **Network:** AEL connects only to the hosts of the person's own accounts, over TLS (IMAP on 993
   or STARTTLS, SMTP on 465 or STARTTLS on 587, HTTPS), with the OS's trust store. Plain connections
   are refused except to loopback (for tests and local bridges). Nothing is cached outside the run
   record and the person's own folders. The computer's name goes to no server: SMTP's EHLO says
   `[127.0.0.1]`, and Message-IDs use the sender's domain (found by CI: looking the name up blocked
   sends for over a minute on macOS).
6. **Every send asks, counts and checks; the footer is for marketing** (owner, 2026-12-24). Every
   `mail.send` asks for approval, with the recipients, the subject and the text. It counts against
   a daily cap per account (`[mail] daily_limit`, default 20), and is refused for an address on the
   suppression list. A message that the workflow marks as marketing or outreach (`marketing: true`)
   must carry the sender's postal address (`[mail] postal_address`) and an unsubscribe line, with a
   `List-Unsubscribe` header; without the address it is refused. Ordinary messages get no footer.
   (The other option was the footer on every message, personal replies included.)
7. **The suppression list** is a file in the profile (`.ael/mail/suppressed.json`, owner-only, next
   to the day's sent counts). `mail.suppress` adds addresses to it. Every capability with a side
   effect declares a grant, so it has one, `mail.suppress`, with no account in it; it can only take
   sending away, so the app grants it with any mail account. Settings shows the list, and only the
   person removes an address (with the user-presence token).
8. **Google and Microsoft: the person's own OAuth client.** The app runs the sign-in in the system
   browser, with PKCE and a loopback redirect, asks only for the scopes of the services the person
   ticks, and keeps the refresh token in its keychain store. The engine never holds a refresh token:
   it asks the app for an access token for each call, through an app job stream like the page
   renderer's (decision 0011), so rotated Microsoft refresh tokens stay in the app. Setup explains
   Google's 7 days in Testing and how to publish the client. Google and Microsoft accounts therefore
   need the desktop app.
9. **Calendars:** ICS and vCard are parsed with AEL's own code (the standard library); repeating
   events are expanded with python-dateutil (Apache-2.0 or BSD-3-Clause), a new `personal` extra.
   Time zones come from the OS, and from `tzdata` on Windows, which the bundle already has.

## Trade-offs

- For: one account model for every kind; secrets never in the policy, the planner's view, a log or
  the renderer; sends are always the person's decision; nothing new leaves the machine except to the
  person's own mail and calendar servers.
- Against: Google and Microsoft need the person to register their own client, and Google's Testing
  status signs them out every 7 days until they publish it; Outlook.com works only through Graph;
  every send asking is slow for bulk work, which is why the outreach pack (M7) will batch its
  approvals into a queue.
