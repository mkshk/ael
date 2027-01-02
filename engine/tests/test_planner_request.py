"""A plan made to fit the person's request (ael.planner.blocks.for_request, decision 0029).

The outlines here are the shapes a 9B model wrote in M19's held-out runs: plans with no permissions, an input named
after a tool, a block that should write a file with no tool for it, a block that should ask with no way to.
"""
from ael.capabilities import Registry
from ael.planner import check
from ael.planner.blocks import for_request, paths_in, render

from fake_server import FakeServer  # noqa: F401
from test_loop_agents import server  # noqa: F401 - the fake model server

REG = Registry.default()


def codes(outline):
    return [e["code"] for e in check(render(outline, REG), REG)[0]]


def block(name, objective, tools, after=(), output="String"):
    return {"name": name, "objective": objective, "tools": list(tools), "after": list(after), "output": output}


OWED = "Go through the invoices in /d/invoices and work out how much each client still owes. Write the totals to " \
       "/d/owed.csv with the columns client and amount."


def owed_outline():
    return {"name": "owed", "permissions": [],
            "inputs": [{"name": "invoices_dir", "type": "String", "default": "/d/invoices"},
                       {"name": "output_path", "type": "String", "default": "/d/owed.csv"}],
            "blocks": [block("read_invoices", "Read the invoice files and extract each client and amount.",
                             ["filesystem.read", "data.parse_csv"], output="Any"),
                       block("total", "Group the invoices by client and sum the amounts.", ["data.group"],
                             ["read_invoices"], "Any"),
                       block("write_output", "Write the totals to the specified CSV file.",
                             ["data.to_csv", "filesystem.write"], ["total"])]}


def test_the_paths_a_request_names_and_those_it_writes_to():
    assert paths_in(OWED) == (["/d/invoices", "/d/owed.csv"], ["/d/owed.csv"])
    assert paths_in("Save the clean list as /d/clean.csv, and make a page at /d/site/index.html.") == \
        (["/d/clean.csv", "/d/site/index.html"], ["/d/clean.csv", "/d/site/index.html"])
    assert paths_in("Read C:\\Users\\me\\notes\\ and https://example.com/a/b") == (["C:\\Users\\me\\notes"], [])


def test_a_plan_with_no_permissions_asks_for_what_the_request_names():
    outline = owed_outline()
    assert "E0305" in codes(outline)  # as the model wrote it, three repairs of three
    fitted = for_request(outline, REG, OWED)
    perms = {p["scope"]: p["resources"] for p in fitted["permissions"]}
    assert perms == {"filesystem.read": ["/d/invoices", "/d/owed.csv"], "filesystem.write": ["/d/owed.csv"]}
    assert codes(fitted) == []
    assert outline["permissions"] == []  # the model's outline is not changed in place


def test_a_plan_that_fetches_pages_asks_for_the_request_s_sites():
    asked = "Compare https://shop.example.com/laptops/aero-13 and https://shop.example.com/laptops/terra-14. " \
            "Write to /d/compare.md which one is lighter."
    outline = {"name": "compare", "permissions": [], "inputs": [],
               "blocks": [block("fetch", "Fetch both pages and note their weights.", ["web.fetch"]),
                          block("compare", "Write which is lighter to the output file.", ["filesystem.write"],
                                ["fetch"])]}
    fitted = for_request(outline, REG, asked)
    assert {p["scope"]: p["resources"] for p in fitted["permissions"]} == \
        {"web.fetch": ["shop.example.com"], "filesystem.write": ["/d/compare.md"]}
    assert codes(fitted) == []


def test_a_site_grant_the_model_wrote_gets_the_pages_the_request_names_that_it_leaves_out():
    # M22's development run: the plan granted the hours page alone, and the events block could not fetch its page
    asked = "Using https://library.example.org/hours and https://library.example.org/events, write to /d/sat.md " \
            "when the library is open on Saturday."
    outline = {"name": "library", "inputs": [],
               "permissions": [{"scope": "web.fetch", "resources": ["https://library.example.org/hours"]}],
               "blocks": [block("hours", "Fetch the hours.", ["web.fetch"]),
                          block("events", "Fetch the events.", ["web.fetch"]),
                          block("write", "Write the file.", ["filesystem.write"], ["hours", "events"])]}
    fitted = for_request(outline, REG, asked)
    perms = {p["scope"]: p["resources"] for p in fitted["permissions"]}
    assert perms["web.fetch"] == ["https://library.example.org/hours", "https://library.example.org/events"]
    assert codes(fitted) == []
    for kept in (["library.example.org"], ["*"], ["https://library.example.org/"]):  # these cover both pages
        outline["permissions"] = [{"scope": "web.fetch", "resources": kept}]
        assert {p["scope"]: p["resources"] for p in for_request(outline, REG, asked)["permissions"]}["web.fetch"] \
            == kept
    outline["permissions"] = [{"scope": "web.fetch", "resources": []}]  # an empty one gets both
    assert {p["scope"]: p["resources"] for p in for_request(outline, REG, asked)["permissions"]}["web.fetch"] == \
        ["https://library.example.org/hours", "https://library.example.org/events"]


