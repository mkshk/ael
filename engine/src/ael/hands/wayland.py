"""Linux on Wayland: the desktop's RemoteDesktop portal for input and the picture, AT-SPI2 for who is in front
and for elements (decision 0024).

A Wayland client cannot see other windows or where they are, so the model differs from X11's:

- When a session begins, the desktop's own dialog asks the person to share one window. AEL sees only that
  window: its picture is the stream of that window alone, never AEL's own windows or other apps.
- The person then clicks that window. The first window that comes to the front, is not AEL's own and fits
  the stream's size is taken as the shared one.
- Every action needs the shared window in front (AT-SPI says which window is active). Otherwise the helper
  refuses and asks the person to click it: a point in the stream could land on a window over it.
- Points are the stream's coordinates; the compositor maps them into the window. Boxes from the accessibility
  tree are in the window's own coordinates. They are used only when the window's size there matches the
  stream's, so both start at the same corner. Otherwise the tree is withheld, and targets come from the
  picture (OCR or the vision model).
- Opening apps is not offered: Wayland does not let a program bring another app's window to the front.
"""
from __future__ import annotations

import os
import time

from .common import Refused, Target, clip
from .portal import HORIZONTAL, VERTICAL, Gst, Portal, PortalError, grab
from .x11 import WINDOW, Atspi

PICK_WAIT_S = 120.0  # how long the person has to click the window they shared
FIT = 2  # pixels: the tree's window and the stream are the same size, so their corners agree
SHADOW = 120  # pixels: a window whose size is within this of the stream's may be the shared one (its shadow)

KEYSYMS = {"ctrl": 0xFFE3, "shift": 0xFFE1, "alt": 0xFFE9, "meta": 0xFFEB, "enter": 0xFF0D, "tab": 0xFF09,
           "escape": 0xFF1B, "backspace": 0xFF08, "delete": 0xFFFF, "up": 0xFF52, "down": 0xFF54,
           "left": 0xFF51, "right": 0xFF53, "home": 0xFF50, "end": 0xFF57, "pageup": 0xFF55,
           "pagedown": 0xFF56, "space": 0x20, **{f"f{n}": 0xFFBD + n for n in range(1, 13)}}


def keysym(name: str) -> int:
    """The X keysym of a key name or a character (Unicode keysyms past Latin-1), as Wayland's keymaps use."""
    if name in KEYSYMS:
        return KEYSYMS[name]
    if name == "\n":
        return KEYSYMS["enter"]
    if name == "\t":
        return KEYSYMS["tab"]
    cp = ord(name)
    return cp if 0x20 <= cp < 0x7F or 0xA0 <= cp <= 0xFF else 0x01000000 | cp


def is_wayland(env) -> bool:
    return env.get("XDG_SESSION_TYPE") == "wayland" or bool(env.get("WAYLAND_DISPLAY") and not env.get("DISPLAY"))


