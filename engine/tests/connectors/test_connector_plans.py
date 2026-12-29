"""A task the block planner plans with a connector's tools (decision 0026), as the local model writes it.

On the owner's Mac the model named the tools by their scope (`connector.github.*`) and the plan failed with E0244;
on the dev box every draft granted `connector.github` on the repository (`["octo/site"]`), which grants no account,
so the first call would have been refused. for_connectors() makes the outline what it meant, the checker says what is
wrong when it is not, and the plan then runs: the agent lists the issues through the person's account.
"""
from __future__ import annotations

import json

import pytest

from ael.capabilities import Registry
from ael.checker import check_source
from ael.connectors import call as connector_call
from ael.connectors.accounts import by_service, parse_accounts
from ael.connectors.spec import as_tool
from ael.ir import lower
from ael.planner.blocks import for_connectors, render, system_prompt
from ael.planner.prompt import system_prompt as workflow_prompt
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime
from fake_server import FakeServer

REG = Registry.default()
TOKEN = "ghp_planTest00000000000000000000000000000"

# The outline the owner's plan came from, in the shape the 9B model writes: the scope as the tool pattern, the
# repository as the grant's resource.
OUTLINE = {
    "name": "use_cases",
    "inputs": [],
    "permissions": [{"scope": "connector.github", "resources": ["octo/site"]}],
    "blocks": [{"name": "FetchUseCases", "objective": "List the open issues of octo/site and the use cases they describe.",
                "tools": ["connector.github.*"], "after": [], "output": "String"}],
}


def errors(source):
    result = check_source(source, REG)
    return [(d.code, d.message, d.hint) for d in result.diagnostics.errors]


def test_a_tool_named_by_its_scope_is_the_tool():
    assert as_tool("connector.github.*") == "github.*"
    assert as_tool("connector.github") == "github.*"
    assert as_tool("connector.github.list_issues") == "github.list_issues"
    assert as_tool("connector.nosuchservice.*") is None and as_tool("github.*") is None
    assert as_tool("filesystem.read") is None


def test_a_block_with_no_tools_gets_those_of_the_connected_service_it_names():
    # a 9B model planned "Query QuickBooks for financial data" with no tools, and its agent gave up (decision 0027)
    outline = {"blocks": [{"name": "get_financials", "objective": "Query QuickBooks for financial data", "after": []},
                          {"name": "write", "objective": "Write the QuickBooks report", "tools": ["document.create"],
                           "after": ["get_financials"]},
                          {"name": "stripe_payouts", "objective": "List the payouts", "tools": []}]}
    fixed = for_connectors(outline, {"quickbooks": ["books"], "shopify": ["shop"]}, "look at my financials")
    first, second, third = fixed["blocks"]
    assert first["tools"] and all(t.startswith("quickbooks.") for t in first["tools"]) and first["search"] is True
    assert second["tools"] == ["document.create"]  # a block with tools keeps its own
    assert third["tools"] == []  # Stripe is not connected
    assert fixed["permissions"] == [{"scope": "connector.quickbooks", "resources": ["*"]}]
    assert for_connectors(outline)["blocks"][0].get("tools") is None  # without the accounts nothing is known


def test_the_outline_is_made_what_the_model_meant():
    fixed = for_connectors(OUTLINE, {"github": ["work"]})
    # the pattern is the service's tools its objective speaks of, reads first, at most six; search finds the rest
    assert fixed["blocks"][0]["tools"] == ["github.list_issues", "github.list_issue_comments", "github.get_issue",
                                           "github.search_issues", "github.list_my_repos", "github.list_branches"]
    assert fixed["blocks"][0]["search"] is True
    assert fixed["permissions"] == [{"scope": "connector.github", "resources": ["*"]}]
    assert OUTLINE["blocks"][0]["tools"] == ["connector.github.*"]  # the model's outline is left as it was
    named = dict(OUTLINE, permissions=[{"scope": "connector.github", "resources": ["work", "octo/site", '"home"']}])
    assert for_connectors(named, {"github": ["home", "work"]})["permissions"][0]["resources"] == ["work", "home"]
    # without the policy's accounts, a name in an account name's form stays
    assert for_connectors(named)["permissions"][0]["resources"] == ["work", "home"]
    # a block that uses a service's tools in a task that grants it nothing: the task asks for that service
    bare = dict(OUTLINE, permissions=[{"scope": "filesystem.write", "resources": ["out"]}])
    assert for_connectors(bare, {})["permissions"] == [{"scope": "filesystem.write", "resources": ["out"]},
                                                       {"scope": "connector.github", "resources": ["*"]}]
    # nothing else changes
    files = {"name": "t", "inputs": [], "permissions": [{"scope": "filesystem.read", "resources": ["input.dir"]}],
             "blocks": [{"name": "a", "objective": "x", "tools": ["filesystem.*"], "after": [], "output": "String"}]}
    assert for_connectors(files, {"github": ["work"]}) == files
    # tools the model named stay, in its order, and no search is added when they are all there is
    named = dict(OUTLINE, blocks=[dict(OUTLINE["blocks"][0], tools=["filesystem.read", "github.get_issue",
                                                                     "github.list_issues"])])
    block = for_connectors(named, {"github": ["work"]})["blocks"][0]
    assert block["tools"] == ["filesystem.read", "github.get_issue", "github.list_issues"] and "search" not in block
    # a change is offered first only when the request asks for one
    opened = dict(OUTLINE, blocks=[dict(OUTLINE["blocks"][0], objective="Open an issue about the checkout bug")])
    assert for_connectors(opened, {"github": ["work"]})["blocks"][0]["tools"][0] == "github.create_issue"


