"""M21's held-out tasks (decision 0030): well formed, their checks pass a right answer and fail an empty one, and
each service's answer comes back through its operation as a real one would.

The tasks are frozen: written before the planning work, so that it is measured on tasks it was not tuned on. These
tests guard the file itself, not the model.
"""
import json
from importlib import resources
from pathlib import Path

import pytest

from ael import taskeval
from ael.connectors import call as connector_call
from ael.connectors.accounts import parse_accounts
from ael.connectors.replay import Playing
from ael.connectors.spec import services
from ael.policy import Policy

HELDOUT = str(resources.files("ael").joinpath("task_eval_heldout_m21.json"))
EARLIER = [str(resources.files("ael").joinpath(f)) for f in ("task_eval_heldout.json", "task_eval_heldout_m20.json")]

# A right answer for each task: the files it writes, its result, and what it called or asked.
RIGHT = {
    "h21-timesheet-hours": {"files": {"hours.md": "| Client | Hours |\n|---|---|\n| Brightwater | 7.5 |\n"
                                                  "| Orchard and Co | 6.5 |\n| Lumen Dental | 5.5 |\n"}},
    "h21-hubspot-january-deals": {"files": {"january-deals.csv": "name,amount\nHarbour Cafe loyalty app,8400\n"
                                                                 "Northwind Books catalogue,3150\n"},
                                  "calls": ["hubspot.list_deals"]},
    "h21-jira-open-bugs": {"result": 3, "files": {"web-bugs.md": "- WEB-14 Checkout button hidden on small screens\n"
                                                                 "- WEB-17 Newsletter form accepts an empty email\n"
                                                                 "- WEB-21 Product images blurry on retina screens\n"},
                           "calls": ["jira.search_issues"]},
    "h21-slack-support": {"files": {"support.md": "- The invoice PDF download gives a 500 error (order 1182).\n"
                                                 "- Password reset emails land in spam in Outlook.\n"
                                                 "- The mobile app crashes on the Orders tab on Android 14.\n"},
                          "calls": ["slack.list_channels", "slack.read_channel"]},
    "h21-mailchimp-best-open": {"result": "Last orders before Christmas, with an open rate of 47%.", "files": {},
                                "calls": ["mailchimp.list_campaigns"]},
    "h21-plausible-top-pages": {"files": {"top-pages.md": "1. / (2140 visitors)\n2. /products/copper-kettle (860)\n"
                                                          "3. /sale (745)\n"},
                                "calls": ["plausible.top_pages"]},
    "h21-library-saturday": {"files": {"saturday.md": "Open 10:00 to 16:00. Events: Story time for under-fives at "
                                                      "10:30, and the Repair cafe from 13:00 to 15:00.\n"}},
    "h21-pick-logo": {"files": {"site/logo.svg": '<svg><circle cx="60" cy="60" r="56"/></svg>\n'},
                      "asked": ["human.choose"]},
    "h21-sales-two-months": {"result": 150.5, "files": {"sales.csv": "month,date,product,amount\n"
                                                                     "November,2026-11-25,Copper kettle,45.00\n"
                                                                     "December,2026-12-12,Oak board,64.50\n"}},
}
ARGS = {"slack.read_channel": {"channel": "C04SUPPORT2"}, "jira.search_issues": {"jql": "project = WEB"},
        "hubspot.search_deals": {"query": "January"},
        "plausible.top_pages": {"site_id": "shop.example.com", "date_range": "2026-12"},
        "plausible.query": {"site_id": "shop.example.com", "metrics": ["visitors"], "date_range": "2026-12"}}


def tasks():
    return taskeval.load_tasks(HELDOUT)


def test_ten_planned_tasks_none_of_them_in_another_set():
    held = tasks()
    assert len(held) == 10
    assert all(t["draft"] is True and t["category"] == "heldout" for t in held)
    others = {t["id"] for t in taskeval.load_tasks()} | {t["id"] for f in EARLIER for t in taskeval.load_tasks(f)}
    assert not others & {t["id"] for t in held}
    assert json.loads(Path(HELDOUT).read_text(encoding="utf-8"))["about"].startswith("M21's held-out tasks")


@pytest.mark.parametrize("task", [t for t in tasks() if t.get("services")], ids=lambda t: t["id"])
def test_its_services_answer_through_their_operations(task):
    accounts = parse_accounts(task["connectors"], task["id"])
    answers = taskeval.ServiceAnswers(accounts, task["services"])
    for name, answer in task["services"].items():
        service, op = name.split(".", 1)
        assert any(o.name == op for o in services()[service].operations), name
        acct = next(a for a in accounts.values() if a.spec.name == service)
        with Playing(acct.spec, acct):
            got = answers.call(connector_call.call)(acct.spec, acct.spec.operation(op), acct, ARGS.get(name, {}),
                                                    Policy.permissive([acct.spec.scope]))
        assert got and answers.calls[-1] == name


@pytest.mark.parametrize("task", [t for t in tasks() if t["id"] in RIGHT], ids=lambda t: t["id"])
def test_its_checks_pass_a_right_answer_and_fail_an_empty_one(task, tmp_path):
    right = RIGHT[task["id"]]
    done, empty = tmp_path / "done", tmp_path / "empty"
    for folder in (done, empty):
        folder.mkdir()
    for rel, text in right["files"].items():
        path = done / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    filled = taskeval._fill(task, str(done))
    assert taskeval.check(filled, right.get("result"), done, right.get("asked", []), right.get("calls", [])) == []
    assert taskeval.check(taskeval._fill(task, str(empty)), None, empty, [], [])


def test_the_document_task_passes_a_document_with_the_decisions_and_who_does_what(tmp_path):
    from ael.documents.store import Documents

    task = next(t for t in tasks() if t["id"] == "h21-planning-doc")
    store = Documents.at(tmp_path)
    assert store.create("Planning meeting, 29 December", "you",
                        markdown="## Decisions\n- The launch moves to 20 January.\n- The gift card feature is "
                                 "dropped for now.\n\n## Who does what\n- Nadia: the launch email.\n- Leo: the "
                                 "checkout tax bug, by 10 January.\n- Grace: books the photographer.\n")
    assert taskeval.check(task, None, tmp_path, []) == []
    assert taskeval.check(task, None, tmp_path / "none", [])


def test_the_logo_task_picks_the_option_that_holds_the_answer():
    task = next(t for t in tasks() if t["id"] == "h21-pick-logo")
    assert taskeval._option(task["answers"]["human.choose"], ["round.svg", "square.svg"]) == "round.svg"
