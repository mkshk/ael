"""Spike: the computer-use helper. JSON lines in, JSON lines out. ctypes only (plus jeepney on Linux).

Commands: {"op": "size"} {"op": "click", "x", "y", "button"?} {"op": "type", "text"} {"op": "key", "keys": ["ctrl","a"]}
{"op": "scroll", "x", "y", "dy"} {"op": "window_at", "x", "y"} {"op": "focused"} {"op": "tree", "pid"}
"""
from __future__ import annotations

import ctypes
import ctypes.util
import json
import os
import subprocess
import sys
import time
import traceback


# ---------------------------------------------------------------- Linux, X11
class X11:
    def __init__(self):
        self.x = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
        self.xt = ctypes.CDLL(ctypes.util.find_library("Xtst") or "libXtst.so.6")
        x = self.x
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.d = x.XOpenDisplay(None)
        if not self.d:
            raise RuntimeError("cannot open the X display")
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        self.root = x.XDefaultRootWindow(self.d)
        for name, args in {"XFlush": [ctypes.c_void_p], "XSync": [ctypes.c_void_p, ctypes.c_int]}.items():
            getattr(x, name).argtypes = args
        x.XKeysymToKeycode.restype = ctypes.c_ubyte
        x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XStringToKeysym.restype = ctypes.c_ulong
        x.XStringToKeysym.argtypes = [ctypes.c_char_p]
        x.XInternAtom.restype = ctypes.c_ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long,
                                         ctypes.c_int, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                         ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong),
                                         ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
        x.XFree.argtypes = [ctypes.c_void_p]
        x.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
                                            ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int),
                                            ctypes.POINTER(ctypes.c_ulong)]
        x.XGetInputFocus.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int)]
        x.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong),
                                 ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)),
                                 ctypes.POINTER(ctypes.c_uint)]
        x.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)
        x.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        x.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                                             ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
        x.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
        x.XDisplayWidth.argtypes = x.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.xt.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        self.xt.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.xt.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        lo, hi = ctypes.c_int(), ctypes.c_int()
        x.XDisplayKeycodes(self.d, ctypes.byref(lo), ctypes.byref(hi))
        self.kmin, self.kmax = lo.value, hi.value

    def size(self):
        return {"width": self.x.XDisplayWidth(self.d, 0), "height": self.x.XDisplayHeight(self.d, 0)}

    def click(self, x, y, button="left", count=1):
        b = {"left": 1, "middle": 2, "right": 3}[button]
        self.xt.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.x.XFlush(self.d)
        time.sleep(0.03)
        for _ in range(count):
            self.xt.XTestFakeButtonEvent(self.d, b, 1, 0)
            self.xt.XTestFakeButtonEvent(self.d, b, 0, 0)
        self.x.XFlush(self.d)
        return {}

    def scroll(self, x, y, dy):
        self.xt.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        b = 5 if dy > 0 else 4
        for _ in range(abs(int(dy))):
            self.xt.XTestFakeButtonEvent(self.d, b, 1, 0)
            self.xt.XTestFakeButtonEvent(self.d, b, 0, 0)
        self.x.XFlush(self.d)
        return {}

    def _keysym(self, name):
        named = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "meta": "Super_L", "enter": "Return",
                 "tab": "Tab", "escape": "Escape", "backspace": "BackSpace", "delete": "Delete", "up": "Up",
                 "down": "Down", "left": "Left", "right": "Right", "home": "Home", "end": "End", "space": "space"}
        if name in named:
            return self.x.XStringToKeysym(named[name].encode())
        if len(name) == 1:
            cp = ord(name)
            return cp if cp < 0x100 else 0x01000000 | cp
        return self.x.XStringToKeysym(name.encode())

    def _tap(self, keycode, shift=False):
        shift_kc = self.x.XKeysymToKeycode(self.d, self.x.XStringToKeysym(b"Shift_L"))
        if shift:
            self.xt.XTestFakeKeyEvent(self.d, shift_kc, 1, 0)
        self.xt.XTestFakeKeyEvent(self.d, keycode, 1, 0)
        self.xt.XTestFakeKeyEvent(self.d, keycode, 0, 0)
        if shift:
            self.xt.XTestFakeKeyEvent(self.d, shift_kc, 0, 0)
        self.x.XFlush(self.d)

    def _spare_keycode(self):
        per = ctypes.c_int()
        n = self.kmax - self.kmin + 1
        syms = self.x.XGetKeyboardMapping(self.d, self.kmin, n, ctypes.byref(per))
        try:
            for i in range(n - 1, -1, -1):
                if all(syms[i * per.value + j] == 0 for j in range(per.value)):
                    return self.kmin + i
        finally:
            self.x.XFree(syms)
        return self.kmax

    def type(self, text):
        spare = None
        for ch in text:
            sym = self._keysym(ch if ch != "\n" else "enter")
            kc = self.x.XKeysymToKeycode(self.d, sym)
            if kc:
                per = ctypes.c_int()
                syms = self.x.XGetKeyboardMapping(self.d, kc, 1, ctypes.byref(per))
                shift = syms[0] != sym and per.value > 1 and syms[1] == sym
                self.x.XFree(syms)
                self._tap(kc, shift)
            else:  # not on the keyboard: map it to a spare keycode for one press (as xdotool does)
                spare = spare or self._spare_keycode()
                arr = (ctypes.c_ulong * 2)(sym, sym)
                self.x.XChangeKeyboardMapping(self.d, spare, 2, arr, 1)
                self.x.XSync(self.d, 0)
                time.sleep(0.02)
                self._tap(spare)
                time.sleep(0.02)
            time.sleep(0.008)
        if spare:
            arr = (ctypes.c_ulong * 2)(0, 0)
            self.x.XChangeKeyboardMapping(self.d, spare, 2, arr, 1)
            self.x.XSync(self.d, 0)
        return {}

    def key(self, keys):
        codes = [self.x.XKeysymToKeycode(self.d, self._keysym(k)) for k in keys]
        for c in codes:
            self.xt.XTestFakeKeyEvent(self.d, c, 1, 0)
        for c in reversed(codes):
            self.xt.XTestFakeKeyEvent(self.d, c, 0, 0)
        self.x.XFlush(self.d)
        return {}

    def _pid(self, window):
        atom = self.x.XInternAtom(self.d, b"_NET_WM_PID", 1)
        while window and window != self.root:
            t, f, n, after = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong()
            data = ctypes.c_void_p()
            ok = self.x.XGetWindowProperty(self.d, window, atom, 0, 1, 0, 6, ctypes.byref(t), ctypes.byref(f),
                                           ctypes.byref(n), ctypes.byref(after), ctypes.byref(data))
            if ok == 0 and n.value and data.value:
                pid = ctypes.cast(data, ctypes.POINTER(ctypes.c_ulong))[0]
                self.x.XFree(data)
                return int(pid)
            if data.value:
                self.x.XFree(data)
            root, parent = ctypes.c_ulong(), ctypes.c_ulong()
            kids, nk = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
            if not self.x.XQueryTree(self.d, window, ctypes.byref(root), ctypes.byref(parent), ctypes.byref(kids),
                                     ctypes.byref(nk)):
                break
            if kids:
                self.x.XFree(kids)
            window = parent.value
        return None

    def window_at(self, x, y):
        """The deepest window at the point, then up to the one that names its process."""
        window, found = self.root, None
        while True:
            dx, dy, child = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()
            self.x.XTranslateCoordinates(self.d, self.root, window, int(x), int(y), ctypes.byref(dx), ctypes.byref(dy),
                                         ctypes.byref(child))
            if not child.value:
                break
            window = found = child.value
        return {"window": found, "pid": self._pid(found) if found else None}

    def focused(self):
        w, revert = ctypes.c_ulong(), ctypes.c_int()
        self.x.XGetInputFocus(self.d, ctypes.byref(w), ctypes.byref(revert))
        return {"window": w.value, "pid": self._pid(w.value) if w.value > 1 else None}

    def tree(self, pid=None, limit=400):
        return atspi_tree(pid, limit)


