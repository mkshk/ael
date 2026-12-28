"""Linux on X11: XTest for input, X11 window properties for who is where, AT-SPI2 for elements."""
from __future__ import annotations

import ctypes
import ctypes.util
import os
import subprocess
import time

from . import apps as installed
from .common import Refused, Target, clip, display_list

c_ulong, c_int, c_uint, c_void_p, POINTER, byref = (ctypes.c_ulong, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p,
                                                     ctypes.POINTER, ctypes.byref)

ROLES = {"push button": "button", "toggle button": "button", "link": "link", "entry": "textbox",
         "text": "textbox", "password text": "password", "check box": "checkbox", "radio button": "radio",
         "combo box": "combobox", "menu item": "menuitem", "check menu item": "menuitem",
         "radio menu item": "menuitem", "page tab": "tab", "list item": "listitem", "slider": "slider",
         "label": "text", "static": "text", "heading": "heading", "image": "image", "frame": "window",
         "dialog": "window", "spin button": "textbox", "menu": "menu", "tree item": "listitem",
         "table cell": "cell", "document web": "document", "paragraph": "text"}
# AtspiRole numbers (atspi-constants.h), which do not change between versions. Role names can: on CI's at-spi2-core
# 2.60 a button's role name was one the name table did not know. 23, 43, 79, 95 and 116 were checked on a live tree.
ROLE_NUMBERS = {43: "button", 62: "button", 88: "link", 79: "textbox", 61: "textbox", 52: "textbox",
                40: "password", 7: "checkbox", 44: "radio", 11: "combobox", 35: "menuitem", 8: "menuitem",
                45: "menuitem", 37: "tab", 32: "listitem", 91: "listitem", 51: "slider", 29: "text", 116: "text",
                73: "text", 83: "heading", 27: "image", 23: "window", 16: "window", 33: "menu", 56: "cell",
                95: "document"}


def role_of(number, name) -> str:
    """AEL's role for an AT-SPI element: by its role number, else by its role name in any spelling."""
    if isinstance(number, int) and number in ROLE_NUMBERS:
        return ROLE_NUMBERS[number]
    key = " ".join(str(name or "").lower().replace("-", " ").replace("_", " ").split())
    return ROLES.get(key, "other")


INTERACTIVE = {"button", "link", "textbox", "password", "checkbox", "radio", "combobox", "menuitem", "tab",
               "listitem", "slider"}
CONTAINERS = {"other", "document", "window", "menu"}  # what hit testing may stop at without naming a target
ACTIVE, FOCUSED, SHOWING = 1, 12, 25  # AtspiStateType
SCREEN, WINDOW = 0, 1  # AtspiCoordType


class XClassHint(ctypes.Structure):
    # c_void_p, not c_char_p: ctypes would hand back copies, and XFree needs Xlib's own pointers
    _fields_ = [("res_name", c_void_p), ("res_class", c_void_p)]


class XRRMonitorInfo(ctypes.Structure):
    _fields_ = [("name", c_ulong), ("primary", c_int), ("automatic", c_int), ("noutput", c_int), ("x", c_int),
                ("y", c_int), ("width", c_int), ("height", c_int), ("mwidth", c_int), ("mheight", c_int),
                ("outputs", POINTER(c_ulong))]


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [("type", c_int), ("serial", c_ulong), ("send_event", c_int), ("display", c_void_p),
                ("window", c_ulong), ("message_type", c_ulong), ("format", c_int), ("l", ctypes.c_long * 5)]


class XEvent(ctypes.Union):
    _fields_ = [("xclient", XClientMessageEvent), ("pad", ctypes.c_long * 24)]


# Xlib's default handler ends the process on any error, such as a window that closed between two calls: ignore them
X_ERROR_HANDLER = ctypes.CFUNCTYPE(c_int, c_void_p, c_void_p)(lambda display, event: 0)
APPS_TTL_S = 30.0  # how long the list of installed apps is kept
OPEN_WAIT_S = 10.0  # how long an app that was started has to show a window


