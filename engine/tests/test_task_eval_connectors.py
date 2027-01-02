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


DEPLOY = {"id": "deploy", "category": "connectors", "objective": "Put the site in {dir}/site online on Vercel.",
          "fixture": {"site/index.html": "<h1>Mugs</h1>\n"},
          "connectors": {"host": {"service": "vercel"}},
          "services": {"vercel.create_deployment": {"id": "dpl_1", "url": "mugs-abc.vercel.app", "readyState": "READY"}},
          "pages": {"https://mugs-abc.vercel.app": "<html><title>Mugs</title><h1>Mugs</h1></html>"},
          "grants": {"web.fetch": ["*.vercel.app"]},
          "tools": ["vercel.create_deployment", "web.fetch"], "output": "String", "check": {"contains": ["Mugs"]},
          "called": ["vercel.create_deployment"], "approvals": ["vercel.create_deployment"],
          "sent": {"vercel.create_deployment": ['"file": "index.html"', '"target": "production"']}}


def test_a_deploy_asks_sends_the_folder_and_its_page_is_the_task_s(server, tmp_path, monkeypatch):
    from ael import web

    def refuse(*a, **k):
        raise AssertionError("a page was fetched from the web")

    monkeypatch.setattr(web, "request", refuse)
    folder = tmp_path / "eval" / "deploy"
    sent = model(server, [call("vercel.create_deployment", {"name": "mugs", "folder": str(folder / "site"),
                                                            "target": "production"}),
                          call("web.fetch", {"url": "https://mugs-abc.vercel.app"}),
                          call("web.fetch", {"url": "https://example.com/"}),  # not granted
                          finish("Mugs")])
    (r,) = taskeval.run_eval([DEPLOY], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"], r
    assert r["approvals"] == ["vercel.create_deployment"]
    told = json.dumps([m["messages"][-1]["content"] for m in sent])
    assert '\\"title\\": \\"Mugs\\"' in told  # the task's page
    assert "needs web.fetch on https://example.com/, which is not granted (granted: *.vercel.app)" in told
    assert 'web.fetch: ["*.vercel.app"]' in r["source"]
    assert web.fetch.__name__ == "fetch" and web.fetch.__module__ == "ael.web"  # put back


def test_a_deploy_that_did_not_ask_and_a_file_that_was_not_written_fail(server, tmp_path):
    task = {**DEPLOY, "id": "no-deploy", "approvals": ["vercel.create_deployment"], "files": [{"path": "out/*.pdf"}]}
    model(server, [finish("Mugs"), finish("Mugs")])  # again after it is told it called no tool
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["failed_checks"] == ["out/*.pdf was not written", "vercel.create_deployment was not called",
                                  "vercel.create_deployment did not ask to be approved"], r


def test_a_deploy_of_one_empty_file_does_not_pass_for_the_site(server, tmp_path):
    # the local model, refused a file as the folder, deployed one empty file with no target (decision 0027)
    model(server, [call("vercel.create_deployment", {"name": "mugs", "files": [{"data": "", "encoding": "utf8"}]}),
                   finish("Mugs")])
    (r,) = taskeval.run_eval([{**DEPLOY, "id": "empty"}], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["calls"] == ["vercel.create_deployment"] and r["approvals"] == ["vercel.create_deployment"]
    assert r["failed_checks"] == ['no vercel.create_deployment call sent "file": "index.html", "target": "production"']


def test_a_folder_request_is_answered_by_what_it_asks_for():
    ask = taskeval._asker({"answers": {"human.request_folder+code": "{dir}/site", "human.request_folder": "{dir}/out"}},
                          "/t")
    folder = {"capability": "human.request_folder"}
    assert ask({**folder, "args": {"purpose": "the site", "code": True}}) == {"answer": "/t/site"}
    assert ask({**folder, "args": {"purpose": "where to save it", "write": True}}) == {"answer": "/t/out"}
    assert ask({**folder, "args": {}}) == {"answer": "/t/out"}
    assert ask({"capability": "human.ask", "args": {}})["decline"] is True


def test_a_scripted_choice_picks_the_option_that_holds_it():
    ask = taskeval._asker({"answers": {"human.choose": "Brightline"}}, "/t")
    choose = {"capability": "human.choose"}
    worded = ["Brightline Signs (1,480 GBP)", "Oakmark Print (1,325 GBP)"]
    assert ask({**choose, "args": {"options": worded}}) == {"answer": "Brightline Signs (1,480 GBP)"}
    assert ask({**choose, "args": {"options": ["brightline", "oakmark"]}}) == {"answer": "brightline"}
    # none holds it, or two do: the answer as written, which the question refuses
    assert ask({**choose, "args": {"options": ["the first", "the second"]}}) == {"answer": "Brightline"}
    assert ask({**choose, "args": {"options": ["Brightline A", "Brightline B"]}}) == {"answer": "Brightline"}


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


def test_the_eval_never_approves_a_command_on_this_computer():
    asked = []
    host = {"capability": "terminal.run@1", "preview": {"kind": "command", "command": "npm install", "where": "host"}}
    assert taskeval.approve(host, asked) is False
    assert taskeval.approve({**host, "preview": {"kind": "command", "command": "ls"}}, asked) is False  # where unknown
    boxed = {**host, "preview": {"kind": "command", "command": "ls", "where": "container node:22"}}
    assert taskeval.approve(boxed, asked) is True
    assert taskeval.approve({"capability": "vercel.create_deployment@1"}, asked) is True
    assert asked == ["terminal.run"] * 3 + ["vercel.create_deployment"]


def test_a_file_glob_passes_on_the_file_that_has_what_it_should(tmp_path):
    # a project's template index.html sorted before the one the model wrote with the products (decision 0027)
    for where, text in (("site/a-template/public", "<h1>Hello</h1>"), ("site/public", "<h1>Teapot</h1>")):
        (tmp_path / where).mkdir(parents=True)
        (tmp_path / where / "index.html").write_text(text)
    task = {"files": [{"path": "site/**/index.html", "contains": ["teapot"]}]}
    assert taskeval.check(task, "done", tmp_path, []) == []
    assert taskeval.check({"files": [{"path": "site/**/index.html", "contains": ["mug"]}]}, "done", tmp_path,
                          []) == ["site/**/index.html lacks mug"]


def test_an_operation_is_answered_anew_once_another_was_called(server, tmp_path):
    """services_after (decision 0030): the invoice fetched after it was sent says so, as the service would. With no
    answer for the fetch, the 404 sent the agent's right finish back through the review in M20's eval."""
    task = next(t for t in taskeval.load_tasks() if t["id"] == "conn-qbo-send-invoice")
    sent = model(server, [call("quickbooks.get_invoice", {"id": "1037"}), call("quickbooks.send_invoice", {"id": "1037"}),
                          call("quickbooks.get_invoice", {"id": "1037"}), finish("EmailSent")])
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"], r
    assert r["calls"] == ["quickbooks.get_invoice", "quickbooks.send_invoice", "quickbooks.get_invoice"]
    told = [json.dumps(b) for b in sent]
    assert "NeedToSend" in told[1] and "accounts@example.com" in told[1]  # before the send
    assert "EmailSent" in told[3].rsplit("EmailStatus", 1)[-1][:40]  # the latest fetch, after it


def test_the_plan_card_s_question_is_answered_as_the_task_says(server, tmp_path, monkeypatch):
    # decision 0031: a file after "in" that is there already: the plan card asks whether to read it or write to it
    from ael.planner import blocks
    from ael.planner.planner import DraftResult

    drafted = []
    source = taskeval.agent_source({"objective": "Say done.", "tools": [], "output": "String"})

    def draft(task, registry, models, **kw):
        drafted.append(task)
        result = DraftResult(task, True, source)
        if "\n\nContext:\n" not in task:
            result.question = {"text": "notes.md is there already.", "path": "/p/notes.md", "options": [
                {"label": "Read notes.md", "clarify": "READ IT"}, {"label": "Write to notes.md", "clarify": "WRITE IT"}]}
        return result

    monkeypatch.setattr(blocks, "draft_blocks", draft)
    task = {"id": "which", "category": "heldout", "draft": True, "objective": "List the problems in {dir}/notes.md.",
            "answers": {"plan": "Write"}, "check": {"contains": ["done"]}}
    model(server, [finish("done")])
    (r,) = taskeval.run_eval([task], REG, policy(server), keep=str(tmp_path / "eval"))["results"]
    assert r["passed"] and r["asked"] == ["plan"], r
    assert drafted[1].endswith("notes.md.\n\nContext:\nWRITE IT")
    drafted.clear()  # no answer for it: the plan as drafted
    model(server, [finish("done")])
    (r,) = taskeval.run_eval([{**task, "id": "which-2", "answers": {}}], REG, policy(server),
                             keep=str(tmp_path / "eval2"))["results"]
    assert r["passed"] and r["asked"] == [] and len(drafted) == 1
