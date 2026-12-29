"""Which connector operations ask, and what the person sees when one does (decision 0026, item 1): an ordinary change
runs freely once the service is granted; a merge waits, and its card shows the account and the request exactly as it
would go out, without its credentials."""
from __future__ import annotations

import asyncio
import json

from ael.capabilities import Registry
from ael.checker import check_source
from ael.connectors import call as connector_call
from ael.ir import lower
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime

REG = Registry.default()
TOKEN = "ghp_approvalTest000000000000000000000000"

SOURCE = """workflow ship {
  permissions { connector.github: ["work"] }
  step issue {
    use github.create_issue
      owner: "octo"
      repo: "site"
      title: "Release notes"
  }
  step merged {
    use github.merge_pull_request
      owner: "octo"
      repo: "site"
      pull_number: 7
      merge_method: "squash"
    after: [issue]
  }
  output { number = issue.number }
}"""


def test_a_change_runs_freely_and_a_merge_shows_its_request(tmp_path, monkeypatch):
    monkeypatch.setenv("AEL_CONNECTOR_WORK__TOKEN", TOKEN)
    sent = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        sent.append((method, url, (headers or {}).get("Authorization")))
        answer = {"number": 12} if method == "POST" else {"merged": True, "sha": "6dcb09b"}
        return 200, {"content-type": "application/json"}, json.dumps(answer).encode(), False

    monkeypatch.setattr(connector_call, "TRANSPORT", [transport])
    pol = Policy.from_dict({"permissions": {"connector.github": ["work"]},
                            "connectors": {"work": {"service": "github", "label": "Work"}}}, base=str(tmp_path))
    result = check_source(SOURCE, REG)
    assert result.ok, result.diagnostics
    doc = lower(result, SOURCE, "ship.ael")

    def run(approver):
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        return asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, approver=approver, workdir=str(tmp_path)))
                           .run("ship", {}))

    asked = []
    refused = run(lambda request: asked.append(request) or False)
    assert refused.status == "failed" and refused.error["type"] == "ApprovalDenied"
    assert [r["capability"].split("@")[0] for r in asked] == ["github.merge_pull_request"]  # not create_issue
    assert sent == [("POST", "https://api.github.com/repos/octo/site/issues", f"Bearer {TOKEN}")]
    preview = asked[0]["preview"]
    assert preview == {
        "kind": "connector", "service": "github", "title": "GitHub", "account": "work", "label": "Work",
        "operation": "merge_pull_request", "operation_title": "Merge a pull request", "effect": "external",
        "method": "PUT", "url": "https://api.github.com/repos/octo/site/pulls/7/merge",
        "body": json.dumps({"merge_method": "squash"}, indent=2)}
    assert TOKEN not in json.dumps(asked)
    sent.clear()
    done = run(lambda request: True)
    assert done.status == "succeeded" and done.outputs["number"] == 12
    assert [s[:2] for s in sent] == [("POST", "https://api.github.com/repos/octo/site/issues"),
                                     ("PUT", "https://api.github.com/repos/octo/site/pulls/7/merge")]