def atspi_tree(pid, limit):
    """Accessible elements with a name and extents, from AT-SPI2 over D-Bus (jeepney)."""
    from jeepney import DBusAddress, new_method_call
    from jeepney.io.blocking import open_dbus_connection

    with open_dbus_connection(bus="SESSION") as session:
        bus = DBusAddress("/org/a11y/bus", bus_name="org.a11y.Bus", interface="org.a11y.Bus")
        address = session.send_and_get_reply(new_method_call(bus, "GetAddress")).body[0]
    from jeepney.io.blocking import DBusConnection
    from jeepney.auth import Authenticator
    import socket as _s

    conn = open_dbus_connection(bus=address)
    try:
        def call(name, path, iface, method, sig=None, body=()):
            msg = new_method_call(DBusAddress(path, bus_name=name, interface=iface), method, sig, body)
            reply = conn.send_and_get_reply(msg, timeout=5)
            if reply.header.message_type.name == "error":
                raise RuntimeError(f"{method}: {reply.body}")
            return reply.body

        def prop(name, path, iface, p):
            return call(name, path, "org.freedesktop.DBus.Properties", "Get", "ss", (iface, p))[0][1]

        apps = call("org.a11y.atspi.Registry", "/org/a11y/atspi/accessible/root", "org.a11y.atspi.Accessible",
                    "GetChildren")[0]
        out, stack = [], []
        for name, path in apps:
            try:
                app_pid = call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                               "GetConnectionUnixProcessID", "s", (name,))[0]
            except Exception:
                app_pid = None
            if pid is not None and app_pid != pid:
                continue
            stack.append((name, path, 0))
        while stack and len(out) < limit:
            name, path, depth = stack.pop()
            try:
                role = call(name, path, "org.a11y.atspi.Accessible", "GetRoleName")[0]
                label = prop(name, path, "org.a11y.atspi.Accessible", "Name")
                try:
                    x, y, w, h = call(name, path, "org.a11y.atspi.Component", "GetExtents", "u", (0,))[0]
                except Exception:
                    x = y = w = h = None
                if label or role in ("push button", "entry", "check box", "link", "combo box"):
                    out.append({"role": role, "name": label, "box": [x, y, w, h], "depth": depth})
                kids = call(name, path, "org.a11y.atspi.Accessible", "GetChildren")[0]
                for kname, kpath in reversed(kids):
                    stack.append((kname, kpath, depth + 1))
            except Exception as exc:
                out.append({"error": str(exc)[:120]})
        return {"elements": out}
    finally:
        conn.close()


