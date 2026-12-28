"""Computer use on Wayland (ael.hands.wayland and ael.hands.portal, decision 0024), against a fake desktop portal
served on a private D-Bus session bus: the calls, the signals and the file descriptor are the portal's documented
ones. No compositor runs here, so what a real desktop does with them is not tested."""
from __future__ import annotations

import os
import shutil
import subprocess
import threading

import pytest

jeepney = pytest.importorskip("jeepney")

from jeepney import DBusAddress, HeaderFields, MessageType, new_method_return, new_signal  # noqa: E402
from jeepney.bus_messages import message_bus  # noqa: E402
from jeepney.io.blocking import Proxy, open_dbus_connection  # noqa: E402

from ael.hands import portal as P  # noqa: E402
from ael.hands.__main__ import Helper  # noqa: E402
from ael.hands.common import Refused  # noqa: E402
from ael.hands.wayland import Wayland, is_wayland, keysym  # noqa: E402
from ael.hands.x11 import Atspi  # noqa: E402

WAYLAND = {"XDG_SESSION_TYPE": "wayland", "WAYLAND_DISPLAY": "wayland-0"}


@pytest.fixture(scope="module")
def bus_address():
    daemon = shutil.which("dbus-daemon")
    if not daemon:
        pytest.skip("needs dbus-daemon")
    proc = subprocess.Popen([daemon, "--session", "--nofork", "--nopidfile", "--print-address=1"],
                            stdout=subprocess.PIPE, text=True)
    address = proc.stdout.readline().strip()
    yield address
    proc.terminate()
    proc.wait(timeout=5)


class FakePortal(threading.Thread):
    """org.freedesktop.portal.Desktop with RemoteDesktop and ScreenCast, answering as the person would."""

    def __init__(self, address: str, start_answer: int = 0, source_type: int = P.WINDOW, size=(800, 600)):
        super().__init__(daemon=True)
        self.conn = open_dbus_connection(bus=address, enable_fds=True)
        Proxy(message_bus, self.conn).RequestName(P.BUS, 4)
        self.start_answer, self.source_type, self.size = start_answer, source_type, size
        self.calls: list[tuple] = []
        self.session: str | None = None
        self.stop_flag = threading.Event()
        self.read_end, self.write_end = os.pipe()

    def respond(self, request_path: str, code: int, results: dict) -> None:
        self.conn.send(new_signal(DBusAddress(request_path, interface=P.REQUEST), "Response", "ua{sv}",
                                  (code, results)))

    def close_from_desktop(self) -> None:
        self.conn.send(new_signal(DBusAddress(self.session, interface=P.SESSION), "Closed", "a{sv}", ({},)))

    def run(self) -> None:
        while not self.stop_flag.is_set():
            try:
                msg = self.conn.receive(timeout=0.1)
            except TimeoutError:
                continue
            except OSError:
                return
            if msg.header.message_type != MessageType.method_call:
                continue
            try:
                self.handle(msg)
            except Exception as exc:  # a broken fake must fail the test, not hang it
                self.calls.append(("error", repr(exc)))

    def handle(self, msg) -> None:
        f = msg.header.fields
        iface, member, sender = f.get(HeaderFields.interface), f[HeaderFields.member], f[HeaderFields.sender]
        self.calls.append((iface, member, msg.body))
        if member == "Get":
            props = {(P.RD, "version"): 2, (P.RD, "AvailableDeviceTypes"): 7, (P.SC, "AvailableSourceTypes"): 3,
                     (P.SC, "AvailableCursorModes"): 7, (P.SC, "version"): 4}
            self.conn.send(new_method_return(msg, "v", (("u", props[tuple(msg.body)]),)))
            return
        if member in ("CreateSession", "SelectDevices", "SelectSources", "Start"):
            options = msg.body[-1]
            request = f"{P.PATH}/request/{P.sender_part(sender)}/{options['handle_token'][1]}"
            self.conn.send(new_method_return(msg, "o", (request,)))
            if member == "CreateSession":
                self.session = f"{P.PATH}/session/{P.sender_part(sender)}/{options['session_handle_token'][1]}"
                self.respond(request, 0, {"session_handle": ("s", self.session)})
            elif member == "Start":
                streams = [(42, {"source_type": ("u", self.source_type), "size": ("(ii)", self.size)})]
                self.respond(request, self.start_answer, {"devices": ("u", 3), "streams": ("a(ua{sv})", streams)})
            else:
                self.respond(request, 0, {})
            return
        if member == "OpenPipeWireRemote":
            self.conn.send(new_method_return(msg, "h", (self.read_end,)))
            return
        if member == "Close" and f[HeaderFields.path] == self.session:
            self.conn.send(new_method_return(msg))
            self.close_from_desktop()
            return
        self.conn.send(new_method_return(msg))  # the Notify methods, and a request's Close

    def notified(self) -> list[tuple]:
        return [(m, list(b[2:])) for i, m, b in self.calls if i == P.RD and m.startswith("Notify")]

    def stop(self) -> None:
        self.stop_flag.set()
        self.join(timeout=3)
        self.conn.close()
        for fd in (self.read_end, self.write_end):
            try:
                os.close(fd)
            except OSError:
                pass


