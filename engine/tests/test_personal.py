"""Mail, calendars, contacts and notes (decision 0013): accounts in the policy, the send rules, ICS and vCard,
local notes, and every kind of account against fake servers on loopback (tests/fake_mail.py)."""
from __future__ import annotations

import asyncio
import base64
import email
import email.policy
import json
import os
import threading
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from ael.capabilities import Registry
from ael.capabilities.impl import personal as p
from ael.checker import check_source
from ael.ir import lower
from ael.permissions import PermissionSet
from ael.personal import ical, local, tokens
from ael.personal import mail as m
from ael.personal.accounts import MailConfig, choose, parse_account, secret_env
from ael.policy import Policy, PolicyError
from ael.readiness import status
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError, PermissionDenied

from fake_mail import FakeCloud, FakeDAV, FakeIMAP, FakeSMTP, mime

REG = Registry.default()
UTC = timezone.utc


def make_policy(tmp_path, accounts, grants, mail=None, extra=None) -> Policy:
    data = {"accounts": accounts, "permissions": grants, **(extra or {})}
    if mail:
        data["mail"] = mail
    return Policy.from_dict(data, base=str(tmp_path))


def ctx_for(pol: Policy, capability: str, tmp_path) -> CallContext:
    return CallContext("run-1", "step", f"{capability}@1.0.0", 0, permissions=pol.permissions, workdir=str(tmp_path),
                       policy=pol)


def call(fn, args, pol, capability, tmp_path):
    spec = REG.resolve(capability)
    full = {k: v.get("default") if isinstance(v, dict) else None for k, v in spec.to_dict()["input"].items()}
    full.update(args)
    return fn(full, ctx_for(pol, capability, tmp_path))


# ---------------------------------------------------------------- accounts and policy

def test_accounts_parse_with_defaults_and_refuse_what_is_unsafe(tmp_path):
    a = parse_account("home", {"kind": "imap", "address": "me@example.org", "imap_host": "imap.example.org",
                               "smtp_host": "smtp.example.org"}, "t", str(tmp_path))
    assert (a.services, a.get("imap_port"), a.get("smtp_port"), a.get("username")) == (("mail",), 993, 465,
                                                                                       "me@example.org")
    with pytest.raises(ValueError, match="kind must be"):
        parse_account("x", {"kind": "pop3"}, "t", None)
    with pytest.raises(ValueError, match="plain http is allowed only"):
        parse_account("x", {"kind": "caldav", "url": "http://dav.example.org/", "username": "me"}, "t", None)
    with pytest.raises(ValueError, match="without a user name or password"):
        parse_account("x", {"kind": "caldav", "url": "https://me:pw@dav.example.org/", "username": "me"}, "t", None)
    with pytest.raises(ValueError, match="loopback"):
        parse_account("x", {"kind": "google", "address": "me@example.org", "api_url": "https://evil.example"}, "t", None)
    with pytest.raises(ValueError, match="unknown keys"):
        parse_account("x", {"kind": "imap", "address": "me@example.org", "imap_host": "h", "password": "no"}, "t", None)
    with pytest.raises(ValueError, match="account name"):
        parse_account("Bad Name", {"kind": "local", "notes": "n"}, "t", None)
    notes = parse_account("notes", {"kind": "local", "notes": "vault"}, "t", str(tmp_path))
    assert notes.get("notes") == str(tmp_path / "vault") and notes.services == ("notes",)
    g = parse_account("work", {"kind": "google", "address": "me@example.org", "services": ["calendar"]}, "t", None)
    assert g.services == ("calendar",)


def test_a_password_comes_only_from_the_environment(tmp_path, monkeypatch):
    a = parse_account("home", {"kind": "imap", "address": "me@example.org", "imap_host": "h"}, "t", None)
    monkeypatch.delenv(secret_env("home"), raising=False)
    with pytest.raises(CapabilityError) as e:
        a.secret()
    assert e.value.type == "AccountNotReady" and "AEL_ACCOUNT_HOME" in str(e.value)
    monkeypatch.setenv("AEL_ACCOUNT_HOME", "s3cret")
    assert a.secret() == "s3cret"
    assert "s3cret" not in a.describe()


def test_the_policy_reads_accounts_and_mail_and_mail_send_always_asks(tmp_path):
    pol = make_policy(tmp_path, {"home": {"kind": "imap", "address": "me@example.org", "imap_host": "h"}},
                      {"mail.send": ["home"]}, {"daily_limit": 3, "postal_address": "1 Main St, Springfield"})
    assert pol.mail.daily_limit == 3 and pol.accounts["home"].kind == "imap"
    assert "at most 3 recipients a day" in pol.describe() and "account home: imap" in pol.describe()
    pol.approval_effects = set()  # even with no effects asked about
    assert pol.needs_approval("mail.send", "external") and pol.approval_reason("mail.send")
    with pytest.raises(PolicyError, match="daily_limit"):
        make_policy(tmp_path, {}, {}, {"daily_limit": 0})
    with pytest.raises(PolicyError, match="unknown \\[mail\\] keys"):
        make_policy(tmp_path, {}, {}, {"footer": "x"})


def test_a_call_uses_the_account_it_names_or_the_only_granted_one(tmp_path):
    accounts = {"home": {"kind": "imap", "address": "me@example.org", "imap_host": "h"},
                "work": {"kind": "imap", "address": "me@work.example", "imap_host": "h2"},
                "cal": {"kind": "local", "calendar": "cal"}}
    pol = make_policy(tmp_path, accounts, {"mail.read": ["home"]})
    ctx = ctx_for(pol, "mail.search", tmp_path)
    assert choose(ctx, "mail", "mail.read", None).name == "home"
    with pytest.raises(PermissionDenied, match="not granted"):
        choose(ctx, "mail", "mail.read", "work")
    with pytest.raises(CapabilityError, match="has no mail"):
        choose(ctx, "mail", "mail.read", "cal")
    with pytest.raises(CapabilityError, match="no account named"):
        choose(ctx, "mail", "mail.read", "nope")
    both = make_policy(tmp_path, accounts, {"mail.read": ["home", "work"]})
    with pytest.raises(CapabilityError, match="several accounts"):
        choose(ctx_for(both, "mail.search", tmp_path), "mail", "mail.read", None)
    star = make_policy(tmp_path, accounts, {"mail.read": ["*"]})
    assert choose(ctx_for(star, "mail.search", tmp_path), "mail", "mail.read", "work").name == "work"
    none = make_policy(tmp_path, accounts, {})
    with pytest.raises(PermissionDenied, match="no account with mail is granted"):
        choose(ctx_for(none, "mail.search", tmp_path), "mail", "mail.read", None)


