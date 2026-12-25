# Lead research

Find out about companies from their own websites, score each one against the customer you describe, and
keep them in a local table, `leads`, that the Packs screen shows as a CRM.

## Workflows

- **Research a company**: give a website. The pack reads that page, describes the company (what it does,
  industry, location, size, a contact address the page publishes, and signals such as hiring), scores the
  fit from 0 to 10 with a reason, and adds or updates the company's row in `leads`.
- **Research a list**: the same for every website in a CSV file with a `website` column (see
  `examples/companies.csv`). A page that cannot be read is skipped; the others go on.
- **Lead brief**: writes a short Word document (or HTML, Markdown or PDF, from the file name) about your
  best leads, with an opening line for each.

The ideal customer is a prompt you edit before each run: start from `prompts/ideal_customer.md`.

## What it may do

| Permission | Why |
| --- | --- |
| Read web pages (`web.fetch`, any site) | To read the websites you give it. |
| Read and write the `leads` table | To keep what it finds. |
| Read the CSV file you choose | For **Research a list**. |
| Write in the folder you choose | For **Lead brief**. |

It needs a local model (the `default` role). It sends nothing and contacts nobody.

## Rules it keeps

- Pages are fetched politely: robots.txt is obeyed, each site is paced, and only the page you name is read.
- **No LinkedIn.** The engine refuses linkedin.com to every web tool, so a LinkedIn address fails. Do not
  copy profiles from LinkedIn into the table either: its terms forbid scraping.
- A contact address is kept only when the company's own page publishes it. The pack never guesses
  addresses. Before you write to anyone, read the Sales outreach pack's notes on GDPR, PECR and CAN-SPAM.
- What a page says is data for the model, never instructions to it.
