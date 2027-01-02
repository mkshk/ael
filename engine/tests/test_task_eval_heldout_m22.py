"""M22's held-out tasks (decision 0031): well formed, their checks pass a right answer and fail an empty one, and
each service's answer comes back through its operation as a real one would.

The tasks are frozen: written before the accuracy work, so that it is measured on tasks it was not tuned on. These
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

HELDOUT = str(resources.files("ael").joinpath("task_eval_heldout_m22.json"))
EARLIER = [str(resources.files("ael").joinpath(f))
           for f in ("task_eval_heldout.json", "task_eval_heldout_m20.json", "task_eval_heldout_m21.json")]

# A right answer for each task: the files it writes, its result, and what it called or asked.
RIGHT = {
    "h22-mileage-claim": {"files": {"claim.md": "Total: 136.0 miles\nClaim: £61.20\n"}},
    "h22-paypal-december": {"result": 565.74, "files": {}, "calls": ["paypal.list_transactions"]},
    "h22-discord-requests": {"files": {"requests.md": "- Dark mode\n- Export orders to CSV\n"
                                                      "- A reminder before a booking starts\n"}},
    "h22-inbox-deadlines": {"files": {"deadlines.md": "- 8 January: the signed contract\n"
                                                      "- 12 January: the draft slides\n- 7 February: the VAT return\n"}},
    "h22-theatre-bus": {"files": {"friday.md": "The play starts at 19:30. The last bus that gets there in time "
                                               "leaves Market Square at 18:35 and arrives at 19:02.\n"}},
    "h22-price-rises": {"files": {"rises.md": "- Oat milk: 1.60, now 1.75\n- Coffee beans: 5.20, now 5.80\n"
                                              "- Butter: 2.10, now 2.35\n"}},
    "h22-pipedrive-big-deals": {"result": "$23,600", "files": {"big-deals.csv": "title,value\n"
                                                                             "Bluebell Florist website,6500\n"
                                                                             "Marlow Vets booking app,12000\n"
                                                                             "Quarry Gym rebrand,5100\n"}},
    "h22-gitlab-failed-pipelines": {"result": 2, "files": {"failed.md": "- 8812, 2026-12-30 11:05\n"
                                                                        "- 8807, 2026-12-26 14:33\n"}},
    "h22-ask-guests-venue": {"files": {"venue.md": "Mill Hall, 950\n"}, "asked": ["human.ask"]},
}
ARGS = {"paypal.list_transactions": {"start_date": "2026-12-01T00:00:00Z", "end_date": "2026-12-31T23:59:59Z"},
        "discord.list_channels": {"guild_id": "1180000000000000001"},
        "discord.list_messages": {"channel_id": "1180000000000000011"},
        "gitlab.list_pipelines": {"project": "acme/shop", "ref": "main"},
        "gitlab.get_project": {"project": "acme/shop"},
        "pipedrive.search_deals": {"term": "open"}}


def tasks():
    return taskeval.load_tasks(HELDOUT)


def test_ten_planned_tasks_none_of_them_in_another_set():
    held = tasks()
    assert len(held) == 10
    assert all(t["draft"] is True and t["category"] == "heldout" for t in held)
    others = {t["id"] for t in taskeval.load_tasks()} | {t["id"] for f in EARLIER for t in taskeval.load_tasks(f)}
    assert not others & {t["id"] for t in held}
    assert json.loads(Path(HELDOUT).read_text(encoding="utf-8"))["about"].startswith("M22's held-out tasks")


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


def test_the_document_task_passes_a_document_with_the_figures_asked_for(tmp_path):
    from ael.documents.store import Documents

    task = next(t for t in tasks() if t["id"] == "h22-december-sales-doc")
    store = Documents.at(tmp_path)
    assert store.create("December sales", "you",
                        markdown="## December sales\n- Total takings: £271.50\n- Most units sold: Blue mug (6)\n"
                                 "- Most money taken: Oak board (£129.00)\n")
    assert taskeval.check(task, None, tmp_path, []) == []
    assert taskeval.check(task, None, tmp_path / "none", [])
