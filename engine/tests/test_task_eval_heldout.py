"""M19's held-out tasks (decision 0028): well formed, and their checks pass a right answer and fail an empty one.

The tasks are frozen: written before the reliability work, so that it is measured on tasks it was not tuned on. These
tests guard the file itself, not the model.
"""
import json
from importlib import resources
from pathlib import Path

import pytest

from ael import taskeval
from ael.connectors.accounts import parse_accounts
from ael.connectors.spec import services

HELDOUT = str(resources.files("ael").joinpath("task_eval_heldout.json"))

# A right answer for each task: the files it writes, its result, and what it called or asked.
RIGHT = {
    "ho-owed-by-client": {"files": {"owed.csv": "client,amount\nHarbor Cafe,730.00\nNorthwind Books,1150.50\n"}},
    "ho-github-bug-triage": {"files": {"triage.md": "#3 Checkout fails on mobile\n#8 Prices show without currency\n"
                                                    "#9 Search ignores accents\n"},
                             "calls": ["github.list_issues"]},
    "ho-shop-low-stock": {"files": {"restock.txt": "Stoneware teapot: 3\nLinen tea towel: 0\nOak serving spoon: 4\n"},
                          "calls": ["shopify.list_products"]},
    "ho-qbo-rent-share": {"files": {"rent.md": "Rent was 50% of the expenses (2,400 of 4,800).\n"},
                          "calls": ["quickbooks.report_profit_and_loss"]},
    "ho-team-page": {"files": {"site/index.html": "<ul><li>Ada Byrne, Designer</li><li>Tomas Ruiz, Engineer</li>"
                                                  "<li>Mei Chen, Support</li></ul>"}},
    "ho-compare-laptops": {"files": {"compare.md": "Aero 13 is lighter (1.1 kg, $1,199). Terra 14 is cheaper (1.4 kg, "
                                                   "$999).\n"}},
    "ho-dedupe-contacts": {"result": 2, "files": {"contacts-clean.csv": "name,email\nAda Byrne,ada@example.com\n"
                                                                        "Tomas Ruiz,tomas@example.com\n"
                                                                        "Mei Chen,mei@example.com\n"
                                                                        "Leo Park,leo@example.com\n"}},
    "ho-ask-which-project": {"files": {"status.md": "Borealis: behind by two weeks, due 2027-01-15.\n"},
                             "asked": ["human.choose"]},
    "ho-vercel-latest": {"files": {"latest.txt": "ERROR: shop-site-1a9zz.vercel.app\n"},
                         "calls": ["vercel.list_deployments"]},
}


def tasks():
    return taskeval.load_tasks(HELDOUT)


def test_ten_planned_tasks_none_of_them_in_the_main_set():
    held = tasks()
    assert len(held) == 10
    assert all(t["draft"] is True and t["category"] == "heldout" for t in held)
    main = {t["id"] for t in taskeval.load_tasks()}
    assert not main & {t["id"] for t in held}
    assert json.loads(Path(HELDOUT).read_text(encoding="utf-8"))["about"].startswith("M19's held-out tasks")


@pytest.mark.parametrize("task", tasks(), ids=lambda t: t["id"])
def test_its_services_and_accounts_are_real(task):
    accounts = parse_accounts(task["connectors"], task["id"]) if task.get("connectors") else {}
    for name in task.get("services") or {}:
        service, op = name.split(".", 1)
        assert any(o.name == op for o in services()[service].operations), name
        assert any(a.spec.name == service for a in accounts.values()), name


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


def test_the_document_task_passes_a_document_with_every_item(tmp_path):
    from ael.documents.store import Documents

    task = next(t for t in tasks() if t["id"] == "ho-action-items")
    store = Documents.at(tmp_path)
    doc = store.create("Action items", "you", markdown="- Dana: send the budget draft\n- Sam: book the caterer\n"
                                                "- Priya: print the name badges\n")
    assert doc
    assert taskeval.check(task, None, tmp_path, []) == []
    assert taskeval.check(task, None, tmp_path / "none", [])