def test_readiness_needs_an_account_with_the_service(tmp_path):
    spec = REG.resolve("calendar.events")
    assert status(spec.requirements, Policy.from_dict({}, base=str(tmp_path)))["state"] == "needs_setup"
    pol = make_policy(tmp_path, {"cal": {"kind": "local", "calendar": "cal"}}, {})
    assert status(spec.requirements, pol)["state"] == "ready"
    assert status(REG.resolve("mail.send").requirements, pol)["state"] == "needs_setup"


# ---------------------------------------------------------------- building messages and the send rules

def account(**extra):
    return parse_account("home", {"kind": "imap", "address": "me@example.org", "imap_host": "h", **extra}, "t", None)


def test_only_a_marketing_message_gets_the_footer_and_it_needs_the_postal_address():
    plain = m.build(account(display_name="Me Myself"), MailConfig(), ["ada@example.org"], [], [], "Hello", "Hi Ada",
                    marketing=False)
    assert plain.get_content().strip() == "Hi Ada" and "List-Unsubscribe" not in plain
    assert str(plain["From"]) == "Me Myself <me@example.org>"
    with pytest.raises(PermissionDenied, match="postal address"):
        m.build(account(), MailConfig(), ["ada@example.org"], [], [], "Offer", "Buy", marketing=True)
    config = MailConfig(postal_address="1 Main St, Springfield")
    sale = m.build(account(), config, ["ada@example.org"], [], [], "Offer", "Buy", marketing=True)
    text = sale.get_content()
    assert "1 Main St, Springfield" in text and "unsubscribe" in text.lower()
    assert sale["List-Unsubscribe"] == "<mailto:me@example.org?subject=unsubscribe>"


def test_recipients_and_message_limits_are_checked():
    assert m.recipients(["Ada <ada@example.org>", "bob@example.org"], "to") == ["ada@example.org", "bob@example.org"]
    for bad in (["not an address"], ["a@example.org, b@example.org"], ["Ada <ada@>"]):
        with pytest.raises(CapabilityError):
            m.recipients(bad, "to")
    with pytest.raises(CapabilityError, match="at least one recipient"):
        m.build(account(), MailConfig(), [], [], [], "s", "t", False)
    with pytest.raises(CapabilityError, match="subject"):
        m.build(account(), MailConfig(), ["a@example.org"], [], [], "  ", "t", False)
    with pytest.raises(CapabilityError, match="at most 100"):
        m.build(account(), MailConfig(), [f"a{i}@example.org" for i in range(101)], [], [], "s", "t", False)


def test_a_reply_keeps_the_thread():
    msg = m.build(account(), MailConfig(), ["ada@example.org"], [], [], "Re: Lunch", "Yes", False,
                  {"message_id": "<lunch@example.org>", "references": "<first@example.org>"})
    assert msg["In-Reply-To"] == "<lunch@example.org>"
    assert msg["References"] == "<first@example.org> <lunch@example.org>"


def test_the_suppression_list_and_the_daily_cap(tmp_path):
    state = m.MailState(tmp_path / "mail")
    config = MailConfig(daily_limit=3)
    a = account()
    assert m.check_send(state, config, a, ["ada@example.org"]) == 3
    assert state.suppress(["ADA@example.org", "bob@example.org"], "unsubscribed", "run x") == 2
    assert state.suppress(["ada@example.org"], "again", "run y") == 0
    with pytest.raises(PermissionDenied, match="suppression list"):
        m.check_send(state, config, a, ["cy@example.org", "Ada@Example.org"])
    assert state.unsuppress("Ada@example.org") and not state.unsuppress("ada@example.org")
    state.count("home", 2)
    with pytest.raises(CapabilityError) as e:
        m.check_send(state, config, a, ["ada@example.org", "cy@example.org"])
    assert e.value.type == "DailyLimit" and "1 left today" in str(e.value)
    assert m.check_send(state, config, account(), ["ada@example.org"]) == 1
    assert state.sent_today("other") == 0
    if os.name != "nt":
        assert (tmp_path / "mail" / "sent.json").stat().st_mode & 0o777 == 0o600


def test_only_todays_count_is_kept(tmp_path, monkeypatch):
    state = m.MailState(tmp_path)
    monkeypatch.setattr(m.MailState, "today", staticmethod(lambda: "2026-12-23"))
    state.count("home", 5)
    monkeypatch.setattr(m.MailState, "today", staticmethod(lambda: "2026-12-24"))
    assert state.sent_today("home") == 0
    state.count("home", 1)
    assert json.loads((tmp_path / "sent.json").read_text()) == {"2026-12-24": {"home": 1}}


# ---------------------------------------------------------------- ICS and vCard

