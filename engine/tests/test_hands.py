"""The computer-use helper's request loop and checks, with a fake backend (the real ones run in the
desktop E2E on each OS: see app/tests/e2e/computer.spec.ts)."""
from __future__ import annotations

import io
import json
import plistlib
import sys

import pytest

from ael.hands import __main__ as loop
from ael.hands.common import MAX_TEXT, Refused, Target, check_keys, check_point, check_target, mac_bundle
from ael.hands.x11 import smallest_at

AEL, OTHER = 100, 200
FIELD = {"role": "textbox", "name": "Email", "box": [10, 10, 100, 20], "password": False}
SECRET = {"role": "password", "name": "Password", "box": [10, 40, 100, 20], "password": True}
BUTTON = {"role": "button", "name": "Save", "box": [10, 70, 60, 20], "password": False}


class FakeHands:
    name = "fake"

    def __init__(self):
        self.at = {}  # (x, y) -> Target
        self.focus = Target(pid=OTHER, app="editor", focus_pid=OTHER, focus_element=FIELD)
        self.done: list[tuple] = []
        self.looked = 0
        self.trees: dict[int, list[dict]] = {OTHER: [FIELD, BUTTON], AEL: [BUTTON]}
        self.focused_pid = OTHER

    def hello(self):
        return {"backend": self.name, "accessibility": True, "accessibility_note": None}

    def size(self):
        return {"width": 800, "height": 600}

    def target(self, x, y):
        self.looked += 1
        if x is None:
            return self.focus
        t = self.at.get((x, y), Target(pid=OTHER, app="editor"))
        t.focus_pid, t.focus_element = self.focus.focus_pid, self.focus.focus_element
        return t

    def tree(self, pid, limit):
        pid = pid or self.focused_pid
        return {"pid": pid, "elements": self.trees.get(pid, [])[:limit], "window": {"pid": pid}}

    def click(self, x, y, button="left", count=1):
        self.done.append(("click", x, y, button, count))

    def scroll(self, x, y, dy, dx=0):
        self.done.append(("scroll", x, y, dy, dx))

    def type(self, text):
        self.done.append(("type", text))

    def key(self, keys):
        self.done.append(("key", keys))


@pytest.fixture
def helper():
    h = loop.Helper(FakeHands())
    h.handle({"op": "hello", "protect": [AEL]})
    return h


def refused(helper, req) -> str:
    with pytest.raises(Refused) as info:
        helper.handle(req)
    return info.value.code


def test_hello_reports_the_backend_and_screen():
    h = loop.Helper(FakeHands())
    out = h.handle({"op": "hello", "protect": [AEL, 7]})
    assert out["backend"] == "fake" and out["size"] == {"width": 800, "height": 600}
    assert out["platform"] == sys.platform and h.protected == {AEL, 7}


@pytest.mark.parametrize("pids", ["100", [True], [1.5], None])
def test_protected_pids_must_be_a_list_of_ints(pids):
    h = loop.Helper(FakeHands())
    assert refused(h, {"op": "protect", "pids": pids}) == "bad_request"


def test_a_click_reaches_the_backend_with_its_target(helper):
    helper.hands.at[(50, 80)] = Target(pid=OTHER, app="editor", element=BUTTON)
    out = helper.handle({"op": "act", "action": "click", "x": 50, "y": 80,
                         "expect": {"pid": OTHER, "element": {"role": "button", "name": "Save"}}})
    assert helper.hands.done == [("click", 50, 80, "left", 1)]
    assert out["target"]["element"]["name"] == "Save" and out["target"]["focus"]["pid"] == OTHER


def test_aels_own_window_is_never_acted_on(helper):
    helper.hands.at[(5, 5)] = Target(pid=AEL, app="ael")
    assert refused(helper, {"op": "act", "action": "click", "x": 5, "y": 5}) == "protected"
    assert refused(helper, {"op": "act", "action": "scroll", "x": 5, "y": 5, "dy": 1}) == "protected"
    assert helper.hands.done == []


def test_typing_is_refused_while_ael_has_the_keyboard(helper):
    helper.hands.focus = Target(pid=AEL, focus_pid=AEL, focus_element=FIELD)
    assert refused(helper, {"op": "act", "action": "type", "text": "hi"}) == "protected"
    assert refused(helper, {"op": "act", "action": "key", "keys": ["enter"]}) == "protected"
    # a click elsewhere is fine: it moves the keyboard away from AEL
    helper.handle({"op": "act", "action": "click", "x": 50, "y": 50})
    assert helper.hands.done == [("click", 50, 50, "left", 1)]


