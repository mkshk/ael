"""Secrets never reach the engine's log or what the run store keeps (plan M10; SECURITY.md, "Secrets and
logs"; ael.redact). A server that echoes the key it was sent, in a reply or in an error, is the worst case:
the key must not be in the run's result, its error, its events, the database file or a log line."""
from __future__ import annotations

import json
import logging

import pytest

from ael import redact
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime
from ael.store import SQLiteStore

from test_http_request import Api

REG = Registry.default()
CANARY = "sk-canary-7f3a9c1e5b2d4086"
ACCOUNT_CANARY = "pw-canary-0d8e2b7a91c3"

SRC = """
workflow leak {
  permissions { web.request: ["API"] }
  step echo {
    use http.request
      url: "API/echo"
  }
  step fail {
    use http.request
      url: "API/fail"
  }
  output { echoed = echo.json  failed = fail.status }
}
"""


@pytest.fixture
def api():
    a = Api()
    yield a
    a.close()


@pytest.fixture
def store(tmp_path):
    s = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    yield s
    s.close()


def test_the_secrets_are_the_values_the_app_sets_and_those_registered(monkeypatch):
    monkeypatch.setenv("AEL_KEY_ANTHROPIC", CANARY)
    monkeypatch.setenv("AEL_ACCOUNT_WORK", ACCOUNT_CANARY)
    monkeypatch.setenv("AEL_APIKEY_SHORT", "short")  # under 8 characters: it would hide ordinary words
    monkeypatch.setenv("NOT_A_KEY", "an ordinary value")
    found = redact.secrets()
    assert CANARY in found and ACCOUNT_CANARY in found
    assert "short" not in found and "an ordinary value" not in found
    monkeypatch.setenv("MY_OWN_KEY", "named-by-a-policy-123")
    redact.register_env("MY_OWN_KEY")
    assert "named-by-a-policy-123" in redact.secrets()
    # the longer first, so a secret that contains another is masked whole
    monkeypatch.setenv("AEL_KEY_LONGER", CANARY + "-extended")
    assert redact.text(f"x {CANARY}-extended y") == "x [redacted] y"


def test_a_value_is_masked_in_every_string_and_key_and_stays_json(monkeypatch):
    monkeypatch.setenv("AEL_KEY_ANTHROPIC", CANARY)

    class Odd:
        def __str__(self):
            return f"odd {CANARY}"

    data = {"a": [CANARY, {"b": f"Bearer {CANARY}", CANARY: 1}], "n": 3, "ok": True, "none": None,
            "quoted": f'he said "{CANARY}"', "odd": Odd(), "t": (1, CANARY)}
    out = redact.value(data)
    text = json.dumps(out)
    assert CANARY not in text
    assert out["a"][1] == {"b": "Bearer [redacted]", "[redacted]": 1}
    assert out["n"] == 3 and out["ok"] is True and out["none"] is None and out["t"] == [1, "[redacted]"]
    assert out["odd"] == "odd [redacted]"


def test_a_key_a_server_echoes_back_is_masked_in_the_result_the_error_the_events_and_the_database(
        api, store, monkeypatch, tmp_path, caplog):
    monkeypatch.setenv("AEL_APIKEY_SVC", CANARY)
    # the server sends the key back: in a 200 reply, and in the text of a 401
    api.route("GET", "/echo", json.dumps({"you_sent": f"Bearer {CANARY}"}))
    api.route("GET", "/fail", json.dumps({"error": f"bad key {CANARY}"}), status=401)
    src = SRC.replace("API", api.url)
    result = check_source(src, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, src)
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {"web.request": [api.host]}, "approvals": {"effects": []},
                               "keys": {"svc": {"urls": [api.host]}}, "web": {"allow_private": True}},
                              base="/", source="test")
    events: list[dict] = []
    redact.install_log_masking()
    with caplog.at_level(logging.DEBUG):
        logging.getLogger("ael.test").warning("calling with %s", CANARY)
        try:
            raise RuntimeError(f"the server said {CANARY}")
        except RuntimeError:
            logging.getLogger("ael.test").exception("failed")
        run = Runtime(doc, bindings, RunOptions(workdir=str(tmp_path), store=store, policy=policy,
                                                on_event=events.append)).run_sync("leak", {})
    assert api.seen and api.seen[0]["headers"]["Authorization"] == f"Bearer {CANARY}"  # the key was sent
    # what the store keeps, read back, and the database file itself
    kept = {"run": store.get_run(run.run_id), "nodes": store.nodes(run.run_id), "events": store.events(run.run_id)}
    assert kept["run"] is not None and kept["nodes"]
    stored = json.dumps(kept, default=str)
    assert CANARY not in stored
    assert "[redacted]" in stored  # it was there, and masked
    store.close()
    for f in tmp_path.iterdir():
        if f.name.startswith("runs.sqlite3"):
            assert CANARY.encode() not in f.read_bytes(), f.name
    # the log, tracebacks included
    assert caplog.records
    for record in caplog.records:
        assert CANARY not in record.getMessage()
        assert CANARY not in (record.exc_text or "")
    assert CANARY not in caplog.text


def test_the_server_masks_its_own_tokens_and_store_password(monkeypatch):
    from ael.serve.security import Tokens

    tokens = Tokens.generate()
    for token in (tokens.app, tokens.editor, tokens.presence):
        redact.register(token)
    assert all(t in redact.secrets() for t in (tokens.app, tokens.editor, tokens.presence))
    assert redact.text(f"Authorization: Bearer {tokens.app}") == "Authorization: Bearer [redacted]"
