"""Every connector's read operations, played back from recorded calls (ael.connectors.replay).

A recording's request is what AEL sent when it was made; replaying checks that AEL still sends that request (method,
address, body), with the account's credentials, and reads the recorded answer. Where each answer came from is in
the recording (sandbox, spec-example, spec-schema, docs); engine/connectors/recordings.py makes them.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from ael.connectors import call as connector_call
from ael.connectors import replay, spec
from ael.connectors.accounts import Account
from ael.runtime.errors import CapabilityError
from ael.policy import Policy

HERE = Path(__file__).resolve().parent / "recordings"
SERVICES = spec.services()


def recording(service: str) -> dict:
    path = HERE / f"{service}.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"calls": []}


def account(rec: dict, service: str) -> Account:
    settings = (rec.get("account") or {}).get("settings") or {}
    return Account("test", service, tuple(sorted(settings.items())))


def auth_header(svc: spec.Service) -> str:
    kind = svc.auth["kind"]
    return "" if kind == "none" else "Authorization" if kind == "basic" else svc.auth.get("header", "Authorization")


def play(svc: spec.Service, acct: Account, entry: dict, answer: dict | None = None):
    op = svc.operation(entry["op"])
    recorded = {**entry, "response": answer} if answer is not None else entry
    token_urls = (connector_call.fill(svc.auth["token_url"], acct),) \
        if svc.auth["kind"] == "client_credentials" else ()
    transport = replay.Replay([recorded], token_urls)
    with replay.Playing(svc, acct):
        result = connector_call.call(svc, op, acct, entry["args"], Policy.permissive([svc.scope]), transport=transport)
    return result, transport


@pytest.mark.parametrize("service", sorted(SERVICES))
def test_every_read_operation_has_a_recording(service):
    svc = SERVICES[service]
    rec = recording(service)
    have = {c["op"] for c in rec["calls"]}
    reads = {op.name for op in svc.operations if op.effect == "read"}
    assert reads - have == set(), f"{service}: no recorded call for {sorted(reads - have)}"
    assert have - {op.name for op in svc.operations} == set(), f"{service}: recordings of no operation"
    assert all(c["source"] in replay.SOURCES for c in rec["calls"])


@pytest.mark.parametrize("service", sorted(SERVICES))
def test_each_recorded_call_plays_back(service):
    svc = SERVICES[service]
    rec = recording(service)
    acct = account(rec, service)
    header = auth_header(svc)
    for entry in rec["calls"]:
        result, transport = play(svc, acct, entry)
        sent = transport.sent[0]
        assert transport.calls == [], f"{service}.{entry['op']}: the recorded call was not made"
        if header:
            assert header in sent["headers"] and sent["headers"][header], f"{service}.{entry['op']}: no credentials"
        assert sent["headers"]["User-Agent"] == "AEL"
        body = entry["response"].get("body")
        if body not in (None, "", {}, []):  # and an operation's result path finds its part of the answer
            assert result is not None, f"{service}.{entry['op']}: the answer was lost"


def test_no_recording_holds_a_secret():
    """Secret fields are placeholders while recording; a real one would also be caught by its shape here."""
    shapes = re.compile(r"(sk_live_|rk_live_|sk_test_|xox[bpe]-|ghp_|github_pat_|glpat-|figd_|lin_api_|ntn_|sbp_|"
                        r"pat-na1-|Bearer |Basic )[A-Za-z0-9]{16}")
    for path in HERE.glob("*.json"):
        found = shapes.search(path.read_text(encoding="utf-8"))
        assert found is None, f"{path.name}: {found.group(1)}… looks like a credential"


def test_a_refused_key_says_reconnect():
    svc = SERVICES["github"]
    rec = recording("github")
    entry = next(c for c in rec["calls"] if c["op"] == "get_me")
    with pytest.raises(CapabilityError) as info:
        play(svc, account(rec, "github"), entry, {"status": 401, "body": {"message": "Bad credentials"}})
    assert info.value.type == "ConnectorRefused" and "reconnect" in str(info.value)


def test_a_slack_answer_that_is_not_ok_fails():
    svc = SERVICES["slack"]
    rec = recording("slack")
    entry = next(c for c in rec["calls"] if c["op"] == "auth_test")
    with pytest.raises(CapabilityError) as info:
        play(svc, account(rec, "slack"), entry, {"status": 200, "body": {"ok": False, "error": "invalid_auth"}})
    assert info.value.type == "ConnectorRefused"
    with pytest.raises(CapabilityError) as info:
        play(svc, account(rec, "slack"), entry, {"status": 200, "body": {"ok": False, "error": "channel_not_found"}})
    assert info.value.type == "NotFound"


def test_graphql_errors_fail_the_call():
    svc = SERVICES["linear"]
    rec = recording("linear")
    entry = next(c for c in rec["calls"] if c["op"] == "get_viewer")
    with pytest.raises(CapabilityError) as info:
        play(svc, account(rec, "linear"), entry, {"status": 200, "body": {"errors": [{"message": "not allowed"}]}})
    assert info.value.type == "InputError" and "not allowed" in str(info.value)


def test_a_mutations_user_errors_fail_it():
    svc = SERVICES["shopify"]
    op = svc.operation("update_product")
    acct = Account("test", "shopify", (("client_id", "0" * 32), ("shop", "example-shop")))
    args = {"product": {"id": "gid://shopify/Product/1", "title": "Mug"}}
    url, _, data = connector_call.build(svc, op, acct, args)
    entry = {"op": "update_product", "args": args,
             "request": {"method": "POST", "url": url, "body": json.loads(data)}}
    answer = {"status": 200, "body": {"data": {"productUpdate": {"product": None, "userErrors": [
        {"field": ["title"], "message": "Title is too long"}]}}}}
    with pytest.raises(CapabilityError) as info:
        play(svc, acct, entry, answer)
    assert "Title is too long" in str(info.value)


def test_a_request_the_recording_does_not_hold_fails():
    svc = SERVICES["github"]
    rec = recording("github")
    entry = next(c for c in rec["calls"] if c["op"] == "list_issues")
    moved = {**entry, "args": {**entry["args"], "repo": "another"}}
    with pytest.raises(replay.ReplayMismatch):
        play(svc, account(rec, "github"), moved)


def test_the_scrubber_replaces_personal_data_the_same_way_everywhere():
    calls = [{"op": "get_me", "args": {"owner": "jane-doe"},
              "request": {"method": "GET", "url": "https://api.github.com/users/jane-doe/repos", "body": None},
              "response": {"status": 200, "body": {
                  "login": "jane-doe", "id": 4815162, "name": "Jane Doe", "email": "jane@corp.example",
                  "bio": "call +44 20 7946 0958", "ip": "203.0.113.9",
                  "repos": [{"id": 2342, "name": "sandbox", "owner": {"login": "jane-doe", "id": 4815162},
                             "html_url": "https://github.com/jane-doe/sandbox"}]}}}]
    out = replay.Scrubber().scrub(calls)
    text = json.dumps(out)
    for personal in ("jane-doe", "Jane Doe", "jane@corp.example", "4815162", "7946", "203.0.113.9"):
        assert personal not in text, personal
    body = out[0]["response"]["body"]
    assert body["login"] == body["repos"][0]["owner"]["login"] and body["login"] in out[0]["request"]["url"]
    assert body["repos"][0]["name"] == "sandbox"  # not a person's
    assert body["id"] == body["repos"][0]["owner"]["id"]