# ---------------------------------------------------------------- Windows
class Windows:
    def __init__(self):
        from ctypes import wintypes as w

        self.w = w
        self.u = ctypes.WinDLL("user32", use_last_error=True)
        try:
            self.u.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # per-monitor v2: real pixels
        except Exception:
            pass

        class MOUSEINPUT(ctypes.Structure):
            _fields_ = [("dx", w.LONG), ("dy", w.LONG), ("mouseData", w.DWORD), ("dwFlags", w.DWORD),
                        ("time", w.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", w.WORD), ("wScan", w.WORD), ("dwFlags", w.DWORD), ("time", w.DWORD),
                        ("dwExtraInfo", ctypes.c_size_t)]

        class HARDWAREINPUT(ctypes.Structure):
            _fields_ = [("uMsg", w.DWORD), ("wParamL", w.WORD), ("wParamH", w.WORD)]

        class _U(ctypes.Union):
            _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]

        class INPUT(ctypes.Structure):
            _fields_ = [("type", w.DWORD), ("u", _U)]

        self.INPUT, self.MOUSEINPUT, self.KEYBDINPUT = INPUT, MOUSEINPUT, KEYBDINPUT
        self.u.SendInput.argtypes = [w.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        self.u.WindowFromPoint.argtypes = [w.POINT]
        self.u.WindowFromPoint.restype = w.HWND
        self.u.GetAncestor.argtypes = [w.HWND, w.UINT]
        self.u.GetAncestor.restype = w.HWND
        self.u.GetForegroundWindow.restype = w.HWND
        self.u.GetWindowThreadProcessId.argtypes = [w.HWND, ctypes.POINTER(w.DWORD)]

    def _send(self, *inputs):
        arr = (self.INPUT * len(inputs))(*inputs)
        n = self.u.SendInput(len(inputs), arr, ctypes.sizeof(self.INPUT))
        if n != len(inputs):
            raise OSError(ctypes.get_last_error(), "SendInput was blocked")

    def size(self):
        return {"width": self.u.GetSystemMetrics(0), "height": self.u.GetSystemMetrics(1)}

    def _mouse(self, flags, x=0, y=0, data=0):
        i = self.INPUT(type=0)
        i.u.mi = self.MOUSEINPUT(x, y, data, flags, 0, 0)
        return i

    def click(self, x, y, button="left", count=1):
        self.u.SetCursorPos(int(x), int(y))
        time.sleep(0.03)
        down, up = {"left": (0x2, 0x4), "right": (0x8, 0x10), "middle": (0x20, 0x40)}[button]
        for _ in range(count):
            self._send(self._mouse(down), self._mouse(up))
        return {}

    def scroll(self, x, y, dy):
        self.u.SetCursorPos(int(x), int(y))
        self._send(self._mouse(0x800, data=ctypes.c_uint32(-120 * int(dy)).value))
        return {}

    def _key(self, vk=0, scan=0, flags=0):
        i = self.INPUT(type=1)
        i.u.ki = self.KEYBDINPUT(vk, scan, flags, 0, 0)
        return i

    def type(self, text):
        for ch in text:
            if ch == "\n":
                self._send(self._key(0x0D), self._key(0x0D, flags=2))
                continue
            data = ch.encode("utf-16-le")
            for i in range(0, len(data), 2):  # a character outside the BMP is two units
                code = int.from_bytes(data[i:i + 2], "little")
                self._send(self._key(scan=code, flags=4), self._key(scan=code, flags=4 | 2))  # KEYEVENTF_UNICODE
            time.sleep(0.005)
        return {}

    VK = {"ctrl": 0x11, "shift": 0x10, "alt": 0x12, "meta": 0x5B, "enter": 0x0D, "tab": 0x09, "escape": 0x1B,
          "backspace": 0x08, "delete": 0x2E, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27, "home": 0x24,
          "end": 0x23, "space": 0x20}

    def key(self, keys):
        vks = [self.VK.get(k) or ord(k.upper()) for k in keys]
        self._send(*[self._key(v) for v in vks], *[self._key(v, flags=2) for v in reversed(vks)])
        return {}

    def _pid(self, hwnd):
        pid = self.w.DWORD()
        self.u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return pid.value or None

    def window_at(self, x, y):
        hwnd = self.u.WindowFromPoint(self.w.POINT(int(x), int(y)))
        top = self.u.GetAncestor(hwnd, 2) if hwnd else None  # GA_ROOT
        return {"window": top or 0, "pid": self._pid(top) if top else None}

    def focused(self):
        hwnd = self.u.GetForegroundWindow()
        return {"window": hwnd or 0, "pid": self._pid(hwnd) if hwnd else None}

    def tree(self, pid=None, limit=400):
        script = r"""
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$cond = if ($env:AEL_PID) { New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:AEL_PID) } else { [System.Windows.Automation.Condition]::TrueCondition }
$out = @()
foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
  foreach ($e in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
    $c = $e.Current
    if ($c.Name -or $c.ControlType.ProgrammaticName -match 'Button|Edit|CheckBox|Hyperlink|ComboBox') {
      $r = $c.BoundingRectangle
      $out += [pscustomobject]@{ role = $c.ControlType.ProgrammaticName; name = $c.Name; box = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
    }
    if ($out.Count -ge [int]$env:AEL_LIMIT) { break }
  }
}
@{ elements = $out } | ConvertTo-Json -Depth 4 -Compress
"""
        env = {**os.environ, "AEL_PID": str(pid or ""), "AEL_LIMIT": str(limit)}
        done = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                              capture_output=True, text=True, timeout=60, env=env)
        if done.returncode != 0:
            raise RuntimeError(done.stderr[-400:])
        return json.loads(done.stdout)


