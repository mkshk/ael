"""Computer use in the engine (ael.computer, capabilities/impl/computer.py): sessions, approvals, targets and the
app's answers, with a fake desktop app on the job stream. The helper's own checks are in test_hands.py."""
from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest

from ael import computer as cu
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.models.config import ModelConfig, ModelConfigError, Role
from ael.permissions import PermissionSet
from ael.policy import Policy, PolicyError
from ael.readiness import Machine, status
from ael.runtime import Bindings, RunOptions, Runtime, resume
from ael.runtime.errors import CapabilityError
from ael.store import SQLiteStore

REG = Registry.default()
EDITOR = {"pid": 42, "app": "editor", "name": "Editor", "title": "Invoice 7"}
JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"\0" * 64).decode()


def elements():
    return [
        {"role": "textbox", "name": "Customer", "box": [100, 100, 300, 30], "focused": True},
        {"role": "checkbox", "name": "Paid", "box": [100, 150, 20, 20]},
        {"role": "button", "name": "Save invoice", "box": [100, 200, 120, 30]},
        {"role": "button", "name": "Delete invoice", "box": [240, 200, 120, 30]},
        {"role": "password", "name": "PIN", "box": [100, 260, 120, 30], "password": True},
    ]


class FakeDesktop:
    """Plays the desktop app and its helper: one app on a 1280×800 screen, and what each job asks."""

    def __init__(self, hub):
        self.hub, self.jobs, self.acts, self.ended = hub, [], [], []
        self.app = dict(EDITOR)
        self.elements = elements()
        self.focus: dict | None = self.elements[0]
        self.protected = False
        self.there: dict | None = None  # who `target` finds at a point, when another window is there now
        self.error: str | None = None  # answer every job with this error code
        self.clipboard = "copied earlier"
        self.displays: list[dict] = []  # several displays, as the app lists them
        self.installed = [
            {"id": "org.gnome.Calculator.desktop", "name": "Calculator", "aliases": ["gnome-calculator"]},
            {"id": "libreoffice-calc.desktop", "name": "LibreOffice Calc", "aliases": ["libreoffice"]},
            {"id": "org.keepassxc.KeePassXC.desktop", "name": "KeePassXC", "aliases": ["keepassxc"]},
            {"id": "ael.desktop", "name": "AEL", "aliases": ["ael"], "protected": True},
        ]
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
                answer = await asyncio.to_thread(self.answer, job)
                if answer is not None:
                    self.hub.complete(job["id"], answer)

    def at(self, x, y):
        inside = [e for e in self.elements
                  if e["box"][0] <= x < e["box"][0] + e["box"][2] and e["box"][1] <= y < e["box"][1] + e["box"][3]]
        return min(inside, key=lambda e: e["box"][2] * e["box"][3]) if inside else None

    def who(self, element):
        return {**self.app, "element": element, "protected": False,
                "focus": {"pid": self.app["pid"], "element": self.focus}}

    def answer(self, job):
        if job["op"] == "end":
            self.ended.append(job["run_id"])
            return None
        if self.error:
            return {"error": {"code": self.error, "message": f"the app says {self.error}"}}
        if job["op"] == "observe":
            screen = {"width": 1280, "height": 800}
            if self.displays:
                screen = {**self.displays[(job.get("display") or 1) - 1], "display": job.get("display") or 1}
                screen.pop("id")
            out = {"screen": screen, "focus": self.who(None), "shot": {"id": "shot-1"},
                   "elements": self.elements if job.get("tree") else [], "displays": self.displays}
            if job.get("image"):
                out["image"] = {"data": JPEG, "width": 1288, "height": 805}
            return out
        if job["op"] == "target":
            out = self.who(None if job["x"] is None else self.at(job["x"], job["y"]))
            return {**out, **self.there} if self.there else out
        if job["op"] == "apps":
            q = job["query"].lower()
            return {"apps": [{**a, "exact": q in (a["name"].lower(), a["id"].lower())} for a in self.installed
                             if q in a["name"].lower() or q in a["id"].lower()]}
        if job["op"] == "clipboard":
            self.acts.append(job)
            if job["action"] == "write":
                self.clipboard = job["text"]
                return {"ok": True}
            return {"text": self.clipboard, "truncated": False}
        if job["op"] == "act":
            self.acts.append(job)
            if job["action"]["action"] == "open":
                return {"how": "launched", "app": {"id": job["action"]["app"]},
                        "target": {**self.who(None), "name": "Calculator", "app": "gnome-calculator",
                                   "title": "Calculator"}}
            return {"target": self.who(None)}
        return {"error": {"code": "bad_request", "message": "unknown op"}}

    def stop(self):
        self.loop.call_soon_threadsafe(self.task.cancel)
        deadline = time.monotonic() + 5
        while self.hub.attached:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        self.loop.call_soon_threadsafe(self.loop.stop)


