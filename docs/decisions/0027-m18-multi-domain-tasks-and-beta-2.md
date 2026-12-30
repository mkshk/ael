# 0027. Multi-domain tasks and beta 2 (M18)

- Status: items 1–4 decided by the owner on 2026-12-29. Items 5–16, proposed by the agent in M18, were
  confirmed by the owner on 2026-12-30. They follow the plan's M18 ([AGENT_PLAN.md](../plan/AGENT_PLAN.md), sections 1 and 7) and
  decisions 0018, 0022, 0023, 0025 and 0026.
- Date: 2026-12-29
- Released: AEL 0.2.0 (tag `v0.2.0`) on 2026-12-30, published by the agent at the owner's request, with the
  engine's tag `engine-v0.8.0` on the same commit.

## Context

M18 asks for the example task of AGENT_PLAN section 1 end to end with test accounts, the eval across domains,
performance, docs and a release. It is done when the example task's run is in the PR and the release is built.
The example task is:

> Build me a 10K website for my Shopify store and host it on Vercel, look at my financials, and build me a spend
> report that I will send to my external auditor.

Facts that shaped the work:

- On the owner's Mac, a task that the local model planned with GitHub's tools failed to compile: the model named
  the tools by their scope (`connector.github.*`), and the checker answered E0244 ("uses the tool pattern
  connector.github.*, so it must declare its permissions"). On the dev box the same model also granted the scope
  on what the tools act on (`connector.github: ["octo/site"]`), which grants no account.
- GitHub's 45 operations take about 48,000 characters to describe to a loop agent, twice what a local model's
  role accepts (24,000).
- The request names Shopify and Vercel, but not QuickBooks: "my financials" names a domain.
- Shopify's Storefront API needs its own token. The Admin API, which the Shopify connector already uses, lists a
  store's products with their images, prices and variants, and a cart link
  (`https://<store>.myshopify.com/cart/<variant id>:1`) adds a product to the store's own checkout.
- A Vercel deployment from files carries every file's content in the request. A loop agent cannot write a site
  out in its arguments.
- A Vercel deployment without `target` is a preview, which Vercel may keep behind a sign-in. Vercel's API takes
  `staging`, `production` or a custom environment's id, and makes a preview only when `target` is left out.
- PDF export prints the document in the desktop app (decision 0025). From `ael` on the command line it fails and
  says to export HTML or Word instead.
- The owner's test-account file was not in place while M18 was built.

## Owner's decisions (2026-12-29)

1. **Storefront: a static site on Vercel**, not Hydrogen on Oxygen. The agent's refinement, told to the owner: the
   site reads the products through the Admin API when it is made, and each Buy button is a cart link, so no
   Storefront token is needed.
2. **Test accounts: the owner makes them now**, and puts their tokens in a file on the dev box, outside the
   checkout (as in decision 0026, item 3).
3. **Model: the local model only** for the example task and the eval (`qwen3.5:9b` on the dev box).
4. **Release: v0.2.0, unsigned.** After the merge the agent pushes the tag `v0.2.0`; CI builds the installers and
   drafts the release; the owner publishes it.

## The agent's proposals (confirmed by the owner on 2026-12-30)

5. **A connector's tools in a planned task.** The block planner corrects the outline a local model writes
   (`for_connectors`):
   - a tool named by its scope (`connector.github.*`, `connector.github.list_issues`) is the tool (`github.*`,
     `github.list_issues`);
   - a grant on what the tools act on becomes one on `"*"`, whichever account the policy grants; a grant that
     names one of the policy's accounts stays;
   - a block whose tools are a service's, in a task that grants that service nothing, makes the task ask for it
     on `"*"`;
   - a block with no tools at all, whose name or objective names a connected service, gets that service's tools
     (a 9B model planned "Query QuickBooks for financial data" with none, and its agent gave up);
   - a block starts with at most 6 of a service's operations (those it named, then those its objective and the
     request speak of, reads first unless the request asks for a change) and searches for the others.

   The checker says what is wrong when an outline gets past this: a pattern that matches nothing is E0245 with
   the hint that a connector's tools are named after the service, and a connector grant whose resource is
   neither `"*"` nor an account name is E0308.
