"""macOS: CGEvent for input, the AX API for elements and who is where. Both need the Accessibility permission of
the app that started this process; without it macOS drops injected events silently, so every action checks."""
from __future__ import annotations

import ctypes
import os
import subprocess
import time

from . import apps as installed
from .common import Refused, Target, clip, display_list, mac_bundle

ROLES = {"AXButton": "button", "AXMenuButton": "button", "AXLink": "link", "AXTextField": "textbox",
         "AXTextArea": "textbox", "AXComboBox": "combobox", "AXPopUpButton": "combobox", "AXCheckBox": "checkbox",
         "AXRadioButton": "radio", "AXMenuItem": "menuitem", "AXMenuBarItem": "menuitem", "AXRow": "listitem",
         "AXCell": "cell", "AXSlider": "slider", "AXStaticText": "text", "AXHeading": "heading", "AXImage": "image",
         "AXWindow": "window", "AXSheet": "window", "AXDialog": "window", "AXMenu": "menu", "AXWebArea": "document",
         "AXIncrementor": "textbox", "AXTabGroup": "group", "AXDisclosureTriangle": "button"}
INTERACTIVE = {"button", "link", "textbox", "password", "checkbox", "radio", "combobox", "menuitem", "tab",
               "listitem", "slider"}
APPS_TTL_S = 30.0
OPEN_WAIT_S = 10.0
PERMISSION = ("macOS has not given AEL the Accessibility permission: System Settings → Privacy & Security → "
              "Accessibility, then turn AEL on")


class CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class CGSize(ctypes.Structure):
    _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]


class CGRect(ctypes.Structure):
    _fields_ = [("origin", CGPoint), ("size", CGSize)]