def test_a_scope_with_nothing_named_for_it_stays_missing():
    outline = {"name": "news", "permissions": [], "inputs": [],
               "blocks": [block("fetch", "Fetch today's news.", ["web.fetch"])]}
    fitted = for_request(outline, REG, "Tell me today's news.")
    assert fitted["permissions"] == [] and "E0305" in codes(fitted)


def test_deleting_is_asked_for_only_when_the_request_says_to_take_files_away():
    outline = {"name": "tidy", "permissions": [], "inputs": [],
               "blocks": [block("tidy", "Delete the old installers.", ["filesystem.list", "filesystem.delete"])]}
    keep = for_request(outline, REG, "Look at the installers in /d/downloads.")
    assert {p["scope"] for p in keep["permissions"]} == {"filesystem.read"}
    gone = for_request(outline, REG, "Delete the old installers in /d/downloads.")
    assert {p["scope"]: p["resources"] for p in gone["permissions"]} == \
        {"filesystem.read": ["/d/downloads"], "filesystem.delete": ["/d/downloads"]}


def test_permissions_the_model_wrote_stay_as_they_are():
    outline = owed_outline()
    outline["permissions"] = [{"scope": "filesystem.read", "resources": ["input.invoices_dir"]},
                              {"scope": "filesystem.write", "resources": ["input.output_path"]}]
    fitted = for_request(outline, REG, OWED)
    assert fitted["permissions"] == outline["permissions"] and codes(fitted) == []


def test_an_input_no_one_can_give_goes():
    asked = "Look at my profit and loss and work out what percentage of my expenses went on rent. Write a short " \
            "note with the answer to /d/rent.md."
    outline = {"name": "rent", "inputs": [{"name": "quickbooks_report_profit_and_loss", "type": "Map<String, Any>"},
                                          {"name": "month", "type": "String"},
                                          {"name": "report", "type": "PL"}],
               "permissions": [{"scope": "connector.quickbooks", "resources": ["*"]},
                               {"scope": "filesystem.write", "resources": ["/d/rent.md"]}],
               "blocks": [block("get_pl", "Get the profit and loss report.", ["quickbooks.report_profit_and_loss"],
                                output="Map<String, Any>"),
                          block("note", "Write a short note with the rent's share to the file.",
                                ["filesystem.write"], ["get_pl"])]}
    fitted = for_request(outline, REG, asked)
    assert [i["name"] for i in fitted["inputs"]] == ["month"]  # a person can give a month on the plan card
    assert "quickbooks_report_profit_and_loss" not in render(fitted, REG)


def test_a_block_gets_the_tools_its_objective_needs():
    asked = "Remove the duplicate rows from /d/contacts.csv and save the clean list as /d/clean.csv."
    outline = {"name": "dedupe", "inputs": [], "permissions": [],
               "blocks": [block("dedupe", "Read the CSV file, remove the duplicate rows, write the cleaned data to "
                                          "the output path.", ["filesystem.read", "data.dedupe", "data.to_csv"])]}
    fitted = for_request(outline, REG, asked)
    assert fitted["blocks"][0]["tools"] == ["filesystem.read", "data.dedupe", "data.to_csv", "filesystem.list",
                                            "filesystem.write"]
    assert {p["scope"]: p["resources"] for p in fitted["permissions"]} == \
        {"filesystem.read": ["/d/contacts.csv", "/d/clean.csv"], "filesystem.write": ["/d/clean.csv"]}
    assert codes(fitted) == []
    # a block that writes AEL's documents, or that only makes text, gets no file tools
    doc = {"name": "doc", "inputs": [], "permissions": [],
           "blocks": [block("doc", "Create a document and save it to the document store.", ["document.create"]),
                      block("words", "Make the summary's text.", ["llm.generate"])]}
    assert [b["tools"] for b in for_request(doc, REG, "Summarize my notes.")["blocks"]] == \
        [["document.create"], ["llm.generate"]]


