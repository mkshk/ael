"""Automations: cron, the [[triggers]] section, and firing in `ael serve` (docs/decisions/0014, items 8-12)."""
import asyncio
import hashlib
import http.client
import json
import socket
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import pytest

from ael.capabilities import Registry
from ael.packs import PackStore
from ael.personal import imap
from ael.policy import Policy, PolicyError
from ael.serve.automations import Automations, Busy, Refused, webhook_token
from ael.triggers import Cron
from fake_mail import FakeIMAP, mime

UTC = timezone.utc
WORKFLOW = """workflow note {
  input { path: String = "none"  word: String = "hi" }
  output { got = input.path  word = input.word }
}
"""


def sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


# ------------------------------------------------------------------ cron


@pytest.mark.parametrize("expr, when, ok", [
    ("0 8 * * 1-5", "2026-12-28 08:00", True),  # a Monday
    ("0 8 * * 1-5", "2026-12-27 08:00", False),  # a Sunday
    ("0 8 * * mon-fri", "2026-12-29 08:00", True),
    ("*/15 * * * *", "2026-12-28 10:45", True),
    ("*/15 * * * *", "2026-12-28 10:46", False),
    ("5-20/5 9 * * *", "2026-12-28 09:15", True),
    ("0 0 1 jan *", "2027-01-01 00:00", True),
    ("0 0 1,15 * *", "2026-12-15 00:00", True),
    ("0 12 13 * 5", "2026-12-13 12:00", True),  # the 13th, or a Friday: either
    ("0 12 13 * 5", "2026-12-18 12:00", True),
    ("0 12 13 * 5", "2026-12-14 12:00", False),
    ("0 12 */2 * 5", "2026-12-11 12:00", True),  # as in Vixie cron, a day field starting with * means both:
    ("0 12 */2 * 5", "2026-12-18 12:00", False),  # an odd day that is a Friday
    ("0 12 */2 * 5", "2026-12-15 12:00", False),
    ("0 0 * * 7", "2026-12-27 00:00", True),  # 7 is Sunday too
    ("0 0 * * 0", "2026-12-27 00:00", True),
])
def test_cron_matches(expr, when, ok):
    cron = Cron.parse(expr)
    moment = datetime.strptime(when, "%Y-%m-%d %H:%M")
    assert cron.matches(moment) is ok


@pytest.mark.parametrize("bad", ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *",
                                 "* * * * 8", "*/0 * * * *", "a * * * *", "5-1 * * * *", "* * * * mon-xyz", 5])
def test_cron_refuses(bad):
    with pytest.raises(ValueError):
        Cron.parse(bad)


# ------------------------------------------------------------------ the policy section


def base_trigger(**kw):
    return {"name": "t1", "workflow": "note.ael", "sha256": "a" * 64, **kw}


def test_trigger_policy(tmp_path):
    p = Policy.from_dict({"triggers": [base_trigger(schedule="0 8 * * *", inputs={"word": "hey"}),
                                       base_trigger(name="drop", folder="in", input="path", pattern="*.pdf"),
                                       base_trigger(name="hook", webhook=True, token_sha256="b" * 64, on=False)],
                          "webhooks": {"port": 47999}}, base=str(tmp_path))
    t = p.triggers.triggers
    assert t["t1"].kind == "schedule" and t["t1"].fixed == {"word": "hey"} and t["t1"].path == str(tmp_path / "note.ael")
    assert t["drop"].folder == str(tmp_path / "in") and t["drop"].pattern == "*.pdf"
    assert not t["hook"].on and p.triggers.webhook_port == 47999
    assert "automation t1: runs note.ael on the schedule 0 8 * * *" in p.describe()
    assert [x.name for x in p.triggers.active] == ["t1", "drop"]
    for bad in ([base_trigger()], [base_trigger(schedule="x")], [base_trigger(schedule="0 8 * * *", folder="x")],
                [base_trigger(folder="in")], [base_trigger(schedule="0 * * * *", input="path")],
                [base_trigger(webhook=True)], [base_trigger(webhook=False, token_sha256="b" * 64)],
                [base_trigger(schedule="0 * * * *", sha256="zz")], [base_trigger(schedule="0 * * * *", name="Bad")],
                [base_trigger(schedule="0 * * * *", workflow="x.txt")],
                [base_trigger(schedule="0 * * * *", extra=1)],
                [base_trigger(schedule="0 * * * *"), base_trigger(schedule="1 * * * *")],
                [base_trigger(folder="in", input="path", inputs={"path": "x"})],
                [base_trigger(mail={"account": "nope"}, input="message")],
                [base_trigger(schedule="0 * * * *", inputs={"when": datetime(2026, 1, 1)})],
                [base_trigger(schedule="0 * * * *", pattern="*.pdf")], {"t": 1}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"triggers": bad}, base=str(tmp_path))
    for bad in ({"port": 80}, {"port": "47100"}, {"host": "0.0.0.0"}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"webhooks": bad}, base=str(tmp_path))