def test_typing_into_a_password_field_is_always_refused(helper):
    helper.hands.focus = Target(pid=OTHER, focus_pid=OTHER, focus_element=SECRET)
    assert refused(helper, {"op": "act", "action": "type", "text": "hunter2"}) == "password"
    # keys (tab away, enter) are not typing
    helper.handle({"op": "act", "action": "key", "keys": ["tab"]})
    assert helper.hands.done == [("key", ["tab"])]


def test_a_changed_target_is_refused(helper):
    helper.hands.at[(50, 80)] = Target(pid=OTHER, element={"role": "button", "name": "Delete"})
    req = {"op": "act", "action": "click", "x": 50, "y": 80, "expect": {"element": {"role": "button", "name": "Save"}}}
    assert refused(helper, req) == "changed"
    req["expect"] = {"pid": 999}
    assert refused(helper, req) == "changed"
    assert helper.hands.done == []


def test_a_bad_request_is_refused_before_anything_is_looked_up(helper):
    for req in ({"op": "act", "action": "click", "x": 900, "y": 1},
                {"op": "act", "action": "click", "x": "1", "y": 1},
                {"op": "act", "action": "click", "x": 1, "y": 1, "button": "back"},
                {"op": "act", "action": "click", "x": 1, "y": 1, "count": 5},
                {"op": "act", "action": "scroll", "x": 1, "y": 1, "dy": 51},
                {"op": "act", "action": "scroll", "x": 1, "y": 1, "dy": 1.5},
                {"op": "act", "action": "type", "text": ""},
                {"op": "act", "action": "type", "text": "x" * (MAX_TEXT + 1)},
                {"op": "act", "action": "key", "keys": ["ctrl", "shift"]},
                {"op": "act", "action": "key", "keys": ["hyper"]},
                {"op": "act", "action": "launch", "app": "calc"},
                {"op": "act", "action": "click", "x": 1, "y": 1, "expect": "Save"},
                {"op": "format_disk"}):
        assert refused(helper, req) in ("bad_request", "off_screen"), req
    assert helper.hands.looked == 0 and helper.hands.done == []


def test_trees_of_ael_are_never_shown(helper):
    assert refused(helper, {"op": "tree", "pid": AEL}) == "protected"
    helper.hands.focused_pid = AEL  # the person has AEL in front: observing the focused app shows nothing
    out = helper.handle({"op": "tree"})
    assert out["elements"] == [] and out["protected"] and out["window"] is None
    helper.hands.focused_pid = OTHER
    assert [e["name"] for e in helper.handle({"op": "tree", "limit": 1})["elements"]] == ["Email"]
    assert refused(helper, {"op": "tree", "limit": 0}) == "bad_request"
    assert refused(helper, {"op": "tree", "pid": "1"}) == "bad_request"


def test_target_says_whether_the_window_is_aels(helper):
    helper.hands.at[(5, 5)] = Target(pid=AEL)
    assert helper.handle({"op": "target", "x": 5, "y": 5})["protected"] is True
    assert helper.handle({"op": "target", "x": 6, "y": 6})["protected"] is False
    assert helper.handle({"op": "target"})["pid"] == OTHER


def test_keys_and_points():
    assert check_keys(["Ctrl", "A"]) == ["ctrl", "a"]
    assert check_keys(["f5"]) == ["f5"]
    for bad in ([], ["ctrl"] * 6, [1], "enter", ["Return"]):
        with pytest.raises(Refused):
            check_keys(bad)
    assert check_point(10.7, 3, {"width": 20, "height": 20}) == (10, 3)
    with pytest.raises(Refused) as info:
        check_point(20, 0, {"width": 20, "height": 20})
    assert info.value.code == "off_screen"
    with pytest.raises(Refused):
        check_point(True, 0, {"width": 20, "height": 20})


def test_check_target_without_expectation_checks_only_protection():
    check_target(Target(pid=OTHER, element=BUTTON), {AEL}, None, "click")
    check_target(Target(pid=None), {AEL}, {"element": None}, "click")