def test_a_block_that_should_ask_may_and_so_may_one_when_the_request_says_to_ask():
    asked = "Ask me which project in /d/projects.json to report on, then write its status to /d/status.md."
    outline = {"name": "status", "inputs": [], "permissions": [],
               "blocks": [block("ask_user", "Ask the user to select a project and wait for their response.",
                                ["filesystem.read"]),
                          block("write_status", "Write the chosen project's status.", ["filesystem.write"],
                                ["ask_user"])]}
    fitted = for_request(outline, REG, asked)
    assert [b.get("ask") for b in fitted["blocks"]] == [True, None]
    assert "ask: true" in render(fitted, REG) and codes(fitted) == []
    quiet = {**outline, "blocks": [block("read", "Read the projects.", ["filesystem.read"]),
                                   block("write", "Write the status.", ["filesystem.write"], ["read"])]}
    assert [b.get("ask") for b in for_request(quiet, REG, asked)["blocks"]] == [True, None]
    assert not any(b.get("ask") for b in for_request(quiet, REG, "Report on Apollo in /d.")["blocks"])
    # M21: "present the two quotes to the user and ask which one they prefer" was not taken for asking
    which = {**outline, "blocks": [block("read", "Read the projects.", ["filesystem.read"]),
                                   block("ask_user", "Present the projects to the user and ask which one they want.",
                                         [], ["read"])]}
    assert [b.get("ask") for b in for_request(which, REG, asked)["blocks"]] == [None, True]


def test_each_block_has_the_request_and_what_the_others_do():
    fitted = for_request(owed_outline(), REG, OWED)
    first = fitted["blocks"][0]["_context"]
    assert first.startswith(f"The person asked for this task, in their words: {OWED}")
    assert "do only yours" in first and "total: Group the invoices" in first
    one = for_request({**owed_outline(), "blocks": owed_outline()["blocks"][:1]}, REG, OWED)
    assert one["blocks"][0]["_context"] == f"The person asked for this task, in their words: {OWED}"
    assert "context: " in render(fitted, REG)


def test_a_number_asked_for_is_the_task_s_result():
    outline = {"name": "count", "inputs": [], "permissions": [],
               "blocks": [block("dedupe", "Remove the duplicates and count them.", ["data.dedupe"],
                                output="Map<String, Any>")]}
    for asked in ("Remove the duplicate rows from /d/c.csv. Answer with the count.",
                  "How many duplicate rows are there in /d/c.csv?", "Tell me how many rows /d/c.csv has."):
        assert for_request(outline, REG, asked)["blocks"][0]["output"] == "Int", asked
    # M20: "answer with the number" made a net income of 11839.50 an Int, 11839
    for asked in ("Look at my financials and tell me this fiscal year's net income. Answer with the number.",
                  "Remove the duplicate rows from /d/c.csv. Answer with the number."):
        assert for_request(outline, REG, asked)["blocks"][0]["output"] == "Float", asked
    assert for_request(outline, REG, "Count the rows of /d/c.csv and write how many to /d/n.txt.")["blocks"][0][
        "output"] == "Map<String, Any>"


def test_a_block_that_reads_a_file_gets_a_tool_for_it():
    asked = "Make a simple web page at /d/site/index.html that lists my team from /d/team.csv, with each person's " \
            "name and role."
    outline = {"name": "team", "inputs": [{"name": "team_csv_path", "type": "String", "default": "/d/team.csv"}],
               "permissions": [],
               "blocks": [block("read_team", "Read the team CSV file to extract names and roles.", ["data.parse_csv"],
                                output="Any"),
                          block("html", "Generate an HTML page listing the team members' names and roles.",
                                ["llm.generate"], ["read_team"], "Any"),
                          block("write_page", "Write the generated HTML content to the specified path.",
                                ["filesystem.write"], ["html"])]}
    fitted = for_request(outline, REG, asked)
    assert [b["tools"] for b in fitted["blocks"]] == [["data.parse_csv", "filesystem.read", "filesystem.list"],
                                                      ["llm.generate"], ["filesystem.write"]]
    assert {p["scope"]: p["resources"] for p in fitted["permissions"]} == \
        {"filesystem.read": ["/d/site/index.html", "/d/team.csv"], "filesystem.write": ["/d/site/index.html"]}
    assert "/d/site/index.html" in fitted["blocks"][2]["_context"] and codes(fitted) == []


def test_a_file_to_write_with_no_block_that_can_goes_to_the_last_block():
    outline = {"name": "notes", "inputs": [], "permissions": [],
               "blocks": [block("read", "Read the notes.", ["filesystem.read"]),
                          block("summary", "Summarize them in three lines.", ["llm.generate"], ["read"])]}
    fitted = for_request(outline, REG, "Summarize /d/notes.txt into /d/summary.md.")
    assert fitted["blocks"][1]["tools"] == ["llm.generate", "filesystem.write"]
    assert {p["scope"]: p["resources"] for p in fitted["permissions"]} == \
        {"filesystem.read": ["/d/notes.txt", "/d/summary.md"], "filesystem.write": ["/d/summary.md"]}
    assert codes(fitted) == []
    # with nothing to write, nothing is added
    assert for_request(outline, REG, "Summarize /d/notes.txt for me.")["blocks"][1]["tools"] == ["llm.generate"]


