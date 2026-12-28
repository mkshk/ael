"""What every backend shares: the request loop's errors, keys, and the checks before an action."""
from __future__ import annotations

import os
import plistlib
import re
from dataclasses import dataclass, field

KEY_NAMES = {"ctrl", "shift", "alt", "meta", "enter", "tab", "escape", "backspace", "delete", "up", "down",
             "left", "right", "home", "end", "pageup", "pagedown", "space"} | {f"f{n}" for n in range(1, 13)}
MODIFIERS = ("ctrl", "shift", "alt", "meta")
MAX_TEXT = 2000  # characters one `type` may send
MAX_SCROLL = 50  # notches one `scroll` may send


class Refused(Exception):
    """The helper will not do this (protected window, other element, bad request): a reason the app shows."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass
class Target:
    """Who would receive an action at a point, and who has the keyboard."""
    pid: int | None = None
    app: str | None = None  # bundle id (macOS), executable (Windows), window class (X11)
    name: str | None = None  # the app's name for people
    title: str | None = None  # the window's title
    element: dict | None = None  # {role, name, box, password}
    focus_pid: int | None = None
    focus_element: dict | None = None
    extra: dict = field(default_factory=dict)

    def as_dict(self) -> dict:
        out = {"pid": self.pid, "app": self.app, "name": self.name, "title": self.title, "element": self.element,
               "focus": {"pid": self.focus_pid, "element": self.focus_element}}
        out.update(self.extra)
        return out


def check_keys(keys) -> list[str]:
    if not isinstance(keys, list) or not keys or len(keys) > 5:
        raise Refused("bad_request", "keys must be a list of one to five key names")
    out = []
    for key in keys:
        if not isinstance(key, str):
            raise Refused("bad_request", "keys are names such as ctrl, enter or a")
        k = key.lower()
        if k not in KEY_NAMES and not (len(k) == 1 and k.isprintable()):
            raise Refused("bad_request", f"unknown key {key!r}")
        out.append(k)
    if all(k in MODIFIERS for k in out):
        raise Refused("bad_request", "a key combination needs a key besides the modifiers")
    return out


def check_point(x, y, size: dict) -> tuple[int, int]:
    """A point on one of the displays (`size["displays"]`, in the helper's coordinates), else on the screen."""
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (x, y)):
        raise Refused("bad_request", "x and y must be numbers")
    displays = size.get("displays") or [{"x": 0, "y": 0, "width": size["width"], "height": size["height"]}]
    if not any(d["x"] <= x < d["x"] + d["width"] and d["y"] <= y < d["y"] + d["height"] for d in displays):
        raise Refused("off_screen", f"({x}, {y}) is on no display ({describe_displays(displays)})")
    return int(x), int(y)


def describe_displays(displays: list[dict]) -> str:
    return ", ".join(f"{d['width']}×{d['height']} at {d['x']},{d['y']}" for d in displays)


def display_list(rects: list[tuple[int, int, int, int, bool]]) -> list[dict]:
    """Displays, primary first, then left to right and top to bottom: each {id, x, y, width, height, primary}
    with id from 1 in that order."""
    rects = sorted((r for r in rects if r[2] > 0 and r[3] > 0), key=lambda r: (not r[4], r[0], r[1]))
    return [{"id": i, "x": int(x), "y": int(y), "width": int(w), "height": int(h), "primary": bool(p)}
            for i, (x, y, w, h, p) in enumerate(rects, 1)]


def check_scope(target: Target, scope: dict | None) -> None:
    """Refuse an app outside the run's grant, or one the policy denies (the engine checked first; this is
    the check at the moment of acting). `scope`: {"apps": [...], "deny_apps": [...], "deny_titles": [...]}."""
    if scope is None:
        return
    names = [str(v).lower() for v in (target.app, target.name, *target.extra.get("aliases", [])) if v]
    label = target.name or target.app or "that window"
    for pattern in scope.get("deny_apps") or []:
        if any(str(pattern).lower() in n for n in names):
            raise Refused("denied", f"{label} is on the deny list")
    for word in scope.get("deny_titles") or []:
        if re.search(r"(?<![a-z0-9])" + re.escape(str(word)), target.title or "", re.IGNORECASE):
            raise Refused("denied", f"the window's title names {word!r}, which is on the deny list")
    apps = [str(a).lower() for a in scope.get("apps") or []]
    if "*" not in apps and not any(n in apps for n in names):
        raise Refused("outside", f"{label} is outside this run's computer.control grant")


def check_target(target: Target, protected: set[int], expect: dict | None, action: str,
                 scope: dict | None = None) -> None:
    """Refuse an action on a protected process, outside the scope, or on a target other than the expected one."""
    if target.pid is not None and target.pid in protected:
        raise Refused("protected", "the window at that point is AEL's own: AEL never acts on itself")
    if action in ("type", "key") and target.focus_pid is not None and target.focus_pid in protected:
        raise Refused("protected", "AEL's own window has the keyboard: AEL never acts on itself")
    check_scope(target, scope)
    if action == "type" and (target.focus_element or {}).get("password"):
        raise Refused("password", "the keyboard is in a password field, and computer use never types into one")
    if not expect:
        return
    if expect.get("pid") is not None and target.pid != expect["pid"]:
        raise Refused("changed", f"another app is at that point now ({target.name or target.app or 'unknown'})")
    want = expect.get("element")
    if want:
        got = target.element or {}
        if (want.get("role"), want.get("name")) != (got.get("role"), got.get("name")):
            raise Refused("changed", f"the element at that point is now {describe(got)}, not {describe(want)}")


def describe(element: dict | None) -> str:
    if not element:
        return "nothing AEL can name"
    name, role = element.get("name"), element.get("role")
    return f"{role} {name!r}" if name else str(role or "an unnamed element")


def mac_bundle(path: str | None) -> tuple[str | None, str | None]:
    """(bundle id, name) of the .app that holds an executable path."""
    if not path:
        return None, None
    m = re.match(r"(.+?\.app)/", path)
    if not m:
        return os.path.basename(path), os.path.basename(path)
    try:
        with open(os.path.join(m.group(1), "Contents", "Info.plist"), "rb") as fh:
            info = plistlib.load(fh)
    except (OSError, plistlib.InvalidFileException, ValueError):
        return None, os.path.basename(m.group(1))[:-4]
    return info.get("CFBundleIdentifier"), info.get("CFBundleName") or os.path.basename(m.group(1))[:-4]


def clip(text, n: int = 300):
    return text[:n] if isinstance(text, str) else None
