# Connectors

A **connector** gives AEL the operations of one online service, through the service's own API: Stripe's
customers and refunds, GitHub's issues and pull requests, a Shopify store's products and orders. Each operation
is an ordinary capability, with a contract, an effect, a permission scope and approvals, so a workflow that uses
one is checked like any other (decision 0026).

> Implemented: 29 services with 873 operations (519 read, 194 write, 97 external, 63 irreversible); accounts in the
> policy, with their secrets kept by the desktop app; keys, Basic credentials, the client-credentials grant and
> OAuth sign-ins; a recorded answer for every read operation; Settings → Connectors in the app.
>
> Not built: recordings from the services' sandboxes (none so far: every recording comes from the service's
> description or reference pages); AEL's own registered OAuth apps (the person registers their own for now); a
> credential card for a connector account inside a task.

## Services

| Domain | Services (operations) |
|---|---|
| Hosting | Vercel (28), Netlify (28), Cloudflare (28) |
| Commerce | Shopify (27), WooCommerce (31) |
| Payments | Stripe (40), PayPal (46) |
| Accounting | QuickBooks (39), Xero (34) |
| Code | GitHub (45), GitLab (41) |
| Files and storage | Google Drive (21), Dropbox (17) |
| Docs and knowledge | Notion (19), Confluence (25) |
| Projects and issues | Linear (22), Jira (31) |
| Team chat | Slack (34), Discord (29) |
| CRM | HubSpot (39), Pipedrive (44) |
| Email marketing and sending | Mailchimp (33), Resend (33) |
| Databases and back ends | Supabase (27), Neon (33) |
| Analytics | Plausible (10), Google Analytics (6) |
| Design | Figma (29), Canva (34) |

## 1. Connect an account

An account is a table in the policy, and its name in the service's grant:

```toml
[permissions]
"connector.github" = ["work"]        # the accounts tasks may use ("*": every one)
"connector.woocommerce" = ["shop"]

[connectors.work]
service = "github"
label = "Work"                       # for the person; optional

[connectors.shop]
service = "woocommerce"
site = "shop.example.com"            # the fields that are not secret
consumer_key = "ck_0123456789abcdef0123456789abcdef01234567"
```

An account's name is 1 to 32 lower-case letters, digits and `-`, starting with a letter or a digit.

A secret field (a key, a token, a consumer secret) is never in the policy. The engine reads it from
`AEL_CONNECTOR_<ACCOUNT>__<FIELD>`, the account's name in capitals with `-` as `_`, such as
`AEL_CONNECTOR_SHOP__CONSUMER_SECRET`. The desktop app keeps it in its key store and passes it when it starts the
engine, or hands it to the running engine (`PUT /v1/connectors/{account}/secrets/{field}`, docs/SERVE.md). The
engine masks it in its log and in the run's record.

Settings → Connectors in the app writes all of this: the table, the grant and the secrets.

## 2. Use it in a workflow

Each operation is the capability `<service>.<operation>`, in the category `connectors`:

```ael
workflow ship {
  permissions { connector.github: ["work"] }
  step issue {
    use github.create_issue
      owner: "octo"
      repo: "site"
      title: "Release notes"
  }
  output { number = issue.number }
}
```

Every operation takes an optional `account` input, which is also the target of its scope `connector.<service>`.
Without it, the call uses the service's only account. With two or more connected it fails with `InputError`, and
says to name one. The workflow's permissions and the policy's grant must both allow the account, as for any scope.

A `connector.<service>` grant names accounts, or `"*"` for whichever accounts the policy grants. What the
operations act on (a repository, a store, an invoice) goes in their inputs: a grant such as
`connector.github: ["octo/site"]` grants no account, and the checker refuses it (E0308) with that hint.

The planner sees a service's operations when the request names the service ("my GitHub repository octo/site"),
or when the person has an account with it and the request speaks of its domain ("look at my financials" with
QuickBooks connected: accounting), and is told how they and their grants are named. The block planner then corrects what a local model still writes
([TASKS.md](TASKS.md), "Planning blocks"):

- a tool named by its scope (`connector.github.*`, `connector.github.list_issues`) is the tool (`github.*`,
  `github.list_issues`);
- a grant on what the tools act on is one on `"*"`; one of the policy's accounts for the service stays;
- a block whose tools are a service's, in a task that grants that service nothing, makes the task ask for it
  with `"*"`. The person sees each service on the plan card ("Use your GitHub account") before the task starts;