# ------------------------------------------------------------------ firing


class FakeManager:
    """Plays the run manager: start() records the run; statuses are set by the test."""

    def __init__(self, packs: Path | None = None):
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.started, self.status = [], {}
        self.packs = PackStore(packs or Path("/nonexistent/ael-packs"))  # workflows under it run as a pack's

    def registry(self):
        return Registry.default()

    async def start(self, doc, workflow, inputs, mode, creator, mocks=None, workdir=None, pack=None):
        run_id = f"run{len(self.started) + 1:09d}"
        self.started.append({"id": run_id, "workflow": workflow, "inputs": inputs, "creator": creator, "mode": mode,
                             "pack": pack})
        self.status[run_id] = "running"
        return run_id

    def get_run(self, run_id):
        return {"run_id": run_id, "status": self.status[run_id]}

    def finish(self):
        for k in self.status:
            self.status[k] = "succeeded"

    def close(self):
        self.loop.call_soon_threadsafe(self.loop.stop)


class FakeProfile:
    def __init__(self, root: Path, data: dict):
        self.root = root
        self.policy_path = root / "ael.toml"
        self.policy_path.write_text("# the test sets the policy\n")
        self.data = data

    def policy(self):
        return Policy.from_dict(self.data, base=str(self.root))

    def set(self, data):
        self.data = data
        self.policy_path.write_text(f"# {time.time()}\n")  # a new mtime: automations reload


class Clock:
    def __init__(self, when: datetime):
        self.now = when.timestamp()

    def __call__(self):
        return self.now

    def at(self, when: datetime):
        self.now = when.timestamp()


def utc_minute(ts):
    return datetime.fromtimestamp(ts, UTC).replace(tzinfo=None, second=0, microsecond=0)


@pytest.fixture
def setup(tmp_path):
    (tmp_path / "note.ael").write_bytes(WORKFLOW.encode())
    managers = []

    def make(triggers, when=datetime(2026, 12, 28, 7, 59, tzinfo=UTC), local=utc_minute, extra=None):
        manager = FakeManager()
        managers.append(manager)
        profile = FakeProfile(tmp_path, {"triggers": triggers, **(extra or {})})
        clock = Clock(when)
        auto = Automations(manager, profile, clock=clock, local=local, folder_every_s=0)
        auto.reconcile()
        auto._catch_up()
        return auto, manager, profile, clock

    yield make
    for m in managers:
        m.close()


def schedule(expr="0 8 * * *", **kw):
    return {"name": "daily", "workflow": "note.ael", "sha256": sha(WORKFLOW), "schedule": expr, **kw}