@pytest.fixture
def desktop(monkeypatch):
    from ael import ocr

    monkeypatch.setenv("AEL_OCR", "none")  # the OCR tests below give their own engine
    ocr._choose.cache_clear()
    hub = cu.AppComputer()
    cu.install(hub)
    app = FakeDesktop(hub)
    yield app
    app.stop()
    cu.install(None, hub)


@pytest.fixture
def store(tmp_path):
    s = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    yield s
    s.close()


def policy(apps=("editor",), computer=None, models=None) -> Policy:
    data = {"permissions": {"computer.control": list(apps)}}
    if computer:
        data["computer"] = computer
    data["models"] = models or {"roles": {"default": "qwen3.5:9b", "vision": "qwen3-vl:8b"}}
    return Policy.from_dict(data, base="/")


def compile_src(body, apps=("editor",)):
    grant = ", ".join(f'"{a}"' for a in apps)
    src = f"workflow w {{ permissions {{ computer.control: [{grant}] }} {body} }}"
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message) for d in result.diagnostics.errors]
    return lower(result, src)


def run(doc, store, pol, run_id=None):
    opts = RunOptions(store=store, policy=pol, workdir="/")
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])  # the manifests' own implementations
    if run_id is None:
        return Runtime(doc, bindings, opts).run_sync("w", {})
    return asyncio.run(resume(store, run_id, bindings, opts))


SAVE_THEN_DELETE = '''
step seen { use computer.observe }
step saved { use computer.click target: "e3" }
step gone { use computer.click target: "e4" }
output { o = gone }
'''


# ---------------------------------------------------------------- sessions and approvals

def test_a_run_asks_for_the_session_first_then_only_for_irreversible_actions(desktop, store):
    doc, pol = compile_src(SAVE_THEN_DELETE), policy()
    first = run(doc, store, pol)
    assert first.status == "waiting" and first.pending_approvals == ["seen@session1"]
    assert desktop.jobs == []  # nothing is looked at before the person says yes
    [session] = store.approvals(first.run_id)
    assert session["capability"] == "computer.session" and session["args"] == {"apps": ["editor"], "minutes": 30}
    assert "editor" in session["reason"] and session["preview"]["session"]["first"].startswith("computer.observe")

    assert store.decide(first.run_id, "seen@session1", True, "tester")
    second = run(doc, store, pol, first.run_id)
    assert second.status == "waiting" and second.pending_approvals == ["gone"]
    [save] = desktop.acts  # Save ran without asking: the session covers it
    assert save["action"] == {"action": "click", "x": 160, "y": 215, "button": "left", "count": 1}
    assert save["expect"] == {"pid": 42, "element": {"role": "button", "name": "Save invoice"}}
    assert save["scope"]["apps"] == ["editor"] and "1password" in save["scope"]["deny_apps"]
    [ask] = store.approvals(first.run_id)
    assert ask["path"] == "gone" and "may not be undone" in ask["reason"]
    preview = ask["preview"]
    assert preview["element"]["name"] == "Delete invoice" and preview["app"]["name"] == "Editor"
    assert "Delete invoice" in preview["irreversible"] and preview["point"] == [300, 215]
    assert preview["shot"] == {"id": "shot-1", "box": [240, 200, 120, 30]}

    assert store.decide(first.run_id, "gone", True, "tester")
    desktop.elements[3]["name"] = "Delete invoice"  # still there
    done = run(doc, store, pol, first.run_id)
    assert done.ok and done.outputs["o"]["element"] == "button 'Delete invoice'"
    assert desktop.acts[-1]["action"]["x"] == 300 and desktop.acts[-1]["expect"]["element"]["name"] == "Delete invoice"


def test_an_unnamed_element_at_the_point_does_not_hide_the_name_of_what_was_observed(desktop, store):
    # The hit test stops at an unnamed part of Delete invoice (CI's Chromium did): the click still asks.
    desktop.there = {"element": {"role": "other", "name": None, "box": [250, 205, 60, 20]}}
    doc, pol = compile_src(SAVE_THEN_DELETE), policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.pending_approvals == ["gone"] and len(desktop.acts) == 1  # Save ran; Delete waits
    asks = [a for a in store.approvals(r.run_id) if a["status"] == "pending"]
    assert [a["path"] for a in asks] == ["gone"] and "Delete invoice" in asks[0]["preview"]["irreversible"]


def test_a_denied_session_fails_the_call(desktop, store):
    doc, pol = compile_src(SAVE_THEN_DELETE), policy()
    first = run(doc, store, pol)
    store.decide(first.run_id, "seen@session1", False, "tester")
    r = run(doc, store, pol, first.run_id)
    assert r.status == "failed" and r.error["type"] == "ApprovalDenied" and "session" in r.error["message"]
    assert desktop.jobs == []


def approve_session(doc, store, pol):
    first = run(doc, store, pol)
    assert first.pending_approvals[0].endswith("@session1"), first.pending_approvals
    store.decide(first.run_id, first.pending_approvals[0], True, "tester")
    return first.run_id