- a block starts with at most 6 of a service's operations: those the model named, then, for a pattern such as
  `github.*`, those its objective and the request speak of, reads first unless the request asks for a change.
  It searches for the others. GitHub's 45 operations take about 48,000 characters to describe to an agent, twice
  what a local model's role accepts.

`ael capabilities list` shows every operation, and `ael capabilities describe github.create_issue` one of them.

### A site's folder

`vercel.create_deployment` takes `folder`, a folder of the site's files, which AEL reads into the deployment's
`files` (a model cannot write a site's files out in its arguments). The task must be able to read the folder:
`workspace.read` (a folder given for code, or the project it made) or `filesystem.read` on it. At most 200 files
and 8 MB; hidden files, `node_modules` and anything that is not a regular file are left out. The approval card
shows each file's name and size, not its content. Given a file, the call fails and names the folder that holds
it. Given a project whose site is in `public/` (the static-site template) and that has no `index.html` of its
own, it sends `public/`. A folder with no `index.html`, `package.json` or `vercel.json` at its top would be a
site with no home page: the call fails and names the folders whose `index.html` it found, to deploy instead
(M19: a model deployed the folder the person gave, whose project's page was two folders down). `target` is `production` unless the call gives another (`staging`, or a custom environment's id), and the
approval card shows it: Vercel makes a preview, which it may keep behind a sign-in, only when the target is left
out, and a local model told to pass `production` left it out. This operation makes no previews.

A static-site project's site is its `public` folder ([CODE.md](CODE.md), "Projects a task creates"). A site for
a Shopify store reads the products with `shopify.list_products` (title, price, image and the first variant) and
links each to the store's cart, `https://<store>.myshopify.com/cart/<variant number>:1`, so it needs no
Storefront API token (decision 0027).

## 3. What asks

Each operation's effect was reviewed by hand (decision 0026, item 5), and the policy's approvals apply to it as to
any capability. By default `external` and `irreversible` ask:

- **external**: deploys and publishing, DNS changes, commits, merges, releases and workflow runs, public comments,
  payments, refunds and captures, sending a message or an invitation, subscription changes, cancelling an order,
  fulfilments, notes that email the customer, WooCommerce order updates (they may email the customer), buying a
  domain and shared links;
- **irreversible**: every delete, voids, cancelling a subscription, archiving, SQL that can change data and
  migrations;
- **write**: ordinary creates and updates, such as a draft invoice, a price, an issue or a note. They run freely.

An operation that sends email (Resend's `send_email`, Mailchimp's `send_test_email`) always asks, whatever the
approvals say, and follows the mail rules: the suppression list, the daily cap for each sending account, and in a
message with `marketing: true` the postal address, the unsubscribe line and a `List-Unsubscribe` header
(docs/PERSON.md, decision 0013). `marketing` itself is never sent to the service.

The approval request's preview (`kind: "connector"`) is the request as it would go out: the service, the account,
the operation and its effect, the method, the whole address and the body. The credentials are added only when it
is sent, so they are never in it.

## 4. How an account signs in

| Kind | Services | How |
|---|---|---|
| A key in a header | GitHub, GitLab, Stripe, Vercel, Netlify, Cloudflare, Notion, Linear, Slack, Discord, HubSpot, Pipedrive, Resend, Supabase, Neon, Figma, Plausible | The account's token, in the header the manifest names. |
| Basic | Jira, Confluence, WooCommerce, Mailchimp | The account's user and secret fields. |
| Client credentials | PayPal, Shopify | The engine gets a token with the app's ID and secret, keeps it in memory until it expires, and gets a new one after a 401. |
| OAuth | QuickBooks, Xero, Google Drive, Google Analytics, Dropbox, Canva | The desktop app signs in with the person's own developer app and keeps the refresh token. The engine asks the app for an access token (a token job, `kind: "connector"`) and keeps it in memory. |

An OAuth sign-in uses the loopback redirect `http://127.0.0.1:47817/connectors/callback`, which the person
registers with their developer app. It uses PKCE where the service offers it (Xero, Google, Dropbox, Canva). The
client secret is sent where the service needs it: QuickBooks and Canva in a Basic header, Google in the form. After the sign-in the
app writes what the calls need into the account's table: Xero's organisation (`tenant_id`, from
`GET https://api.xero.com/connections`) and the QuickBooks company (`realm_id`, from the redirect).

## 5. Calls

- Over https only, and only to the hosts the manifest names. A call never follows a redirect.
- On a 401, a service with tokens (client credentials or OAuth) gets a fresh one and tries once more.
- A write carries an idempotency key where the service takes one (Stripe, PayPal, Resend, Supabase, Xero), from
  the step's own key, so a retried step does not repeat it.
- A call waits up to 60 seconds, or `web.timeout` if that is longer. An answer over `web.max_bytes` fails.
- The User-Agent is `AEL`.

Errors:

| Type | When |
|---|---|
| `ConnectorNotReady` | No account of the service, a field without a value, or no sign-in. Connect or complete it in Settings → Connectors. |
| `ConnectorRefused` | HTTP 401 or 403 (a 401 says to reconnect the account), or Slack's `ok: false` for a token it does not accept. |
| `NotFound` | HTTP 404. |
| `RateLimited` | HTTP 429. Retryable for a read. |
| `InputError` | Another 4xx, a missing input, two accounts and none named, a GraphQL error, or a mutation's own refusal (Shopify's `userErrors`). |
| `ConnectorFailed` | A 5xx (retryable for a read), or a redirect. |
| `ConnectorAnswerTooLarge` | The answer is over `web.max_bytes`: ask for fewer items. |

