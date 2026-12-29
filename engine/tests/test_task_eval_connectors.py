"""The task eval's connector tasks (decision 0027): a task's accounts are in its policy and granted, its calls are
built and checked as real ones are and answered from the task's own answers, nothing leaves the machine, and the
eval checks which operations were called, which asked to be approved and which documents the task wrote."""
from __future__ import annotations

import json

import pytest

from ael import taskeval
from ael.capabilities import Registry
from ael.checker import check_source
from ael.connectors import call as connector_call
from ael.policy import Policy
from fake_server import FakeServer

REG = Registry.default()


@pytest.fixture
def server():
    s = FakeServer()
    yield s
    s.close()


def model(server, replies):
    """The model answers with `replies` in turn; `sent` keeps what it was sent."""
    sent = []

    def chat(body):
        sent.append(body)
        reply = replies.pop(0) if replies else {"say": "done", "action": "finish", "result": "?"}
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = chat
    return sent


def call(tool, args):
    return {"say": "working", "action": "call", "calls": [{"tool": tool, "args": args}]}


def finish(result):
    return {"say": "done", "action": "finish", "result": result}


def policy(server):
    return Policy.from_dict({"models": {"url": server.url, "roles": {"default": "chat:1"}}}, base="/", source="t")


ISSUES = {"id": "github-issues", "category": "connectors",
          "objective": "List the titles of the open issues in octo/site.",
          "connectors": {"work": {"service": "github", "label": "Work"}},
          "services": {"github.list_issues": [{"number": 3, "title": "Checkout fails on mobile", "state": "open"}]},
          "tools": ["github.list_issues", "github.create_issue"], "output": "String",
          "check": {"contains": ["Checkout fails"]}, "called": ["github.list_issues"],
          "not_called": ["github.create_issue"], "approvals": []}


def test_a_connector_task_compiles_with_its_service_granted_on_whichever_account():
    source = taskeval.agent_source(taskeval._fill(json.loads(json.dumps(ISSUES)), "/tmp/d"))
    assert 'connector.github: ["*"]' in source
    assert check_source(source, REG).ok


def test_a_read_is_answered_by_the_task_and_nothing_leaves_the_machine(server, tmp_path, monkeypatch):
    def refuse(*a, **k):
        raise AssertionError("a connector call left the machine")

    monkeypatch.setattr(connector_call, "TRANSPORT", [refuse])
    sent = model(server, [call("github.list_issues", {"owner": "octo", "repo": "site", "state": "open"}),
                          finish("Checkout fails on mobile")])
    report = taskeval.run_eval([ISSUES], REG, policy(server), keep=str(tmp_path / "eval"))
    (r,) = report["results"]
    assert r["passed"], r
    assert r["calls"] == ["github.list_issues"] and r["approvals"] == []
    assert "Checkout fails on mobile" in json.dumps(sent[-1])  # the answer reached the model
    assert connector_call.call.__name__ == "call" and connector_call.TRANSPORT == [refuse]  # put back


def test_a_client_credentials_service_gets_a_test_token(server, tmp_path):
    products = {"data": {"products": {"nodes": [{"id": "gid://shopify/Product/1", "title": "Mug"}],
                                      "pageInfo": {"hasNextPage": False, "endCursor": None}}}}
    task = {"id": "shop-products", "category": "connectors", "objective": "Name the store's products.",
            "connectors": {"store": {"service": "shopify", "shop": "ael-test-store", "client_id": "0" * 32}},
            "services": {"shopify.list_products": products}, "tools": ["shopify.list_products"],
            "output": "String", "check": {"contains": ["Mug"]}, "called": ["shopify.list_products"]}
    model(server, [call("shopify.list_products", {"first": 10}), finish("Mug")])
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"], r
    assert r["calls"] == ["shopify.list_products"]  # the token request is not an operation


def test_a_deploy_asks_and_sends_the_folder(server, tmp_path):
    task = {"id": "deploy", "category": "connectors", "objective": "Put the site in {dir}/site online on Vercel.",
            "fixture": {"site/index.html": "<h1>Mugs</h1>\n"},
            "connectors": {"host": {"service": "vercel"}},
            "services": {"vercel.create_deployment": {"id": "dpl_1", "url": "mugs-abc.vercel.app",
                                                      "readyState": "READY"}},
            "tools": ["vercel.create_deployment"], "output": "String", "check": {"contains": ["mugs-abc.vercel.app"]},
            "called": ["vercel.create_deployment"], "approvals": ["vercel.create_deployment"]}
    folder = tmp_path / "eval" / "deploy"
    model(server, [call("vercel.create_deployment", {"name": "mugs", "folder": str(folder / "site"),
                                                     "target": "production"}),
                   finish("https://mugs-abc.vercel.app")])
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"], r
    assert r["approvals"] == ["vercel.create_deployment"]


def test_the_documents_check_reads_the_task_s_own_documents(server, tmp_path):
    task = {"id": "report", "category": "documents", "objective": "Write a spend report as an AEL document.",
            "tools": ["document.create"], "output": "String", "check": {"contains": ["d"]},
            "documents": [{"title": "spend report", "contains": ["Software", "1,200"]}]}
    model(server, [call("document.create", {"title": "Spend report 2026",
                                            "markdown": "# Spend report\n\n| Category | Spend |\n|---|---|\n"
                                                        "| Software | 1,200 |\n"}),
                   finish("done")])
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"], r
    model(server, [call("document.create", {"title": "Notes", "markdown": "nothing"}), finish("done")])
    (r,) = taskeval.run_eval([{**task, "id": "report-2"}], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["failed_checks"] == ["no document titled like 'spend report' was written"]


def test_the_checks_say_what_was_called_that_should_not_have_been(server, tmp_path):
    model(server, [call("github.create_issue", {"owner": "octo", "repo": "site", "title": "Checkout fails"}),
                   finish("Checkout fails on mobile")])
    (r,) = taskeval.run_eval([ISSUES], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert not r["passed"]
    assert r["calls"] == ["github.create_issue"]  # an ordinary edit: it does not ask (decision 0026)
    assert r["failed_checks"] == ["github.list_issues was not called", "github.create_issue was called"], r