class FakeAtspi:
    """Who is in front, and the shared window's elements, in the window's own coordinates."""

    def __init__(self, frames: list[dict]):
        self.frames = list(frames)  # active_frame answers these in turn, then keeps the last
        self.coords = 0
        self.elements = [{"role": "button", "name": "Save", "box": [700, 540, 80, 40], "password": False,
                          "focused": False}]
        self.focus = {"role": "textbox", "name": "Amount", "box": [10, 10, 200, 30], "password": False,
                      "focused": True}

    def active_frame(self):
        return self.frames.pop(0) if len(self.frames) > 1 else self.frames[0]

    def front(self, frame: dict) -> None:
        self.frames = [frame]

    def _call(self, *args):
        return [0]

    def _prop(self, bus, path, name):
        return "Invoice 42 - Ledger"

    def tree(self, pid, limit, root=None):
        return list(self.elements)

    def element_at(self, pid, x, y, root=None):
        bx, by, bw, bh = self.elements[0]["box"]
        return self.elements[0] if bx <= x < bx + bw and by <= y < by + bh else None

    def focused(self, pid, root=None):
        return self.focus


AEL = {"bus": ":1.5", "path": "/org/a11y/atspi/accessible/1", "pid": 100, "app": "AEL", "title": "AEL",
       "size": (1200, 800)}
LEDGER = {"bus": ":1.9", "path": "/org/a11y/atspi/accessible/7", "pid": 200, "app": "ledger",
          "title": "Invoice 42 - Ledger", "size": (800, 600)}
OTHER = {"bus": ":1.12", "path": "/org/a11y/atspi/accessible/3", "pid": 300, "app": "notes", "title": "Notes",
         "size": (800, 600)}
SCOPE = {"apps": ["ledger"], "deny_apps": [], "deny_titles": ["linkedin"]}


@pytest.fixture
def desktop(bus_address, monkeypatch):
    monkeypatch.setattr(Atspi, "why_not", None)
    made = []

    def make(frames=(AEL, LEDGER), **portal):
        fake = FakePortal(bus_address, **portal)
        fake.start()
        a11y = FakeAtspi(list(frames))
        hands = Wayland(P.Portal(open_dbus_connection(bus=bus_address, enable_fds=True)), a11y, env=WAYLAND)
        helper = Helper(hands)
        helper.protected = {100}
        made.append((fake, hands))
        return fake, a11y, hands, helper

    yield make
    for fake, hands in made:
        hands.portal.conn.close()
        fake.stop()


def test_a_session_shares_one_window_the_person_picks_then_clicks(desktop):
    fake, a11y, hands, helper = desktop()
    hello = helper.handle({"op": "hello", "protect": [100]})
    assert hello["backend"] == "wayland" and hello["portal"] is True and "size" not in hello  # nothing shared yet
    began = helper.handle({"op": "begin"})
    assert began["width"] == 800 and began["height"] == 600 and began["stream"] == 42
    assert began["window"]["app"] == "ledger"  # AEL's own window came first and was passed over
    asked = {m: b for i, m, b in fake.calls if m in ("SelectDevices", "SelectSources", "Start")}
    assert asked["SelectDevices"][1]["types"] == ("u", P.KEYBOARD | P.POINTER)
    assert asked["SelectSources"][1]["types"] == ("u", P.WINDOW)  # one window, never a whole screen
    assert asked["SelectSources"][1]["multiple"] == ("b", False)
    assert "persist_mode" not in asked["SelectSources"][1] and "restore_token" not in asked["SelectDevices"][1]
    assert helper.handle({"op": "size"})["displays"] == [{"id": 1, "x": 0, "y": 0, "width": 800, "height": 600,
                                                          "primary": True}]
    assert helper.handle({"op": "begin"})["window"]["app"] == "ledger"  # once per session: no second dialog
    assert sum(1 for _, m, _ in fake.calls if m == "Start") == 1