class Mac:
    name = "macos"
    KEY = {"enter": 36, "tab": 48, "space": 49, "backspace": 51, "escape": 53, "delete": 117, "left": 123,
           "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
           "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101,
           "f10": 109, "f11": 103, "f12": 111,
           **dict(zip("asdfhgzxcv", range(10))), "b": 11,
           **dict(zip("qweryt123465", range(12, 24))),
           "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
           "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
           ".": 47, "`": 50}  # ANSI virtual key codes (HIToolbox Events.h)
    FLAG = {"shift": 0x20000, "ctrl": 0x40000, "alt": 0x80000, "meta": 0x100000}

    def __init__(self):
        cg = self.cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        cf = self.cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        ax = self.ax = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
        self.libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
        vp, u32, i32 = ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int32
        sig = [
            (cg, "CGEventCreateMouseEvent", [vp, u32, CGPoint, u32], vp),
            (cg, "CGEventCreateKeyboardEvent", [vp, ctypes.c_uint16, ctypes.c_bool], vp),
            (cg, "CGEventKeyboardSetUnicodeString", [vp, ctypes.c_ulong, vp], None),
            (cg, "CGEventSetFlags", [vp, ctypes.c_uint64], None),
            (cg, "CGEventSetIntegerValueField", [vp, u32, ctypes.c_int64], None),
            # the variadic CGEventCreateScrollWheelEvent takes its wheels on the stack on arm64: use the fixed one
            (cg, "CGEventCreateScrollWheelEvent2", [vp, u32, u32, i32, i32, i32], vp),
            (cg, "CGEventPost", [u32, vp], None),
            (cg, "CGMainDisplayID", [], u32),
            (cg, "CGDisplayBounds", [u32], CGRect),
            (cg, "CGGetActiveDisplayList", [u32, ctypes.POINTER(u32), ctypes.POINTER(u32)], i32),
            (cg, "CGPreflightScreenCaptureAccess", [], ctypes.c_bool),
            (cf, "CFRelease", [vp], None),
            (cf, "CFArrayGetCount", [vp], ctypes.c_long),
            (cf, "CFArrayGetValueAtIndex", [vp, ctypes.c_long], vp),
            (cf, "CFStringCreateWithCString", [vp, ctypes.c_char_p, u32], vp),
            (cf, "CFStringGetCString", [vp, ctypes.c_char_p, ctypes.c_long, u32], ctypes.c_bool),
            (cf, "CFGetTypeID", [vp], ctypes.c_ulong),
            (cf, "CFStringGetTypeID", [], ctypes.c_ulong),
            (cf, "CFArrayGetTypeID", [], ctypes.c_ulong),
            (cf, "CFBooleanGetValue", [vp], ctypes.c_bool),
            (cf, "CFBooleanGetTypeID", [], ctypes.c_ulong),
            (ax, "AXIsProcessTrusted", [], ctypes.c_bool),
            (ax, "AXUIElementCreateApplication", [ctypes.c_int], vp),
            (ax, "AXUIElementCreateSystemWide", [], vp),
            (ax, "AXUIElementCopyAttributeValue", [vp, vp, ctypes.POINTER(vp)], ctypes.c_int),
            (ax, "AXUIElementCopyElementAtPosition", [vp, ctypes.c_float, ctypes.c_float, ctypes.POINTER(vp)],
             ctypes.c_int),
            (ax, "AXUIElementGetPid", [vp, ctypes.POINTER(ctypes.c_int)], ctypes.c_int),
            (ax, "AXUIElementSetMessagingTimeout", [vp, ctypes.c_float], ctypes.c_int),
            (ax, "AXValueGetValue", [vp, ctypes.c_int, vp], ctypes.c_bool),
            (self.libproc, "proc_pidpath", [ctypes.c_int, vp, u32], ctypes.c_int),
        ]
        for lib, fn, args, res in sig:
            f = getattr(lib, fn)
            f.argtypes, f.restype = args, res
        self.strings: dict[str, int] = {}
        self.installed: tuple[float, list] | None = None
        self.wide = ax.AXUIElementCreateSystemWide()
        ax.AXUIElementSetMessagingTimeout(self.wide, 3.0)  # an app that hangs must not hang the helper

    # ------------------------------------------------------------ Core Foundation
    def _s(self, text: str):
        if text not in self.strings:  # kept for the life of the process: a handful of attribute names
            self.strings[text] = self.cf.CFStringCreateWithCString(None, text.encode(), 0x08000100)
        return self.strings[text]

    def _str(self, ref) -> str | None:
        if not ref or self.cf.CFGetTypeID(ref) != self.cf.CFStringGetTypeID():
            return None
        buf = ctypes.create_string_buffer(8192)
        return buf.value.decode("utf-8", "replace") if self.cf.CFStringGetCString(ref, buf, 8192, 0x08000100) else None

    def _attr(self, el, name: str):
        """A +1 reference the caller releases, or None."""
        ref = ctypes.c_void_p()
        if self.ax.AXUIElementCopyAttributeValue(el, self._s(name), ctypes.byref(ref)) != 0:
            return None
        return ref.value

    def _attr_str(self, el, name: str) -> str | None:
        ref = self._attr(el, name)
        try:
            return self._str(ref)
        finally:
            if ref:
                self.cf.CFRelease(ref)

    def _attr_bool(self, el, name: str) -> bool:
        ref = self._attr(el, name)
        try:
            return bool(ref) and self.cf.CFGetTypeID(ref) == self.cf.CFBooleanGetTypeID() and \
                self.cf.CFBooleanGetValue(ref)
        finally:
            if ref:
                self.cf.CFRelease(ref)

    def _box(self, el) -> list[float]:
        pos, size = self._attr(el, "AXPosition"), self._attr(el, "AXSize")
        try:
            if not (pos and size):
                return [0, 0, 0, 0]
            p, s = CGPoint(), CGSize()
            self.ax.AXValueGetValue(pos, 1, ctypes.byref(p))
            self.ax.AXValueGetValue(size, 2, ctypes.byref(s))
            return [round(p.x), round(p.y), round(s.width), round(s.height)]
        finally:
            for ref in (pos, size):
                if ref:
                    self.cf.CFRelease(ref)

    def _describe(self, el) -> dict:
        raw = self._attr_str(el, "AXRole") or ""
        sub = self._attr_str(el, "AXSubrole") or ""
        password = sub == "AXSecureTextField"
        role = "password" if password else "tab" if sub == "AXTabButton" else ROLES.get(raw, "other")
        name = (self._attr_str(el, "AXTitle") or self._attr_str(el, "AXDescription")
                or (self._attr_str(el, "AXValue") if role in ("text", "heading") else None)
                or self._attr_str(el, "AXHelp"))
        return {"role": role, "name": clip(name) or None, "box": self._box(el), "password": password,
                "focused": self._attr_bool(el, "AXFocused")}

    def _pid_of(self, el) -> int | None:
        pid = ctypes.c_int()
        return pid.value if self.ax.AXUIElementGetPid(el, ctypes.byref(pid)) == 0 else None

    # ------------------------------------------------------------ the screen and who is on it
    def permissions(self) -> dict:
        return {"accessibility": bool(self.ax.AXIsProcessTrusted()),
                "screen_recording": bool(self.cg.CGPreflightScreenCaptureAccess())}

    def hello(self) -> dict:
        perms = self.permissions()
        return {"backend": self.name, "accessibility": perms["accessibility"], "permissions": perms,
                "accessibility_note": None if perms["accessibility"] else PERMISSION}

    def size(self) -> dict:
        main = self.cg.CGMainDisplayID()
        r = self.cg.CGDisplayBounds(main)
        ids, n = (ctypes.c_uint32 * 16)(), ctypes.c_uint32()
        rects = []
        if self.cg.CGGetActiveDisplayList(16, ids, ctypes.byref(n)) == 0:
            for display in ids[:n.value]:
                b = self.cg.CGDisplayBounds(display)  # points, from the main display's top left
                rects.append((int(b.origin.x), int(b.origin.y), int(b.size.width), int(b.size.height), display == main))
        return {"width": int(r.size.width), "height": int(r.size.height),
                "displays": display_list(rects or [(0, 0, int(r.size.width), int(r.size.height), True)])}

    def _identity(self, pid: int | None) -> dict:
        if not pid:
            return {}
        buf = ctypes.create_string_buffer(4096)
        n = self.libproc.proc_pidpath(pid, buf, 4096)
        bundle, name = mac_bundle(buf.value.decode("utf-8", "replace") if n > 0 else None)
        app = self.ax.AXUIElementCreateApplication(pid)
        title = None
        try:
            window = self._attr(app, "AXFocusedWindow")
            if window:
                title = self._attr_str(window, "AXTitle")
                self.cf.CFRelease(window)
        finally:
            self.cf.CFRelease(app)
        return {"pid": pid, "app": bundle or name, "name": name, "title": clip(title) or None}

    def _require_trust(self):
        if not self.ax.AXIsProcessTrusted():
            raise Refused("permission", PERMISSION)

    def target(self, x: int | None, y: int | None) -> Target:
        self._require_trust()
        focus_app = self._attr(self.wide, "AXFocusedApplication")
        focus_pid, focus_el = None, None
        if focus_app:
            focus_pid = self._pid_of(focus_app)
            el = self._attr(focus_app, "AXFocusedUIElement")
            if el:
                focus_el = self._describe(el)
                self.cf.CFRelease(el)
            self.cf.CFRelease(focus_app)
        if x is None:
            return Target(**self._identity(focus_pid), focus_pid=focus_pid, focus_element=focus_el)
        ref = ctypes.c_void_p()
        if self.ax.AXUIElementCopyElementAtPosition(self.wide, float(x), float(y), ctypes.byref(ref)) != 0 or \
                not ref.value:
            return Target(focus_pid=focus_pid, focus_element=focus_el)
        try:
            pid = self._pid_of(ref.value)
            return Target(**self._identity(pid), element=self._describe(ref.value), focus_pid=focus_pid,
                          focus_element=focus_el)
        finally:
            self.cf.CFRelease(ref.value)

    def tree(self, pid: int | None, limit: int) -> dict:
        self._require_trust()
        if not pid:
            focus_app = self._attr(self.wide, "AXFocusedApplication")
            if focus_app:
                pid = self._pid_of(focus_app)
                self.cf.CFRelease(focus_app)
        window = self._identity(pid)
        if not pid:
            return {"pid": None, "elements": [], "window": None}
        app = self.ax.AXUIElementCreateApplication(pid)
        self.ax.AXUIElementSetMessagingTimeout(app, 3.0)
        keep, out, stack, seen = [app], [], [app], 0
        try:
            while stack and len(out) < limit and seen < limit * 20:
                el = stack.pop()
                seen += 1
                d = self._describe(el)
                if el != app and d["box"][2] > 0 and d["box"][3] > 0 and (d["name"] or d["role"] in INTERACTIVE):
                    out.append(d)
                kids = self._attr(el, "AXChildren")
                if kids and self.cf.CFGetTypeID(kids) == self.cf.CFArrayGetTypeID():
                    keep.append(kids)  # the children are borrowed from the array: release it at the end
                    for i in range(self.cf.CFArrayGetCount(kids) - 1, -1, -1):
                        stack.append(self.cf.CFArrayGetValueAtIndex(kids, i))
                elif kids:
                    self.cf.CFRelease(kids)
        finally:
            for ref in keep:
                self.cf.CFRelease(ref)
        return {"pid": pid, "elements": out, "window": window}

    # ------------------------------------------------------------ apps: finding, starting and focusing
    def _installed(self) -> list:
        now = time.monotonic()
        if self.installed is None or now - self.installed[0] > APPS_TTL_S:
            self.installed = (now, installed.mac_apps(os.path.expanduser("~")))
        return self.installed[1]

    def _own(self, protected: set[int]) -> set[str]:
        """The bundle ids of AEL's own processes."""
        out = set()
        for pid in protected:
            buf = ctypes.create_string_buffer(4096)
            if self.libproc.proc_pidpath(pid, buf, 4096) > 0:
                bundle, _ = mac_bundle(buf.value.decode("utf-8", "replace"))
                if bundle:
                    out.add(bundle)
        return out

    def apps(self, query: str, protected: set[int]) -> list[dict]:
        own = self._own(protected)
        return [{**app.as_dict(), "exact": exact, "protected": app.id in own}
                for exact, app in installed.match(self._installed(), query)]

    def find_app(self, app_id: str) -> installed.App | None:
        return next((a for a in self._installed() if a.id == app_id), None)

    def _front(self) -> int | None:
        app = self._attr(self.wide, "AXFocusedApplication")
        if not app:
            return None
        try:
            return self._pid_of(app)
        finally:
            self.cf.CFRelease(app)

    def open_app(self, app: installed.App, protected: set[int]) -> dict:
        """`open -b`: starts the app, or brings it to the front when it runs."""
        self._require_trust()
        if app.id in self._own(protected):
            raise Refused("protected", f"{app.name} is AEL itself, and AEL never acts on itself")
        try:
            done = subprocess.run(["/usr/bin/open", "-b", app.id], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=30,
                                  env=installed.child_env(dict(os.environ)))
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise Refused("failed", f"{app.name} did not open: {exc}") from None
        if done.returncode != 0:
            raise Refused("failed", f"{app.name} did not open: {done.stderr.decode('utf-8', 'replace')[:200]}")
        deadline = time.monotonic() + OPEN_WAIT_S
        while time.monotonic() < deadline:
            pid = self._front()
            if pid and self._identity(pid).get("app") == app.id:
                return {"how": "opened", "pid": pid}
            time.sleep(0.25)
        return {"how": "opened", "pid": None, "note": f"{app.name} opened, but is not in front yet"}

    # ------------------------------------------------------------ input
    def _post(self, ev):
        self.cg.CGEventPost(0, ev)  # kCGHIDEventTap
        self.cf.CFRelease(ev)

    def click(self, x, y, button="left", count=1):
        self._require_trust()
        p = CGPoint(float(x), float(y))
        down, up, which = {"left": (1, 2, 0), "right": (3, 4, 1), "middle": (25, 26, 2)}[button]
        self._post(self.cg.CGEventCreateMouseEvent(None, 5, p, 0))  # moved
        time.sleep(0.03)
        for n in range(1, count + 1):
            for kind in (down, up):
                ev = self.cg.CGEventCreateMouseEvent(None, kind, p, which)
                self.cg.CGEventSetIntegerValueField(ev, 1, n)  # kCGMouseEventClickState: a double click is 2
                self._post(ev)

    def scroll(self, x, y, dy, dx=0):
        self._require_trust()
        self._post(self.cg.CGEventCreateMouseEvent(None, 5, CGPoint(float(x), float(y)), 0))
        self._post(self.cg.CGEventCreateScrollWheelEvent2(None, 1, 2, -dy, -dx, 0))  # lines

    def type(self, text: str) -> None:
        self._require_trust()
        for ch in text:
            if ch in "\n\t":
                self.key(["enter" if ch == "\n" else "tab"])
                continue
            units = ch.encode("utf-16-le")
            buf = (ctypes.c_uint16 * (len(units) // 2)).from_buffer_copy(units)
            for down in (True, False):
                ev = self.cg.CGEventCreateKeyboardEvent(None, 0, down)
                self.cg.CGEventKeyboardSetUnicodeString(ev, len(buf), buf)
                self._post(ev)
            time.sleep(0.008)

    def key(self, keys: list[str]) -> None:
        self._require_trust()
        flags = sum(self.FLAG[k] for k in keys if k in self.FLAG)
        rest = [k for k in keys if k not in self.FLAG]
        if len(rest) != 1 or rest[0] not in self.KEY:
            raise Refused("bad_request", f"{'+'.join(keys)} is not a key combination this helper can press")
        for down in (True, False):
            ev = self.cg.CGEventCreateKeyboardEvent(None, self.KEY[rest[0]], down)
            self.cg.CGEventSetFlags(ev, flags)
            self._post(ev)