def test_the_owners_plan_compiles_once_made_what_it_meant():
    as_written = render(OUTLINE, REG)
    found = errors(as_written)
    # the pattern names no tool: said first, with the name it should have, not "must declare its permissions"
    assert found[0][0] == "E0245" and "connector.github.*" in found[0][1]
    assert "write github.*" in found[0][2] and "connector.github is the permission they need" in found[0][2]
    assert "E0244" not in [code for code, _, _ in found]
    source = render(for_connectors(OUTLINE, {"github": ["work"]}), REG)
    assert errors(source) == []
    assert "tools: [github.list_issues, github.list_issue_comments, github.get_issue, github.search_issues, " \
        "github.list_my_repos, github.list_branches, search]" in source
    assert 'permissions { connector.github: ["*"] }' in source


def test_the_checker_says_what_a_connector_grant_takes():
    src = """workflow w {
  permissions { connector.github: ["octo/site"] }
  step issues { use github.list_issues  owner: "octo"  repo: "site" }
  output { n = len(issues) }
}"""
    (code, message, hint), = errors(src)
    assert code == "E0308" and "'octo/site' is not an account name" in message
    assert 'connector.github: ["*"]' in hint
    assert errors(src.replace('"octo/site"', '"*"')) == []
    assert errors(src.replace('"octo/site"', '"work"')) == []
    (code, _, hint), = errors(src.replace('"octo/site"', '"*"').replace("use github.list_issues",
                                                                         "use connector.github.list_issues"))
    assert code == "E0301" and hint == "a connector's tools are named after the service: github.list_issues"
    agent = """agent a {
  model: agent
  objective: "List the issues"
  tools: [github.*]
  output: String
}
workflow w {
  permissions { connector.github: ["*"] }
  step s { use agent.a }
  output { r = s }
}"""
    (code, _, hint), = errors(agent)
    assert code == "E0244" and hint == "add `permissions { connector.github: [...] }` to the agent"


def test_the_prompts_say_how_tools_and_grants_are_named():
    accounts = by_service(parse_accounts({"work": {"service": "github"}, "home": {"service": "github"}}, "t"))
    assert accounts == {"github": ["home", "work"]}
    text = system_prompt(REG, "List the open issues in my GitHub repository octo/site", None, accounts)
    assert "A service's tools are named after the service (github." in text
    assert 'github: "home", "work", or ["*"] for whichever the person connected' in text
    assert "never in `permissions`" in text
    assert 'resources are the person\'s accounts there: ["*"]' in system_prompt(REG, "Open issues on GitHub")
    assert "A service's tools" not in system_prompt(REG, "Summarize the PDFs in my folder")
    assert "A connector scope (connector.github)" in workflow_prompt(REG, "List my GitHub issues")
    assert "A connector scope" not in workflow_prompt(REG, "Summarize the PDFs in my folder")


@pytest.fixture
def server():
    s = FakeServer()
    yield s
    s.close()


def test_the_plan_runs_and_lists_the_issues_through_the_account(server, tmp_path, monkeypatch):
    replies = [
        {"say": "listing", "action": "call",
         "calls": [{"tool": "github.list_issues", "args": {"owner": "octo", "repo": "site", "state": "open"}}]},
        {"say": "done", "action": "finish", "result": "1 open issue: Checkout fails on mobile"},
    ]
    sent = []

    def chat(body):
        reply = replies.pop(0) if replies else {"say": "done", "action": "finish", "result": "?"}
        sent.append(body)
        return 200, {"model": body["model"], "message": {"role": "assistant", "content": json.dumps(reply)},
                     "done_reason": "stop", "prompt_eval_count": 10, "eval_count": 5}

    server.routes["/api/chat"] = chat
    calls = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        calls.append((method, url, (headers or {}).get("Authorization")))
        answer = [{"number": 3, "title": "Checkout fails on mobile", "state": "open"}]
        return 200, {"content-type": "application/json"}, json.dumps(answer).encode(), False

    monkeypatch.setattr(connector_call, "TRANSPORT", [transport])
    monkeypatch.setenv("AEL_CONNECTOR_WORK__TOKEN", TOKEN)
    pol = Policy.from_dict({"permissions": {"connector.github": ["work"]},
                            "connectors": {"work": {"service": "github", "label": "Work"}},
                            "models": {"url": server.url, "roles": {"default": "chat:1"}}}, base=str(tmp_path))
    source = render(for_connectors(OUTLINE, by_service(pol.connectors)), REG)
    result = check_source(source, REG)
    assert result.ok, result.diagnostics
    doc = lower(result, source, "plan.ael")
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    run = Runtime(doc, bindings, RunOptions(policy=pol, workdir=str(tmp_path))).run_sync("use_cases", {})
    assert run.status == "succeeded", run.error
    assert run.outputs["result"] == "1 open issue: Checkout fails on mobile"
    assert calls == [("GET", "https://api.github.com/repos/octo/site/issues?state=open", f"Bearer {TOKEN}")]
    assert TOKEN not in json.dumps(sent)