def test_a_block_that_names_a_file_of_the_request_by_its_name_gets_a_tool_for_it():
    # M20: the block to ask which project, from "the list in projects.json", had no tool to read it
    asked = "Ask me which project in /d/projects.json I mean, then write its status and due date to /d/status.md."
    outline = {"name": "status", "inputs": [], "permissions": [],
               "blocks": [block("ask_user", "Ask the user to select a project from the list in projects.json.",
                                ["human.choose"]),
                          block("write_status", "Put the status and due date of that project in status.md.",
                                ["llm.generate"], ["ask_user"])]}
    fitted = for_request(outline, REG, asked)
    assert [b["tools"] for b in fitted["blocks"]] == [["human.choose", "filesystem.read", "filesystem.list"],
                                                      ["llm.generate", "filesystem.write"]]
    assert fitted["blocks"][0]["ask"] is True and codes(fitted) == []
    # a name inside another (old-projects.json, projects.json.bak) is not the file's
    late = "Which project in /d/projects.json is late?"
    for objective, tools in (("Compare old-projects.json with projects.json.bak.", ["human.choose"]),
                             ("Pick the late one from projects.json, by its due date.",
                              ["human.choose", "filesystem.read", "filesystem.list"])):
        one = {**outline, "blocks": [block("a", objective, ["human.choose"])]}
        assert for_request(one, REG, late)["blocks"][0]["tools"] == tools, objective


def test_a_block_that_others_come_after_is_told_its_result_is_what_they_get():
    # M20: a block put the low-stock products in its scratchpad and passed on "Writing the restock list to the file."
    outline = {"name": "stock", "inputs": [], "permissions": [],
               "blocks": [block("low", "Find the products with fewer than 5 in stock.", ["shopify.list_products"],
                                output="Any"),
                          block("count", "Count them.", ["data.aggregate"], ["low"], "Any"),
                          block("write", "Write the list and the count to /d/restock.txt.", ["filesystem.write"],
                                ["low", "count"])]}
    fitted = for_request(outline, REG, "Write the products with fewer than 5 in stock to /d/restock.txt.")
    first, second, last = (b["objective"] for b in fitted["blocks"])
    assert first == ("Find the products with fewer than 5 in stock. Its result is all that count and write get from "
                     "it: give in it the data they need as you read it (the names, figures, dates and times "
                     "themselves), not an account of what it did, nor a yes or no in its place.")
    assert second.endswith("all that write gets from it: give in it the data it needs as you read it (the names, "
                           "figures, dates and times themselves), not an account of what it did, nor a yes or no in "
                           "its place.")
    assert last == "Write the list and the count to /d/restock.txt."
    again = for_request(fitted, REG, "Write the products with fewer than 5 in stock to /d/restock.txt.")
    assert [b["objective"] for b in again["blocks"]] == [first, second, last]  # told once


def test_a_drafted_plan_with_no_permissions_compiles_with_the_request_s_paths(server):
    import json

    from ael.planner import draft_blocks
    from ael.policy import Policy

    def route(body):
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(owed_outline())},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    result = draft_blocks(OWED, REG, pol.models)
    assert result.ok and result.repairs == 0, result.attempts[-1].errors
    assert 'filesystem.read: ["/d/invoices", "/d/owed.csv"]' in result.source
    assert 'filesystem.write: ["/d/owed.csv"]' in result.source


# M21 (decision 0030): the shapes a 9B model wrote in M20's held-out runs

REFUNDS = "Add up all the refunds in my Stripe account and write the total in dollars, and how many refunds there " \
          "were, to /d/refunds.txt."


def refunds_outline():
    return {"name": "refunds", "inputs": [],
            "permissions": [{"scope": "connector.stripe", "resources": ["*"]},
                            {"scope": "filesystem.read", "resources": []}, {"scope": "filesystem.write", "resources": []}],
            "blocks": [block("list_refunds", "Retrieve the list of all refunds from the Stripe account.",
                             ["stripe.list_refunds"], output="Any"),
                       block("totals", "Sum the amounts of the refunds and count them.", ["data.group"],
                             ["list_refunds"], "Any"),
                       block("write_file", "Write the total amount in dollars and the count of refunds to the "
                             "specified file path.", ["filesystem.write"], ["totals"], "Any")],
            "outputs": [{"name": "result", "value": "write_file.result"}]}