6. **A connected service by its domain.** The planner is shown a service's tools when the request names it, and
   also when the person has an account with it and the request speaks of its domain: "look at my financials"
   with QuickBooks connected (`DOMAIN_WORDS`, 14 domains). A service that is not connected is never shown for its
   domain alone.
7. **A site's folder, deployed.** `vercel.create_deployment` takes `folder`, which AEL reads into the deployment's
   files: where the task may read (`workspace.read` or `filesystem.read`), at most 200 files and 8 MB, hidden
   files and `node_modules` left out. The approval card shows the files' names and sizes, not their contents.
   Given a file in place of the folder (a model gave the site's `index.html`), it names the folder that holds it;
   given a project with no `index.html` of its own whose `public/` has one (a model gave the static-site
   project's folder), it sends `public/`, and the card lists those files.
   Its `target` is `production` unless the call gives another, shown on the approval card: told to pass it, a
   local model left it out, which makes a preview that Vercel may keep behind a sign-in. The trade-off: this
   operation makes no previews. A connector param may now have a `default` (an optional query or body param,
   one value), set in the service's selection file and shown in the tool's inputs.
8. **A store's site.** The products come from `shopify.list_products`, which now returns each product's
   description, image, store address, first variant and `cartUrl`, the link that adds that variant to the
   store's cart. The connector makes the link from the account's shop and the variant's id (an operation's
   `links`, a new manifest feature, from the item's values and the account's fields that are not secret): told
   the link's form, a local model wrote `/cart/1:1001`, `/buy/1001`, or the store's name for its address. When
   the planner is shown the store's tools for a task about code, it is told how a store's site shows the
   products and links them to the cart.
9. **What the planner adds to a site, a deploy and a report** (`for_code`, `for_hosting`, `for_documents`). A local
   model left each of these out in at least one plan of the example task:
   - a coding block with no folder for code asks the person for one, and the task has the coding scopes it needs
     on `"*"`: only the folder the person picks is granted (three repairs of three failed without it). Its
     objective says so too: told only in the planner's notes, a block made the project in `.` and asked for a
     permission instead of a folder until its turns ran out;
   - a block that deploys a folder gets `workspace.read` on `"*"` when the task has no read grant, and
     `web.fetch` on `*.vercel.app` for its check of the new site. It is told to give the folder itself and the
     target `production` (refused a file as the folder, a block deployed one empty file as a preview). The
     coding block it comes after gives the folder that holds the site's `index.html` in its result, a
     `SiteFolder` record (`folder`, `summary`) that the loop checks before the block may finish: told only to give
     the folder, a block described the site, and the deploy block guessed `/public`;
   - a coding block that comes after the store's products is told that each product has a Buy link to the cart,
     written into `index.html` itself, and the block that read the products keeps them in a `StoreProducts`
     record (the store's address, and each product's title, price, image and `cartUrl`) that the loop checks: a
     script that built the links got them wrong, and a block's result that kept no store address lost them;
   - a coding block given the person's whole request as its context is told what the task's other blocks do, so
     that it does only its own part (given "host it on Vercel", a site's block set up the deploy too);
   - when the person will send the document to someone ("my auditor", "I'll send it to"), the block that writes
     it also saves it as a file: it sets `ask` and is told to ask where (`human.request_folder`, write) and to
     export it there with the document's id, and the task gets `filesystem.write` on `"*"`, of which only the
     folder the person picks is granted. When an export names neither the document nor the text, it exports
     the one document the task made; when the task made several, it says which ids it made, and when it made
     none, to give the text. Told only "not both", and then the id, the model sent the same export again and
     again and said it was done;
   - a block that a document block comes after keeps every figure it read in its result (a profit and loss read
     as its totals alone gave a spend report without categories).
10. **The eval across domains.** `ael eval --set tasks` gains connector tasks, an AEL document task, a planned
    task that names no service, and the example task: 51 tasks. A task's connector calls are built and checked as
    real ones are (account, hosts, permissions, a deploy's folder), then answered from the task's own answers,
    and nothing leaves the machine; `web.fetch` answers from the task's pages, under its grants. The checks add
    the operations called and not called, the ones that asked, what one call of an operation sent (a deploy's
    `index.html` and its target), and the AEL documents written.
11. **No command on this computer in the eval.** The eval approves each approval, so its policy has no allow
    rules, and it refuses every command that would run outside a container (D9). Before M18 it would have
    approved them too, but no task in its set named a command tool; the example task's site block has them.
12. **Known advisories, moved to fixed versions.** `pnpm audit --prod` found four in the Workspace editor's tree
    (one low, three moderate): uuid 7.0.3 under react-tooltip 4, minimatch 10.2.6 under opfs-worker, and
    @tootallnate/once 1.1.2 under @vscode/proxy-agent. Theia 1.78.1, the newest, still pulls them in, so
    `pnpm-workspace.yaml` overrides them (uuid 11.1.1, minimatch 11.0.21, @tootallnate/once 2.0.1), versions
    whose exports are the ones these packages use.
13. **Versions.** The app is 0.2.0. The engine is 0.8.0: 0.7.0 (tag `engine-v0.7.0`) is the engine as it came into
    this repository on 2026-12-22, and it has changed in each milestone since; RELEASING.md gives it a new
    version when it changes. Its tag `engine-v0.8.0`, on the same commit as `v0.2.0`, was pushed on 2026-12-30 at the
    owner's word.
14. **Two of a loop agent's messages say more.** A call sent again with the same arguments right after it failed
    is refused with "it failed (the error is above): change what the error says" (it said to do the next step,
    and a model said it was done). A connector call that names an account the policy does not have says which
    accounts it has (a model named the account after the store and tried it three times).
15. **A loop agent's latest turns are compacted too** when, with the oldest compacted, the conversation is still
    more than the role takes in (`models.max_input_chars`), down to the last turn. A site's block failed with
    `LimitExceeded`: its last four turns each held a whole file it read or wrote.
16. **What a version changes, in its release notes.** `docs/releases/v<version>.md`, written by hand, goes first
    in the draft release's notes ("What is new"). `docs/releases/v0.2.0.md` covers M10 to M18.

## Where M18 differs from the plan

- The plan runs the example task with test accounts. The owner's test-account file was not in place, so the run
  in this PR is the eval's, with the services' answers on this machine (item 10). The run with the owner's
  accounts is a step of the Mac check.
- The plan's storefront is the owner's choice (item 1), not Hydrogen.

## Results

### The example task

`ael eval --set tasks --only example-store-site` on the dev box: `qwen3.5:9b-q4_K_M` on Ollama, an RTX 3070 Laptop
GPU (8 GB), with the services' answers on this machine (item 10). Each run plans the task (the planner's draft,
then the checks), then runs it: 5 blocks (the store's products, the site, its deploy, the financials, the report)
in 24 to 33 turns. Each failure below changed AEL before the next run; the checks grew stricter along the way.

| Run | Result | Turns | Time | What failed, and what changed after it |
|---|---|---|---|---|
| 1 | fail | 26 | 507 s | the site's folder, the report's categories, a PDF from the command line: the planner's additions (item 9) |
| 2 | fail | 17 | 457 s | `LimitExceeded` in the site's block: the latest turns compacted too (item 15) |
| 3 | fail | 26 | 536 s | the report not saved: the save step (item 9) |
| 4 | pass | 32 | 881 s | |
| 5 | fail | 28 | 497 s | the site's block made its project in `.`: it asks for its folder (item 9); the export's error |
| 6 | fail | 28 | 659 s | the deploy had no folder: the `SiteFolder` record; the account hint and the failed-call message (item 14) |
| 7 | fail | 33 | 646 s | a preview deploy: `production` by default (item 7); the eval's file check read the template's page |
| 8 | fail | 26 | 598 s | the Buy links built by a script, wrong: written into the page (item 9) |
| 9 | fail | 29 | 718 s | the export named no document, again: the task's one document (item 9) |
| 10 | pass | 25 | 691 s | its Buy links were wrong, which the check then let pass: it checks the teapot's link exactly since |
| 11 | fail | 24 | 632 s | a cart link made up (`/buy/1002`): the connector's `cartUrl` (item 8) |
| 12 | fail | 30 | 555 s | the financials block planned with no tools: a connected service's tools (item 5) |
| 13 | fail | 30 | 662 s | the report saved in the task's folder without asking where (no change) |
| 14 | fail | 17 | 519 s | in the whole eval: the deploy given the project's folder, which holds the page in `public/`: such a project deploys `public/` (item 6) |
| 15 | pass | 23 | 615 s | |

Planning took 23 to 76 s (41 s on average over runs 5 to 13; 64 s in run 15), with no repair. Run 15, the
latest, passed every check: the site had the three products with their exact cart links (`/cart/1001:1`,
`/cart/1002:1`, `/cart/1003:1`), `code.new_project` and the deploy asked, the deploy sent `index.html` to
production, the profit and loss was read, and the report, with every category and the total, was saved as
`out/spend_report.html`. Three passes in 15 runs (one of them, run 10, with links the check of then missed), and
a different step failing each time, say how far the local model is from doing this task reliably: the release
notes say so.

### The task eval

`ael eval --set tasks`, all 51 tasks, on the same machine and model on 29 December 2026: **45 of 51 passed**,
3.5 turns a task on average, 33 minutes in all (39 s a task).

| Category | Passed |
|---|---|
| files | 11/11 |
| documents | 4/8 |
| data | 8/8 |
| the person | 6/7 |
| messages | 2/2 |
| block outlines | 4/4 |
| planner-drafted blocks | 4/4 |
| connectors | 6/6 |
| the example task | 0/1 |

The six failures, and the four tasks run again with `--only` after the fix of run 14:

- `doc-count-sections` and `doc-word-count`: the model counting by eye, as in M12 (5 headings for 4, 6 words for
  7).
- `doc-spend-report`: the report lacked the total. It passed when run again.
- `example-store-site`: run 14 above. It passed when run again (run 15).
- `doc-export-html` and `person-request-file` failed again. Each was then run twice more on this branch and twice
  on `main` (M17): `doc-export-html` passed 1 of 2 here and 0 of 2 on `main`; `person-request-file` passed 2 of 2
  on both. Neither is worse than M17's; the first is often wrong with this model on either.

M12's eval passed 40 of 42 on the same machine. The nine tasks added since (six connector tasks, a
planner-drafted task, the spend report and the example task) are the ones M18 built for, so they are not an
independent measure.

### Performance

The test of the first screen and memory ([docs/performance.md](../performance.md), "Measured in M18"): the first
screen at 1.8 and 2.3 s in two runs, and 4.2 s in the first run after a build, over the 4 s budget; 345 MB at
idle against the 800 MB budget. The engine alone is ready in 0.3 to 0.4 s, so the time since M10's 0.7 s is in
the app's start; where, M18 did not find out.

### Advisories

With the overrides of item 12, `pnpm audit --prod` finds no known vulnerabilities.

## Not built

- Recordings from the owner's test accounts (decision 0026, item 12): `~/ael-sandboxes.env` was not on the dev
  box when this PR was opened, so the example task's eval answers are written by hand from each service's
  documentation.
- AEL's own registered OAuth apps (decision 0026, item 2).
- A plan of the example task by a cloud model: the owner chose the local model (item 3).

## Not verified

- Any live call to Shopify, QuickBooks or Vercel.
- The example task run in the desktop app, on test accounts.
- Why the first screen takes 1.8 to 2.3 s, against M10's 0.7 s.
- An arm64 Mac.
