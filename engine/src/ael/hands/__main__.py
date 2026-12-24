"""`python -I -m ael.hands`: the request loop (see the package docstring).

Requests, one JSON object per line, each with an `id` that the answer repeats:
    {"op": "hello", "protect": [pid, ...]}     the processes that are AEL's own; answers the backend and size
    {"op": "protect", "pids": [pid, ...]}      replaces that list
    {"op": "size"}
    {"op": "target", "x": 10, "y": 20}         who is at a point (x and y left out: who has the keyboard)
    {"op": "tree", "pid": 123, "limit": 300, "scope": {...}}
                                               the elements of an app (pid left out: the focused app); none
                                               of a denied app or one outside the scope
    {"op": "act", "action": "click" | "type" | "key" | "scroll", "x", "y", "button", "count", "text", "keys",
     "dy", "dx", "expect": {"pid", "element": {"role", "name"}},
     "scope": {"apps": [...], "deny_apps": [...], "deny_titles": [...]}}
Answers: {"id", "ok": true, ...} or {"id", "ok": false, "code", "error"}.
"""
from __future__ import annotations

import json
import sys
import time
import traceback

from .common import MAX_SCROLL, MAX_TEXT, Refused, Target, check_keys, check_point, check_scope, check_target

TREE_LIMIT = 600


def backend():
    if sys.platform == "win32":
        from .win import Windows

        return Windows()
    if sys.platform == "darwin":
        from .mac import Mac

        return Mac()
    from .x11 import X11

    return X11()


class Helper:
    def __init__(self, hands):
        self.hands = hands
        self.protected: set[int] = set()

    def _pids(self, value) -> set[int]:
        if not isinstance(value, list) or not all(isinstance(p, int) and not isinstance(p, bool) for p in value):
            raise Refused("bad_request", "pids must be a list of process ids")
        return set(value)

    def handle(self, req: dict) -> dict:
        op = req.get("op")
        if op == "hello":
            self.protected = self._pids(req.get("protect", []))
            return {**self.hands.hello(), "size": self.hands.size(), "platform": sys.platform}
        if op == "protect":
            self.protected = self._pids(req.get("pids"))
            return {}
        if op == "size":
            return self.hands.size()
        if op == "target":
            x, y = req.get("x"), req.get("y")
            if x is not None or y is not None:
                x, y = check_point(x, y, self.hands.size())
            target = self.hands.target(x, y).as_dict()
            target["protected"] = target["pid"] in self.protected
            return target
        if op == "tree":
            pid, limit = req.get("pid"), req.get("limit", 300)
            if pid is not None and (not isinstance(pid, int) or isinstance(pid, bool)):
                raise Refused("bad_request", "pid must be a process id")
            if not isinstance(limit, int) or not 1 <= limit <= TREE_LIMIT:
                raise Refused("bad_request", f"limit must be 1 to {TREE_LIMIT}")
            if pid is not None and pid in self.protected:
                raise Refused("protected", "that is AEL's own process: AEL never acts on itself")
            scope = req.get("scope")
            if scope is not None and not isinstance(scope, dict):
                raise Refused("bad_request", "scope must be an object")
            tree = self.hands.tree(pid, limit)
            if tree.get("pid") in self.protected:  # the focused app was AEL itself: show none of it
                return {"pid": tree["pid"], "elements": [], "window": None, "protected": True}
            window = tree.get("window")
            if scope is not None and window:
                try:
                    check_scope(Target(pid=window.get("pid"), app=window.get("app"), name=window.get("name"),
                                       title=window.get("title")), scope)
                except Refused as exc:  # a denied or ungranted app: show none of it
                    return {"pid": tree["pid"], "elements": [], "window": window, "refused": exc.code,
                            "note": str(exc)}
            return tree
        if op == "act":
            return self.act(req)
        raise Refused("bad_request", f"unknown op {op!r}")

    def act(self, req: dict) -> dict:
        """Check the request, then who is at the point and who has the keyboard, then act."""
        action = req.get("action")
        size = self.hands.size()
        x = y = None
        if action in ("click", "scroll"):
            x, y = check_point(req.get("x"), req.get("y"), size)
        if action == "click":
            button, count = req.get("button", "left"), req.get("count", 1)
            if button not in ("left", "right", "middle") or count not in (1, 2, 3):
                raise Refused("bad_request", "button must be left, right or middle, and count 1 to 3")
            run = lambda: self.hands.click(x, y, button, count)  # noqa: E731
        elif action == "scroll":
            dy, dx = req.get("dy", 0), req.get("dx", 0)
            if not all(isinstance(v, int) and not isinstance(v, bool) and abs(v) <= MAX_SCROLL for v in (dy, dx)):
                raise Refused("bad_request", f"dy and dx must be whole numbers of notches, at most {MAX_SCROLL}")
            run = lambda: self.hands.scroll(x, y, dy, dx)  # noqa: E731
        elif action == "type":
            text = req.get("text")
            if not isinstance(text, str) or not text or len(text) > MAX_TEXT:
                raise Refused("bad_request", f"text must be 1 to {MAX_TEXT} characters")
            run = lambda: self.hands.type(text)  # noqa: E731
        elif action == "key":
            keys = check_keys(req.get("keys"))
            run = lambda: self.hands.key(keys)  # noqa: E731
        else:
            raise Refused("bad_request", "action must be click, type, key or scroll")
        expect, scope = req.get("expect"), req.get("scope")
        if expect is not None and not isinstance(expect, dict):
            raise Refused("bad_request", "expect must be an object")
        if scope is not None and not isinstance(scope, dict):
            raise Refused("bad_request", "scope must be an object")
        target = self.hands.target(x, y)
        check_target(target, self.protected, expect, action, scope)
        run()
        return {"target": target.as_dict()}


def main() -> int:
    sys.stdin.reconfigure(encoding="utf-8")  # Windows would read the locale's code page
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        helper = Helper(backend())
    except Refused as exc:
        print(json.dumps({"id": None, "ok": False, "code": exc.code, "error": str(exc)}), flush=True)
        return 2
    for line in sys.stdin:
        started = time.monotonic()
        req: dict = {}
        try:
            req = json.loads(line)
            if not isinstance(req, dict):
                raise Refused("bad_request", "each line must be a JSON object")
            answer = {"ok": True, **helper.handle(req)}
        except Refused as exc:
            answer = {"ok": False, "code": exc.code, "error": str(exc)}
        except json.JSONDecodeError:
            answer = {"ok": False, "code": "bad_request", "error": "not JSON"}
        except Exception as exc:  # report it and go on: one failed request must not end the session
            answer = {"ok": False, "code": "failed", "error": f"{type(exc).__name__}: {exc}",
                      "trace": traceback.format_exc()[-800:]}
        answer["id"] = req.get("id") if isinstance(req, dict) else None
        answer["ms"] = round((time.monotonic() - started) * 1000)
        print(json.dumps(answer, ensure_ascii=False), flush=True)
    close = getattr(helper.hands, "close", None)
    if close:
        close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
