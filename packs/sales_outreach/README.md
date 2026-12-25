# Sales outreach

Write a first email to each good lead, read and edit it in the `outreach` table, then send the queue
from your own mail account. Each message waits for your approval and shows its exact text. Use it with the
**Lead research** pack, which fills the `leads` table.

## Workflows

- **Draft outreach**: for each lead in `leads` with a fit score of at least 6 and a published contact
  address, a local model writes a short first email from your offer (start from `prompts/offer.md`). The
  drafts go into `outreach` with the status `draft`, and the lead is marked `queued`, so it is not drafted
  twice. A draft with a placeholder in brackets, such as `[First Name]`, is written again. Nothing is sent.
- **Send outreach**: sends the `draft` rows, oldest first, at most 10 a run by default. You approve each
  message. Sent rows are marked `sent`; a message the suppression list refuses is marked `not sent` with the
  reason; one the daily cap holds back stays `draft` for the next run. A draft that still has a
  `[placeholder]` is not sent: it is marked `needs edit`. Denying a message stops the run, and the rest stay
  queued: edit or delete that row, then run it again.
- **Handle unsubscribes**: finds unsubscribe requests since a date, puts the senders on the suppression
  list, and marks their rows `asked to stop`. A request by the List-Unsubscribe header counts at once. A
  reply from someone in `outreach` is read by a local model, which decides whether they ask you to stop
  ("take us off your list", "not interested"); the quoted footer of your own message mentions
  unsubscribing too, so the words alone do not count. Run it before every **Send outreach**, or add the
  suggested automation.

Edit a draft, or delete it, in the `outreach` table on the Packs screen before you send.

## What it may do

| Permission | Why |
| --- | --- |
| Read `leads`, write `leads` and `outreach` | To draft from your leads and queue the drafts. |
| Send mail from the account you choose (`mail.send`) | To send the queue. Every message waits for your approval. |
| Read mail in that account (`mail.read`) | To find unsubscribe requests and the replies to your outreach. |
| Add to the suppression list (`mail.suppress`) | To stop mailing people who asked. |

It needs a mail account (Settings → Mail) with your postal address set, and a local model.

## What the engine does for every message

- **Approval**: `mail.send` always waits for you, whatever the policy says.
- **Daily cap**: the account's daily limit (50 by default) stops the run's sending for the day.
- **Suppression list**: addresses on it are refused, by every workflow, not only this pack's.
- **Marketing footer**: with `marketing: true`, which this pack always sets, the message ends with your
  postal address and an unsubscribe line, and carries a `List-Unsubscribe` header.
- No LinkedIn: this pack sends email only. AEL never sends LinkedIn invites or messages.

## Your obligations

This is a summary to help you check your own practice, not legal advice. The rules depend on where your
recipients are and on whether an address belongs to a company or to a person.

**United States (CAN-SPAM Act).** It applies to commercial email, business to business included. Do not use
false or misleading header information or deceptive subject lines. Identify the message as an advertisement
when it is one. Include your valid postal address. Tell people how to opt out, and honour an opt-out within
10 business days; do not make them pay, log in or give more than their address to opt out. You remain
responsible for email others send on your behalf. The FTC's "CAN-SPAM Act: A Compliance Guide for
Business" has the details.

**United Kingdom (PECR and UK GDPR).** You may email *corporate subscribers* (limited companies, LLPs,
public bodies) without prior consent if you say who you are and give an address to opt out. Sole traders
and some partnerships count as *individual subscribers*: you need their consent, or a "soft opt-in" from an
earlier sale. A named work address such as `ada@company.example` is personal data under UK GDPR: you need a
lawful basis (often legitimate interests, with a written assessment), a privacy notice, and you must tell
people where you got their details, within a month at the latest. An objection to direct marketing must
always be honoured. See the ICO's guidance on business-to-business marketing.

**European Union (ePrivacy rules and GDPR).** Member states set their own rules for marketing email to
businesses, and several (Germany, for one) require prior consent even business to business. Check the rules
of each recipient's country. GDPR applies to every named address: you need a lawful basis, you must give the
information of Article 14 (where the data came from, why you use it, the right to object) within a month,
and an objection to direct marketing must always be honoured (Article 21).

**Everywhere:** write only to addresses a company publishes for contact, send few messages, stop at the
first request, and keep the suppression list. The pack keeps the `outreach` table so you can show what was
sent, when, and why it stopped.
