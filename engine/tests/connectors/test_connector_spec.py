"""A connector's manifest (ael.connectors.spec), its account (ael.connectors.accounts) and the request it makes
(ael.connectors.call.build): the rules each manifest is held to, and the request each feature builds."""
from __future__ import annotations

import copy
import json

import pytest

from ael.connectors import call as connector_call
from ael.connectors import replay, spec
from ael.connectors.accounts import Account, env_name, parse_accounts
from ael.connectors.spec import ConnectorError, named, parse
from ael.policy import Policy
from ael.runtime.errors import CapabilityError, PermissionDenied

SERVICES = spec.services()

BASE = {
    "connector_version": 1, "service": "demo", "title": "Demo", "domain": "projects", "version": "1.0.0",
    "summary": "A demo service", "docs": "https://example.com/docs",
    "source": {"kind": "docs", "url": "https://example.com/docs"},
    "base": "https://{site}.example.com/api", "hosts": ["https://{site}.example.com/api", "https://files.example.com/"],
    "fields": [{"name": "site", "label": "Site", "pattern": "[a-z0-9-]{1,40}"},
               {"name": "team", "label": "Team", "pattern": "[a-z]{1,10}", "optional": True},
               {"name": "token", "label": "Token", "secret": True}],
    "auth": {"kind": "header", "header": "Authorization", "value": "Bearer {token}"},
    "query": {"team": "{team}"},
    "idempotency": "Idempotency-Key",
    "check": "list_items",
    "operations": [
        {"name": "list_items", "title": "List items", "description": "List items.", "method": "GET",
         "path": "/teams/{field:site}/items", "effect": "read", "verb": "read", "objects": ["item"],
         "params": [{"name": "limit", "in": "query", "type": "Int?"}]},
        {"name": "create_item", "title": "Create an item", "description": "Create an item.", "method": "POST",
         "path": "/items", "effect": "write", "verb": "create", "objects": ["item"], "body": "json",
         "constants": {"kind": "note", "meta.copy": "{input:title}"},
         "params": [{"name": "title", "in": "body", "type": "String"},
                    {"name": "details", "wire": "body.text", "in": "body", "type": "Any?", "convert": "adf"},
                    {"name": "other_fields", "wire": "", "in": "body", "type": "Map<String, Any>?"},
                    {"name": "dry_run", "in": "engine", "type": "Bool?"}]},
        {"name": "delete_item", "title": "Delete an item", "description": "Delete an item.", "method": "DELETE",
         "path": "/items/{id}", "effect": "irreversible", "verb": "delete", "objects": ["item"],
         "params": [{"name": "id", "in": "path", "type": "String"}]},
        {"name": "upload", "title": "Upload a file", "description": "Upload a file.", "method": "POST",
         "path": "https://files.example.com/upload", "effect": "write", "verb": "create", "objects": ["file"],
         "body": "bytes", "params": [{"name": "content", "wire": "", "in": "body", "type": "String"},
                                     {"name": "meta", "wire": "X-Meta", "in": "header", "type": "Map<String, Any>"}]},
    ],
}


def manifest(**changes):
    data = copy.deepcopy(BASE)
    data.update(changes)
    return data


def op_changed(name, **changes):
    data = copy.deepcopy(BASE)
    for op in data["operations"]:
        if op["name"] == name:
            op.update(changes)
    return data


def test_the_demo_manifest_parses():
    svc = parse(manifest())
    assert svc.scope == "connector.demo" and svc.operation("create_item").constants


@pytest.mark.parametrize("data, message", [
    (manifest(extra=1), "unknown keys"),
    (op_changed("list_items", path="/teams/{field:nope}/items"), "nope"),
    (op_changed("list_items", path="/teams/{field:token}/items"), "token"),
    (op_changed("delete_item", effect="write"), "DELETE is irreversible"),
    (op_changed("create_item", body=None), "body"),
    (op_changed("create_item", constants={"x": "{input:nope}"}), "nope"),
    (op_changed("upload", params=[{"name": "content", "wire": "", "in": "body", "type": "Int"}]), "bytes body"),
    (manifest(check="delete_item"), "not a read operation"),
    (manifest(aliases=["X"]), "aliases"),
    (manifest(query={"team": "{nope}"}), "nope"),
    (manifest(auth={"kind": "magic"}), "auth.kind"),
    (op_changed("list_items", links=[{"each": "", "name": "url", "template": "https://x/{account:token}"}]),
     "not secret"),
    (op_changed("list_items", links=[{"each": "", "name": "url", "template": "https://x/{input:id}"}]),
     "takes {item:path}"),
    (op_changed("list_items", links=[{"each": "", "name": "url"}]), "a link is"),
])
def test_a_manifest_that_breaks_a_rule_is_refused(data, message):
    with pytest.raises(ConnectorError, match=message):
        parse(data)


