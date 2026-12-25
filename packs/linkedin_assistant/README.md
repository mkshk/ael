# LinkedIn assistant

Draft posts for your own LinkedIn profile, edit them in the `linkedin_posts` table, and publish one when
it is ready. Publishing goes through LinkedIn's official Posts API ("Share on LinkedIn"), with your consent,
and waits for you to approve the exact text every time.

## Workflows

- **Draft a post**: writes a post on a topic, in your voice (`prompts/voice.md`), from your notes. Where a
  fact is needed and not given, it writes **[check]**.
- **Ideas from a feed**: drafts a post about each of the newest items of an RSS or Atom feed you follow,
  with the article's link.
- **Publish a post**: publishes one draft from `linkedin_posts` on your profile, after you approve it, and
  records its link. A draft that still has **[check]** in it is not published: edit it first.

## What it may do

| Permission | Why |
| --- | --- |
| Read and write the `linkedin_posts` table | To keep your drafts and what was published. |
| Read the feed you give (`web.fetch`, that address only) | For **Ideas from a feed**. |
| Post on your own LinkedIn profile (`linkedin.post`) | For **Publish a post**. Every post waits for your approval. |

Setup: create an app in LinkedIn's developer portal with the products "Sign In with LinkedIn using
OpenID Connect" and "Share on LinkedIn", ask LinkedIn to enable the native PKCE flow for it, then put its
client ID in Settings → LinkedIn and sign in. The app keeps the token; a workflow never sees it. Tokens
last 60 days; then you sign in again. A local model writes the drafts.

## What it never does

LinkedIn's User Agreement forbids scraping and automated activity, and AEL keeps to that:

- It never reads LinkedIn: the engine refuses linkedin.com to web.fetch, the browser tool and HTTP calls,
  and computer use refuses LinkedIn windows.
- It never sends invitations or messages, and never likes, comments or follows.
- It posts only to your own profile, only text you approved, one post at a time.

Read each draft before you publish it. A model can get facts wrong, and the post carries your name.