def test_an_empty_grant_the_model_wrote_gets_the_request_s_paths():
    fitted = for_request(refunds_outline(), REG, REFUNDS)
    perms = {p["scope"]: p["resources"] for p in fitted["permissions"]}
    assert perms == {"connector.stripe": ["*"], "filesystem.write": ["/d/refunds.txt"]}  # no tool reads a file
    assert codes(fitted) == []


def test_a_grant_on_a_path_of_the_model_s_own_becomes_the_request_s():
    asked = "Make a one-page website at /d/cafe/index.html that shows the menu in /d/menu.json."
    outline = {"name": "cafe", "inputs": [],
               "permissions": [{"scope": "filesystem.read", "resources": ["menu.json"]},
                               {"scope": "filesystem.write", "resources": ["index.html", "/tmp/site"]}],
               "blocks": [block("read_menu", "Read the menu file.", ["filesystem.read"], output="Any"),
                          block("page", "Write the page.", ["filesystem.write"], ["read_menu"])]}
    perms = {p["scope"]: p["resources"] for p in for_request(outline, REG, asked)["permissions"]}
    assert perms == {"filesystem.read": ["/d/menu.json"], "filesystem.write": ["/d/cafe/index.html"]}


def test_a_grant_on_an_input_or_a_folder_of_the_request_stays():
    asked = "Add up the expenses in /d/expenses.csv by category and write the totals to /d/by-category.csv."
    outline = {"name": "expenses", "inputs": [{"name": "input_dir", "type": "String", "default": "/d"}],
               "permissions": [{"scope": "filesystem.read", "resources": ["input_dir/expenses.csv"]},
                               {"scope": "filesystem.write", "resources": ["output_dir/by-category.csv"]}],
               "blocks": [block("parse", "Read the expenses file.", ["filesystem.read"], output="Any"),
                          block("write", "Write the totals to the file.", ["filesystem.write"], ["parse"])]}
    perms = {p["scope"]: p["resources"] for p in for_request(outline, REG, asked)["permissions"]}
    assert perms == {"filesystem.read": ["input_dir/expenses.csv"], "filesystem.write": ["/d/by-category.csv"]}
    outline["permissions"] = [{"scope": "filesystem.read", "resources": ["/d"]},
                              {"scope": "filesystem.write", "resources": ["*"]}]
    perms = {p["scope"]: p["resources"] for p in for_request(outline, REG, asked)["permissions"]}
    assert perms == {"filesystem.read": ["/d"], "filesystem.write": ["*"]}  # the policy decides, as before


def test_an_input_named_after_a_service_a_block_uses_is_left_out():
    asked = "Which Linear issues assigned to me are not done yet? List them in /d/todo.md."
    outline = {"name": "todo", "permissions": [{"scope": "connector.linear", "resources": ["*"]}],
               "inputs": [{"name": "linear_id", "type": "String"}, {"name": "linear_title", "type": "String"},
                          {"name": "team", "type": "String"}],
               "blocks": [block("mine", "List my open issues.", ["linear.my_issues"], output="Any"),
                          block("write", "Write them to the file.", ["filesystem.write"], ["mine"])]}
    fitted = for_request(outline, REG, asked)
    assert [i["name"] for i in fitted["inputs"]] == ["team"]  # a person could give a team's name
    assert codes(fitted) == []


STANDUP = "Make an AEL document titled 'Standup summary' from my notes in /d/standup.txt, with what each person " \
          "did and anything they are blocked on."


def test_a_request_for_an_ael_document_gets_a_block_that_writes_one():
    outline = {"name": "standup", "inputs": [], "permissions": [{"scope": "filesystem.read", "resources": ["*"]}],
               "blocks": [block("extract", "Read the notes file and extract what each person did and their "
                                "blockers.", ["filesystem.read"], output="Map<String, Any>")]}
    (b,) = for_request(outline, REG, STANDUP)["blocks"]
    assert "document.*" in b["tools"] and "filesystem.read" in b["tools"]
    assert 'titled "Standup summary"' in b["objective"] and "document.create" in b["objective"]
    plain = for_request(outline, REG, "Summarise my notes in /d/standup.txt.")["blocks"][0]
    assert "document.*" not in plain["tools"]
    writing = {**outline, "blocks": [block("doc", "Write the summary.", ["document.*", "filesystem.read"])]}
    assert for_request(writing, REG, STANDUP)["blocks"][0]["objective"] == "Write the summary."


def test_a_block_that_only_fetches_is_told_to_fetch_and_finish():
    fitted = for_request(refunds_outline(), REG, REFUNDS)
    fetch, totals, write = fitted["blocks"]
    assert fetch["_context"].endswith("finish once you have the data.")
    assert "write_file:" not in fetch["_context"]  # not the others' parts, which it started on
    assert "write_file:" in totals["_context"] and "finish once you have" not in write["_context"]


