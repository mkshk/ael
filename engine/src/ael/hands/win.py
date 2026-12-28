"""Windows: SendInput for input, window and process lookups in user32 and kernel32, and UI Automation in one
PowerShell process that stays running (its start-up takes seconds; a question then takes milliseconds)."""
from __future__ import annotations

import base64
import ctypes
import json
import os
import queue
import re
import subprocess
import threading
import time

from . import apps as installed
from .common import Refused, Target, clip, display_list

ROLES = {"Button": "button", "SplitButton": "button", "Hyperlink": "link", "Edit": "textbox", "Document": "document",
         "CheckBox": "checkbox", "RadioButton": "radio", "ComboBox": "combobox", "MenuItem": "menuitem",
         "TabItem": "tab", "ListItem": "listitem", "TreeItem": "listitem", "Slider": "slider", "Text": "text",
         "Image": "image", "Window": "window", "Menu": "menu", "DataItem": "cell", "Header": "heading",
         "HeaderItem": "heading", "Spinner": "textbox"}
INTERACTIVE = {"button", "link", "textbox", "password", "checkbox", "radio", "combobox", "menuitem", "tab",
               "listitem", "slider"}
CREATE_NO_WINDOW = 0x08000000
APPS_TTL_S = 60.0  # Get-StartApps takes a second or two
OPEN_WAIT_S = 15.0