def test_the_smallest_interactive_element_at_a_point_is_the_target():
    page = {"role": "document", "name": "Page", "box": [0, 0, 500, 500]}
    group = {"role": "text", "name": "Billing", "box": [0, 0, 200, 200]}
    button = {"role": "button", "name": "Pay", "box": [10, 10, 80, 30]}
    icon = {"role": "image", "name": "card", "box": [12, 12, 10, 10]}
    els = [page, group, button, icon]
    assert smallest_at(els, 15, 15) is button  # interactive first, though the icon is smaller
    assert smallest_at(els, 150, 150) is group
    assert smallest_at(els, 400, 400) is None  # only the page: a container names no target


def test_mac_bundle_reads_the_app_bundle(tmp_path):
    app = tmp_path / "Mail.app" / "Contents"
    (app / "MacOS").mkdir(parents=True)
    with open(app / "Info.plist", "wb") as fh:
        plistlib.dump({"CFBundleIdentifier": "com.apple.mail", "CFBundleName": "Mail"}, fh)
    # macOS paths use /; as_posix() keeps the test the same on Windows
    assert mac_bundle((app / "MacOS" / "Mail").as_posix()) == ("com.apple.mail", "Mail")
    assert mac_bundle((tmp_path / "Other.app" / "Contents" / "MacOS" / "x").as_posix()) == (None, "Other")
    assert mac_bundle("/usr/bin/python3") == ("python3", "python3")
    assert mac_bundle(None) == (None, None)


def run_loop(monkeypatch, lines: list[str], hands=None) -> list[dict]:
    hands = hands or FakeHands()
    monkeypatch.setattr(loop, "backend", lambda: hands)
    out = io.StringIO()
    stdin = io.TextIOWrapper(io.BytesIO("".join(line + "\n" for line in lines).encode()), encoding="utf-8")
    monkeypatch.setattr(sys, "stdin", stdin)
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(out, "reconfigure", lambda **kw: None, raising=False)
    assert loop.main() == 0
    return [json.loads(line) for line in out.getvalue().splitlines()]


def test_the_loop_answers_each_line_with_its_id(monkeypatch):
    answers = run_loop(monkeypatch, [
        json.dumps({"id": 1, "op": "hello", "protect": [AEL]}),
        json.dumps({"id": "b", "op": "act", "action": "type", "text": "zoë ✓"}),
        "not json",
        json.dumps([1, 2]),
        json.dumps({"id": 4, "op": "act", "action": "click", "x": -1, "y": 0}),
    ])
    assert [a["id"] for a in answers] == [1, "b", None, None, 4]
    assert answers[0]["ok"] and answers[1]["ok"]
    assert [a.get("code") for a in answers[2:]] == ["bad_request", "bad_request", "off_screen"]
    assert all(isinstance(a["ms"], int) for a in answers)


def test_a_failing_backend_does_not_end_the_loop(monkeypatch):
    hands = FakeHands()

    def boom(text):
        raise OSError("the display went away")
    hands.type = boom
    answers = run_loop(monkeypatch, [json.dumps({"id": 1, "op": "act", "action": "type", "text": "x"}),
                                     json.dumps({"id": 2, "op": "size"})], hands)
    assert answers[0]["code"] == "failed" and "display went away" in answers[0]["error"]
    assert answers[1] == {"ok": True, "width": 800, "height": 600, "id": 2, "ms": answers[1]["ms"]}


def test_an_unsupported_session_is_reported_once(monkeypatch):
    def unsupported():
        raise Refused("unsupported", "this is a Wayland session")
    monkeypatch.setattr(loop, "backend", unsupported)
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b""), encoding="utf-8"))
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(out, "reconfigure", lambda **kw: None, raising=False)
    assert loop.main() == 2
    assert json.loads(out.getvalue()) == {"id": None, "ok": False, "code": "unsupported",
                                          "error": "this is a Wayland session"}


def test_wayland_sessions_are_refused(monkeypatch):
    from ael.hands.x11 import X11
    monkeypatch.setenv("XDG_SESSION_TYPE", "wayland")
    with pytest.raises(Refused) as info:
        X11()
    assert info.value.code == "unsupported"


def test_atspi_roles_by_number_and_by_name_in_any_spelling():
    from ael.hands.x11 import role_of

    assert role_of(43, None) == "button" and role_of(79, None) == "textbox" and role_of(116, None) == "text"
    for spelling in ("push button", "push-button", "Push_Button"):
        assert role_of(None, spelling) == "button"
    assert role_of(999, "check-box") == "checkbox"
    assert role_of(None, "a new role") == "other" and role_of(None, None) == "other"
