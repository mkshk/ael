# Automation starters

Small workflows made to run by themselves. Install the pack, then turn on the suggested automations in
**Automations**, or run any workflow now from the Packs screen. Each tells you what it did with a
desktop notification (when the app is running).

## Workflows

- **Daily briefing**: every weekday morning, today's events and yesterday's unread mail in one note,
  `Briefings/<date>.md` in your notes folder. Say what you want from it in `prompts/style.md`.
- **File documents**: for each new file in a folder you watch (a scanner's output, Downloads), reads it,
  decides whether it is an invoice, a receipt, a contract or a letter, and copies it into that subfolder of
  the folder you choose. The original stays where it was.
- **Feed digest**: once a week, a page with the newest items of an RSS or Atom feed, two sentences each.
- **Capture a contact**: a webhook for programs on this computer (a script, a local form): it adds the
  address it is sent to the `contacts` table. Webhooks listen on 127.0.0.1 only.

## What it may do

| Permission | Why |
| --- | --- |
| Read your calendar and mail, write notes | For **Daily briefing**. |
| Read the folder you watch, write in the folder you file into | For **File documents**. |
| Read the feed you give, write in the folder you choose | For **Feed digest**. |
| Write the `contacts` table | For **Capture a contact**. |
| Show desktop notifications | To tell you what each run did. |

Every permission is optional: grant only those of the workflows you use. A workflow whose permission you
did not grant does not run. They need a local model, except **Capture a contact**.