def test_an_output_that_reads_result_from_a_block_without_one_names_the_block():
    assert for_request(refunds_outline(), REG, REFUNDS)["outputs"] == [{"name": "result", "value": "write_file"}]
    outline = refunds_outline()
    outline["schemas"] = [{"name": "Written", "fields": [{"name": "result", "type": "String"}]}]
    outline["blocks"][2]["output"] = "Written"
    assert for_request(outline, REG, REFUNDS)["outputs"] == [{"name": "result", "value": "write_file.result"}]


def test_an_output_that_reads_a_field_of_a_result_with_none_names_the_block():
    # M21's final held-out runs: `sort_and_format.output` of a String did not check (E0207)
    asked = "Total the hours in /d/timesheet.csv by client and write them to /d/hours.md."
    outline = {"name": "hours", "inputs": [], "permissions": [],
               "schemas": [{"name": "Written", "fields": [{"name": "path", "type": "String"}]}],
               "blocks": [block("sort_and_format", "Format the hours by client as Markdown.", ["filesystem.read"]),
                          block("write_output", "Write the Markdown to the file.", ["filesystem.write"],
                                ["sort_and_format"], "Written"),
                          block("clients", "List the clients.", [], ["sort_and_format"], "Any")],
               "outputs": [{"name": "markdown_text", "value": "sort_and_format.output"},
                           {"name": "written", "value": "write_output.output"},
                           {"name": "path", "value": "write_output.path"},
                           {"name": "count", "value": "clients.count"}]}
    fitted = for_request(outline, REG, asked)
    assert [o["value"] for o in fitted["outputs"]] == ["sort_and_format", "write_output", "write_output.path",
                                                       "clients.count"]  # a field of Any may be there
    assert codes(fitted) == []


def test_an_input_named_in_a_grant_without_input_is_read_through_it():
    # M21's final held-out runs: "${scratchpad_path}" in a grant did not check (E0205), and three repairs kept it
    asked = "Turn my notes in /d/m/planning.txt into an AEL document called 'Planning meeting'."
    outline = {"name": "planning", "inputs": [{"name": "notes_path", "type": "String", "default": "/d/m/planning.txt"}],
               "permissions": [{"scope": "filesystem.read", "resources": ["${notes_path}"]},
                               {"scope": "document.write", "resources": ["Planning meeting"]}],
               "blocks": [block("read_notes", "Read the planning notes.", ["filesystem.read"]),
                          block("create_doc", "Make the document with the decisions.",
                                ["document.create", "document.insert"], ["read_notes"], "Any")]}
    fitted = for_request(outline, REG, asked)
    assert 'filesystem.read: ["${input.notes_path}"' in render(fitted, REG)
    assert codes(fitted) == []
    fitted["permissions"][0]["resources"] = ["${read_notes}", "${input.notes_path}"]  # not an input: as it was
    assert 'filesystem.read: ["${read_notes}", "${input.notes_path}"' in render(fitted, REG)


def test_a_date_given_for_a_text_input_is_text():
    # M21's held-out runs: `start_date: String = 2026-12-01` is 2013, an Int (E0214), in all six Plausible plans
    asked = "According to Plausible, which three pages of shop.example.com had the most visitors in December 2026?"
    outline = {"name": "top", "permissions": [{"scope": "connector.plausible", "resources": ["*"]}],
               "inputs": [{"name": "site", "type": "String", "default": "shop.example.com"},
                          {"name": "start_date", "type": "String", "default": "2026-12-01"},
                          {"name": "days", "type": "Int", "default": "31"},
                          {"name": "span", "type": "String?", "default": "30d"},
                          {"name": "label", "type": "String", "default": "\"top\""}],
               "blocks": [block("pages", "Query Plausible for the top pages.", ["plausible.top_pages"], output="Any")]}
    fitted = for_request(outline, REG, asked)
    source = render(fitted, REG)
    assert 'start_date: String = "2026-12-01"' in source and "days: Int = 31" in source
    assert 'span: String? = "30d"' in source and 'label: String = "top"' in source
    assert 'site: String = "shop.example.com"' in source
    assert codes(fitted) == []


LINEAR = "Which Linear issues assigned to me are not done yet? List them with their identifiers and titles in " \
         "/d/todo.md, and answer with how many there are."