class X11:
    name = "x11"

    def __init__(self):
        if os.environ.get("XDG_SESSION_TYPE") == "wayland" or (os.environ.get("WAYLAND_DISPLAY")
                                                                and not os.environ.get("DISPLAY")):
            raise Refused("unsupported", "this is a Wayland session: computer use supports X11 sessions for now")
        x = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
        xt = ctypes.CDLL(ctypes.util.find_library("Xtst") or "libXtst.so.6")
        self.x, self.xt = x, xt
        x.XOpenDisplay.restype = c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.d = x.XOpenDisplay(None)
        if not self.d:
            raise Refused("unsupported", "cannot open the X display (DISPLAY is not set or the server refused)")
        sig = {
            "XDefaultRootWindow": ([c_void_p], c_ulong), "XFlush": ([c_void_p], c_int),
            "XSync": ([c_void_p, c_int], c_int), "XKeysymToKeycode": ([c_void_p, c_ulong], ctypes.c_ubyte),
            "XStringToKeysym": ([ctypes.c_char_p], c_ulong), "XInternAtom": ([c_void_p, ctypes.c_char_p, c_int], c_ulong),
            "XFree": ([c_void_p], c_int), "XDisplayWidth": ([c_void_p, c_int], c_int),
            "XDisplayHeight": ([c_void_p, c_int], c_int),
            "XGetWindowProperty": ([c_void_p, c_ulong, c_ulong, ctypes.c_long, ctypes.c_long, c_int, c_ulong,
                                    POINTER(c_ulong), POINTER(c_int), POINTER(c_ulong), POINTER(c_ulong),
                                    POINTER(c_void_p)], c_int),
            "XTranslateCoordinates": ([c_void_p, c_ulong, c_ulong, c_int, c_int, POINTER(c_int), POINTER(c_int),
                                       POINTER(c_ulong)], c_int),
            "XGetInputFocus": ([c_void_p, POINTER(c_ulong), POINTER(c_int)], c_int),
            "XQueryTree": ([c_void_p, c_ulong, POINTER(c_ulong), POINTER(c_ulong), POINTER(POINTER(c_ulong)),
                            POINTER(c_uint)], c_int),
            "XGetKeyboardMapping": ([c_void_p, ctypes.c_ubyte, c_int, POINTER(c_int)], POINTER(c_ulong)),
            "XChangeKeyboardMapping": ([c_void_p, c_int, c_int, POINTER(c_ulong), c_int], c_int),
            "XDisplayKeycodes": ([c_void_p, POINTER(c_int), POINTER(c_int)], c_int),
            "XGetClassHint": ([c_void_p, c_ulong, POINTER(XClassHint)], c_int),
            "XSendEvent": ([c_void_p, c_ulong, c_int, ctypes.c_long, POINTER(XEvent)], c_int),
            "XRaiseWindow": ([c_void_p, c_ulong], c_int),
            "XSetInputFocus": ([c_void_p, c_ulong, c_int, c_ulong], c_int),
            "XSetErrorHandler": ([c_void_p], c_void_p),
        }
        for fn, (args, res) in sig.items():
            getattr(x, fn).argtypes, getattr(x, fn).restype = args, res
        x.XSetErrorHandler(ctypes.cast(X_ERROR_HANDLER, c_void_p))
        try:  # the monitors of the screen (RandR 1.5); without it, the screen is one display
            self.xrr = ctypes.CDLL(ctypes.util.find_library("Xrandr") or "libXrandr.so.2")
            self.xrr.XRRGetMonitors.argtypes = [c_void_p, c_ulong, c_int, POINTER(c_int)]
            self.xrr.XRRGetMonitors.restype = POINTER(XRRMonitorInfo)
            self.xrr.XRRFreeMonitors.argtypes = [POINTER(XRRMonitorInfo)]
        except (OSError, AttributeError):
            self.xrr = None
        self.installed: tuple[float, list] | None = None
        xt.XTestFakeMotionEvent.argtypes = [c_void_p, c_int, c_int, c_int, c_ulong]
        xt.XTestFakeButtonEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        xt.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
        self.root = x.XDefaultRootWindow(self.d)
        lo, hi = c_int(), c_int()
        x.XDisplayKeycodes(self.d, byref(lo), byref(hi))
        self.kmin, self.kmax = lo.value, hi.value
        self.a11y = Atspi.connect()

    # ------------------------------------------------------------ the screen and who is on it
    def hello(self) -> dict:
        return {"backend": self.name, "accessibility": self.a11y is not None and Atspi.why_not is None,
                "accessibility_note": Atspi.why_not}

    def size(self) -> dict:
        width, height = self.x.XDisplayWidth(self.d, 0), self.x.XDisplayHeight(self.d, 0)
        return {"width": width, "height": height, "displays": self.displays(width, height)}

    def displays(self, width: int, height: int) -> list[dict]:
        rects = []
        if self.xrr is not None:
            n = c_int()
            monitors = self.xrr.XRRGetMonitors(self.d, self.root, 1, byref(n))
            if monitors:
                try:
                    rects = [(m.x, m.y, m.width, m.height, bool(m.primary)) for m in monitors[:n.value]]
                finally:
                    self.xrr.XRRFreeMonitors(monitors)
        if rects and not any(r[4] for r in rects):
            rects[0] = (*rects[0][:4], True)
        return display_list(rects or [(0, 0, width, height, True)])

    def _prop(self, window: int, name: bytes, kind: int = 0, long_len: int = 1024):
        atom = self.x.XInternAtom(self.d, name, 1)
        if not atom:
            return None
        t, f, n, after, data = c_ulong(), c_int(), c_ulong(), c_ulong(), c_void_p()
        if self.x.XGetWindowProperty(self.d, window, atom, 0, long_len, 0, kind, byref(t), byref(f), byref(n),
                                     byref(after), byref(data)) != 0 or not data.value:
            return None
        try:
            if not n.value:
                return None
            if f.value == 32:
                return [ctypes.cast(data, POINTER(c_ulong))[i] for i in range(n.value)]
            return ctypes.string_at(data, n.value * (f.value // 8))
        finally:
            self.x.XFree(data)

    def _parent(self, window: int) -> int | None:
        root, parent, kids, nk = c_ulong(), c_ulong(), POINTER(c_ulong)(), c_uint()
        if not self.x.XQueryTree(self.d, window, byref(root), byref(parent), byref(kids), byref(nk)):
            return None
        if kids:
            self.x.XFree(kids)
        return parent.value or None

    def _client(self, window: int) -> int | None:
        """The window, or the nearest ancestor, that names its process."""
        while window and window != self.root:
            if self._prop(window, b"_NET_WM_PID"):
                return window
            window = self._parent(window)
        return None

    def _identity(self, window: int | None) -> dict:
        if not window:
            return {}
        pid = (self._prop(window, b"_NET_WM_PID") or [None])[0]
        hint = XClassHint()
        app = None
        if self.x.XGetClassHint(self.d, window, byref(hint)):
            raw = hint.res_class or hint.res_name
            app = ctypes.string_at(raw).decode("utf-8", "replace") or None if raw else None
            for p in (hint.res_name, hint.res_class):
                if p:
                    self.x.XFree(p)
        title = self._prop(window, b"_NET_WM_NAME") or self._prop(window, b"WM_NAME")
        exe = None
        if pid:
            try:
                exe = os.path.basename(os.readlink(f"/proc/{int(pid)}/exe"))
            except OSError:
                pass
        return {"pid": int(pid) if pid else None, "app": app or exe, "name": app or exe,
                "title": clip(title.decode("utf-8", "replace")) if isinstance(title, bytes) else None}

    def window_at(self, x: int, y: int) -> int | None:
        window, found = self.root, None
        while True:
            dx, dy, child = c_int(), c_int(), c_ulong()
            self.x.XTranslateCoordinates(self.d, self.root, window, x, y, byref(dx), byref(dy), byref(child))
            if not child.value:
                break
            window = found = child.value
        return self._client(found) if found else None

    def focused_window(self) -> int | None:
        active = self._prop(self.root, b"_NET_ACTIVE_WINDOW")
        if active and active[0]:
            return self._client(active[0]) or active[0]
        w, revert = c_ulong(), c_int()
        self.x.XGetInputFocus(self.d, byref(w), byref(revert))
        return self._client(w.value) if w.value > 1 else None

    def target(self, x: int | None, y: int | None) -> Target:
        focus = self.focused_window()
        fid = self._identity(focus)
        at = self.window_at(x, y) if x is not None else focus
        ident = self._identity(at) if at != focus else fid
        t = Target(**ident, focus_pid=fid.get("pid"))
        if self.a11y is not None:
            try:
                if x is not None and t.pid:
                    t.element = self.a11y.element_at(t.pid, x, y)
                if fid.get("pid"):
                    t.focus_element = self.a11y.focused(fid["pid"])
            except Exception as exc:  # an app's accessibility can fail on its own: not a reason to refuse
                t.extra["accessibility_error"] = clip(str(exc), 200)
        return t

    def tree(self, pid: int | None, limit: int) -> dict:
        focus = self._identity(self.focused_window())
        pid = pid or focus.get("pid")
        out = {"pid": pid, "window": focus if pid and pid == focus.get("pid") else None}
        if self.a11y is None:
            return {**out, "elements": [], "note": Atspi.why_not}
        return {**out, "elements": self.a11y.tree(pid, limit) if pid else []}

    # ------------------------------------------------------------ apps: finding, starting and focusing
    def _class(self, window: int) -> tuple[str | None, str | None]:
        hint = XClassHint()
        if not self.x.XGetClassHint(self.d, window, byref(hint)):
            return None, None
        out = []
        for p in (hint.res_name, hint.res_class):
            out.append(ctypes.string_at(p).decode("utf-8", "replace") if p else None)
            if p:
                self.x.XFree(p)
        return out[0], out[1]

    def _windows(self) -> list[int]:
        """The top-level windows of apps: the window manager's list, else (no window manager) the root's children
        that name their class."""
        listed = self._prop(self.root, b"_NET_CLIENT_LIST", long_len=4096)
        if isinstance(listed, list):
            return [w for w in listed if w]
        root, parent, kids, nk = c_ulong(), c_ulong(), POINTER(c_ulong)(), c_uint()
        if not self.x.XQueryTree(self.d, self.root, byref(root), byref(parent), byref(kids), byref(nk)):
            return []
        try:
            children = [kids[i] for i in range(nk.value)]
        finally:
            if kids:
                self.x.XFree(kids)
        return [w for w in children if self._class(w) != (None, None) and self._prop(w, b"_NET_WM_PID")]

    def _app_windows(self, app: installed.App, pid: int | None = None) -> list[tuple[int, int | None]]:
        """The windows (and their process ids) that belong to an app: by their class (never by the executable,
        which a runtime such as electron or python shares), or by the process the helper just started."""
        keys = installed.window_keys(app)
        out = []
        for window in self._windows():
            wpid = (self._prop(window, b"_NET_WM_PID") or [None])[0]
            names = {n.lower() for n in self._class(window) if n}
            if (pid is not None and wpid == pid) or names & keys:
                out.append((window, int(wpid) if wpid else None))
        return out

    def _installed(self) -> list:
        now = time.monotonic()
        if self.installed is None or now - self.installed[0] > APPS_TTL_S:
            dirs = installed.desktop_dirs(dict(os.environ), os.path.expanduser("~"))
            self.installed = (now, installed.desktop_apps(dirs))
        return self.installed[1]

    def apps(self, query: str, protected: set[int]) -> list[dict]:
        out = []
        for exact, app in installed.match(self._installed(), query):
            windows = self._app_windows(app)
            out.append({**app.as_dict(), "exact": exact, "running": bool(windows),
                        "protected": any(p in protected for _, p in windows)})
        return out

    def find_app(self, app_id: str) -> installed.App | None:
        return next((a for a in self._installed() if a.id == app_id), None)

    def _activate(self, window: int) -> None:
        """Bring a window to the front with the keyboard: through the window manager (_NET_ACTIVE_WINDOW, as a
        pager asks), else directly."""
        if self._prop(self.root, b"_NET_SUPPORTING_WM_CHECK"):
            ev = XEvent()
            ev.xclient.type, ev.xclient.send_event, ev.xclient.display = 33, 1, self.d  # ClientMessage
            ev.xclient.window, ev.xclient.format = window, 32
            ev.xclient.message_type = self.x.XInternAtom(self.d, b"_NET_ACTIVE_WINDOW", 0)
            ev.xclient.l[0], ev.xclient.l[1] = 2, 0  # from a pager; CurrentTime
            self.x.XSendEvent(self.d, self.root, 0, (1 << 20) | (1 << 19), byref(ev))
        else:
            self.x.XRaiseWindow(self.d, window)
            self.x.XSetInputFocus(self.d, window, 2, 0)  # RevertToParent, CurrentTime
        self.x.XSync(self.d, 0)

    def open_app(self, app: installed.App, protected: set[int]) -> dict:
        windows = self._app_windows(app)
        if any(p in protected for _, p in windows):
            raise Refused("protected", f"{app.name} is AEL itself, and AEL never acts on itself")
        if windows:
            self._activate(windows[0][0])
            how, pid = "focused", windows[0][1]
        else:
            if not app.command:
                raise Refused("failed", f"{app.name} has no command to start it")
            try:
                child = subprocess.Popen(app.command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True,
                                         cwd=os.path.expanduser("~"), env=installed.child_env(dict(os.environ)))
            except OSError as exc:
                raise Refused("failed", f"{app.name} did not start: {exc.strerror or exc}") from None
            how, pid = "launched", None
            deadline = time.monotonic() + OPEN_WAIT_S
            while time.monotonic() < deadline:
                child.poll()  # reaps it if it hands over to a running instance and exits
                found = self._app_windows(app, child.pid)
                if found:
                    if any(p in protected for _, p in found):
                        raise Refused("protected", f"{app.name} is AEL itself, and AEL never acts on itself")
                    self._activate(found[0][0])
                    pid = found[0][1]
                    break
                time.sleep(0.25)
            else:
                return {"how": how, "pid": None, "note": f"{app.name} started, but shows no window yet"}
        time.sleep(0.2)
        return {"how": how, "pid": pid}

    # ------------------------------------------------------------ input
    def click(self, x, y, button="left", count=1):
        b = {"left": 1, "middle": 2, "right": 3}[button]
        self.xt.XTestFakeMotionEvent(self.d, -1, x, y, 0)
        self.x.XFlush(self.d)
        time.sleep(0.03)
        for _ in range(count):
            self.xt.XTestFakeButtonEvent(self.d, b, 1, 0)
            self.xt.XTestFakeButtonEvent(self.d, b, 0, 0)
        self.x.XFlush(self.d)

    def scroll(self, x, y, dy, dx=0):
        self.xt.XTestFakeMotionEvent(self.d, -1, x, y, 0)
        for amount, (neg, pos) in ((dy, (4, 5)), (dx, (6, 7))):
            for _ in range(abs(amount)):
                b = pos if amount > 0 else neg
                self.xt.XTestFakeButtonEvent(self.d, b, 1, 0)
                self.xt.XTestFakeButtonEvent(self.d, b, 0, 0)
        self.x.XFlush(self.d)

    NAMED = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "meta": "Super_L", "enter": "Return",
             "tab": "Tab", "escape": "Escape", "backspace": "BackSpace", "delete": "Delete", "up": "Up",
             "down": "Down", "left": "Left", "right": "Right", "home": "Home", "end": "End", "pageup": "Prior",
             "pagedown": "Next", "space": "space", **{f"f{n}": f"F{n}" for n in range(1, 13)}}

    def _keysym(self, name: str) -> int:
        if name in self.NAMED:
            return self.x.XStringToKeysym(self.NAMED[name].encode())
        cp = ord(name)
        return cp if cp < 0x100 else 0x01000000 | cp

    def _spare_keycode(self) -> int:
        per = c_int()
        n = self.kmax - self.kmin + 1
        syms = self.x.XGetKeyboardMapping(self.d, self.kmin, n, byref(per))
        try:
            for i in range(n - 1, -1, -1):
                if all(syms[i * per.value + j] == 0 for j in range(per.value)):
                    return self.kmin + i
        finally:
            self.x.XFree(syms)
        return self.kmax

    def _tap(self, keycode: int, shift: bool = False) -> None:
        shift_kc = self.x.XKeysymToKeycode(self.d, self.x.XStringToKeysym(b"Shift_L"))
        if shift:
            self.xt.XTestFakeKeyEvent(self.d, shift_kc, 1, 0)
        self.xt.XTestFakeKeyEvent(self.d, keycode, 1, 0)
        self.xt.XTestFakeKeyEvent(self.d, keycode, 0, 0)
        if shift:
            self.xt.XTestFakeKeyEvent(self.d, shift_kc, 0, 0)
        self.x.XFlush(self.d)

    def type(self, text: str) -> None:
        spare = None
        try:
            for ch in text:
                sym = self._keysym("enter" if ch == "\n" else "tab" if ch == "\t" else ch)
                kc = self.x.XKeysymToKeycode(self.d, sym)
                if kc:
                    per = c_int()
                    syms = self.x.XGetKeyboardMapping(self.d, kc, 1, byref(per))
                    shift = syms[0] != sym and per.value > 1 and syms[1] == sym
                    self.x.XFree(syms)
                    self._tap(kc, shift)
                else:  # not on this keyboard: map it to a spare keycode for one press, as xdotool does
                    spare = spare or self._spare_keycode()
                    arr = (c_ulong * 2)(sym, sym)
                    self.x.XChangeKeyboardMapping(self.d, spare, 2, arr, 1)
                    self.x.XSync(self.d, 0)
                    time.sleep(0.02)
                    self._tap(spare)
                    time.sleep(0.02)
                time.sleep(0.008)
        finally:
            if spare:
                arr = (c_ulong * 2)(0, 0)
                self.x.XChangeKeyboardMapping(self.d, spare, 2, arr, 1)
                self.x.XSync(self.d, 0)

    def key(self, keys: list[str]) -> None:
        codes = [self.x.XKeysymToKeycode(self.d, self._keysym(k)) for k in keys]
        if not all(codes):
            raise Refused("bad_request", "a key in that combination is not on this keyboard")
        for c in codes:
            self.xt.XTestFakeKeyEvent(self.d, c, 1, 0)
        for c in reversed(codes):
            self.xt.XTestFakeKeyEvent(self.d, c, 0, 0)
        self.x.XFlush(self.d)


class Atspi:
    """AT-SPI2 over the accessibility bus, with jeepney. None from connect() when it is not available."""

    why_not: str | None = None

    def __init__(self, conn, new_method_call, address_type):
        self.conn, self.call_factory, self.Address = conn, new_method_call, address_type
        self.app_of: dict[int, tuple[str, str]] = {}
        # Screen coordinates on X11. On Wayland an app does not know where its window is, so boxes and hit
        # tests use the window's own coordinates there (ael.hands.wayland).
        self.coords = SCREEN

    @classmethod
    def connect(cls):
        try:
            from jeepney import DBusAddress, new_method_call
            from jeepney.io.blocking import open_dbus_connection
        except ImportError:
            cls.why_not = "the accessibility tree needs jeepney (pip install 'ael[computer]')"
            return None
        try:
            with open_dbus_connection(bus="SESSION") as session:
                bus = DBusAddress("/org/a11y/bus", bus_name="org.a11y.Bus", interface="org.a11y.Bus")
                address = session.send_and_get_reply(new_method_call(bus, "GetAddress"), timeout=5).body[0]
                status = DBusAddress("/org/a11y/bus", bus_name="org.a11y.Bus",
                                     interface="org.freedesktop.DBus.Properties")
                reply = session.send_and_get_reply(new_method_call(status, "Get", "ss", ("org.a11y.Status",
                                                                                         "IsEnabled")), timeout=5)
                enabled = bool(reply.body[0][1]) if reply.body else False
        except Exception as exc:
            cls.why_not = (f"the accessibility bus is not reachable ({type(exc).__name__}): AEL sees apps through "
                           "screenshots only")
            return None
        if not enabled:
            # apps load their accessibility bridge at start-up, and only when this is on
            cls.why_not = ("accessibility is off in this desktop session, so apps do not expose their elements and "
                           "AEL sees them through screenshots only. Apps started after it is turned on expose them.")
        return cls(open_dbus_connection(bus=address), new_method_call, DBusAddress)

    def _call(self, name, path, iface, method, sig=None, body=()):
        msg = self.call_factory(self.Address(path, bus_name=name, interface=iface), method, sig, body)
        reply = self.conn.send_and_get_reply(msg, timeout=5)
        if reply.header.message_type.name == "error":
            raise RuntimeError(f"{method}: {reply.body}")
        return reply.body

    def _prop(self, name, path, prop):
        return self._call(name, path, "org.freedesktop.DBus.Properties", "Get", "ss",
                          ("org.a11y.atspi.Accessible", prop))[0][1]

    def _app(self, pid: int):
        apps = self._call("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root",
                          "org.a11y.atspi.Accessible", "GetChildren")[0]
        known = self.app_of.get(pid)
        if known in [tuple(a) for a in apps]:
            return known
        for name, path in apps:
            try:
                owner = self._call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                                   "GetConnectionUnixProcessID", "s", (name,))[0]
            except Exception:
                continue
            if owner == pid:
                self.app_of[pid] = (name, path)
                return name, path
        return None

    def _describe(self, name, path) -> dict | None:
        number = self._call(name, path, "org.a11y.atspi.Accessible", "GetRole")[0]
        role = role_of(number, None)
        if role == "other":
            role = role_of(None, self._call(name, path, "org.a11y.atspi.Accessible", "GetRoleName")[0])
        label = self._prop(name, path, "Name")
        try:
            x, y, w, h = self._call(name, path, "org.a11y.atspi.Component", "GetExtents", "u", (self.coords,))[0]
        except Exception:
            x = y = w = h = 0
        states = self._call(name, path, "org.a11y.atspi.Accessible", "GetState")[0]
        bits = (states[0] if states else 0) | ((states[1] if len(states) > 1 else 0) << 32)
        return {"role": role, "name": clip(label) or None, "box": [x, y, w, h], "password": role == "password",
                "focused": bool(bits >> FOCUSED & 1), "showing": bool(bits >> SHOWING & 1)}

    def pid_of(self, name: str) -> int | None:
        """The process behind an accessible app's bus name."""
        try:
            return int(self._call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                                  "GetConnectionUnixProcessID", "s", (name,))[0])
        except Exception:
            return None

    def active_frame(self) -> dict | None:
        """The window that is active (in front, with the keyboard), from the toolkits' own state: {bus, path,
        pid, app, title, size}. None when no app says it has one."""
        apps = self._call("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root",
                          "org.a11y.atspi.Accessible", "GetChildren")[0]
        for name, path in apps:
            try:
                frames = self._call(name, path, "org.a11y.atspi.Accessible", "GetChildren")[0]
            except Exception:
                continue
            for fname, fpath in frames:
                try:
                    states = self._call(fname, fpath, "org.a11y.atspi.Accessible", "GetState")[0]
                except Exception:
                    continue
                if not (states[0] if states else 0) >> ACTIVE & 1:
                    continue
                try:
                    app = self._prop(name, path, "Name")
                    title = self._prop(fname, fpath, "Name")
                    _, _, w, h = self._call(fname, fpath, "org.a11y.atspi.Component", "GetExtents", "u",
                                            (self.coords,))[0]
                except Exception:
                    app, title, w, h = None, None, 0, 0
                return {"bus": fname, "path": fpath, "pid": self.pid_of(fname), "app": clip(app) or None,
                        "title": clip(title) or None, "size": (int(w), int(h))}
        return None

    def tree(self, pid: int, limit: int, root: tuple[str, str] | None = None) -> list[dict]:
        """The elements of an app (or of one of its windows, `root`) that are showing, in reading order."""
        app = root or self._app(pid)
        if app is None:
            return []
        out, stack, seen = [], [(app[0], app[1])], 0
        while stack and len(out) < limit and seen < limit * 20:
            name, path = stack.pop()
            seen += 1
            try:
                el = self._describe(name, path)
                kids = self._call(name, path, "org.a11y.atspi.Accessible", "GetChildren")[0]
            except Exception:
                continue
            if path != app[1] and not el["showing"]:
                continue  # hidden: nor its children
            if el["box"][2] > 0 and el["box"][3] > 0 and (el["name"] or el["role"] in INTERACTIVE):
                el.pop("showing")
                out.append(el)
            stack.extend(reversed(kids))
        return out

    def element_at(self, pid: int, x: int, y: int, root: tuple[str, str] | None = None) -> dict | None:
        """The element at a point: hit testing first; when that stops at a container (Chromium's does) or at
        something unnamed that cannot be acted on, the smallest element of the tree whose box holds the point,
        interactive ones first. `root`: only within that window (Wayland)."""
        app = self._app(pid) if root is None else root
        if app is None:
            return None
        hit = None
        windows = [root] if root is not None else self._call(app[0], app[1], "org.a11y.atspi.Accessible",
                                                             "GetChildren")[0]
        for name, path in windows:
            current, found = (name, path), None
            for _ in range(64):
                try:
                    child = self._call(current[0], current[1], "org.a11y.atspi.Component", "GetAccessibleAtPoint",
                                       "iiu", (x, y, self.coords))[0]
                except Exception:
                    break
                if not child or child[1] in ("/org/a11y/atspi/null", current[1]):
                    break
                current = found = (child[0], child[1])
            if found:
                hit = self._describe(*found)
                hit.pop("showing", None)
                break
        if hit and hit["role"] not in CONTAINERS and (hit.get("name") or hit["role"] in INTERACTIVE):
            return hit
        # a container, or an unnamed part of something (a button's text run): the tree names what is there
        return smallest_at(self.tree(pid, 400, root), x, y) or hit

    def focused(self, pid: int, root: tuple[str, str] | None = None) -> dict | None:
        """The innermost focused element: a page and the field in it both say focused, and the walk
        meets the page first."""
        found = None
        for el in self.tree(pid, 400, root):
            if el.get("focused"):
                found = el
        return found


def smallest_at(elements: list[dict], x: int, y: int) -> dict | None:
    def holds(el):
        bx, by, bw, bh = el["box"]
        return bx <= x < bx + bw and by <= y < by + bh
    inside = [el for el in elements if holds(el) and el["role"] not in CONTAINERS]
    if not inside:
        return None
    return min(inside, key=lambda el: (el["role"] not in INTERACTIVE, el["box"][2] * el["box"][3]))
