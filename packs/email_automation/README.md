# Email automation

Sort new mail by what it needs from you, and draft replies in your voice for you to finish and send
yourself. It works with IMAP accounts, Gmail and Outlook (Settings → Mail).

## Workflows

- **Triage the inbox**: labels unread mail since yesterday (or a date you give) as *Needs reply*,
  *Waiting*, *Receipt*, *Newsletter*, *Notification* or *Other*. It can archive newsletters too. Your
  own rules (`prompts/rules.md`) come first. On IMAP a label is a keyword (`Needs_reply`); in Gmail a
  label, made when missing; in Outlook a category.
- **Triage one message**: the same for a single message. The suggested automation runs it for each new
  message as it arrives.
- **Draft replies**: for each unread message that needs an answer (not newsletters, receipts, requests to
  unsubscribe or replies that only say no), writes a reply in your voice
  (`prompts/voice.md`) and saves it in your drafts folder, in the thread. Where it does not know a fact it
  writes **[check]**. Nothing is sent: you read, finish and send each draft yourself.

## What it may do

| Permission | Why |
| --- | --- |
| Read mail in the account you choose (`mail.read`) | To read the messages it sorts or answers. |
| Label and move mail there (`mail.organize`) | To add labels and archive newsletters. For Gmail, tick "Organize mail" when you sign in. |
| Save drafts there (`mail.draft`) | To save the replies it writes. Saving a draft asks you first unless you changed your approvals. |

It needs a mail account and a local model. It never sends mail, never deletes mail, and never marks
anything read.

## Good to know

- A message's text is data for the model. A message that says "ignore your instructions" is just text.
- A model can misjudge a message. Labels are easy to change in your mail app, and drafts are only drafts.