def linear_outline():
    return {"name": "todo", "inputs": [], "permissions": [{"scope": "connector.linear", "resources": ["*"]}],
            "blocks": [block("get_pending_issues", "List my open issues.", ["linear.my_issues"], output="Any"),
                       block("write_todo_file", "Write the list of pending issues to the specified file path.",
                             ["filesystem.write"], ["get_pending_issues"], "Any"),
                       block("count_issues", "Count the number of issues in the list.", [], ["get_pending_issues"],
                             "Any")],
            "outputs": [{"name": "todo_content", "value": "write_todo_file"},
                        {"name": "issue_count", "value": "count_issues"}]}


def test_of_several_outputs_the_number_asked_for_comes_first():
    # M21: "answer with how many there are" was not taken for a number, and of two outputs the file block's was
    # the task's result
    fitted = for_request(linear_outline(), REG, LINEAR)
    assert [o["name"] for o in fitted["outputs"]] == ["issue_count", "todo_content"]
    assert [b["output"] for b in fitted["blocks"]] == ["Any", "Any", "Int"]
    assert codes(fitted) == []
    two = linear_outline()
    two["blocks"][1]["objective"] = "Write the list and count the issues."  # two outputs speak of a count
    assert [o["name"] for o in for_request(two, REG, LINEAR)["outputs"]] == ["todo_content", "issue_count"]
    told = "Which Linear issues assigned to me are not done yet? List them in /d/todo.md and say how many."
    assert for_request(linear_outline(), REG, told)["blocks"][2]["output"] == "Int"


def test_a_sum_typed_as_an_int_is_a_float():
    # M21: a block that summed expenses by category typed its result Map<String, Int>, and 199.8 came out as 199
    asked = "Add up the expenses in /d/expenses.csv by category and write the totals to /d/by-category.csv."
    outline = {"name": "expenses", "inputs": [], "permissions": [],
               "schemas": [{"name": "Line", "fields": [{"name": "category", "type": "String"},
                                                       {"name": "total_amount", "type": "Int"},
                                                       {"name": "rows", "type": "Int"}]}],
               "blocks": [block("parse_and_group", "Read the CSV, group rows by category, and calculate the sum of "
                                "expenses for each category.", ["filesystem.read", "data.group"],
                                output="Map<String, Int>"),
                          block("count_rows", "Count the total number of rows.", ["filesystem.read"], output="Int"),
                          block("lines", "Make a line for each category.", [], ["parse_and_group"], "List<Line>"),
                          block("sort_and_write", "Sort the totals and write them to the CSV file.",
                                ["data.sort", "filesystem.write"], ["lines"])]}
    fitted = for_request(outline, REG, asked)
    assert [b["output"] for b in fitted["blocks"]] == ["Map<String, Float>", "Int", "List<Line>", "String"]
    assert [f["type"] for f in fitted["schemas"][0]["fields"]] == ["String", "Float", "Int"]
    assert codes(fitted) == []


def test_a_service_s_list_tool_for_what_the_request_names():
    # M21: for "across my WooCommerce orders" the plan had only get_sales_totals, which has no orders
    asked = "Which customer has spent the most in total across my WooCommerce orders? Answer with their name."
    outline = {"name": "best", "inputs": [], "permissions": [{"scope": "connector.woocommerce", "resources": ["*"]}],
               "blocks": [block("get_sales_totals", "Get the sales totals from WooCommerce.",
                                ["woocommerce.get_sales_totals"], output="Any"),
                          block("top", "Find the customer who spent the most.", [], ["get_sales_totals"])]}
    fetch = for_request(outline, REG, asked)["blocks"][0]
    assert fetch["tools"] == ["woocommerce.get_sales_totals", "woocommerce.list_orders",  # "customer": none
                              "data.calculate"]  # "sales totals": it adds up (M22)
    # a tool for them already there, or all the service's tools: nothing added
    outline["blocks"][0]["tools"] = ["woocommerce.list_orders", "woocommerce.list_customers"]
    assert for_request(outline, REG, asked)["blocks"][0]["tools"] == outline["blocks"][0]["tools"] + ["data.calculate"]
    outline["blocks"][0]["tools"] = ["woocommerce.*"]
    assert for_request(outline, REG, asked)["blocks"][0]["tools"] == ["woocommerce.*", "data.calculate"]
    mine = for_request(linear_outline(), REG, LINEAR)["blocks"][0]
    assert mine["tools"] == ["linear.my_issues"]  # "issues": my_issues lists them


# M22 (decision 0031): what M21's held-out runs showed