def test_every_action_asks_when_the_policy_says_so(desktop, store):
    doc = compile_src('step seen { use computer.observe }\nstep saved { use computer.click target: "e3" }')
    pol = policy(computer={"approve": "every"})
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.pending_approvals == ["saved"] and desktop.acts == []
    assert "every computer action" in store.approvals(r.run_id)[0]["reason"]


def test_typing_never_goes_into_a_password_field_and_asks_when_the_field_is_unknown(desktop, store):
    doc = compile_src('step t { use computer.type text: "hello" }')
    pol = policy()
    run_id = approve_session(doc, store, pol)
    desktop.focus = desktop.elements[4]  # the PIN field
    r = run(doc, store, pol, run_id)
    assert r.status == "failed" and r.error["type"] == "PermissionDenied" and "password" in r.error["message"]
    assert desktop.acts == []

    doc = compile_src('step t { use computer.type text: "hello" }')
    run_id = approve_session(doc, store, pol)
    desktop.focus = None  # an app that shows no elements: AEL cannot tell where the keyboard is
    r = run(doc, store, pol, run_id)
    assert r.pending_approvals == ["t"] and "cannot tell which field" in store.approvals(run_id)[0]["reason"]
    assert store.approvals(run_id)[0]["preview"]["text"] == "hello"


def test_enter_in_a_field_asks_and_tab_does_not(desktop, store):
    doc = compile_src('step a { use computer.key keys: ["tab"] }\nstep b { use computer.key keys: ["enter"] }')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert [j["action"]["keys"] for j in desktop.acts] == [["tab"]]
    assert r.pending_approvals == ["b"] and "submit" in store.approvals(r.run_id)[0]["reason"]


@pytest.mark.parametrize("there,word", [
    ({"name": "1Password", "app": "com.1password.1password"}, "deny list"),
    ({"title": "Online Banking - Chase"}, "bank"),
    ({"title": "Feed | LinkedIn"}, "linkedin"),
    ({"name": "Mail", "app": "com.apple.mail"}, "outside this run's computer.control grant"),
    ({"protected": True}, "AEL's own window"),
])
def test_refused_targets_never_reach_the_app(desktop, store, there, word):
    doc = compile_src('step seen { use computer.observe }\nstep saved { use computer.click target: "e3" }')
    pol = policy()
    run_id = approve_session(doc, store, pol)
    desktop.there = there  # what is at e3 now
    r = run(doc, store, pol, run_id)
    assert r.status == "failed" and r.error["type"] == "PermissionDenied" and word in r.error["message"]
    assert desktop.acts == []
    seen = r.nodes["seen"]
    assert seen.state == "SUCCEEDED"


def test_observing_a_denied_app_shows_nothing_of_it(desktop, store):
    doc = compile_src('step seen { use computer.observe }\noutput { o = seen }')
    pol = policy()
    run_id = approve_session(doc, store, pol)
    desktop.app.update(name="KeePassXC", app="keepassxc")
    r = run(doc, store, pol, run_id)
    assert r.ok and r.outputs["o"]["elements"] == [] and "deny list" in r.outputs["o"]["note"]


def test_a_stop_ends_the_session_and_the_next_call_asks_again(desktop, store):
    doc = compile_src('step seen { use computer.observe }\nstep saved { use computer.click target: "e3" }')
    pol = policy()
    run_id = approve_session(doc, store, pol)
    desktop.error = "stopped"
    r = run(doc, store, pol, run_id)
    assert r.status == "failed" and r.error["type"] == "Stopped"
    hub = cu.app_computer()
    state, _ = cu.session_state(store.approvals(run_id, None), "x", hub.ended.get(run_id))
    assert state == "none"  # the approved session is over


def test_a_description_is_found_by_the_vision_model(desktop, store, monkeypatch):
    from ael.models import client

    asked = []

    def chat(role, messages, **kw):
        asked.append((role.model, messages[0]["content"], messages[0]["images"]))
        return client.Reply(answer[0], role.model, 1, 1, True)

    answer = ['{"point_2d": [125, 269]}']  # the middle of Save invoice, on a 0-1000 scale
    monkeypatch.setattr(client, "chat", chat)
    doc = compile_src('step c { use computer.click target: "the save button" }\noutput { o = c }')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.ok, r.error
    [(model, prompt, images)] = asked
    assert model == "qwen3-vl:8b" and "the save button" in prompt and "0-1000" in prompt and images == [JPEG]
    image_job = next(j for j in desktop.jobs if j["op"] == "observe")
    assert image_job["image"] == {"longest": 1288, "grid": 1} and image_job["tree"] is False
    [act] = desktop.acts
    assert act["action"]["x"] == 160 and act["action"]["y"] == 215
    assert act["expect"]["element"]["name"] == "Save invoice"

    # the model's point lands on Delete invoice: judged on what is there, not on the words, so it asks
    answer[0] = '{"point_2d": [234, 268]}'
    doc = compile_src('step c { use computer.click target: "the save button" }')
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.pending_approvals == ["c"] and len(desktop.acts) == 1
    ask = store.approvals(r.run_id)[0]
    assert ask["preview"]["element"]["name"] == "Delete invoice" and ask["preview"]["description"] == "the save button"