UIA_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AelDpi { [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); }'
[void][AelDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
$AE = [System.Windows.Automation.AutomationElement]
$props = @($AE::NameProperty, $AE::ControlTypeProperty, $AE::BoundingRectangleProperty, $AE::IsPasswordProperty,
           $AE::HasKeyboardFocusProperty, $AE::IsOffscreenProperty, $AE::ProcessIdProperty)
function Desc($e, $cached) {
  $c = if ($cached) { $e.Cached } else { $e.Current }
  $r = $c.BoundingRectangle
  $box = if ($r.IsEmpty) { @(0, 0, 0, 0) } else { @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }
  @{ role = $c.ControlType.ProgrammaticName.Replace('ControlType.', ''); name = $c.Name; box = $box;
     password = [bool]$c.IsPassword; focused = [bool]$c.HasKeyboardFocus; offscreen = [bool]$c.IsOffscreen;
     pid = $c.ProcessId }
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $req = $line | ConvertFrom-Json
    if ($req.op -eq 'at') {
      $e = $AE::FromPoint((New-Object System.Windows.Point([double]$req.x, [double]$req.y)))
      $out = @{ ok = $true; element = (Desc $e $false) }
    } elseif ($req.op -eq 'focused') {
      $e = $AE::FocusedElement
      $out = @{ ok = $true; element = $(if ($e) { Desc $e $false } else { $null }) }
    } elseif ($req.op -eq 'tree') {
      $cr = New-Object System.Windows.Automation.CacheRequest
      foreach ($p in $props) { $cr.Add($p) }
      $list = New-Object System.Collections.ArrayList
      $byPid = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, [int]$req.pid)
      $shown = New-Object System.Windows.Automation.PropertyCondition($AE::IsOffscreenProperty, $false)
      $scope = $cr.Activate()
      try {
        foreach ($w in $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $byPid)) {
          foreach ($e in $w.FindAll([System.Windows.Automation.TreeScope]::Subtree, $shown)) {
            [void]$list.Add((Desc $e $true))
            if ($list.Count -ge [int]$req.limit) { break }
          }
          if ($list.Count -ge [int]$req.limit) { break }
        }
      } finally { $scope.Dispose() }
      $out = @{ ok = $true; elements = $list }
    } elseif ($req.op -eq 'startapps') {
      $list = New-Object System.Collections.ArrayList
      foreach ($a in (Get-StartApps)) { [void]$list.Add(@{ name = $a.Name; id = $a.AppID }) }
      $out = @{ ok = $true; apps = $list }
    } else { $out = @{ ok = $false; error = "unknown op" } }
  } catch { $out = @{ ok = $false; error = $_.Exception.Message } }
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Depth 6 -Compress))
  [Console]::Out.Flush()
}
"""


class Uia:
    """The PowerShell process, started on first use and again after it fails."""

    def __init__(self):
        self.proc = None
        self.lines: queue.Queue = queue.Queue()
        self.lock = threading.Lock()

    def _start(self):
        encoded = base64.b64encode(UIA_SCRIPT.encode("utf-16-le")).decode()
        exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0",
                           "powershell.exe")
        self.proc = subprocess.Popen([exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                                      "-EncodedCommand", encoded], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW)
        self.lines = queue.Queue()
        proc, lines = self.proc, self.lines

        def read():
            for raw in proc.stdout:
                lines.put(raw)
            lines.put(None)  # it has exited

        threading.Thread(target=read, daemon=True).start()

    def ask(self, request: dict, timeout: float = 30.0) -> dict:
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            self.proc.stdin.write((json.dumps(request) + "\n").encode("utf-8"))
            self.proc.stdin.flush()
            try:
                raw = self.lines.get(timeout=timeout)
            except queue.Empty:
                raw = None
            if raw is None:
                self.stop()
                raise RuntimeError("UI Automation did not answer")
        answer = json.loads(raw.decode("utf-8-sig"))
        if not answer.get("ok"):
            raise RuntimeError(f"UI Automation: {answer.get('error')}")
        return answer

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.kill()
        self.proc = None


def _element(raw: dict | None) -> dict | None:
    if not raw:
        return None
    role = "password" if raw.get("password") else ROLES.get(raw.get("role") or "", "other")
    return {"role": role, "name": clip(raw.get("name")) or None, "box": raw.get("box") or [0, 0, 0, 0],
            "password": bool(raw.get("password")), "focused": bool(raw.get("focused"))}


class Windows:
    name = "windows"

    def __init__(self):
        from ctypes import wintypes as w

        self.w = w
        self.u = ctypes.WinDLL("user32", use_last_error=True)
        self.k = ctypes.WinDLL("kernel32", use_last_error=True)
        try:
            self.u.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # per-monitor v2: physical pixels
        except (AttributeError, OSError):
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
        self.u.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
        self.u.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
        self.k.OpenProcess.restype = w.HANDLE
        self.k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
        self.k.QueryFullProcessImageNameW.argtypes = [w.HANDLE, w.DWORD, w.LPWSTR, ctypes.POINTER(w.DWORD)]
        self.k.CloseHandle.argtypes = [w.HANDLE]
        self.WNDENUMPROC = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        self.MONITORENUMPROC = ctypes.WINFUNCTYPE(w.BOOL, w.HMONITOR, w.HDC, ctypes.POINTER(w.RECT), w.LPARAM)
        self.u.EnumDisplayMonitors.argtypes = [w.HDC, ctypes.c_void_p, self.MONITORENUMPROC, w.LPARAM]

        class MONITORINFO(ctypes.Structure):
            _fields_ = [("cbSize", w.DWORD), ("rcMonitor", w.RECT), ("rcWork", w.RECT), ("dwFlags", w.DWORD)]

        self.MONITORINFO = MONITORINFO
        self.u.GetMonitorInfoW.argtypes = [w.HMONITOR, ctypes.POINTER(MONITORINFO)]
        self.u.EnumWindows.argtypes = [self.WNDENUMPROC, w.LPARAM]
        self.u.IsWindowVisible.argtypes = [w.HWND]
        self.u.IsIconic.argtypes = [w.HWND]
        self.u.GetWindow.argtypes = [w.HWND, w.UINT]
        self.u.GetWindow.restype = w.HWND
        self.u.GetWindowTextLengthW.argtypes = [w.HWND]
        self.u.ShowWindow.argtypes = [w.HWND, ctypes.c_int]
        self.u.SetForegroundWindow.argtypes = [w.HWND]
        self.u.BringWindowToTop.argtypes = [w.HWND]
        self.uia = Uia()
        self.installed: tuple[float, list] | None = None

    def hello(self) -> dict:
        return {"backend": self.name, "accessibility": True, "accessibility_note": None}

    def size(self) -> dict:
        width, height = self.u.GetSystemMetrics(0), self.u.GetSystemMetrics(1)
        rects = []

        def visit(monitor, _dc, _rect, _):
            info = self.MONITORINFO()
            info.cbSize = ctypes.sizeof(info)
            if self.u.GetMonitorInfoW(monitor, ctypes.byref(info)):
                r = info.rcMonitor  # physical pixels of the virtual screen: the helper is per-monitor DPI aware
                rects.append((r.left, r.top, r.right - r.left, r.bottom - r.top, bool(info.dwFlags & 1)))
            return True

        self.u.EnumDisplayMonitors(None, None, self.MONITORENUMPROC(visit), 0)
        return {"width": width, "height": height, "displays": display_list(rects or [(0, 0, width, height, True)])}

    # ------------------------------------------------------------ who is where
    def _identity(self, hwnd) -> dict:
        if not hwnd:
            return {}
        pid = self.w.DWORD()
        self.u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        buf = ctypes.create_unicode_buffer(512)
        self.u.GetWindowTextW(hwnd, buf, 512)
        exe = None
        handle = self.k.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if handle:
            size = self.w.DWORD(1024)
            path = ctypes.create_unicode_buffer(1024)
            if self.k.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(size)):
                exe = os.path.basename(path.value)
            self.k.CloseHandle(handle)
        name = exe[:-4] if exe and exe.lower().endswith(".exe") else exe
        return {"pid": pid.value or None, "app": exe.lower() if exe else None, "name": name,
                "title": clip(buf.value) or None}

    def target(self, x: int | None, y: int | None) -> Target:
        focus = self._identity(self.u.GetForegroundWindow())
        if x is None:
            t = Target(**focus, focus_pid=focus.get("pid"))
        else:
            hwnd = self.u.WindowFromPoint(self.w.POINT(x, y))
            t = Target(**self._identity(self.u.GetAncestor(hwnd, 2) if hwnd else None), focus_pid=focus.get("pid"))
        try:
            if x is not None:
                t.element = _element(self.uia.ask({"op": "at", "x": x, "y": y}, timeout=10).get("element"))
            t.focus_element = _element(self.uia.ask({"op": "focused"}, timeout=10).get("element"))
        except Exception as exc:
            t.extra["accessibility_error"] = clip(str(exc), 200)
        return t

    def tree(self, pid: int | None, limit: int) -> dict:
        focus = self._identity(self.u.GetForegroundWindow())
        pid = pid or focus.get("pid")
        window = focus if pid and pid == focus.get("pid") else None
        if not pid:
            return {"pid": None, "elements": [], "window": None}
        raw = self.uia.ask({"op": "tree", "pid": pid, "limit": limit * 4}, timeout=60).get("elements") or []
        out = []
        for item in raw if isinstance(raw, list) else [raw]:
            el = _element(item)
            if el and el["box"][2] > 0 and el["box"][3] > 0 and (el["name"] or el["role"] in INTERACTIVE):
                out.append(el)
            if len(out) >= limit:
                break
        return {"pid": pid, "elements": out, "window": window}

    # ------------------------------------------------------------ apps: finding, starting and focusing
    def _installed(self) -> list:
        now = time.monotonic()
        if self.installed is None or now - self.installed[0] > APPS_TTL_S:
            try:
                rows = self.uia.ask({"op": "startapps"}, timeout=60).get("apps") or []
            except RuntimeError as exc:
                raise Refused("unsupported", f"Windows did not list its Start apps: {exc}") from None
            self.installed = (now, installed.start_apps(rows if isinstance(rows, list) else [rows]))
        return self.installed[1]

    def _windows(self) -> list:
        """The visible top-level windows that have a title and no owner: the ones on the taskbar."""
        found = []

        def visit(hwnd, _):
            if self.u.IsWindowVisible(hwnd) and self.u.GetWindowTextLengthW(hwnd) > 0 and \
                    not self.u.GetWindow(hwnd, 4):  # GW_OWNER
                found.append(hwnd)
            return True

        self.u.EnumWindows(self.WNDENUMPROC(visit), 0)
        return found

    def _app_windows(self, app: installed.App, protected: set[int] = frozenset()) -> list[tuple[int, dict]]:
        """An app's windows: by its executable, else (a packaged app's window belongs to ApplicationFrameHost) by
        its name in the window's title. A window of AEL's own counts only by its executable: its title is a page's
        or a document's, which may hold any app's name."""
        keys = {a.lower() for a in app.aliases}
        word = re.compile(r"(?<![\w])" + re.escape(app.name) + r"(?![\w])", re.IGNORECASE)
        out = []
        for hwnd in self._windows():
            ident = self._identity(hwnd)
            if (ident.get("name") or "").lower() in keys or (ident.get("app") or "") in keys or \
                    (ident.get("pid") not in protected and word.search(ident.get("title") or "")):
                out.append((hwnd, ident))
        return out

    def apps(self, query: str, protected: set[int]) -> list[dict]:
        out = []
        for exact, app in installed.match(self._installed(), query):
            windows = self._app_windows(app, protected)
            out.append({**app.as_dict(), "exact": exact, "running": bool(windows),
                        "protected": any(i.get("pid") in protected for _, i in windows)})
        return out

    def find_app(self, app_id: str) -> installed.App | None:
        return next((a for a in self._installed() if a.id == app_id), None)

    def _activate(self, hwnd) -> None:
        if self.u.IsIconic(hwnd):
            self.u.ShowWindow(hwnd, 9)  # SW_RESTORE
        # Windows lets a process bring a window to the front only after input: an Alt press and release counts
        self._send(self._key(0x12), self._key(0x12, flags=2))
        self.u.SetForegroundWindow(hwnd)
        self.u.BringWindowToTop(hwnd)

    def open_app(self, app: installed.App, protected: set[int]) -> dict:
        windows = self._app_windows(app, protected)
        if any(i.get("pid") in protected for _, i in windows):
            raise Refused("protected", f"{app.name} is AEL itself, and AEL never acts on itself")
        if windows:
            self._activate(windows[0][0])
            time.sleep(0.2)
            return {"how": "focused", "pid": windows[0][1].get("pid")}
        before = set(self._windows())
        explorer = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "explorer.exe")
        try:
            subprocess.Popen([explorer, "shell:AppsFolder\\" + app.id], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True,
                             env=installed.child_env(dict(os.environ)))
        except OSError as exc:
            raise Refused("failed", f"{app.name} did not start: {exc.strerror or exc}") from None
        deadline = time.monotonic() + OPEN_WAIT_S
        while time.monotonic() < deadline:
            time.sleep(0.3)
            for hwnd, ident in self._app_windows(app, protected):
                if hwnd in before:
                    continue
                if ident.get("pid") in protected:
                    raise Refused("protected", f"{app.name} is AEL itself, and AEL never acts on itself")
                self._activate(hwnd)
                time.sleep(0.2)
                return {"how": "launched", "pid": ident.get("pid")}
        return {"how": "launched", "pid": None, "note": f"{app.name} started, but shows no window yet"}

    # ------------------------------------------------------------ input
    def _send(self, *inputs):
        arr = (self.INPUT * len(inputs))(*inputs)
        if self.u.SendInput(len(inputs), arr, ctypes.sizeof(self.INPUT)) != len(inputs):
            raise Refused("blocked", "Windows blocked the input (another program may have a higher privilege level, "
                          "or the desktop is locked)")

    def _mouse(self, flags, data=0):
        i = self.INPUT(type=0)
        i.u.mi = self.MOUSEINPUT(0, 0, data, flags, 0, 0)
        return i

    def _key(self, vk=0, scan=0, flags=0):
        i = self.INPUT(type=1)
        i.u.ki = self.KEYBDINPUT(vk, scan, flags, 0, 0)
        return i

    def click(self, x, y, button="left", count=1):
        self.u.SetCursorPos(x, y)
        time.sleep(0.03)
        down, up = {"left": (0x2, 0x4), "right": (0x8, 0x10), "middle": (0x20, 0x40)}[button]
        for _ in range(count):
            self._send(self._mouse(down), self._mouse(up))

    def scroll(self, x, y, dy, dx=0):
        self.u.SetCursorPos(x, y)
        if dy:
            self._send(self._mouse(0x800, ctypes.c_uint32(-120 * dy).value))
        if dx:
            self._send(self._mouse(0x1000, ctypes.c_uint32(120 * dx).value))

    def type(self, text: str) -> None:
        for ch in text:
            if ch in "\n\t":
                vk = 0x0D if ch == "\n" else 0x09
                self._send(self._key(vk), self._key(vk, flags=2))
                continue
            data = ch.encode("utf-16-le")
            for i in range(0, len(data), 2):  # a character outside the BMP is two units
                code = int.from_bytes(data[i:i + 2], "little")
                self._send(self._key(scan=code, flags=4), self._key(scan=code, flags=4 | 2))  # KEYEVENTF_UNICODE
            time.sleep(0.005)

    VK = {"ctrl": 0x11, "shift": 0x10, "alt": 0x12, "meta": 0x5B, "enter": 0x0D, "tab": 0x09, "escape": 0x1B,
          "backspace": 0x08, "delete": 0x2E, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27, "home": 0x24,
          "end": 0x23, "pageup": 0x21, "pagedown": 0x22, "space": 0x20, **{f"f{n}": 0x6F + n for n in range(1, 13)}}

    def key(self, keys: list[str]) -> None:
        vks = []
        for k in keys:
            if k in self.VK:
                vks.append(self.VK[k])
            else:
                scan = ctypes.windll.user32.VkKeyScanW(ord(k))
                if scan == -1 or scan & 0xFF == 0xFF:
                    raise Refused("bad_request", f"{k!r} is not on this keyboard")
                vks.append(scan & 0xFF)
        self._send(*[self._key(v) for v in vks], *[self._key(v, flags=2) for v in reversed(vks)])

    def close(self):
        self.uia.stop()