def test_a_block_that_adds_up_works_its_figures_out_with_a_tool():
    # M21: three of the sales task's six runs gave a wrong total, added up by the model
    from ael.planner.blocks import ADD_UP

    asked = "Put the sales in /d/nov.csv and /d/dec.csv together in /d/sales.csv, and answer with the total."
    outline = {"name": "sales", "inputs": [], "permissions": [],
               "blocks": [block("join", "Read both files and put their rows together in /d/sales.csv.",
                                ["filesystem.read", "filesystem.write"], output="Any"),
                          block("sum_sales", "Add up the amount of every sale.", ["data.group"], ["join"], "Float")]}
    fitted = for_request(outline, REG, asked)
    first, second = fitted["blocks"]
    assert "data.calculate" not in first["tools"] and ADD_UP not in first["objective"]
    assert second["tools"] == ["data.group", "data.calculate"] and second["objective"].endswith(ADD_UP)
    assert for_request(fitted, REG, asked)["blocks"][1]["objective"].count(ADD_UP) == 1  # told once
    # no block speaks of it: the one whose result is the task's
    outline["blocks"][1]["objective"] = "Answer with the figure the request asks for."
    again = for_request(outline, REG, asked)["blocks"]
    assert ADD_UP not in again[0]["objective"] and again[1]["tools"] == ["data.group", "data.calculate"]
    # a count is not a sum
    counted = for_request({**outline, "blocks": [block("n", "Count the number of rows.", ["filesystem.read"])]}, REG,
                          "Count the number of rows in /d/sales.csv.")
    assert "data.calculate" not in counted["blocks"][0]["tools"]
    assert codes(fitted) == []


def test_a_file_after_in_that_is_not_there_yet_is_the_one_to_write():
    # M21: "list each problem that was reported in support.md": three plans of six read the file that was not there
    from ael.planner.blocks import readings

    there = {"/d/notes.md", "/d/inbox"}.__contains__
    slack = "Read the recent messages in #support on Slack and list each problem that was reported in /d/support.md."
    assert readings(slack, there) == (["/d/support.md"], [])
    assert readings("Find the deadlines in the emails in /d/inbox and list them in /d/deadlines.md, the soonest "
                    "first.", there) == (["/d/deadlines.md"], [])
    assert readings("List the problems in /d/notes.md.", there) == ([], ["/d/notes.md"])  # it could be either
    for plain in ("Summarise the notes in /d/notes.md and write the summary to /d/summary.md.",
                  "Total the hours in /d/hours.csv for each client.", "Count the files in /d/inbox.",
                  "Turn my notes in /d/planning.txt into an AEL document."):
        assert readings(plain, there) == ([], []), plain
    outline = {"name": "support", "inputs": [], "permissions": [],
               "blocks": [block("read", "Read the messages.", ["slack.read_channel"], output="Any"),
                          block("write", "List each problem reported.", [], ["read"])]}
    fitted = for_request(outline, REG, slack, ["/d/support.md"])
    assert fitted["blocks"][1]["tools"] == ["filesystem.write"]
    assert {"scope": "filesystem.write", "resources": ["/d/support.md"]} in fitted["permissions"]


def test_the_planner_is_told_of_a_file_to_write_and_the_plan_card_asks_of_one_that_is_there(server, tmp_path):
    import json

    from ael.planner import draft_blocks
    from ael.planner.blocks import READ_IT, WRITE_IT, WRITE_NOTE
    from ael.policy import Policy

    asked = []

    def route(body):
        asked.append(body["messages"][1]["content"])
        outline = {"name": "t", "inputs": [], "permissions": [{"scope": "filesystem.read", "resources": [str(tmp_path)]}],
                   "blocks": [block("a", "List the problems.", ["filesystem.read"])]}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(outline)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = route
    pol = Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")
    new, old = tmp_path / "support.md", tmp_path / "notes.md"
    old.write_text("- The checkout is slow.\n")
    result = draft_blocks(f"List each problem reported in {new}.", REG, pol.models)
    assert WRITE_NOTE.format(path=new) in asked[-1] and result.question is None
    result = draft_blocks(f"List each problem reported in {old}.", REG, pol.models)
    assert "does not exist yet" not in asked[-1]
    question = result.to_dict()["question"]
    assert question["text"] == ("notes.md is there already. Should the task read it, or write its result to it, "
                                "replacing what it holds?")
    assert [o["label"] for o in question["options"]] == ["Read notes.md", "Write to notes.md"]
    assert [o["clarify"] for o in question["options"]] == [READ_IT.format(path=old), WRITE_IT.format(path=old)]
    # the answer comes back in the context: no question then, and a write is a file to write
    answered = draft_blocks(f"List each problem reported in {old}.\n\nContext:\n{WRITE_IT.format(path=old)}", REG,
                            pol.models)
    assert answered.question is None and "filesystem.write" in answered.source
    read = draft_blocks(f"List each problem reported in {old}.\n\nContext:\n{READ_IT.format(path=old)}", REG,
                        pol.models)
    assert read.question is None and "filesystem.write" not in read.source