def test_actions_go_into_the_shared_window_through_the_portal(desktop):
    fake, a11y, hands, helper = desktop()
    helper.handle({"op": "begin"})
    done = helper.handle({"op": "act", "action": "click", "x": 740, "y": 560, "scope": SCOPE,
                          "expect": {"pid": 200, "element": {"role": "button", "name": "Save"}}})
    assert done["target"]["element"]["name"] == "Save" and done["target"]["shared"] is True
    helper.handle({"op": "act", "action": "type", "text": "aB\n", "scope": SCOPE})
    helper.handle({"op": "act", "action": "key", "keys": ["ctrl", "s"], "scope": SCOPE})
    helper.handle({"op": "act", "action": "scroll", "x": 400, "y": 300, "dy": 3, "scope": SCOPE})
    assert fake.notified() == [
        ("NotifyPointerMotionAbsolute", [42, 740.0, 560.0]),
        ("NotifyPointerButton", [0x110, 1]), ("NotifyPointerButton", [0x110, 0]),
        ("NotifyKeyboardKeysym", [0x61, 1]), ("NotifyKeyboardKeysym", [0x61, 0]),
        ("NotifyKeyboardKeysym", [0x42, 1]), ("NotifyKeyboardKeysym", [0x42, 0]),
        ("NotifyKeyboardKeysym", [0xFF0D, 1]), ("NotifyKeyboardKeysym", [0xFF0D, 0]),
        ("NotifyKeyboardKeysym", [0xFFE3, 1]), ("NotifyKeyboardKeysym", [0x73, 1]),
        ("NotifyKeyboardKeysym", [0x73, 0]), ("NotifyKeyboardKeysym", [0xFFE3, 0]),
        ("NotifyPointerMotionAbsolute", [42, 400.0, 300.0]), ("NotifyPointerAxisDiscrete", [0, 3]),
    ]


@pytest.mark.parametrize("front, code", [(AEL, "protected"), (OTHER, "changed")])
def test_nothing_happens_unless_the_shared_window_is_in_front(desktop, front, code):
    fake, a11y, hands, helper = desktop()
    helper.handle({"op": "begin"})
    a11y.front(front)
    for req in ({"op": "act", "action": "click", "x": 10, "y": 10, "scope": {"apps": ["*"]}},
                {"op": "act", "action": "type", "text": "hello", "scope": {"apps": ["*"]}}):
        with pytest.raises(Refused) as err:
            helper.handle(req)
        assert err.value.code in (code, "changed", "protected")
    assert fake.notified() == []
    tree = helper.handle({"op": "tree", "limit": 50})
    assert tree["elements"] == []


def test_a_password_field_and_the_scope_still_hold(desktop):
    fake, a11y, hands, helper = desktop()
    helper.handle({"op": "begin"})
    a11y.focus = {"role": "password", "name": "PIN", "box": [0, 0, 10, 10], "password": True, "focused": True}
    with pytest.raises(Refused) as err:
        helper.handle({"op": "act", "action": "type", "text": "1234", "scope": SCOPE})
    assert err.value.code == "password"
    with pytest.raises(Refused) as err:
        helper.handle({"op": "act", "action": "key", "keys": ["enter"], "scope": {"apps": ["calculator"]}})
    assert err.value.code == "outside"
    assert fake.notified() == []


def test_the_tree_is_withheld_when_its_corner_may_differ_from_the_pictures(desktop):
    shadowed = {**LEDGER, "size": (852, 648)}  # client-side decorations: the window and the stream differ
    fake, a11y, hands, helper = desktop(frames=(shadowed,))
    helper.handle({"op": "begin"})
    tree = helper.handle({"op": "tree", "limit": 50})
    assert tree["elements"] == [] and "picture" in tree["note"]
    at = helper.handle({"op": "target", "x": 740, "y": 560})
    assert at["element"] is None and at["shared"] is True  # no hit test in other coordinates
    placed = desktop()[3]
    placed.handle({"op": "begin"})
    assert [e["name"] for e in placed.handle({"op": "tree", "limit": 50})["elements"]] == ["Save"]