def test_a_schedule_fires_once_a_minute_and_skips_while_busy(setup):
    auto, manager, _, clock = setup([schedule(inputs={"word": "morning"})])
    auto.tick()
    assert manager.started == []
    clock.at(datetime(2026, 12, 28, 8, 0, 5, tzinfo=UTC))
    auto.tick()
    auto.tick()
    assert [(s["creator"], s["inputs"]) for s in manager.started] == [("trigger:daily", {"word": "morning"})]
    clock.at(datetime(2026, 12, 29, 8, 0, 1, tzinfo=UTC))  # the run of yesterday still waits for an approval
    auto.tick()
    state = auto.status()["triggers"][0]
    assert len(manager.started) == 1 and len(state["skipped"]) == 1
    assert state["last_run"] == {"id": "run000000001", "status": "running"} and state["next"] == "2026-12-30T08:00"
    manager.finish()
    clock.at(datetime(2026, 12, 30, 8, 0, 1, tzinfo=UTC))
    auto.tick()
    assert len(manager.started) == 2 and auto.status()["triggers"][0]["fired"] == 2


def test_missed_times_are_recorded_not_run(setup, tmp_path):
    auto, manager, profile, clock = setup([schedule("0 * * * *")])
    clock.at(datetime(2026, 12, 28, 8, 0, 1, tzinfo=UTC))
    auto.tick()
    auto.stop()
    assert len(manager.started) == 1
    # AEL was not running from 08:00 until 11:30
    later = Automations(manager, profile, clock=Clock(datetime(2026, 12, 28, 11, 30, tzinfo=UTC)), local=utc_minute)
    later.reconcile()
    later._catch_up()
    assert later.status()["triggers"][0]["missed"] == ["2026-12-28T09:00", "2026-12-28T10:00", "2026-12-28T11:00"]
    assert len(manager.started) == 1
    # the computer slept from 11:30 to 13:10
    later.clock.at(datetime(2026, 12, 28, 13, 10, tzinfo=UTC))
    later.tick()
    assert later.status()["triggers"][0]["missed"][-2:] == ["2026-12-28T12:00", "2026-12-28T13:00"]
    assert len(manager.started) == 1


def test_clock_changes(setup):
    zoneinfo = pytest.importorskip("zoneinfo")
    try:
        berlin = zoneinfo.ZoneInfo("Europe/Berlin")
    except zoneinfo.ZoneInfoNotFoundError:
        pytest.skip("no time zone data")

    def local(ts):
        return datetime.fromtimestamp(ts, berlin).replace(tzinfo=None, second=0, microsecond=0)

    # 2027-03-28: 02:00 becomes 03:00, so 02:30 never comes. 2027-10-31: 03:00 becomes 02:00, so 02:30 comes twice.
    auto, manager, _, clock = setup([schedule("30 2 * * *")], when=datetime(2027, 3, 27, 23, 0, tzinfo=UTC),
                                    local=local)
    for minute in range(0, 4 * 60):
        clock.now = datetime(2027, 3, 27, 23, 0, tzinfo=UTC).timestamp() + minute * 60
        auto.tick()
    assert manager.started == []
    clock.now = datetime(2027, 10, 30, 23, 0, tzinfo=UTC).timestamp()
    auto.last_minute = clock.now
    for minute in range(0, 4 * 60):
        clock.now = datetime(2027, 10, 30, 23, 0, tzinfo=UTC).timestamp() + minute * 60
        auto.tick()
        manager.finish()
    assert len(manager.started) == 1


def test_a_changed_workflow_stops_the_trigger(setup, tmp_path):
    auto, manager, _, clock = setup([schedule()])
    (tmp_path / "note.ael").write_bytes(WORKFLOW.replace("hi", "hello").encode())
    clock.at(datetime(2026, 12, 28, 8, 0, 1, tzinfo=UTC))
    auto.tick()
    state = auto.status()["triggers"][0]
    assert manager.started == [] and state["changed"] and "confirm it again" in state["problem"]
    with pytest.raises(Refused):
        auto.run_now("daily")


