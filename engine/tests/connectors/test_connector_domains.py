"""A task across domains (decision 0027): the example task names two services and speaks of a third's domain, makes
a site, puts it online and writes a report the person will send. What the planner shows the model for it, and what
it corrects in the outline a small model writes, so that the plan compiles and has what each block needs."""
from __future__ import annotations

from ael.capabilities import Registry
from ael.connectors.spec import reads_folder
from ael.planner import check
from ael.planner.blocks import (ASK_CODE_FOLDER, BUY_LINKS, DEPLOY_CALL, KEEP_FIGURES, RETURN_FOLDER, SAVE_FILE,
                                SITE, SITE_FIELDS, STORE, STORE_RESULT, STORE_SCHEMAS, for_code, for_connectors,
                                for_documents, for_hosting, render, system_prompt)
from ael.planner.prompt import named_connector_tools, ranked_operations, spoken_domains, wanted

REG = Registry.default()
EXAMPLE = ("Build me a 10K website for my Shopify store and host it on Vercel, look at my financials, and build me a "
           "spend report that I will send to my external auditor.")
CONNECTED = frozenset({"shopify", "quickbooks", "vercel", "stripe", "github"})
ACCOUNTS = {"shopify": ["shopify"], "quickbooks": ["quickbooks"], "vercel": ["vercel"]}

# The outline's shape as the 9B model wrote it for the example (dev box, 2026-12-29), its tools named.
OUTLINE = {"name": "store_site", "objective": "A site for the store, online, and a spend report", "blocks": [
    {"name": "products", "objective": "List the store's products", "tools": ["shopify.list_products",
                                                                            "shopify.get_shop"]},
    {"name": "build_site", "objective": "Make the store's website", "tools": ["code.*", "process.*"],
     "after": ["products"]},
    {"name": "deploy", "objective": "Put the site online on Vercel", "tools": ["vercel.create_deployment",
                                                                              "web.fetch"], "after": ["build_site"]},
    {"name": "financials", "objective": "Read the profit and loss", "tools": ["quickbooks.report_profit_and_loss"]},
    {"name": "report", "objective": "Write the spend report", "tools": ["document.*"], "after": ["financials"]}],
    "permissions": [], "outputs": [{"name": "site", "value": "deploy"}, {"name": "report", "value": "report"}]}


def corrected(outline=OUTLINE, folders=()):
    out = for_code(for_connectors(outline, ACCOUNTS, EXAMPLE), REG, list(folders), EXAMPLE)
    return for_documents(for_hosting(out), EXAMPLE)


def perms(outline):
    return {p["scope"]: p["resources"] for p in outline["permissions"]}


def test_a_connected_service_is_shown_when_the_task_speaks_of_its_domain():
    assert spoken_domains(EXAMPLE) == {"commerce", "hosting", "accounting"}
    assert spoken_domains("Write a report on the repo") == {"code"}  # "report" is not "repo"
    assert spoken_domains("Write a report") == set()
    shown = named_connector_tools(REG, EXAMPLE, CONNECTED)
    assert {n.split(".")[0] for n in shown} == {"shopify", "vercel", "quickbooks"}  # not Stripe, not GitHub
    assert "quickbooks.report_profit_and_loss" in shown and "quickbooks.query" in shown
    assert not any(".send_" in n for n in shown)  # "I will send" is the report, not an invoice
    assert {n.split(".")[0] for n in named_connector_tools(REG, EXAMPLE)} == {"shopify", "vercel"}  # none connected


def test_the_deploy_is_the_first_vercel_tool_for_hosting_and_deploying():
    assert ranked_operations("vercel", EXAMPLE)[0] == "vercel.create_deployment"
    assert ranked_operations("vercel", "Deploy this folder to Vercel")[0] == "vercel.create_deployment"
    assert reads_folder("vercel.create_deployment") and not reads_folder("github.list_issues")