def account(**settings):
    return Account("demo-1", "demo", tuple(sorted({"site": "acme", **settings}.items())))


@pytest.fixture
def demo(monkeypatch):
    """Puts a demo service among the shipped ones (an account finds its service there) for one test."""
    def register(data=None):
        svc = parse(data or manifest())
        monkeypatch.setitem(spec.services(), "demo", svc)
        return svc
    return register


def test_a_field_fills_the_path_and_an_unset_optional_query_is_left_out(demo):
    svc = demo()
    url, headers, data = connector_call.build(svc, svc.operation("list_items"), account(), {"limit": 5})
    assert url == "https://acme.example.com/api/teams/acme/items?limit=5" and data is None
    url, _, _ = connector_call.build(svc, svc.operation("list_items"), account(team="blue"), {})
    assert url == "https://acme.example.com/api/teams/acme/items?team=blue"


def test_constants_dotted_wires_adf_and_the_whole_body_merge(demo):
    svc = demo()
    url, headers, data = connector_call.build(svc, svc.operation("create_item"), account(), {
        "title": "Fix the export", "details": "First line\nsecond line\n\nNew paragraph", "dry_run": True,
        "other_fields": {"meta": {"labels": ["bug"]}, "priority": 2}})
    body = json.loads(data)
    assert body["kind"] == "note" and body["title"] == "Fix the export" and body["priority"] == 2
    assert body["meta"] == {"copy": "Fix the export", "labels": ["bug"]}  # merged, not replaced
    adf = body["body"]["text"]
    assert adf["type"] == "doc" and len(adf["content"]) == 2 and adf["content"][0]["content"][1]["type"] == "hardBreak"
    assert "dry_run" not in json.dumps(body)  # an engine input is never sent
    assert headers["Content-Type"] == "application/json"


def test_a_whole_address_path_and_a_bytes_body(demo):
    svc = demo()
    url, headers, data = connector_call.build(svc, svc.operation("upload"), account(),
                                              {"content": "héllo\n", "meta": {"path": "/a b/é.txt"}})
    assert url == "https://files.example.com/upload" and data == "héllo\n".encode()
    assert headers["Content-Type"] == "application/octet-stream"
    assert headers["X-Meta"] == '{"path":"/a b/\\u00e9.txt"}'  # JSON in a header is ASCII


def test_a_required_input_is_asked_for_and_a_path_value_cannot_climb(demo):
    svc = demo()
    with pytest.raises(CapabilityError, match="needs id"):
        connector_call.build(svc, svc.operation("delete_item"), account(), {})
    with pytest.raises(CapabilityError):
        connector_call.build(svc, svc.operation("delete_item"), account(), {"id": ".."})


def calls_with(svc, op_name, acct, args, answers, idempotency_key=""):
    sent = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        sent.append({"url": url, "method": method, "headers": dict(headers or {})})
        status, payload = answers.pop(0)
        return status, {"content-type": "application/json"}, json.dumps(payload).encode(), False

    with replay.Playing(svc, acct):
        result = connector_call.call(svc, svc.operation(op_name), acct, args, Policy.permissive([svc.scope]),
                                     transport=transport, idempotency_key=idempotency_key)
    return result, sent


def test_writes_carry_the_idempotency_key_and_reads_do_not():
    svc = SERVICES["stripe"]
    acct = Account("test", "stripe")
    _, sent = calls_with(svc, "create_customer", acct, {"email": "ada@example.com"}, [(200, {"id": "cus_1"})],
                         idempotency_key="run-1:step-2")
    assert sent[0]["headers"]["Idempotency-Key"] == "run-1:step-2"
    _, sent = calls_with(svc, "get_balance", acct, {}, [(200, {"object": "balance"})], idempotency_key="run-1:3")
    assert "Idempotency-Key" not in sent[0]["headers"]


def test_a_redirect_is_not_followed_and_credentials_go_to_the_connectors_hosts_only(demo):
    svc = SERVICES["github"]
    acct = Account("test", "github")
    with pytest.raises(CapabilityError, match="redirect"):
        calls_with(svc, "get_me", acct, {}, [(302, {})])
    elsewhere = demo(op_changed("list_items", path="https://elsewhere.example.org/x"))
    with pytest.raises(PermissionDenied, match="not one of the connector's hosts"):
        calls_with(elsewhere, "list_items", account(), {}, [(200, {})])


