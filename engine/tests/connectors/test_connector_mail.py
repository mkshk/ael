"""The mail rules on the connector operations that send email (Resend's send_email, Mailchimp's test send): every
send asks, as mail.send does; the suppression list applies to every account, the daily cap to each; a marketing message gets
the postal address, the unsubscribe line and a List-Unsubscribe header (decision 0013 and 0026)."""
from __future__ import annotations

import pytest

from ael.connectors import call as connector_call
from ael.connectors import outbound_mail, replay, spec
from ael.connectors.accounts import Account
from ael.personal.mail import MailState
from ael.policy import Policy
from ael.runtime.errors import CapabilityError, PermissionDenied

SERVICES = spec.services()


def mail_policy(tmp_path, **mail):
    return Policy.from_dict({"permissions": {"connector.resend": ["*"], "connector.mailchimp": ["*"]},
                             "mail": {"daily_limit": 3, **mail}}, base=str(tmp_path), source="t")


def send(svc_name, op_name, args, pol, account=None):
    svc = SERVICES[svc_name]
    op = svc.operation(op_name)
    acct = account or Account("test", svc_name)
    sent = []

    def transport(url, config, max_bytes, headers=None, method="GET", body=None, shown=None):
        sent.append({"url": url, "body": replay.body_of(body, (headers or {}).get("Content-Type", ""))})
        return 200, {"content-type": "application/json"}, b'{"id": "msg_1"}', False

    with replay.Playing(svc, acct):
        connector_call.call(svc, op, acct, args, pol, transport=transport)
    return sent


def test_every_send_asks_even_when_writes_run_freely(tmp_path):
    pol = mail_policy(tmp_path)
    assert {"resend.send_email", "mailchimp.send_test_email"} <= outbound_mail()
    assert pol.needs_approval("resend.send_email", "external")
    assert pol.needs_approval("mailchimp.send_test_email", "external")
    assert not pol.needs_approval("resend.create_contact", "write")


def test_the_suppression_list_and_the_daily_cap_hold(tmp_path):
    pol = mail_policy(tmp_path)
    MailState.of(pol).suppress(["gone@example.com"], "unsubscribed", "test")
    args = {"from": "hello@example.com", "to": ["ada@example.com"], "subject": "Hi", "text": "Hello"}
    with pytest.raises(PermissionDenied, match="suppression list"):
        send("resend", "send_email", {**args, "to": ["ada@example.com", "Gone@Example.com"]}, pol)
    send("resend", "send_email", args, pol)
    send("resend", "send_email", {**args, "to": ["ada@example.com", "sam@example.com"]}, pol)
    with pytest.raises(CapabilityError, match="a day"):  # 3 recipients a day for each sending account: 3 sent
        send("resend", "send_email", args, pol)
    send("mailchimp", "send_test_email", {"campaign_id": "42694e9e57", "to": ["ada@example.com", "sam@example.com"],
                                          "send_type": "html"}, pol)  # another account: its own count


def test_a_marketing_message_carries_the_footer_and_list_unsubscribe(tmp_path):
    args = {"from": "news@example.com", "to": ["ada@example.com"], "subject": "News", "text": "What we shipped",
            "marketing": True}
    with pytest.raises(PermissionDenied, match="postal address"):
        send("resend", "send_email", dict(args), mail_policy(tmp_path))
    pol = mail_policy(tmp_path, postal_address="Example Ltd, 1 Example Street, Leeds")
    body = send("resend", "send_email", dict(args), pol)[0]["body"]
    assert body["text"].startswith("What we shipped") and "1 Example Street" in body["text"]
    assert body["headers"]["List-Unsubscribe"] == "<mailto:news@example.com?subject=unsubscribe>"
    assert "marketing" not in body  # the engine's own flag is never sent


def test_a_send_with_no_recipient_is_refused(tmp_path):
    with pytest.raises(CapabilityError, match="recipient"):
        send("resend", "send_email", {"from": "a@example.com", "to": [], "subject": "x", "text": "y"},
             mail_policy(tmp_path))