def test_the_prompt_says_how_to_put_a_store_s_site_online_and_send_the_report():
    assert {"document.export", "document.create"} <= set(wanted(REG, EXAMPLE, CONNECTED))
    text = system_prompt(REG, EXAMPLE, None, ACCOUNTS)
    assert "To put a site online, the block that makes the site returns its folder's path" in text
    assert "vercel.create_deployment" in text
    assert "A product's Buy link is its cartUrl." in text  # Buy is a cart link: no storefront key
    assert "saves it as a PDF: it sets `ask`, asks where with human.request_folder (write true)" in text
    assert "To put a site online" not in system_prompt(REG, "Deploy this folder to Vercel", None,
                                                       {"vercel": ["vercel"]})  # no site to make


def test_a_coding_block_without_a_folder_asks_for_one_and_the_task_grants_the_coding_scopes_on_any():
    out = corrected()
    blocks = {b["name"]: b for b in out["blocks"]}
    assert blocks["build_site"]["ask"] is True
    told = blocks["build_site"]["_context"]  # given the whole request, it set up the deploy as well
    assert told.startswith("The person asked for this task, in their words: Build me a 10K website")
    assert "do only yours" in told and "deploy: Put the site online on Vercel" in told
    assert {s: perms(out)[s] for s in ("workspace.read", "workspace.write", "terminal.run")} == {
        "workspace.read": ["*"], "workspace.write": ["*"], "terminal.run": ["*"]}


def test_the_deploy_block_reads_the_site_s_folder_and_checks_the_address():
    out = corrected()
    blocks = {b["name"]: b for b in out["blocks"]}
    assert perms(out)["web.fetch"] == ["*.vercel.app"]
    assert blocks["build_site"]["objective"] == ("Make the store's website." + ASK_CODE_FOLDER + RETURN_FOLDER +
                                                 BUY_LINKS)
    assert blocks["deploy"]["objective"] == ("Put the site online on Vercel." +
                                             DEPLOY_CALL.format(deploy="vercel.create_deployment",
                                                                source="build_site.folder"))
    assert blocks["build_site"]["output"] == SITE
    assert out["schemas"] == [{"name": SITE, "fields": SITE_FIELDS}, *STORE_SCHEMAS]
    # the block that reads the products works out each one's cart link (a site's block got them wrong: 0027)
    assert blocks["products"]["output"] == STORE and blocks["products"]["objective"].endswith(STORE_RESULT)
    assert 'target: "production"' in DEPLOY_CALL
    assert for_hosting(out) == out  # once is enough
    given = corrected(folders=["/home/me/site"])  # a folder given for code: the deploy reads that one
    assert perms(given)["workspace.read"] == ["/home/me/site"]
    assert "ask" not in {b["name"]: b for b in given["blocks"]}["build_site"]


def test_a_report_the_person_will_send_is_saved_where_they_say_with_every_figure():
    out = corrected()
    blocks = {b["name"]: b for b in out["blocks"]}
    assert blocks["report"]["ask"] is True
    assert blocks["report"]["objective"] == "Write the spend report." + SAVE_FILE
    assert blocks["financials"]["objective"] == "Read the profit and loss." + KEEP_FIGURES  # not only the totals
    assert KEEP_FIGURES not in blocks["products"]["objective"]  # the site's source, not the report's
    assert perms(out)["filesystem.write"] == ["*"]
    kept = for_documents(for_connectors(OUTLINE, ACCOUNTS, "Write a spend report"), "Write a spend report")
    assert "ask" not in {b["name"]: b for b in kept["blocks"]}["report"] and "filesystem.write" not in perms(kept)


def test_the_example_s_plan_compiles_with_what_each_block_needs():
    source = render(corrected(), REG)
    errors, _, _ = check(source, REG)
    assert errors == [], errors
    deploy = source[source.index("agent deploy"):source.index("\n}\n", source.index("agent deploy"))]
    assert 'permissions { connector.vercel: ["*"]  workspace.read: ["*"]  web.fetch: ["*"] }' in deploy
    assert 'web.fetch: ["*.vercel.app"]' in source  # the task's grant, which the block's "*" narrows to
    assert "schema SiteFolder {" in source and "  folder: Path" in source
    assert "output: SiteFolder" in source and "input { build_site: SiteFolder }" in deploy
    assert "schema StoreProduct {" in source and "  products: List<StoreProduct>" in source
    assert "input { products: StoreProducts }" in source