def test_a_client_credentials_token_is_fetched_again_once_after_a_401():
    svc = SERVICES["paypal"]
    acct = Account("test", "paypal", (("client_id", "A" * 48), ("host", "api-m.sandbox.paypal.com")))
    tokens = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        if url.endswith("/v1/oauth2/token"):
            tokens.append(headers.get("Authorization", "")[:6])
            return 200, {"content-type": "application/json"}, json.dumps(
                {"access_token": f"A21AA-token-{len(tokens)}", "expires_in": 3600}).encode(), False
        if headers["Authorization"] == "Bearer A21AA-token-1":
            return 401, {"content-type": "application/json"}, b'{"error": "invalid_token"}', False
        return 200, {"content-type": "application/json"}, b'{"balances": []}', False

    with replay.Playing(svc, acct):
        result = connector_call.call(svc, svc.operation("list_balances"), acct, {}, Policy.permissive([svc.scope]),
                                     transport=transport)
    assert result == {"balances": []} and tokens == ["Basic ", "Basic "]


def test_a_binary_answer_comes_back_as_base64():
    svc = SERVICES["dropbox"]
    acct = Account("test", "dropbox")

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        return 200, {"content-type": "application/octet-stream"}, b"\x89PNG\r\n\x1a\n\x00\xff", False

    with replay.Playing(svc, acct):
        out = connector_call.call(svc, svc.operation("read_file"), acct, {"file": {"path": "/a.png"}},
                                  Policy.permissive([svc.scope]), transport=transport)
    assert out["size"] == 10 and out["base64"].startswith("iVBORw0KGgo")


def test_accounts_keep_secrets_out_of_the_policy():
    with pytest.raises(ValueError, match="secret"):
        parse_accounts({"gh": {"service": "github", "token": "x"}}, "t")
    with pytest.raises(ValueError, match="no field"):
        parse_accounts({"gh": {"service": "github", "nope": "x"}}, "t")
    with pytest.raises(ValueError, match="service"):
        parse_accounts({"gh": {"service": "nothing"}}, "t")
    with pytest.raises(ValueError, match="form"):
        parse_accounts({"shop": {"service": "shopify", "shop": "Not A Shop!", "client_id": "0" * 32}}, "t")
    assert env_name("work-github", "token") == "AEL_CONNECTOR_WORK_GITHUB__TOKEN"


def test_a_derived_field_comes_from_another(monkeypatch):
    acct = Account("news", "mailchimp")
    monkeypatch.setenv(env_name("news", "api_key"), "0" * 32 + "-us14")
    assert acct.value("dc") == "us14" and acct.missing() == []
    url, _, _ = connector_call.build(SERVICES["mailchimp"], SERVICES["mailchimp"].operation("ping"), acct, {})
    assert url == "https://us14.api.mailchimp.com/3.0/ping"


def test_a_request_names_a_service_by_name_title_or_alias():
    assert named("list my Stripe customers") == ["stripe"]
    assert named("open the Google Doc") == ["google_drive"] and named("what is in my google drive") == ["google_drive"]
    assert named("qbo invoices") == ["quickbooks"] and named("drive to the office") == []
    assert named("the stripes on the flag") == []


def test_a_link_is_added_to_each_item_from_its_values_and_the_account(demo):
    # a Shopify product's cart link: a local model wrote it wrong, given how (decision 0027)
    svc = demo(op_changed("list_items", links=[{"each": "nodes", "name": "cartUrl",
                                                 "template": "https://{account:site}.example.com/cart/"
                                                             "{item:variants.0.id|last}:1"}]))
    op = svc.operation("list_items")
    assert parse(json.loads(json.dumps(svc.to_dict()))).operation("list_items").links == op.links
    result = {"nodes": [{"title": "Mug", "variants": [{"id": "gid://demo/Variant/1001"}]},
                        {"title": "No variant", "variants": []}, "not an item",
                        {"title": "Odd", "variants": [{"id": "a b/c d"}]}]}
    out = connector_call._links(op, account(), result)
    assert out["nodes"][0]["cartUrl"] == "https://acme.example.com/cart/1001:1"
    assert "cartUrl" not in out["nodes"][1] and out["nodes"][2] == "not an item"
    assert out["nodes"][3]["cartUrl"] == "https://acme.example.com/cart/c%20d:1"  # an item's value is quoted


def test_shopify_products_carry_their_cart_link():
    op = SERVICES["shopify"].operation("list_products")
    result = {"nodes": [{"title": "Teapot", "variants": {"nodes": [{"id": "gid://shopify/ProductVariant/1002"}]}}]}
    out = connector_call._links(op, Account("shop", "shopify", (("shop", "ael-test-store"),)), result)
    assert out["nodes"][0]["cartUrl"] == "https://ael-test-store.myshopify.com/cart/1002:1"


def test_stripe_s_operations_say_that_amounts_are_in_cents():
    # M21: a local model wrote Stripe's 4549 cents as $4549 (the selection's `defaults.note`)
    stripe = spec.services()["stripe"]
    assert all("smallest unit, such as cents" in op.description for op in stripe.operations)