def test_a_name_from_the_observation_is_found_in_the_tree_before_the_vision_model(desktop, store, monkeypatch):
    from ael.models import client

    def chat(*a, **kw):
        raise AssertionError("the tree names it: no vision model")

    monkeypatch.setattr(client, "chat", chat)
    doc = compile_src('''
step seen { use computer.observe }
step saved { use computer.click target: "save  INVOICE" }
step gone { use computer.click target: "Delete invoice" }
output { o = gone }
''')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.pending_approvals == ["gone"]  # judged on the element, as for an id
    [save] = desktop.acts
    assert save["action"]["x"] == 160 and save["expect"]["element"]["name"] == "Save invoice"
    ask = next(a for a in store.approvals(r.run_id) if a["path"] == "gone")
    assert ask["preview"]["element"]["name"] == "Delete invoice" and ask["preview"]["via"] == "tree"
    assert not any(j["op"] == "observe" and j.get("image") for j in desktop.jobs)  # no screenshot for the model

    # two elements with the name: the one that can be acted on, or else ask for an id
    desktop.elements.append({"role": "text", "name": "Save invoice", "box": [100, 600, 120, 20]})
    doc = compile_src('step seen { use computer.observe }\nstep saved { use computer.click target: "Save invoice" }')
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.ok and desktop.acts[-1]["action"]["y"] == 215
    desktop.elements.append({"role": "button", "name": "Save invoice", "box": [400, 600, 120, 30]})
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.status == "failed" and r.error["type"] == "InputError" and "e3, e7" in r.error["message"]


# ---------------------------------------------------------------- opening apps (decision 0024)

def test_an_app_opens_within_the_session_by_its_name(desktop, store):
    doc = compile_src('step o { use computer.open_app app: "calculator" }\noutput { r = o }', apps=("Calculator",))
    pol = policy(apps=("Calculator",))
    first = run(doc, store, pol)
    assert first.pending_approvals == ["o@session1"] and desktop.jobs == []
    store.decide(first.run_id, "o@session1", True, "tester")
    r = run(doc, store, pol, first.run_id)
    assert r.ok, r.error
    assert r.outputs["r"] == {"app": "Calculator", "how": "launched", "front": "Calculator", "title": "Calculator",
                              "note": None}
    [apps] = [j for j in desktop.jobs if j["op"] == "apps"]
    assert apps["query"] == "calculator"
    [act] = desktop.acts
    assert act["action"] == {"action": "open", "app": "org.gnome.Calculator.desktop"} and act["expect"] is None
    assert act["scope"]["apps"] == ["calculator"]


@pytest.mark.parametrize("name,grant,kind,word", [
    ("photoshop", "*", "TargetNotFound", "no installed app"),
    ("calc", "*", "InputError", "'Calculator', 'LibreOffice Calc'"),
    ("KeePassXC", "*", "PermissionDenied", "deny list"),
    ("AEL", "*", "PermissionDenied", "AEL's own window"),
    ("LibreOffice Calc", "Calculator", "PermissionDenied", "outside this run's computer.control grant"),
])
def test_an_app_that_cannot_be_opened_never_reaches_the_app(desktop, store, name, grant, kind, word):
    doc = compile_src(f'step o {{ use computer.open_app app: "{name}" }}', apps=(grant,))
    pol = policy(apps=(grant,))
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.status == "failed" and r.error["type"] == kind and word in r.error["message"], r.error
    assert desktop.acts == []


def test_apps_are_picked_by_exact_name_and_checked_like_any_answer():
    apps = [cu.clean_app(a) for a in ({"id": "a.desktop", "name": "Calc", "exact": True},
                                      {"id": "b.desktop", "name": "Calc Pro"}, {"id": 3, "name": "x"}, "junk")]
    assert apps[2] is None and apps[3] is None
    assert cu.pick_app(apps[:2], "calc")["id"] == "a.desktop"
    assert cu.pick_app(apps[1:2], "pro")["id"] == "b.desktop"
    with pytest.raises(CapabilityError) as exc:
        cu.pick_app([{**apps[0], "exact": False}, apps[1]], "c")
    assert exc.value.type == "InputError"
    assert cu.identities({"app": "x.desktop", "name": "X", "aliases": ["xapp"]}) == ["x.desktop", "x", "xapp"]
    assert cu.granted({"app": "org.gnome.Calculator.desktop", "name": "Calculator",
                       "aliases": ["gnome-calculator"]}, ["gnome-calculator"])


# ---------------------------------------------------------------- the clipboard (decision 0024)