class Wayland:
    name = "wayland"

    def __init__(self, portal: Portal | None = None, a11y=None, gst=None, env=None):
        if not is_wayland(env if env is not None else os.environ):
            raise Refused("unsupported", "this is not a Wayland session")
        try:
            self.portal = portal or Portal()
        except ImportError:
            raise Refused("unsupported", "computer use on Wayland needs jeepney (pip install 'ael[computer]')") from None
        except Exception as exc:
            raise Refused("unsupported", f"the session bus is not reachable ({type(exc).__name__})") from None
        if not self.portal.available():
            raise Refused("unsupported", "this desktop has no RemoteDesktop portal (xdg-desktop-portal), which "
                                         "computer use on Wayland needs: GNOME and KDE Plasma have one")
        self.a11y = a11y if a11y is not None else Atspi.connect()
        if self.a11y is not None:
            self.a11y.coords = WINDOW
        self._gst = gst
        self.window: dict | None = None  # the shared window's frame in the tree, once the person clicked it

    # ------------------------------------------------------------ the session
    def hello(self) -> dict:
        return {"backend": self.name, "accessibility": self.a11y is not None and Atspi.why_not is None,
                "accessibility_note": Atspi.why_not, "portal": True,
                "note": "on Wayland the desktop asks you to share one window when a session begins"}

    def begin(self, protected: set[int]) -> dict:
        """Ask the desktop to share a window, then wait for the person to click it."""
        if self.a11y is None or Atspi.why_not is not None:
            raise Refused("unsupported", "computer use on Wayland needs accessibility on, to tell which window is "
                                         "in front: " + (Atspi.why_not or "the accessibility bus is not reachable"))
        try:
            shared = self.portal.begin()
        except PortalError as exc:
            raise Refused(exc.code, str(exc)) from None
        if self.window is not None and self._still(self.window):
            return {**shared, "window": self._public(self.window)}
        deadline = time.monotonic() + PICK_WAIT_S
        while time.monotonic() < deadline:
            frame = self._active()
            if frame and frame.get("pid") not in protected and self._fits(frame, SHADOW):
                self.window = frame
                return {**shared, "window": self._public(frame)}
            time.sleep(0.25)
        self.portal.close()
        raise Refused("stopped", "the window you shared did not come to the front within two minutes")

    def _active(self) -> dict | None:
        try:
            return self.a11y.active_frame()
        except Exception:
            return None

    def _still(self, frame: dict) -> bool:
        try:
            self.a11y._call(frame["bus"], frame["path"], "org.a11y.atspi.Accessible", "GetState")
            return True
        except Exception:
            return False

    def _fits(self, frame: dict, margin: int) -> bool:
        if not self.portal.size:
            return False
        (w, h), (sw, sh) = frame.get("size") or (0, 0), self.portal.size
        return abs(w - sw) <= margin and abs(h - sh) <= margin

    def _placed(self) -> bool:
        """Whether the tree's boxes are in the stream's coordinates: the shared window is the stream's size."""
        return self.window is not None and self._fits(self.window, FIT)

    @staticmethod
    def _public(frame: dict) -> dict:
        return {"pid": frame.get("pid"), "app": frame.get("app"), "name": frame.get("app"), "title": frame.get("title")}

    def _shared_in_front(self) -> tuple[dict | None, bool]:
        active = self._active()
        return active, bool(active and self.window and (active["bus"], active["path"]) ==
                            (self.window["bus"], self.window["path"]))

    def _live(self) -> None:
        try:
            self.portal.live()
        except PortalError as exc:
            self.window = None
            raise Refused(exc.code, str(exc)) from None

    def close(self) -> None:
        self.portal.close()

    # ------------------------------------------------------------ the screen and who is on it
    def size(self) -> dict:
        if not self.portal.size:
            raise Refused("stopped", "no window is shared with AEL yet")
        w, h = self.portal.size
        return {"width": w, "height": h, "displays": [{"id": 1, "x": 0, "y": 0, "width": w, "height": h,
                                                       "primary": True}]}

    def frame(self) -> bytes:
        self._live()
        try:
            if self._gst is None:
                self._gst = Gst()
            return grab(self.portal, self._gst)
        except PortalError as exc:
            raise Refused(exc.code, str(exc)) from None

    def target(self, x: int | None, y: int | None) -> Target:
        """Who has the keyboard (the active window), and at a point: the shared window when it is in front.
        `extra.shared` says whether it is; an action needs it (before_act)."""
        self._live()
        active, front = self._shared_in_front()
        ident = self._public(active) if active else {}
        t = Target(**ident, focus_pid=ident.get("pid"), extra={"shared": front})
        if not front:
            if x is not None:  # a point of the stream, but another window may be over it: nobody known
                t.pid = t.app = t.name = t.title = None
            return t
        root = (self.window["bus"], self.window["path"])
        try:
            t.title = clip(self.a11y._prop(*root, "Name")) or t.title
            if x is not None and self._placed():
                t.element = self.a11y.element_at(t.pid, x, y, root)
            t.focus_element = self.a11y.focused(t.pid, root)
        except Exception as exc:  # an app's accessibility can fail on its own: not a reason to refuse
            t.extra["accessibility_error"] = clip(str(exc), 200)
        return t

    def before_act(self, target: Target) -> None:
        if not target.extra.get("shared"):
            raise Refused("changed", "the window you shared is not in front: click it once, and AEL goes on "
                                     "(on Wayland AEL acts only in the shared window, when it is in front)")

    def tree(self, pid: int | None, limit: int) -> dict:
        self._live()
        active, front = self._shared_in_front()
        if not front:
            return {"pid": active.get("pid") if active else None, "window": self._public(active) if active else None,
                    "elements": [], "note": "the window you shared is not in front"}
        out = {"pid": self.window["pid"], "window": self._public(self.window)}
        if not self._placed():
            return {**out, "elements": [], "note": "the shared window's elements cannot be placed on its picture "
                                                   "here, so AEL finds targets on the picture"}
        return {**out, "elements": self.a11y.tree(self.window["pid"], limit, (self.window["bus"], self.window["path"]))}

    # ------------------------------------------------------------ input
    def _notify(self, fn, *args) -> None:
        try:
            fn(*args)
        except PortalError as exc:
            raise Refused(exc.code, str(exc)) from None

    def click(self, x, y, button="left", count=1):
        self._notify(self.portal.motion, x, y)
        time.sleep(0.03)
        for _ in range(count):
            self._notify(self.portal.button, button, True)
            self._notify(self.portal.button, button, False)
            time.sleep(0.02)

    def scroll(self, x, y, dy, dx=0):
        self._notify(self.portal.motion, x, y)
        if dy:
            self._notify(self.portal.axis, VERTICAL, dy)
        if dx:
            self._notify(self.portal.axis, HORIZONTAL, dx)

    def type(self, text: str) -> None:
        for ch in text:
            sym = keysym(ch)
            self._notify(self.portal.keysym, sym, True)
            self._notify(self.portal.keysym, sym, False)
            time.sleep(0.008)

    def key(self, keys: list[str]) -> None:
        syms = [keysym(k) for k in keys]
        for s in syms:
            self._notify(self.portal.keysym, s, True)
        for s in reversed(syms):
            self._notify(self.portal.keysym, s, False)