@pytest.mark.parametrize("portal, code, needle", [({"start_answer": 1}, "stopped", "did not share"),
                                                  ({"source_type": P.MONITOR}, "permission", "not a whole screen")])
def test_a_refused_or_whole_screen_share_starts_nothing(desktop, portal, code, needle):
    fake, a11y, hands, helper = desktop(**portal)
    with pytest.raises(Refused) as err:
        helper.handle({"op": "begin"})
    assert err.value.code == code and needle in str(err.value)  # "stopped": the app ends the session
    assert hands.portal.session is None
    with pytest.raises(Refused):
        helper.handle({"op": "act", "action": "key", "keys": ["enter"], "scope": SCOPE})
    assert fake.notified() == []


def test_stopping_from_the_desktop_ends_the_session(desktop):
    fake, a11y, hands, helper = desktop()
    helper.handle({"op": "begin"})
    fake.close_from_desktop()
    with pytest.raises(Refused) as err:
        for _ in range(20):  # the signal crosses the bus
            helper.handle({"op": "act", "action": "key", "keys": ["enter"], "scope": SCOPE})
    assert err.value.code == "stopped"
    assert len(fake.notified()) < 40


def test_a_picture_of_the_shared_window_through_pipewire(desktop):
    fake, a11y, hands, helper = desktop()
    helper.handle({"op": "begin"})

    class FakeGst:
        def __init__(self):
            self.ran = []

        def missing(self):
            return []

        def run(self, description, timeout_s):
            self.ran.append(description)
            out = description.split('location="')[1].rstrip('"')
            with open(out, "wb") as fh:
                fh.write(b"\x89PNG\r\n\x1a\nfake")

    hands._gst = gst = FakeGst()
    png = helper.handle({"op": "frame"})["png"]
    assert png.startswith("iVBORw0K")
    assert gst.ran[0].startswith("pipewiresrc fd=") and "path=42" in gst.ran[0] and "pngenc snapshot=true" in gst.ran[0]
    assert not os.path.exists(gst.ran[0].split('location="')[1].rstrip('"'))  # the file is gone
    helper.handle({"op": "frame"})
    assert sum(1 for _, m, _ in fake.calls if m == "OpenPipeWireRemote") == 1  # one connection per session

    class NoPlugins(FakeGst):
        def missing(self):
            return ["pipewiresrc"]

    hands._gst = NoPlugins()
    with pytest.raises(Refused) as err:
        helper.handle({"op": "frame"})
    assert err.value.code == "unsupported" and "gstreamer1.0-pipewire" in str(err.value)


def test_gstreamer_runs_a_pipeline_to_its_end(tmp_path):
    try:
        gst = P.Gst()
    except P.PortalError:
        pytest.skip("no GStreamer here")
    if gst.missing(("fakesrc", "filesink")):
        pytest.skip("GStreamer has no core elements here")
    out = tmp_path / "out.bin"
    gst.run(f'fakesrc num-buffers=2 sizetype=2 sizemax=8 filltype=2 ! filesink location="{out}"', 5)
    assert out.stat().st_size == 16
    with pytest.raises(P.PortalError):
        gst.run("fakesrc ! no-such-element", 2)
    with pytest.raises(P.PortalError) as err:  # an error while it runs: the bus's message says so
        gst.run(f'fakesrc num-buffers=1 ! filesink location="{tmp_path}/missing/out.bin"', 5)
    assert "could not read" in str(err.value)


def test_keys_and_sessions():
    assert [keysym(c) for c in "a~é€"] == [0x61, 0x7E, 0xE9, 0x010020AC]
    assert keysym("f1") == 0xFFBE and keysym("f12") == 0xFFC9 and keysym("pagedown") == 0xFF56
    assert is_wayland({"XDG_SESSION_TYPE": "wayland", "DISPLAY": ":0"})
    assert is_wayland({"WAYLAND_DISPLAY": "wayland-0"})
    assert not is_wayland({"WAYLAND_DISPLAY": "wayland-0", "DISPLAY": ":0"})  # X11 with a Wayland socket (WSLg)
    assert P.sender_part(":1.42") == "1_42"
    with pytest.raises(Refused):
        Wayland(env={"DISPLAY": ":0"})