def test_the_clipboard_asks_for_each_read_and_write_and_needs_no_session(desktop, store):
    doc = compile_src('step w { use computer.clipboard_write text: "Order 1042" }\n'
                      'step r { use computer.clipboard_read after: [w] }\noutput { o = r }')
    pol = policy()
    first = run(doc, store, pol)
    assert first.pending_approvals == ["w"]  # no session asked
    [ask] = store.approvals(first.run_id)
    assert ask["capability"].startswith("computer.clipboard_write") and "replaces what you copied" in ask["reason"]
    assert ask["preview"] == {"action": "clipboard_write", "text": "Order 1042", "characters": 10}
    store.decide(first.run_id, "w", True, "tester")
    second = run(doc, store, pol, first.run_id)
    assert second.pending_approvals == ["r"] and desktop.clipboard == "Order 1042"
    read = [a for a in store.approvals(first.run_id) if a["path"] == "r"][0]
    assert "another app" in read["reason"] and read["preview"] == {"action": "clipboard_read"}
    store.decide(first.run_id, "r", True, "tester")
    done = run(doc, store, pol, first.run_id)
    assert done.ok and done.outputs["o"] == {"text": "Order 1042", "truncated": False}
    assert [j["op"] for j in desktop.jobs] == ["clipboard", "clipboard"]


def test_the_clipboard_asks_whatever_the_approvals_policy_says(desktop, store):
    pol = Policy.from_dict({"permissions": {"computer.control": ["editor"]}, "approvals": {"effects": []}}, base="/")
    assert pol.needs_approval("computer.clipboard_read", "read") and pol.needs_approval("computer.clipboard_write",
                                                                                        "write")
    doc = compile_src('step big { use computer.clipboard_write text: "' + "x" * 100_001 + '" }')
    r = run(doc, store, pol)
    assert r.status == "failed" and r.error["type"] == "InputError" and desktop.jobs == []


# ---------------------------------------------------------------- several displays (decision 0024)

def test_observe_names_the_displays_and_a_described_target_lands_on_the_one_observed(desktop, store, monkeypatch):
    from ael.models import client

    monkeypatch.setattr(client, "chat", lambda *a, **k: type("R", (), {"text": '{"point_2d": [500, 500]}'})())
    desktop.displays = [{"id": 1, "x": 0, "y": 0, "width": 1280, "height": 800, "primary": True},
                        {"id": 2, "x": 1280, "y": -200, "width": 1920, "height": 1080, "primary": False}]
    doc = compile_src('step seen { use computer.observe display: 2 }\n'
                      'step c { use computer.click target: "the logo" after: [seen] }\noutput { o = seen }')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.ok, r.error
    seen = r.outputs["o"]
    assert seen["display"] == 2 and seen["width"] == 1920 and [d["display"] for d in seen["displays"]] == [1, 2]
    assert [j.get("display") for j in desktop.jobs if j["op"] == "observe"] == [2, 2]  # the click looked at it too
    assert (desktop.acts[0]["action"]["x"], desktop.acts[0]["action"]["y"]) == (1280 + 960, -200 + 540)
    bad = compile_src('step seen { use computer.observe display: 0 }')
    r = run(bad, store, pol, approve_session(bad, store, pol))
    assert r.status == "failed" and r.error["type"] == "InputError" and "display" in r.error["message"]


def test_points_and_boxes_take_the_display_origin():
    assert cu.parse_point("[500, 500]", "norm1000", (1000, 562), (1920, 1080), (-1920, 0)) == (-960, 540)
    assert cu.ocr_box([0.5, 0.5, 0.1, 0.1], (1920, 1080), (1280, 0)) == [2240, 540, 192, 108]
    assert cu.displays_of({"screen": {"display": 2}, "displays": [
        {"id": 1, "x": 0, "y": 0, "width": 10, "height": 10, "primary": True}, {"id": 2, "x": "a"}, "junk"]}) == (
        2, [{"display": 1, "x": 0, "y": 0, "width": 10, "height": 10, "primary": True}])


# ---------------------------------------------------------------- OCR: text on the screen (decision 0024)

class FakeOcr:
    name = "fake"

    def __init__(self, lines):
        self.lines, self.read = lines, []

    def boxes(self, path):
        with open(path, "rb") as fh:
            self.read.append(fh.read()[:3])
        return self.lines


@pytest.fixture
def screen_text(monkeypatch):
    from ael import ocr

    fake = FakeOcr([
        {"text": "File Edit View", "box": [0.0, 0.0, 0.2, 0.03]},
        {"text": "Delete invoice", "box": [0.1875, 0.25, 0.09375, 0.0375]},  # 240,200 120x30 on 1280x800
        {"text": "Total: 120.00", "box": [0.5, 0.5, 0.2, 0.03],
         "words": [{"text": "Total:", "box": [0.5, 0.5, 0.08, 0.03]}, {"text": "120.00", "box": [0.6, 0.5, 0.1, 0.03]}]},
        {"text": "Save", "box": [0.7, 0.9, 0.05, 0.03]},
        {"text": "Save", "box": [0.8, 0.9, 0.05, 0.03]},
    ])
    monkeypatch.setattr(ocr, "engine", lambda: fake)
    return fake


