"""`/v1/connectors`: the services, the accounts the policy connects, their secrets and the Test button."""
from __future__ import annotations

import json

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from test_serve import serve  # noqa: E402,F401  (serve is a fixture)

from ael.connectors import call as connector_call  # noqa: E402
from ael.connectors.accounts import env_name  # noqa: E402

POLICY = """\
[connectors.work-github]
service = "github"
label = "Work"

[connectors.shop]
service = "woocommerce"
site = "shop.example.com"
consumer_key = "ck_0000000000000000000000000000000000000000"

[permissions]
"connector.github" = ["*"]
"""
TOKEN = "github_pat_" + "a1" * 20


@pytest.fixture
def clean_env(monkeypatch):
    for account, field in (("work-github", "token"), ("shop", "consumer_secret")):
        monkeypatch.delenv(env_name(account, field), raising=False)


def test_the_services_and_accounts_are_listed_without_secrets(serve, clean_env):
    client = serve(POLICY)
    assert client.request("GET", "/v1/connectors", token="editor")[0] == 403
    status, _, data = client.get("/v1/connectors")
    assert status == 200
    by_name = {s["service"]: s for s in data["services"]}
    assert len(by_name) >= 29 and by_name["github"]["auth"] == "header" and by_name["github"]["operations"] > 30
    assert by_name["dropbox"]["oauth"]["pkce"] is True and by_name["dropbox"]["fields"] == []
    accounts = {a["name"]: a for a in data["accounts"]}
    assert accounts["work-github"]["secrets"] == {"token": False} and accounts["work-github"]["missing"] == ["token"]
    assert accounts["work-github"]["label"] == "Work" and accounts["work-github"]["grant"] == "connector.github"
    assert accounts["shop"]["settings"]["site"] == "shop.example.com" and accounts["shop"]["missing"] == ["consumer_secret"]


def test_a_secret_reaches_the_running_engine_with_presence_only(serve, clean_env):
    client = serve(POLICY)
    url = "/v1/connectors/work-github/secrets/token"
    assert client.request("PUT", url, {"value": TOKEN})[2]["error"]["code"] == "presence_required"
    assert client.request("PUT", url, {"value": TOKEN}, token="editor", presence=True)[0] == 403
    assert client.request("PUT", "/v1/connectors/nobody/secrets/token", {"value": TOKEN}, presence=True)[0] == 404
    assert client.request("PUT", "/v1/connectors/work-github/secrets/label", {"value": "x"}, presence=True)[0] == 400
    status, _, refused = client.request("PUT", url, {"value": "not-a-token"}, presence=True)
    assert status == 400 and "not-a-token" not in json.dumps(refused)  # a secret is not echoed, even a wrong one
    assert client.request("PUT", url, {"value": "a\nb"}, presence=True)[0] == 400
    status, _, saved = client.request("PUT", url, {"value": TOKEN}, presence=True)
    assert status == 200 and saved == {"account": "work-github", "field": "token", "set": True}
    listed = json.dumps(client.get("/v1/connectors")[2])
    assert TOKEN not in listed and '"secrets": {"token": true}' in listed
    status, _, gone = client.request("DELETE", url, presence=True)
    assert status == 200 and gone["set"] is False
    assert '"secrets": {"token": false}' in json.dumps(client.get("/v1/connectors")[2])


def test_the_test_button_runs_the_services_check(serve, clean_env, monkeypatch):
    client = serve(POLICY)
    assert client.request("POST", "/v1/connectors/work-github/test")[2]["error"]["code"] == "presence_required"
    status, _, early = client.request("POST", "/v1/connectors/work-github/test", presence=True)
    assert status == 200 and early["ok"] is False and early["error"]["type"] == "ConnectorNotReady"
    client.request("PUT", "/v1/connectors/work-github/secrets/token", {"value": TOKEN}, presence=True)
    seen = []

    def answering(status_code, payload):
        def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
            seen.append((method, url, (headers or {}).get("Authorization")))
            return status_code, {"content-type": "application/json"}, json.dumps(payload).encode(), False
        return transport

    monkeypatch.setattr(connector_call, "TRANSPORT", [answering(200, {"login": "octocat", "id": 1})])
    status, _, ok = client.request("POST", "/v1/connectors/work-github/test", presence=True)
    assert status == 200 and ok == {"account": "work-github", "ok": True, "operation": "get_me"}
    assert seen[-1] == ("GET", "https://api.github.com/user", f"Bearer {TOKEN}")
    monkeypatch.setattr(connector_call, "TRANSPORT", [answering(401, {"message": "Bad credentials"})])
    status, _, refused = client.request("POST", "/v1/connectors/work-github/test", presence=True)
    assert refused["ok"] is False and refused["error"]["type"] == "ConnectorRefused"
    assert TOKEN not in json.dumps(refused)