## 6. Finding the tools

A task's tool searches (docs/TOOLS.md) see a connector's operations only when the person has an account with its
service or the request names the service ("my Stripe customers"). Names include aliases such as "qbo", "ga4" and
"google docs". A service the request names gets a boost. Any other connector operation is weighed down unless it
matches more of the request's words than the best built-in tool, so a request that names no service finds the
person's own files, mail and tables first.

## 7. Manifests and the generator

The manifests ship in `src/ael/connectors/manifests/<service>.json`. They are generated, and reviewed, by
development tooling that is not shipped:

```bash
python connectors/generate.py fetch stripe        # the description, into .cache/connector-specs/, checked by sha256
python connectors/generate.py ops stripe customer # its operations whose path or id has "customer"
python connectors/generate.py build stripe        # src/ael/connectors/manifests/stripe.json
python connectors/generate.py check --all         # every manifest is what its selection and description give
```

Run it from `engine/` with the dev venv. Each service has a selection file, `connectors/services/<service>.toml`:
the account's fields and auth, the hosts, and the operations AEL offers. Each operation is named by its
`operationId`, by `METHOD /path` or by a Google discovery method id, with its reviewed effect, verb and objects.
Where a service publishes no description, or uses GraphQL (Shopify, Linear), the selection defines the operations
itself, from the service's reference pages. A description is pinned by its SHA-256: a changed one fails `fetch`
until the selection is reviewed again.

A selection may also give a param's `default` (sent when the call leaves it out, shown in the tool's inputs: a
Vercel deploy's target is `production`) and an operation's `links`, fields added to each item of its result from
the item's values and the account's fields that are not secret. Shopify's `list_products` gives each product a
`cartUrl` (`https://<shop>.myshopify.com/cart/<its first variant's number>:1`), which a store's site links its Buy
buttons to: a local model given the form wrote it wrong (decision 0027). A selection's `defaults.note` is added to
the description of each of its operations, for what every caller must know: Stripe's says that amounts are whole
numbers in the currency's smallest unit, such as cents, after a local model wrote 4549 cents as $4549 (decision
0030).

## 8. Recorded answers

`tests/connectors/recordings/<service>.json` holds one recorded call for every read operation: the request
(method, address, body) and the answer. `tests/connectors/test_recordings.py` plays each one through the real
call path. The test fails if the request differs from the recorded one, the credentials are not sent, or a
recording looks like it holds a secret.

Each recording says where it came from:

- `sandbox`: a real answer from a test account;
- `spec-example`: the description's own example;
- `spec-schema`: an answer built from the description's schema;
- `docs`: an answer written from the reference page.

```bash
python connectors/recordings.py make --all        # the recordings from descriptions and connectors/answers/
python connectors/recordings.py missing           # read operations without one
python connectors/record.py --env ~/ael-sandboxes.env --all   # live, from test accounts
```

`record.py` calls each read operation of a test account with the recorded inputs. It replaces names, email
addresses, phone numbers, addresses, IP addresses and ids, the same value always by the same stand-in. It checks
that the result still plays back, and only then keeps it as `sandbox`. It records reads only, never prints a
token, and is meant for test accounts.