ICS = (
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"
    "BEGIN:VEVENT\r\nUID:standup@x\r\nDTSTART;TZID=Europe/Berlin:20261221T090000\r\n"
    "DTEND;TZID=Europe/Berlin:20261221T091500\r\nRRULE:FREQ=DAILY;COUNT=5\r\n"
    "EXDATE;TZID=Europe/Berlin:20261223T090000\r\nSUMMARY:Stand\r\n  up\\, daily\r\nEND:VEVENT\r\n"
    "BEGIN:VEVENT\r\nUID:standup@x\r\nRECURRENCE-ID;TZID=Europe/Berlin:20261224T090000\r\n"
    "DTSTART;TZID=Europe/Berlin:20261224T110000\r\nDTEND;TZID=Europe/Berlin:20261224T111500\r\n"
    "SUMMARY:Stand up (moved)\r\nEND:VEVENT\r\n"
    "BEGIN:VEVENT\r\nUID:xmas@x\r\nDTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\n"
    "SUMMARY:Christmas\r\nLOCATION:Home\\nKitchen\r\nEND:VEVENT\r\n"
    "BEGIN:VEVENT\r\nUID:call@x\r\nDTSTART:20261222T150000Z\r\nDURATION:PT30M\r\nSUMMARY:Call\r\nEND:VEVENT\r\n"
    "END:VCALENDAR\r\n")


def test_ics_events_repeats_exceptions_and_moved_repeats():
    pytest.importorskip("dateutil")
    berlin = ZoneInfo("Europe/Berlin")
    items = ical.events(ICS, berlin, "home")
    assert {e.title for e in items} == {"Stand up, daily", "Stand up (moved)", "Christmas", "Call"}
    xmas = next(e for e in items if e.uid == "xmas@x")
    assert xmas.all_day and xmas.location == "Home\nKitchen"
    call_ = next(e for e in items if e.uid == "call@x")
    assert call_.end - call_.start == timedelta(minutes=30)
    start = datetime(2026, 12, 21, tzinfo=berlin)
    got = [(e.title, at.astimezone(berlin).strftime("%d %H:%M")) for e, at in
           ical.occurrences(items, start, start + timedelta(days=7))]
    assert got == [("Stand up, daily", "21 09:00"), ("Stand up, daily", "22 09:00"), ("Call", "22 16:00"),
                   ("Stand up (moved)", "24 11:00"), ("Christmas", "25 00:00"), ("Stand up, daily", "25 09:00")]