# ---------------------------------------------------------------- macOS
class Mac:
    def __init__(self):
        self.cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        self.cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        self.ax = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")

        class CGPoint(ctypes.Structure):
            _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]

        class CGSize(ctypes.Structure):
            _fields_ = [("width", ctypes.c_double), ("height", ctypes.c_double)]

        class CGRect(ctypes.Structure):
            _fields_ = [("origin", CGPoint), ("size", CGSize)]

        self.CGPoint, self.CGSize, self.CGRect = CGPoint, CGSize, CGRect
        cg, cf, ax = self.cg, self.cf, self.ax
        cg.CGEventCreateMouseEvent.restype = ctypes.c_void_p
        cg.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, CGPoint, ctypes.c_uint32]
        cg.CGEventCreateKeyboardEvent.restype = ctypes.c_void_p
        cg.CGEventCreateKeyboardEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_bool]
        cg.CGEventKeyboardSetUnicodeString.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p]
        cg.CGEventSetFlags.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        cg.CGEventSetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int64]
        cg.CGEventCreateScrollWheelEvent.restype = ctypes.c_void_p
        cg.CGEventCreateScrollWheelEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_int32]
        cg.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        cf.CFRelease.argtypes = [ctypes.c_void_p]
        cg.CGMainDisplayID.restype = ctypes.c_uint32
        cg.CGDisplayBounds.restype = CGRect
        cg.CGDisplayBounds.argtypes = [ctypes.c_uint32]
        cg.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
        ax.AXIsProcessTrusted.restype = ctypes.c_bool
        cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
        cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
        cf.CFArrayGetCount.restype = ctypes.c_long
        cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
        cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
        cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
        cf.CFDictionaryGetValue.restype = ctypes.c_void_p
        cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
        cf.CFStringCreateWithCString.restype = ctypes.c_void_p
        cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
        cf.CFStringGetCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]
        cf.CFGetTypeID.restype = ctypes.c_ulong
        cf.CFGetTypeID.argtypes = [ctypes.c_void_p]
        cf.CFStringGetTypeID.restype = ctypes.c_ulong
        cf.CFArrayGetTypeID.restype = ctypes.c_ulong
        cg.CGRectMakeWithDictionaryRepresentation.argtypes = [ctypes.c_void_p, ctypes.POINTER(CGRect)]
        ax.AXUIElementCreateApplication.restype = ctypes.c_void_p
        ax.AXUIElementCreateApplication.argtypes = [ctypes.c_int]
        ax.AXUIElementCopyAttributeValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        ax.AXValueGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
        ax.AXUIElementCreateSystemWide.restype = ctypes.c_void_p
        ax.AXUIElementGetPid.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]

    def _s(self, text):
        return self.cf.CFStringCreateWithCString(None, text.encode(), 0x08000100)

    def _str(self, ref):
        if not ref or self.cf.CFGetTypeID(ref) != self.cf.CFStringGetTypeID():
            return None
        buf = ctypes.create_string_buffer(4096)
        return buf.value.decode() if self.cf.CFStringGetCString(ref, buf, 4096, 0x08000100) else None

    def permissions(self):
        return {"accessibility": bool(self.ax.AXIsProcessTrusted()),
                "screen_recording": bool(self.cg.CGPreflightScreenCaptureAccess())}

    def size(self):
        r = self.cg.CGDisplayBounds(self.cg.CGMainDisplayID())
        return {"width": int(r.size.width), "height": int(r.size.height), **self.permissions()}

    def _post(self, ev):
        self.cg.CGEventPost(0, ev)  # kCGHIDEventTap
        self.cf.CFRelease(ev)

    def click(self, x, y, button="left", count=1):
        p = self.CGPoint(float(x), float(y))
        kinds = {"left": (1, 2, 0), "right": (3, 4, 1)}[button]
        self._post(self.cg.CGEventCreateMouseEvent(None, 5, p, 0))  # moved
        time.sleep(0.03)
        for n in range(1, count + 1):
            for kind in kinds[:2]:
                ev = self.cg.CGEventCreateMouseEvent(None, kind, p, kinds[2])
                self.cg.CGEventSetIntegerValueField(ev, 1, n)  # kCGMouseEventClickState
                self._post(ev)
        return {}

    def scroll(self, x, y, dy):
        self._post(self.cg.CGEventCreateMouseEvent(None, 5, self.CGPoint(float(x), float(y)), 0))
        self._post(self.cg.CGEventCreateScrollWheelEvent(None, 0, 1, -int(dy)))
        return {}

    def type(self, text):
        for ch in text:
            units = ch.encode("utf-16-le")
            buf = (ctypes.c_uint16 * (len(units) // 2)).from_buffer_copy(units)
            for down in (True, False):
                ev = self.cg.CGEventCreateKeyboardEvent(None, 0, down)
                self.cg.CGEventKeyboardSetUnicodeString(ev, len(buf), buf)
                self._post(ev)
            time.sleep(0.008)
        return {}

    KEY = {"enter": 36, "tab": 48, "space": 49, "backspace": 51, "escape": 53, "delete": 117, "left": 123,
           "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
           **dict(zip("asdfhgzxcv", (0, 1, 2, 3, 4, 5, 6, 7, 8, 9))), "b": 11,
           **dict(zip("qweryt123465", (12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23))),
           "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
           "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
           ".": 47, "`": 50}  # ANSI virtual key codes (HIToolbox Events.h)
    FLAG = {"shift": 0x20000, "ctrl": 0x40000, "alt": 0x80000, "meta": 0x100000}

    def key(self, keys):
        flags = sum(self.FLAG[k] for k in keys if k in self.FLAG)
        code = next(self.KEY[k] for k in keys if k not in self.FLAG)
        for down in (True, False):
            ev = self.cg.CGEventCreateKeyboardEvent(None, code, down)
            self.cg.CGEventSetFlags(ev, flags)
            self._post(ev)
        return {}

    def _windows(self):
        arr = self.cg.CGWindowListCopyWindowInfo(1 | 16, 0)  # on screen only, excluding desktop elements
        out = []
        for i in range(self.cf.CFArrayGetCount(arr)):
            d = self.cf.CFArrayGetValueAtIndex(arr, i)

            def num(key):
                v = self.cf.CFDictionaryGetValue(d, self._s(key))
                n = ctypes.c_int64()
                return self.cf.CFNumberGetValue(v, 4, ctypes.byref(n)) and n.value if v else None

            rect = self.CGRect()
            b = self.cf.CFDictionaryGetValue(d, self._s("kCGWindowBounds"))
            if b:
                self.cg.CGRectMakeWithDictionaryRepresentation(b, ctypes.byref(rect))
            out.append({"pid": num("kCGWindowOwnerPID"), "layer": num("kCGWindowLayer"),
                        "owner": self._str(self.cf.CFDictionaryGetValue(d, self._s("kCGWindowOwnerName"))),
                        "box": [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height]})
        self.cf.CFRelease(arr)
        return out

    def window_at(self, x, y):
        for w in self._windows():  # front to back
            bx, by, bw, bh = w["box"]
            if bx <= x < bx + bw and by <= y < by + bh and w["layer"] == 0:
                return {"window": w["owner"], "pid": w["pid"]}
        return {"window": None, "pid": None}

    def focused(self):
        wide = self.ax.AXUIElementCreateSystemWide()
        ref = ctypes.c_void_p()
        err = self.ax.AXUIElementCopyAttributeValue(wide, self._s("AXFocusedApplication"), ctypes.byref(ref))
        if err == 0 and ref.value:
            pid = ctypes.c_int()
            self.ax.AXUIElementGetPid(ref, ctypes.byref(pid))
            return {"pid": pid.value, "via": "AX"}
        front = next((w for w in self._windows() if w["layer"] == 0), None)
        return {"pid": front and front["pid"], "via": "window list", "ax_error": err}

    def tree(self, pid=None, limit=400):
        app = self.ax.AXUIElementCreateApplication(int(pid))
        out, stack = [], [(app, 0)]
        while stack and len(out) < limit:
            el, depth = stack.pop()

            def attr(name):
                ref = ctypes.c_void_p()
                err = self.ax.AXUIElementCopyAttributeValue(el, self._s(name), ctypes.byref(ref))
                return ref.value if err == 0 else None

            role, title = self._str(attr("AXRole")), self._str(attr("AXTitle")) or self._str(attr("AXDescription"))
            pos, size = attr("AXPosition"), attr("AXSize")
            box = None
            if pos and size:
                p, s = self.CGPoint(), self.CGSize()
                self.ax.AXValueGetValue(pos, 1, ctypes.byref(p))
                self.ax.AXValueGetValue(size, 2, ctypes.byref(s))
                box = [p.x, p.y, s.width, s.height]
            if title or role in ("AXButton", "AXTextField", "AXCheckBox", "AXLink", "AXPopUpButton"):
                out.append({"role": role, "name": title, "box": box, "depth": depth})
            kids = attr("AXChildren")
            if kids and self.cf.CFGetTypeID(kids) == self.cf.CFArrayGetTypeID():
                for i in range(self.cf.CFArrayGetCount(kids) - 1, -1, -1):
                    stack.append((self.cf.CFArrayGetValueAtIndex(kids, i), depth + 1))
            if depth == 0 and not kids:
                out.append({"error": f"no AXChildren (trusted: {bool(self.ax.AXIsProcessTrusted())})"})
        return {"elements": out}


def main():
    backend = {"linux": X11, "win32": Windows, "darwin": Mac}[sys.platform]()
    sys.stdin.reconfigure(encoding="utf-8")  # Windows would read the locale's code page
    sys.stdout.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        req = json.loads(line)
        t = time.monotonic()
        try:
            op = req.pop("op")
            req.pop("id", None)
            result = {"ok": True, **getattr(backend, op)(**req)}
        except Exception as exc:
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-600:]}
        result["ms"] = round((time.monotonic() - t) * 1000)
        print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