def test_a_description_is_found_by_its_text_on_the_screen_before_the_vision_model(desktop, store, screen_text,
                                                                                    monkeypatch):
    from ael.models import client

    monkeypatch.setattr(client, "chat", lambda *a, **k: pytest.fail("the vision model was asked"))
    desktop.elements = []  # an app without an accessibility tree
    doc = compile_src('step c { use computer.click target: "the Delete invoice button" }')
    pol = policy(models={"roles": {"default": "qwen3.5:9b"}})  # no vision model at all
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.pending_approvals == ["c"], r.error  # Delete may not be undone: it asks
    [ask] = [a for a in store.approvals(r.run_id) if a["path"] == "c"]
    p = ask["preview"]
    assert p["via"] == "ocr" and p["point"] == [300, 215] and p["element"]["name"] == "Delete invoice"
    assert "Delete invoice" in p["irreversible"] and p["shot"]["box"] == [240, 200, 120, 30]
    [shot] = [j for j in desktop.jobs if j["op"] == "observe"]
    assert shot["image"] == {"longest": 4096, "grid": 1} and shot["tree"] is False
    assert screen_text.read == [b"\xff\xd8\xff"]  # the screenshot, from a file deleted after


def test_ocr_finds_runs_of_words_and_leaves_twice_found_text_to_the_vision_model(desktop, store, screen_text,
                                                                               monkeypatch):
    from ael.models import client

    asked = []

    def chat(role, messages, **kw):
        asked.append(messages[0]["content"])
        return type("R", (), {"text": '{"point_2d": [500, 500]}'})()

    monkeypatch.setattr(client, "chat", chat)
    desktop.elements = []
    doc = compile_src('step a { use computer.click target: "120.00" }\nstep b { use computer.click target: "Save" }')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.ok, r.error
    first, second = desktop.acts
    assert (first["action"]["x"], first["action"]["y"]) == (832, 412)  # the word's box, not the line's
    assert len(asked) == 1 and "Save" in asked[0]  # two Save buttons: the vision model chose


def test_observe_shows_the_text_ocr_reads_when_an_app_has_no_tree(desktop, store, screen_text):
    desktop.elements = []
    doc = compile_src('step seen { use computer.observe }\nstep c { use computer.click target: "e3" }\n'
                      'output { o = seen }')
    pol = policy()
    r = run(doc, store, pol, approve_session(doc, store, pol))
    assert r.ok, r.error
    seen = r.outputs["o"]
    assert [e["name"] for e in seen["elements"]][:3] == ["File Edit View", "Delete invoice", "Total: 120.00"]
    assert seen["elements"][1]["box"] == [240, 200, 120, 30] and "OCR" in seen["note"]
    assert desktop.acts[0]["action"]["x"] == 768  # e3, Total: 120.00, from its OCR box


def test_ocr_queries_and_matches():
    assert cu.ocr_query("the Save button") == "save"
    assert cu.ocr_query('the button labelled "Send now"') == "send now"
    assert cu.ocr_query("Menu") == "menu" and cu.ocr_query("the button") == "button" and cu.ocr_query("!!") is None
    lines = [{"text": "Send now", "box": [0.1, 0.1, 0.1, 0.1]}, {"text": "Click Send now to finish", "box": [0, 0.5, 0.6, 0.1]}]
    assert cu.ocr_matches(lines, "send now") == [("Send now", [0.1, 0.1, 0.1, 0.1])]
    [(text, box)] = cu.ocr_matches(lines, "finish")
    assert text == "finish" and box[0] == pytest.approx(0.6 * 18 / 24) and box[2] == pytest.approx(0.6 * 6 / 24)
    [(text, box)] = cu.ocr_matches([{"text": "Due: 312.50 EUR", "box": [0, 0, 0.15, 0.1]}], cu.ocr_query("312.50"))
    assert text == "312 50" and box[0] == pytest.approx(0.15 * 4 / 14)
    assert cu.ocr_matches(lines, "fin") == []
    assert cu.ocr_box([0.5, 0.25, 0.1, 0.1], (1280, 800)) == [640, 200, 128, 80]


def test_without_the_desktop_app_computer_use_is_unavailable(store):
    doc = compile_src('step seen { use computer.observe }')
    pol = policy()
    first = run(doc, store, pol)
    store.decide(first.run_id, first.pending_approvals[0], True, "tester")
    r = run(doc, store, pol, first.run_id)
    assert r.status == "failed" and r.error["type"] == "ComputerUnavailable" and "desktop app" in r.error["message"]


# ---------------------------------------------------------------- the pieces

def test_policy_section():
    pol = policy(computer={"approve": "every", "session": "2h", "deny_apps": ["Signal"], "deny_titles": ["Payroll"],
                           "allow": ["bank"]})
    c = pol.computer
    assert c.approve == "every" and c.session_minutes == 120
    assert "signal" in c.deny_apps and "payroll" in c.deny_titles and "bank" not in c.deny_titles
    assert "linkedin" in c.deny_titles
    assert "computer use asks for every action" in pol.describe()
    for bad, message in (({"approve": "never"}, "approve"), ({"session": "30s"}, "1 minute"),
                         ({"deny_apps": "x"}, "list"), ({"colour": 1}, "unknown"),
                         ({"allow": ["LinkedIn"]}, "never automates LinkedIn")):
        with pytest.raises(PolicyError, match=message):
            policy(computer=bad)