def test_ics_without_dateutil_shows_each_series_once(monkeypatch):
    import builtins

    real = builtins.__import__

    def no_dateutil(name, *a, **k):
        if name.startswith("dateutil"):
            raise ImportError(name)
        return real(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", no_dateutil)
    items = ical.events(ICS, UTC)
    with pytest.raises(ical.NoRecurrence) as e:
        ical.occurrences(items, datetime(2026, 12, 20, tzinfo=UTC), datetime(2026, 12, 30, tzinfo=UTC))
    assert [ev.title for ev, _ in e.value.args[0]].count("Stand up, daily") == 1


def test_a_written_event_reads_back():
    start = datetime(2026, 12, 24, 15, 0, tzinfo=UTC)
    long_title = "Dinner; with, friends " + "x" * 80
    text = ical.event_ics("u1@ael", long_title, start, start + timedelta(hours=2), False, "Café\nRoom 1", None)
    assert all(len(line.encode()) <= 75 for line in text.split("\r\n"))
    [e] = ical.events(text, UTC)
    assert (e.uid, e.title, e.start, e.location) == ("u1@ael", long_title, start, "Café\nRoom 1")
    day = ical.event_ics("u2@ael", "Off", start, start + timedelta(days=1), True, None, None)
    assert "DTSTART;VALUE=DATE:20261224" in day


def test_vcards_with_folding_and_quoted_printable():
    cards = ("BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\nFN:Ada Lovelace\r\nEMAIL;TYPE=work:ada@example.org\r\n"
             "TEL:+44 1\r\nORG:Analytical;Engines\r\nTITLE:Count\r\n ess\r\nEND:VCARD\r\n"
             "BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:G=C3=B6del;Kurt\r\n"
             "EMAIL:kurt@example.org\r\nEND:VCARD\r\n")
    ada, kurt = ical.contacts(cards, "book")
    assert ada["org"] == "Analytical, Engines" and ada["title"] == "Countess" and ada["emails"] == ["ada@example.org"]
    assert kurt["name"] == "Kurt Gödel"
    assert ical.matches(ada, "ada engines") and not ical.matches(ada, "kurt")


# ---------------------------------------------------------------- local accounts

def test_local_notes_search_read_and_write(tmp_path):
    vault = tmp_path / "vault"
    (vault / "Projects").mkdir(parents=True)
    (vault / ".obsidian").mkdir()
    (vault / "Projects" / "garden.md").write_text("# Garden plan\nPlant tomatoes in May. Tomatoes need sun.\n")
    (vault / "shopping.md").write_text("Buy tomatoes and basil\n")
    (vault / ".obsidian" / "workspace.md").write_text("tomatoes everywhere\n")
    pol = make_policy(tmp_path, {"notes": {"kind": "local", "notes": "vault"}},
                      {"notes.read": ["notes"], "notes.write": ["notes"]})
    hits = call(p.notes_search, {"query": "tomatoes"}, pol, "notes.search", tmp_path)
    assert [h["path"] for h in hits] == ["Projects/garden.md", "shopping.md"]
    assert hits[0]["title"] == "Garden plan" and "tomatoes" in hits[0]["snippet"].lower()
    note = call(p.notes_read, {"path": "Projects/garden.md", "max_chars": 10}, pol, "notes.read", tmp_path)
    assert note["truncated"] and note["text"] == "# Garden p"
    made = call(p.notes_write, {"path": "Inbox/idea", "text": "# Idea\nA pond"}, pol, "notes.write", tmp_path)
    assert made["path"] == "Inbox/idea.md" and (vault / "Inbox" / "idea.md").read_text() == "# Idea\nA pond\n"
    with pytest.raises(CapabilityError, match="exists"):
        call(p.notes_write, {"path": "Inbox/idea.md", "text": "x"}, pol, "notes.write", tmp_path)
    call(p.notes_write, {"path": "Inbox/idea.md", "text": "with fish", "mode": "append"}, pol, "notes.write", tmp_path)
    assert (vault / "Inbox" / "idea.md").read_text() == "# Idea\nA pond\nwith fish\n"
    for bad in ("../outside.md", "a/../../b.md", ""):
        with pytest.raises((CapabilityError, PermissionDenied)):
            call(p.notes_write, {"path": bad, "text": "x"}, pol, "notes.write", tmp_path)
    assert not (tmp_path / "outside.md").exists() and not (tmp_path / "b.md").exists()
    rooted = call(p.notes_write, {"path": "/etc/passwd", "text": "x"}, pol, "notes.write", tmp_path)
    assert rooted["path"] == "etc/passwd.md" and (vault / "etc" / "passwd.md").is_file()  # inside the folder


@pytest.mark.skipif(os.name == "nt", reason="symbolic links need privileges on Windows")
def test_a_symbolic_link_out_of_the_notes_folder_is_refused(tmp_path):
    vault, elsewhere = tmp_path / "vault", tmp_path / "elsewhere"
    vault.mkdir()
    elsewhere.mkdir()
    (elsewhere / "secret.md").write_text("tomatoes secret\n")
    (vault / "link").symlink_to(elsewhere, target_is_directory=True)
    pol = make_policy(tmp_path, {"notes": {"kind": "local", "notes": "vault"}},
                      {"notes.read": ["notes"], "notes.write": ["notes"]})
    assert call(p.notes_search, {"query": "secret"}, pol, "notes.search", tmp_path) == []
    with pytest.raises(PermissionDenied):
        call(p.notes_write, {"path": "link/new.md", "text": "x"}, pol, "notes.write", tmp_path)


def test_local_calendar_and_contacts(tmp_path):
    pytest.importorskip("dateutil")
    cal = tmp_path / "cal"
    cal.mkdir()
    (cal / "home.ics").write_text(ICS)
    (tmp_path / "people.vcf").write_text("BEGIN:VCARD\r\nFN:Ada Lovelace\r\nEMAIL:ada@example.org\r\nEND:VCARD\r\n")
    pol = make_policy(tmp_path, {"me": {"kind": "local", "calendar": "cal", "contacts": "people.vcf"}},
                      {"calendar.read": ["me"], "calendar.write": ["me"], "contacts.read": ["me"]})
    got = call(p.events, {"start": "2026-12-21T00:00+01:00", "end": "2026-12-26T00:00+01:00", "query": "stand"}, pol,
               "calendar.events", tmp_path)
    assert [e["title"] for e in got] == ["Stand up, daily"] * 2 + ["Stand up (moved)", "Stand up, daily"]
    made = call(p.create, {"title": "Dentist", "start": "2026-12-28T10:00:00+00:00"}, pol, "calendar.create", tmp_path)
    assert made["uid"].endswith("@ael") and (cal / made["calendar"]).is_file()
    again = call(p.events, {"start": "2026-12-28", "end": "2026-12-29"}, pol, "calendar.events", tmp_path)
    assert [(e["title"], e["end"][11:16]) for e in again if e["title"] == "Dentist"] and \
        again[0]["end"] != again[0]["start"]
    assert call(p.contacts, {"query": "lovelace"}, pol, "contacts.search", tmp_path)[0]["emails"] == ["ada@example.org"]
    single = tmp_path / "one.ics"
    single.write_text("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n")
    pol2 = make_policy(tmp_path, {"me": {"kind": "local", "calendar": "one.ics"}}, {"calendar.write": ["me"]})
    call(p.create, {"title": "All day", "start": "2026-12-30"}, pol2, "calendar.create", tmp_path)
    [e] = ical.events(single.read_text(), UTC)
    assert e.all_day and e.title == "All day"


def test_bad_times_and_ranges_are_refused(tmp_path):
    pol = make_policy(tmp_path, {"me": {"kind": "local", "calendar": "cal"}}, {"calendar.read": ["me"],
                                                                                "calendar.write": ["me"]})
    for args in ({"start": "tomorrow"}, {"start": "2026-12-24", "end": "2026-12-23"},
                 {"start": "2026-01-01", "end": "2028-01-01"}):
        with pytest.raises(CapabilityError):
            call(p.events, args, pol, "calendar.events", tmp_path)
    with pytest.raises(CapabilityError, match="title"):
        call(p.create, {"title": " ", "start": "2026-12-24"}, pol, "calendar.create", tmp_path)


# ---------------------------------------------------------------- IMAP and SMTP

@pytest.fixture
def mailserver(tmp_path, monkeypatch):
    imap_, smtp_ = FakeIMAP(), FakeSMTP(refuse=("gone@example.org",))
    imap_.add("INBOX", mime("Ada <ada@example.org>", "me@example.org", "Lunch on Friday?", "Shall we meet at noon?",
                            msg_id="<lunch@example.org>"))
    imap_.add("INBOX", mime("Bob <bob@example.org>", "me@example.org", "Invoice 7", "Please pay.", msg_id="<inv@x>"),
              seen=True)
    imap_.add("INBOX", mime("Zoë <zoe@example.org>", "me@example.org", "Grüße", "Frohe Weihnachten"))
    monkeypatch.setenv("AEL_ACCOUNT_HOME", "app-pass")
    yield imap_, smtp_
    imap_.close()
    smtp_.close()


def imap_policy(tmp_path, imap_, smtp_, grants=None, mail=None):
    return make_policy(tmp_path, {"home": {"kind": "imap", "address": "me@example.org", "imap_host": "127.0.0.1",
                                           "imap_port": imap_.port, "smtp_host": "127.0.0.1", "smtp_port": smtp_.port}},
                       grants or {s: ["home"] for s in ("mail.read", "mail.draft", "mail.send", "mail.suppress")},
                       mail or {"daily_limit": 5, "postal_address": "1 Main St, Springfield"})


def test_imap_search_and_read(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    found = call(p.search, {}, pol, "mail.search", tmp_path)
    assert [f["subject"] for f in found] == ["Grüße", "Invoice 7", "Lunch on Friday?"]  # newest first
    assert found[2]["unread"] and not found[1]["unread"] and found[2]["snippet"] == "Shall we meet at noon?"
    assert found[2]["id"] == "INBOX/7/1"
    assert [f["subject"] for f in call(p.search, {"from": "ada", "unread_only": True}, pol, "mail.search", tmp_path)] \
        == ["Lunch on Friday?"]
    assert [f["subject"] for f in call(p.search, {"subject": "Grüße"}, pol, "mail.search", tmp_path)] == ["Grüße"]
    assert any(c.startswith("UID SEARCH CHARSET UTF-8 SUBJECT") for c in imap_.commands)
    msg = call(p.read, {"id": found[2]["id"]}, pol, "mail.read", tmp_path)
    assert msg["text"] == "Shall we meet at noon?" and msg["message_id"] == "<lunch@example.org>"
    assert all(c.startswith("EXAMINE") for c in imap_.commands if c.startswith(("SELECT", "EXAMINE")))
    imap_.folders["INBOX"]["validity"] = 99
    with pytest.raises(CapabilityError, match="rebuilt"):
        call(p.read, {"id": found[2]["id"]}, pol, "mail.read", tmp_path)


def test_imap_wrong_password_is_refused(tmp_path, mailserver, monkeypatch):
    imap_, smtp_ = mailserver
    monkeypatch.setenv("AEL_ACCOUNT_HOME", "wrong")
    with pytest.raises(CapabilityError) as e:
        call(p.search, {}, imap_policy(tmp_path, imap_, smtp_), "mail.search", tmp_path)
    assert e.value.type == "AccountRefused" and "wrong" not in str(e.value)


def test_a_draft_goes_to_the_drafts_folder_and_replies_in_thread(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    out = call(p.draft, {"to": ["ada@example.org"], "subject": "Re: Lunch", "text": "Noon works.",
                         "reply_to": "INBOX/7/1"}, pol, "mail.draft", tmp_path)
    assert out["folder"] == "Drafts" and not smtp_.sent
    saved = email.message_from_bytes(imap_.folders["Drafts"]["messages"][0]["raw"], policy=email.policy.default)
    assert saved["In-Reply-To"] == "<lunch@example.org>" and saved.get_content().strip() == "Noon works."


def test_send_counts_saves_to_sent_and_hides_bcc(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    args = {"to": ["ada@example.org"], "bcc": ["boss@example.org"], "subject": "Hello", "text": "Hi"}
    preview = call(p.send_preview, args, pol, "mail.send", tmp_path)
    assert (preview["to"], preview["bcc"], preview["left_today"], preview["text"].strip()) == \
        (["ada@example.org"], ["boss@example.org"], 5, "Hi")
    out = call(p.send, args, pol, "mail.send", tmp_path)
    assert out["recipients"] == 2 and out["left_today"] == 3 and out["saved_to"] == "Sent"
    [sent] = smtp_.sent
    assert sent["to"] == ["ada@example.org", "boss@example.org"] and b"boss@example.org" not in sent["data"]
    assert b"Bcc" not in imap_.folders["Sent"]["messages"][0]["raw"]
    # EHLO names no computer, and needs no lookup of the computer's name (slow on macOS).
    assert smtp_.greetings and set(smtp_.greetings) == {"[127.0.0.1]"}


def test_a_refused_send_fails_before_anyone_is_asked(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_, mail={"daily_limit": 2})
    m.MailState.of(pol).suppress(["ada@example.org"], "unsubscribed", "test")
    with pytest.raises(PermissionDenied, match="suppression"):
        call(p.send_preview, {"to": ["ada@example.org"], "subject": "s", "text": "t"}, pol, "mail.send", tmp_path)
    with pytest.raises(CapabilityError, match="daily_limit"):
        call(p.send_preview, {"to": ["a@x.org", "b@x.org", "c@x.org"], "subject": "s", "text": "t"}, pol, "mail.send",
             tmp_path)
    with pytest.raises(PermissionDenied, match="postal address"):
        call(p.send_preview, {"to": ["a@x.org"], "subject": "s", "text": "t", "marketing": True}, pol, "mail.send",
             tmp_path)
    assert not smtp_.sent


def test_a_partly_refused_send_still_counts(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    with pytest.raises(CapabilityError) as e:
        call(p.send, {"to": ["ada@example.org", "gone@example.org"], "subject": "s", "text": "t"}, pol, "mail.send",
             tmp_path)
    assert e.value.type == "SendPartial" and not e.value.retryable
    assert m.MailState.of(pol).sent_today("home") == 2


def test_suppress_adds_and_only_adds(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    out = call(p.suppress, {"addresses": ["Ada <ada@example.org>"], "reason": "replied unsubscribe"}, pol,
               "mail.suppress", tmp_path)
    assert out == {"added": 1, "total": 1}
    assert m.MailState.of(pol).suppressed()["ada@example.org"]["by"] == "run run-1"


SEND = '''
workflow w {
  permissions { mail.send: ["home"] }
  step sent { use mail.send  to: ["ada@example.org"]  subject: "Hello"  text: "Hi Ada" }
  output { o = sent }
}
'''


def test_a_workflow_send_asks_with_the_message_and_a_denial_sends_nothing(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = imap_policy(tmp_path, imap_, smtp_)
    pol.approval_effects = set()  # mail.send asks anyway
    result = check_source(SEND, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, SEND)
    asked = []

    def run(answer):
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        opts = RunOptions(policy=pol, workdir=str(tmp_path), approver=lambda req: asked.append(req) or answer)
        return Runtime(doc, bindings, opts).run_sync("w", {})

    denied = run(False)
    assert denied.status == "failed" and not smtp_.sent
    assert asked[0]["preview"]["to"] == ["ada@example.org"] and asked[0]["preview"]["text"].strip() == "Hi Ada"
    assert "Every email" in asked[0]["reason"]
    done = run(True)
    assert done.status == "succeeded" and len(smtp_.sent) == 1 and done.outputs["o"]["left_today"] == 4


# ---------------------------------------------------------------- CalDAV and CardDAV

@pytest.fixture
def dav(monkeypatch):
    server = FakeDAV()
    server.events["/cal/home/"]["a.ics"] = ICS
    server.cards["/card/book/"]["ada.vcf"] = "BEGIN:VCARD\r\nFN:Ada Lovelace\r\nEMAIL:ada@example.org\r\nEND:VCARD\r\n"
    server.cards["/card/book/"]["bob.vcf"] = "BEGIN:VCARD\r\nFN:Bob Builder\r\nEMAIL:bob@example.org\r\nEND:VCARD\r\n"
    monkeypatch.setenv("AEL_ACCOUNT_CAL", "dav-pass")
    monkeypatch.setenv("AEL_ACCOUNT_BOOK", "dav-pass")
    yield server
    server.close()


def dav_policy(tmp_path, server, url="/"):
    return make_policy(tmp_path, {"cal": {"kind": "caldav", "url": server.url + url, "username": "me"},
                                  "book": {"kind": "carddav", "url": server.url + url, "username": "me"}},
                       {"calendar.read": ["cal"], "calendar.write": ["cal"], "contacts.read": ["book"]})


def test_caldav_discovers_calendars_and_reads_events(tmp_path, dav):
    pytest.importorskip("dateutil")
    pol = dav_policy(tmp_path, dav)
    got = call(p.events, {"start": "2026-12-21T00:00+01:00", "end": "2026-12-28T00:00+01:00"}, pol, "calendar.events",
               tmp_path)
    assert {e["calendar"] for e in got} == {"Home"} and len(got) == 6
    assert ("PROPFIND", "/principals/me/") in dav.requests


def test_caldav_adds_an_event_to_the_named_calendar(tmp_path, dav):
    pol = dav_policy(tmp_path, dav, "/cal/")
    made = call(p.create, {"title": "Review", "start": "2026-12-29T14:00:00Z", "calendar": "work"}, pol,
                "calendar.create", tmp_path)
    assert made["calendar"] == "Work"
    [(name, ics)] = dav.events["/cal/work/"].items()
    assert name == made["uid"] + ".ics" and "SUMMARY:Review" in ics and "DTSTART:20261229T140000Z" in ics
    with pytest.raises(CapabilityError, match="no calendar 'gym'"):
        call(p.create, {"title": "x", "start": "2026-12-29", "calendar": "gym"}, pol, "calendar.create", tmp_path)


def test_carddav_searches_the_address_book(tmp_path, dav):
    pol = dav_policy(tmp_path, dav)
    [ada] = call(p.contacts, {"query": "Ada"}, pol, "contacts.search", tmp_path)
    assert ada["emails"] == ["ada@example.org"] and ada["book"] == "Book"


def test_dav_refuses_a_redirect_to_another_host_and_a_wrong_password(tmp_path, dav, monkeypatch):
    with pytest.raises(CapabilityError, match="another host"):
        call(p.events, {}, dav_policy(tmp_path, dav, "/redirect/"), "calendar.events", tmp_path)
    monkeypatch.setenv("AEL_ACCOUNT_CAL", "wrong")
    with pytest.raises(CapabilityError) as e:
        call(p.events, {}, dav_policy(tmp_path, dav), "calendar.events", tmp_path)
    assert e.value.type == "AccountRefused"


# ---------------------------------------------------------------- Google and Microsoft, with the app's tokens

class FakeApp:
    """Plays the desktop app on /v1/accounts/jobs: answers each token job from `self.tokens`."""

    def __init__(self, hub, tokens_):
        self.hub, self.tokens, self.jobs = hub, list(tokens_), []
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        before = hub.queue
        self.task = asyncio.run_coroutine_threadsafe(self.follow(), self.loop)
        deadline = time.monotonic() + 5
        while hub.queue is None or hub.queue is before:
            assert time.monotonic() < deadline, "the fake app did not connect"
            time.sleep(0.01)

    async def follow(self):
        async for chunk in self.hub.follow():
            if chunk.startswith("event: job"):
                job = json.loads(chunk.split("data: ", 1)[1])
                self.jobs.append(job)
                token = self.tokens.pop(0) if self.tokens else None
                answer = {"access_token": token, "expires_in": 3600} if token else \
                    {"error": {"code": "not_signed_in", "message": "sign in to this account in Settings → Accounts"}}
                self.hub.complete(job["id"], answer)

    def stop(self):
        self.loop.call_soon_threadsafe(self.task.cancel)
        deadline = time.monotonic() + 5
        while self.hub.attached:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        self.loop.call_soon_threadsafe(self.loop.stop)


@pytest.fixture
def cloud():
    server = FakeCloud()
    hub = tokens.AppAccounts()
    tokens.install(hub)
    app = FakeApp(hub, [server.token])
    yield server, app
    app.stop()
    tokens.install(None, hub)
    server.close()


def cloud_policy(tmp_path, server, kind):
    return make_policy(tmp_path, {"work": {"kind": kind, "address": "me@example.org", "api_url": server.url}},
                       {s: ["work"] for s in ("mail.read", "mail.draft", "mail.send", "calendar.read",
                                              "calendar.write", "contacts.read")})


def test_gmail_search_read_draft_and_send(tmp_path, cloud):
    server, app = cloud
    pol = cloud_policy(tmp_path, server, "google")
    [hit] = call(p.search, {"from": "Ada", "since": "2026-12-01", "unread_only": True}, pol, "mail.search", tmp_path)
    assert hit["subject"] == "Lunch on Friday?" and hit["unread"] and hit["id"] == "m1"
    assert server.requests[0]["query"]["q"] == ["in:inbox from:Ada after:2026/12/01 is:unread"]
    msg = call(p.read, {"id": "m1"}, pol, "mail.read", tmp_path)
    assert msg["text"] == "Shall we meet at noon?"
    call(p.draft, {"to": ["ada@example.org"], "subject": "Re: Lunch", "text": "Yes", "reply_to": "m1"}, pol,
         "mail.draft", tmp_path)
    draft = json.loads(server.requests[-1]["body"])
    assert draft["message"]["threadId"] == "t1"
    raw = base64.urlsafe_b64decode(draft["message"]["raw"] + "==")
    assert b"In-Reply-To: <lunch@example.org>" in raw
    out = call(p.send, {"to": ["ada@example.org"], "subject": "Hi", "text": "Hello"}, pol, "mail.send", tmp_path)
    assert out["id"] == "s1" and server.requests[-1]["path"] == "/gmail/v1/users/me/messages/send"
    assert len(app.jobs) == 1 and app.jobs[0]["account"] == "work"  # one token, kept in memory


def test_google_calendar_and_contacts(tmp_path, cloud):
    server, _ = cloud
    pol = cloud_policy(tmp_path, server, "google")
    got = call(p.events, {"start": "2026-12-28", "end": "2027-01-02"}, pol, "calendar.events", tmp_path)
    assert [(e["title"], e["all_day"], e["recurring"]) for e in got] == [("Standup", False, True),
                                                                         ("Holiday", True, False)]
    made = call(p.create, {"title": "Lunch", "start": "2026-12-30T12:00:00+00:00"}, pol, "calendar.create", tmp_path)
    assert made["link"] == "https://calendar.example/new"
    body = json.loads(server.requests[-1]["body"])
    assert body["start"] == {"dateTime": "2026-12-30T12:00:00+00:00"} and body["end"]["dateTime"].startswith(
        "2026-12-30T13:00")
    [ada] = call(p.contacts, {"query": "ada"}, pol, "contacts.search", tmp_path)
    assert ada["org"] == "Analytical Engines"


def test_graph_mail_calendar_and_contacts(tmp_path, cloud):
    server, _ = cloud
    pol = cloud_policy(tmp_path, server, "microsoft")
    [hit] = call(p.search, {"since": "2026-12-01"}, pol, "mail.search", tmp_path)
    assert hit["subject"] == "Invoice 7" and hit["from"] == "Bob <bob@example.org>" and hit["attachments"]
    assert server.requests[-1]["query"]["$filter"] == ["receivedDateTime ge 2026-12-01T00:00:00Z"]
    call(p.search, {"subject": "invoice"}, pol, "mail.search", tmp_path)
    assert server.requests[-1]["query"]["$search"] == ['"subject:invoice"']
    assert call(p.read, {"id": "AAMk1"}, pol, "mail.read", tmp_path)["text"] == "Please find the invoice."
    call(p.send, {"to": ["bob@example.org"], "subject": "Paid", "text": "Done"}, pol, "mail.send", tmp_path)
    sent = server.requests[-1]
    assert sent["path"] == "/v1.0/me/sendMail" and b"Subject: Paid" in base64.b64decode(sent["body"])
    [event] = call(p.events, {"start": "2026-12-28", "end": "2027-01-02"}, pol, "calendar.events", tmp_path)
    assert event["title"] == "Review" and event["location"] == "Room 2"
    assert datetime.fromisoformat(event["start"]).astimezone(UTC).hour == 14  # asked for UTC (Prefer header)
    [ada] = call(p.contacts, {"query": "ada"}, pol, "contacts.search", tmp_path)
    assert ada["phones"] == ["+44 1"]


def test_an_expired_token_is_asked_again_once(tmp_path):
    server = FakeCloud()
    hub = tokens.AppAccounts()
    tokens.install(hub)
    app = FakeApp(hub, ["tok-stale-1234567", server.token])
    try:
        pol = cloud_policy(tmp_path, server, "google")
        call(p.search, {}, pol, "mail.search", tmp_path)
        assert [j["fresh"] for j in app.jobs] == [False, True]
        assert [r["headers"]["authorization"] for r in server.requests[:2]] == ["Bearer tok-stale-1234567",
                                                                                f"Bearer {server.token}"]
    finally:
        app.stop()
        tokens.install(None, hub)
        server.close()


def test_without_a_sign_in_the_call_says_so(tmp_path):
    server = FakeCloud()
    hub = tokens.AppAccounts()
    tokens.install(hub)
    app = FakeApp(hub, [])
    try:
        with pytest.raises(CapabilityError) as e:
            call(p.search, {}, cloud_policy(tmp_path, server, "google"), "mail.search", tmp_path)
        assert e.value.type == "AccountNotReady" and "Settings → Accounts" in str(e.value)
    finally:
        app.stop()
        tokens.install(None, hub)
        server.close()
    tokens.install(None)
    with pytest.raises(CapabilityError, match="desktop app"):
        call(p.search, {}, cloud_policy(tmp_path, server, "google"), "mail.search", tmp_path)


# ---------------------------------------------------------------- the example

def test_the_inbox_digest_example_with_mocks(tmp_path, capsys):
    from pathlib import Path

    from ael.cli import main

    examples = Path(__file__).parent.parent / "examples"
    policy = tmp_path / "ael.toml"
    policy.write_text('[permissions]\n"mail.read" = ["*"]\n"notes.write" = ["*"]\n')
    assert main(["run", str(examples / "inbox_digest.ael"), "-i", "since=2026-12-24", "--mock",
                 str(examples / "mocks" / "inbox_digest.json"), "-q", "--policy", str(policy)]) == 0
    assert json.loads(capsys.readouterr().out) == {"note": "Inbox/Mail since 2026-12-24.md", "messages": 2}


# ---------------------------------------------------------------- labels and moving (decision 0015, item 10)

def organize_policy(tmp_path, imap_, smtp_):
    return imap_policy(tmp_path, imap_, smtp_, grants={"mail.read": ["home"], "mail.organize": ["home"]})


def test_imap_labels_are_keywords(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    pol = organize_policy(tmp_path, imap_, smtp_)
    out = call(p.label, {"id": "INBOX/7/1", "add": ["Needs reply", "Clients"]}, pol, "mail.label", tmp_path)
    assert out == {"id": "INBOX/7/1", "account": "home", "labels": ["Needs_reply", "Clients"]}
    assert imap_.folders["INBOX"]["messages"][0]["keywords"] == ["Needs_reply", "Clients"]
    assert any(c.startswith("SELECT") for c in imap_.commands)  # read-write, for the change
    out = call(p.label, {"id": "INBOX/7/1", "remove": ["Clients"]}, pol, "mail.label", tmp_path)
    assert out["labels"] == ["Needs_reply"]
    with pytest.raises(CapabilityError, match="add or remove"):
        call(p.label, {"id": "INBOX/7/1"}, pol, "mail.label", tmp_path)
    # a system flag cannot be set through a label: "\\Seen" is the keyword Seen
    assert "Seen" in call(p.label, {"id": "INBOX/7/1", "add": ["\\Seen"]}, pol, "mail.label", tmp_path)["labels"]
    assert not imap_.folders["INBOX"]["messages"][0]["seen"]
    with pytest.raises(CapabilityError, match="cannot be a mail label"):
        call(p.label, {"id": "INBOX/7/1", "add": ["!!!"]}, pol, "mail.label", tmp_path)
    imap_.folders["INBOX"]["validity"] = 99
    with pytest.raises(CapabilityError, match="rebuilt"):
        call(p.label, {"id": "INBOX/7/1", "add": ["x"]}, pol, "mail.label", tmp_path)


def test_imap_move_with_and_without_the_move_extension(tmp_path, mailserver):
    imap_, smtp_ = mailserver
    imap_.add_folder("Archive", "\\Archive")
    imap_.add_folder("Receipts")
    pol = organize_policy(tmp_path, imap_, smtp_)
    imap_.extensions = {"MOVE"}
    out = call(p.move, {"id": "INBOX/7/1", "folder": "archive"}, pol, "mail.move", tmp_path)
    archive = imap_.folders["Archive"]
    assert out == {"id": f"Archive/{archive['validity']}/1", "account": "home", "folder": "archive"}
    assert len(imap_.folders["INBOX"]["messages"]) == 2 and len(archive["messages"]) == 1
    # no MOVE: COPY, mark deleted, and with UIDPLUS expunge only that message
    imap_.extensions = {"UIDPLUS"}
    out = call(p.move, {"id": "INBOX/7/2", "folder": "Receipts"}, pol, "mail.move", tmp_path)
    assert out["id"].startswith("Receipts/") and len(imap_.folders["INBOX"]["messages"]) == 1
    # neither: the original is only marked deleted
    imap_.extensions = set()
    out = call(p.move, {"id": "INBOX/7/3", "folder": "Receipts"}, pol, "mail.move", tmp_path)
    assert out["id"] is None and imap_.folders["INBOX"]["messages"][0]["deleted"]
    assert not any(c.startswith("UID EXPUNGE") or c == "EXPUNGE" for c in imap_.commands[-6:])
    with pytest.raises(CapabilityError, match="no spam folder"):
        call(p.move, {"id": "INBOX/7/3", "folder": "spam"}, pol, "mail.move", tmp_path)


def test_gmail_labels_and_moves_need_the_organize_service(tmp_path, cloud):
    server, _ = cloud
    accounts = {"work": {"kind": "google", "address": "me@example.org", "api_url": server.url}}
    pol = make_policy(tmp_path, accounts, {"mail.organize": ["work"]})
    assert "organize" not in pol.accounts["work"].services  # Gmail's permission to change mail is opt-in
    with pytest.raises(CapabilityError, match="Organize mail") as e:
        call(p.label, {"id": "m1", "add": ["Clients"]}, pol, "mail.label", tmp_path)
    assert e.value.type == "AccountNotReady"
    accounts["work"]["services"] = ["mail", "organize"]
    pol = make_policy(tmp_path, accounts, {"mail.organize": ["work"]})
    out = call(p.label, {"id": "m1", "add": ["Clients", "Needs reply"], "remove": ["unread"]}, pol, "mail.label",
               tmp_path)
    assert out["labels"] == ["Clients", "Needs reply"]  # the new label was made; system labels are not shown
    assert server.label_ids["m1"] == ["INBOX", "Label_1", "Label_3"]
    assert [lb["name"] for lb in server.labels][-1] == "Needs reply"
    call(p.move, {"id": "m1", "folder": "archive"}, pol, "mail.move", tmp_path)
    assert "INBOX" not in server.label_ids["m1"]
    call(p.move, {"id": "m1", "folder": "Receipts"}, pol, "mail.move", tmp_path)
    assert server.labels[-1]["name"] == "Receipts" and server.labels[-1]["id"] in server.label_ids["m1"]


def test_outlook_categories_and_folders(tmp_path, cloud):
    server, _ = cloud
    pol = make_policy(tmp_path, {"work": {"kind": "microsoft", "address": "me@example.org", "api_url": server.url}},
                      {"mail.organize": ["work"]})
    out = call(p.label, {"id": "AAMk1", "add": ["Clients"], "remove": ["blue category"]}, pol, "mail.label", tmp_path)
    assert out["labels"] == ["Clients"] and server.categories["AAMk1"] == ["Clients"]
    assert call(p.move, {"id": "AAMk1", "folder": "spam"}, pol, "mail.move", tmp_path)["id"] == "AAMk1-in-junkemail"
    assert call(p.move, {"id": "AAMk1", "folder": "Receipts"}, pol, "mail.move", tmp_path)["id"] == "AAMk1-in-fold-7"
    with pytest.raises(CapabilityError, match="no folder 'Nope'"):
        call(p.move, {"id": "AAMk1", "folder": "Nope"}, pol, "mail.move", tmp_path)