def test_triggers_check_the_workflow_inputs(setup, tmp_path):
    auto, manager, profile, _ = setup([schedule(inputs={"nope": 1})])
    with pytest.raises(Refused, match="has no input nope"):
        auto.run_now("daily")
    (tmp_path / "need.ael").write_bytes(WORKFLOW.replace('path: String = "none"', "path: String").encode())
    profile.set({"triggers": [schedule(workflow="need.ael", sha256=sha(WORKFLOW.replace('path: String = "none"',
                                                                                       "path: String")))]})
    with pytest.raises(Refused, match="needs the input path"):
        auto.run_now("daily")


def test_pause_and_run_now(setup):
    auto, manager, _, clock = setup([schedule()])
    auto.pause(True)
    clock.at(datetime(2026, 12, 28, 8, 0, 1, tzinfo=UTC))
    auto.tick()
    assert manager.started == [] and auto.status()["paused"]
    assert auto.run_now("daily") == "run000000001"
    with pytest.raises(Busy):
        auto.run_now("daily")
    with pytest.raises(KeyError):
        auto.run_now("nope")
    auto.pause(False)
    assert not auto.status()["paused"]


def test_folder_triggers(setup, tmp_path):
    inbox = tmp_path / "in"
    inbox.mkdir()
    (inbox / "old.txt").write_text("there before")
    auto, manager, _, clock = setup([{"name": "drop", "workflow": "note.ael", "sha256": sha(WORKFLOW),
                                      "folder": "in", "input": "path", "pattern": "*.txt"}])
    auto.tick()
    assert manager.started == []  # the file already there is not new
    (inbox / "a.txt").write_text("hello")
    (inbox / "b.txt").write_text("world")
    (inbox / "c.pdf").write_text("not matched")
    import os

    past = time.time() - 10
    for name in ("a.txt", "b.txt"):
        os.utime(inbox / name, (past, past))
    auto.tick()
    assert [s["inputs"]["path"] for s in manager.started] == [str(inbox / "a.txt")]  # one run at a time
    auto.tick()
    assert len(manager.started) == 1  # b.txt waits while a.txt's run is busy
    manager.finish()
    auto.tick()
    assert [Path(s["inputs"]["path"]).name for s in manager.started] == ["a.txt", "b.txt"]
    manager.finish()
    auto.tick()
    assert len(manager.started) == 2


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def post(port, path, body=b"{}", headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    conn.request("POST", path, body=body, headers={"Content-Type": "application/json", **(headers or {})})
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    return resp.status, json.loads(data) if data else None


def test_webhooks(setup):
    token, digest = webhook_token()
    port = free_port()
    hook = {"name": "hook", "workflow": "note.ael", "sha256": sha(WORKFLOW), "webhook": True, "token_sha256": digest,
            "inputs": {"word": "fixed"}}
    auto, manager, profile, _ = setup([hook], extra={"webhooks": {"port": port}})
    good = {"Authorization": f"Bearer {token}"}
    try:
        assert post(port, "/hooks/hook", b'{"path": "/x"}')[0] == 401
        assert post(port, "/hooks/hook", b'{}', {"Authorization": "Bearer wrong"})[0] == 401
        assert post(port, "/hooks/hook", b'{}', {**good, "Origin": "https://evil.example"})[0] == 403
        assert post(port, "/hooks/nope", b'{}', good)[0] == 404
        assert post(port, "/hooks/hook", b'[1]', good)[0] == 400
        assert post(port, "/hooks/hook", b'x' * (64 * 1024 + 1), good)[0] == 413
        assert post(port, "/hooks/hook", b'{"word": "mine"}', good)[0] == 422  # fixed by the automation
        assert post(port, "/hooks/hook", b'{"other": 1}', good)[0] == 422  # not an input of the workflow
        assert post(port, "/hooks/hook", b'{}', {**good, "Host": "evil.example"})[0] == 421
        status, body = post(port, "/hooks/hook", b'{"path": "/tmp/a"}', good)
        assert status == 202 and body == {"run_id": "run000000001"}
        assert manager.started[0]["inputs"] == {"word": "fixed", "path": "/tmp/a"}
        assert post(port, "/hooks/hook", b'{}', good)[0] == 429
        assert len(auto.status()["triggers"][0]["skipped"]) == 1
        profile.set({"triggers": [{**hook, "on": False}], "webhooks": {"port": port}})
        auto.reconcile()
        with pytest.raises(OSError):  # no webhook trigger on: nothing listens
            post(port, "/hooks/hook", b'{}', good)
    finally:
        auto.stop()


def test_imap_idle_helpers(monkeypatch, tmp_path):
    server = FakeIMAP()
    monkeypatch.setenv("AEL_ACCOUNT_HOME", "app-pass")
    try:
        p = Policy.from_dict({"accounts": {"home": {"kind": "imap", "address": "me@example.org",
                                                    "imap_host": "127.0.0.1", "imap_port": server.port,
                                                    "smtp_host": "127.0.0.1", "smtp_port": 25}}}, base=str(tmp_path))
        server.add("INBOX", mime("a@example.org", "me@example.org", "One", "1"))
        with imap.connect(p.accounts["home"]) as conn:
            imap.select(conn, "INBOX")
            assert imap.next_uid(conn, "INBOX") == 2 and imap.newer(conn, 1) == [] and imap.newer(conn, 0) == [1]
            stop = threading.Event()
            assert imap.idle(conn, stop, 0.6) is False  # nothing arrived
            threading.Timer(0.3, lambda: server.add("INBOX", mime("b@example.org", "me@example.org", "Two", "2"))).start()
            assert imap.idle(conn, stop, 10) is True
            assert imap.newer(conn, 1) == [2]
        assert server.commands.count("IDLE") == 2
    finally:
        server.close()


def test_mail_triggers_over_imap(setup, monkeypatch):
    server = FakeIMAP()
    monkeypatch.setenv("AEL_ACCOUNT_HOME", "app-pass")
    server.add("INBOX", mime("a@example.org", "me@example.org", "Before", "there before"))
    account = {"kind": "imap", "address": "me@example.org", "imap_host": "127.0.0.1", "imap_port": server.port,
               "smtp_host": "127.0.0.1", "smtp_port": 25}
    trigger = {"name": "mail", "workflow": "note.ael", "sha256": sha(WORKFLOW), "mail": {"account": "home"},
               "input": "path"}
    auto, manager, _, _ = setup([trigger], extra={"accounts": {"home": account}})
    try:
        deadline = time.monotonic() + 10
        while not any(c.startswith("IDLE") for c in server.commands):
            assert time.monotonic() < deadline, server.commands
            time.sleep(0.05)
        assert manager.started == []  # the message already there is not new
        server.add("INBOX", mime("b@example.org", "me@example.org", "New", "after"))
        deadline = time.monotonic() + 10
        while not manager.started:
            assert time.monotonic() < deadline
            time.sleep(0.05)
        assert manager.started[0]["inputs"]["path"] == imap.make_id("INBOX", 7, 2)
        assert auto.status()["triggers"][0]["problem"] is None
    finally:
        auto.stop()
        server.close()


def test_mail_triggers_for_cloud_accounts(setup, monkeypatch):
    from ael.personal import cloud

    inbox = [{"id": "m1"}]
    monkeypatch.setattr(cloud, "gmail_search", lambda *a: list(reversed(inbox)))
    trigger = {"name": "mail", "workflow": "note.ael", "sha256": sha(WORKFLOW), "mail": {"account": "work"},
               "input": "path"}
    auto, manager, _, _ = setup([trigger], extra={"accounts": {"work": {"kind": "google", "address": "me@x.org"}}})
    watch = auto.mail["mail"]
    try:
        watch.stop()  # drive it by hand
        watch.stop_event.clear()
        watch._cloud()
        assert manager.started == []  # m1 was there before
        inbox.extend([{"id": "m2"}, {"id": "m3"}])
        watch._cloud()
        assert [s["inputs"]["path"] for s in manager.started] == ["m2"]  # one run at a time
        manager.finish()
        watch._cloud()
        assert [s["inputs"]["path"] for s in manager.started] == ["m2", "m3"]
    finally:
        auto.stop()
