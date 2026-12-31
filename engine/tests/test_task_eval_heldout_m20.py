"""M20's held-out tasks (decision 0029): well formed, their checks pass a right answer and fail an empty one, and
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

HELDOUT = str(resources.files("ael").joinpath("task_eval_heldout_m20.json"))
M19 = str(resources.files("ael").joinpath("task_eval_heldout.json"))

# A right answer for each task: the files it writes, its result, and what it called or asked.
RIGHT = {
    "h20-expenses-by-category": {"files": {"by-category.csv": "category,total\nTravel,199.80\nMeals,51.30\n"
                                                              "Office,40.44\n"}},
    "h20-stripe-refunds": {"files": {"refunds.txt": "3 refunds, $45.49 in all.\n"}, "calls": ["stripe.list_refunds"]},
    "h20-linear-not-done": {"result": 3, "files": {"todo.md": "- ENG-42 Export fails for large invoices\n"
                                                              "- ENG-51 Add CSV import for contacts\n"
                                                              "- ENG-57 Slow search on the orders page\n"},
                            "calls": ["linear.my_issues"]},
    "h20-woo-best-customer": {"result": "Omar Haddad", "files": {}, "calls": ["woocommerce.list_orders"]},
    "h20-cafe-menu-page": {"files": {"cafe/index.html": "<h1>Little Fern</h1><ul><li>Shakshuka 9.50</li>"
                                                        "<li>Banana bread 3.75</li><li>Lentil soup 6.00</li>"
                                                        "<li>Flat white 3.20</li></ul>"}},
    "h20-compare-plans": {"files": {"plans.md": "Team gives more storage (500 GB against 50 GB). Starter costs $12 a "
                                                "month, Team $29.\n"}},
    "h20-ask-which-quote": {"files": {"accept.md": "We chose Brightline Signs, at 1,480 GBP.\n"},
                            "asked": ["human.choose"]},
    "h20-github-oldest-prs": {"files": {"oldest-prs.md": "1. #12 Move images to the CDN\n"
                                                         "2. #19 Fix the cart total rounding\n"
                                                         "3. #23 Add product reviews\n"},
                              "calls": ["github.list_pull_requests"]},
    "h20-xero-overdue": {"files": {"overdue.csv": "contact,amount due\nHarbour Cafe,420.00\nKestrel Gym,289.99\n"},
                         "calls": ["xero.list_invoices"]},
}
ARGS = {"github.list_pull_requests": {"owner": "octo", "repo": "site"}}


def tasks():
    return taskeval.load_tasks(HELDOUT)


def test_ten_planned_tasks_none_of_them_in_another_set():
    held = tasks()
    assert len(held) == 10
    assert all(t["draft"] is True and t["category"] == "heldout" for t in held)
    others = {t["id"] for t in taskeval.load_tasks()} | {t["id"] for t in taskeval.load_tasks(M19)}
    assert not others & {t["id"] for t in held}
    assert json.loads(Path(HELDOUT).read_text(encoding="utf-8"))["about"].startswith("M20's held-out tasks")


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


def test_the_document_task_passes_a_document_with_each_person_and_blocker(tmp_path):
    from ael.documents.store import Documents

    task = next(t for t in tasks() if t["id"] == "h20-standup-summary")
    store = Documents.at(tmp_path)
    assert store.create("Standup summary, 30 December", "you",
                        markdown="## Priya\nFinished the invoice export. Blocked on the logo files.\n\n## Tom\n"
                                 "Fixed the login timeout. Not blocked.\n\n## Aisha\nStarted the pricing copy. "
                                 "Blocked on the new prices.\n")
    assert taskeval.check(task, None, tmp_path, []) == []
    assert taskeval.check(task, None, tmp_path / "none", [])