def test_app_names_in_the_grant_ignore_case():
    perms = PermissionSet.from_values({"computer.control": ["Mail", "OUTLOOK.EXE"]}, "/")
    assert perms.allows("computer.control", "mail", "/") and perms.allows("computer.control", "outlook.exe", "/")
    narrowed = perms.intersect(PermissionSet.from_values({"computer.control": ["MAIL"]}, "/"))
    assert narrowed.grants["computer.control"] == ["mail"]
    assert cu.granted({"app": "com.apple.mail", "name": "Mail"}, ["mail"])
    assert not cu.granted({"app": "com.apple.mail", "name": "Mail"}, ["notes"])


def test_deny_lists():
    config = cu.ComputerConfig()
    assert cu.denied({"app": "org.keepassxc.KeePassXC", "name": "KeePassXC"}, config)
    assert cu.denied({"app": "consent.exe", "name": "consent"}, config)
    assert cu.denied({"app": "firefox", "title": "Your bank account"}, config)
    assert cu.denied({"app": "firefox", "title": "Privacy & Security — System Settings"}, config)
    assert cu.denied({"app": "firefox", "title": "Notes on embankments"}, config) is None  # not at a word's start
    assert cu.denied({"app": "editor", "name": "Editor", "title": "Invoice"}, config) is None


@pytest.mark.parametrize("action,element,focus,args,why", [
    ("click", {"role": "button", "name": "Send"}, None, {}, "Send"),
    ("click", {"role": "button", "name": "Place order"}, None, {}, "order"),
    ("click", {"role": "button", "name": "Sender settings"}, None, {}, None),
    ("click", {"role": "button", "name": "Save"}, None, {}, None),
    ("click", None, None, {}, None),
    ("key", None, {"role": "textbox"}, {"keys": ["enter"]}, "submit"),
    ("key", None, {"role": "document"}, {"keys": ["enter"]}, None),
    ("key", None, {"role": "document"}, {"keys": ["ctrl", "enter"]}, "sends"),
    ("key", None, {"role": "listitem"}, {"keys": ["delete"]}, "delete an item"),
    ("key", None, {"role": "textbox"}, {"keys": ["delete"]}, None),
    ("type", None, {"role": "textbox"}, {"text": "a\nb"}, "Enter"),
    ("type", None, {"role": "document"}, {"text": "a\nb"}, None),
    ("scroll", None, None, {}, None),
])
def test_irreversible_actions(action, element, focus, args, why):
    out = cu.irreversible(action, element, focus, args)
    assert (out is None) if why is None else (why in out)


def test_a_described_target_counts_when_nothing_names_it():
    assert "send" in cu.irreversible("click", None, None, {}, "the send button")
    assert cu.irreversible("click", None, None, {}, "the save button") is None


def test_session_state():
    now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
    approved = {"capability": cu.SESSION, "status": "approved", "path": "a@session1",
                "decided_at": (now - timedelta(minutes=10)).isoformat(), "preview": {"session": {"minutes": 30}}}
    assert cu.session_state([approved], "b", now=now)[0] == "active"
    assert cu.session_state([approved], "b", now=now + timedelta(minutes=21))[0] == "none"  # its time is up
    assert cu.session_state([approved], "b", ended_at=now - timedelta(minutes=5), now=now)[0] == "none"
    pending = {"capability": cu.SESSION, "status": "pending", "path": "b@session1", "preview": {"session": {}}}
    assert cu.session_state([pending], "b", now=now)[0] == "pending"
    assert cu.session_state([pending], "c", now=now)[0] == "none"
    denied = {**pending, "status": "denied", "decided_at": now.isoformat()}
    assert cu.session_state([denied], "b", now=now)[0] == "denied"
    other = {"capability": "computer.click", "status": "approved", "path": "x", "decided_at": now.isoformat()}
    assert cu.session_state([other], "b", now=now)[0] == "none"


def test_coordinate_conventions():
    def role(model, coords=None):
        return Role("vision", model, coords=coords)

    assert cu.convention(role("qwen3-vl:8b")) == "norm1000"
    assert cu.convention(role("qwen2.5vl:3b")) == "pixels"
    assert cu.convention(role("qwen2.5-vl:7b")) == "pixels"
    assert cu.convention(role("ui-tars:7b", "pixels")) == "pixels"
    assert cu.image_size(2560, 1600, "pixels") == (1288, 812)
    assert cu.image_size(1280, 800, "norm1000") == (1280, 800)
    w, h = cu.image_size(3840, 2160, "pixels")
    assert w % 28 == 0 and h % 28 == 0 and w == 1288
    assert cu.parse_point('{"point_2d": [500, 250]}', "norm1000", (1288, 805), (2560, 1600)) == (1280, 400)
    assert cu.parse_point("[644, 406]", "pixels", (1288, 812), (2560, 1600)) == (1280, 800)
    assert cu.parse_point("[1288, 812]", "pixels", (1288, 812), (2560, 1600)) == (2559, 1599)
    assert cu.parse_point("no point here", "norm1000", (10, 10), (10, 10)) is None
    assert cu.parse_point("[1200, 5]", "norm1000", (10, 10), (10, 10)) is None


def test_the_computer_role_falls_back_to_vision_and_needs_ollama():
    models = ModelConfig.from_dict({"roles": {"default": "a", "vision": "v"}})
    assert cu.role_for(models).name == "vision"
    models = ModelConfig.from_dict({"roles": {"default": "a", "vision": "v", "computer": {"model": "c",
                                                                                        "coords": "pixels"}}})
    assert cu.role_for(models).name == "computer" and models.roles["computer"].coords == "pixels"
    with pytest.raises(ModelConfigError, match="coords"):
        ModelConfig.from_dict({"roles": {"computer": {"model": "c", "coords": "inches"}}})
    with pytest.raises(CapabilityError, match="add a computer or vision role"):
        cu.role_for(ModelConfig.from_dict({"roles": {"default": "a"}}))
    with pytest.raises(CapabilityError, match="Ollama"):
        cu.role_for(ModelConfig.from_dict({"roles": {"vision": {"model": "x", "provider": "openai"}}}))


def test_element_refs_and_answers_are_checked():
    assert cu.element_ref("e12") == 12 and cu.element_ref("#3") == 3 and cu.element_ref(" 7 ") == 7
    assert cu.element_ref("the e12 button") is None and cu.element_ref("") is None
    assert cu.clean_element({"role": "button", "name": "x", "box": [1, 2, 3, 4]})["role"] == "button"
    assert cu.clean_element({"role": "<script>", "box": [1, 2, 3, 4]})["role"] == "other"
    assert cu.clean_element({"role": "button", "box": [1, 2, "3", 4]}) is None
    assert cu.clean_element({"role": "button", "box": [1, 2, 3]}) is None
    t = cu.clean_target({"pid": True, "app": 5, "name": "N" * 999, "focus": "x"})
    assert t["pid"] is None and t["app"] is None and len(t["name"]) == 300 and t["focus"]["pid"] is None
    with pytest.raises(CapabilityError, match="neither JPEG nor PNG"):
        cu.decode_image({"image": {"data": base64.b64encode(b"GIF89a....").decode()}})
    with pytest.raises(CapabilityError, match="base64"):
        cu.decode_image({"image": {"data": "!!!"}})
    assert cu.decode_image({"image": {"data": JPEG, "width": 10, "height": 5}})[1] == (10, 5)


def test_readiness():
    hub = cu.AppComputer()
    pol = policy()
    linux = dict(platform="linux", environ={"DISPLAY": ":0"})
    assert status({"modules": ["computer"]}, pol, Machine(computer=lambda: hub, **linux))["state"] == "ready"
    out = status({"modules": ["computer"]}, pol, Machine(computer=lambda: None, **linux))
    assert out["state"] == "needs_setup" and "desktop app" in out["reasons"][0]
    wayland = Machine(platform="linux", environ={"XDG_SESSION_TYPE": "wayland"}, computer=lambda: hub)
    assert status({"modules": ["computer"]}, pol, wayland)["state"] == "ready"  # decision 0024: the portal
    hub.status = {"backend": "wayland", "error": "this desktop has no RemoteDesktop portal (xdg-desktop-portal)"}
    assert "RemoteDesktop portal" in status({"modules": ["computer"]}, pol, wayland)["reasons"][0]
    hub.status = {"permissions": {"accessibility": True, "screen_recording": False}}
    mac = Machine(platform="darwin", environ={}, computer=lambda: hub)
    assert "Screen Recording" in status({"modules": ["computer"]}, pol, mac)["reasons"][0]
    assert status({"modules": ["vision"]}, pol, mac)["state"] == "ready"
    no_vision = policy(models={"roles": {"default": "x"}})
    assert "vision model" in status({"modules": ["vision"]}, no_vision, mac)["reasons"][0]


def test_the_planner_sees_computer_use_only_when_the_task_says_so():
    from ael.planner.prompt import system_prompt

    assert "computer.click" not in system_prompt(REG, "Summarise every PDF in a folder")
    text = system_prompt(REG, "Click Save in the invoice app on my screen")
    assert "- computer.click(" in text and "computer.control" in text


def test_the_session_ask_says_how_wayland_shares_a_window():
    config = policy().computer
    x11 = cu.session_request("r1", "a", 1, ["ledger"], config, "computer.click")
    wayland = cu.session_request("r1", "a", 1, ["ledger"], config, "computer.click", "wayland")
    assert "overlay" in x11["reason"] and "share one window" not in x11["reason"]
    assert "share one window" in wayland["reason"] and "sharing indicator" in wayland["reason"]
    assert wayland["args_hash"] == x11["args_hash"]  # the same session: only the words differ
