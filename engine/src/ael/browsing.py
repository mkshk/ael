"""AEL's browser for tasks: a window per run that an agent drives, through the desktop app (decision 0024).

`browser.fetch` (ael.browser) renders one page and reads it. The `browser.*` tools here act on pages: open a
window, navigate, read a snapshot of the page with element references, click, type, choose, upload and download,
and hand the window to the person (`human.handoff`), who signs in themselves. The engine never drives a browser
itself: the desktop app opens the window, in its own profile, and acts through the Chrome DevTools Protocol.

**Sites.** A run acts only on the sites it is granted in `web.act`, a URL scope: the plan card lists them and Start
grants them to that run (ael.person.start_grants), or the person grants one when the run asks
(human.request_permission). Every page the window shows while the agent drives is one of them: the app asks
`POST /v1/browsing/gate` before each navigation of a tab, and this module answers with these rules:

- http and https only; LinkedIn never (ael.web.DENIED_HOSTS);
- the URL must match a `web.act` grant;
- a host that resolves to a private address only when a grant names that host itself (`localhost:8000`,
  `192.168.1.20`), or the policy says `web.allow_private`;
- robots.txt must allow GET navigations, as for `web.fetch`; an address typed by the agent is also paced.

What a page loads (scripts, images, frames) may come from other public hosts, as in any browser; LinkedIn and
private addresses are refused there too. Cookies go only to the hosts the run may act on (`cookie_hosts`): a sign-in
kept in AEL's browser profile is used only by runs that have its site.

**What asks.** Within its sites a run navigates, reads, types, chooses and scrolls without asking. A step that may
not be undone asks the person each time, judged on the element in the page, never on the model's words
(`risk()`): a button that submits a form that is not a search (method GET), a click on anything named like send,
submit, buy, pay, order, delete, remove, post or publish, Enter where it may send, keys that may be a site's
shortcuts, and every upload (the file leaves this computer). `[browser] approve = "every"` makes every action ask.

**Never.** The agent never types into a password, card number, card code or one-time code field: the person signs
in and pays themselves, while the window is theirs (`human.handoff`). No tool runs script of the agent's in a page.

The app follows `GET /v1/browsing/jobs` (ael.appjobs). Every job carries `run_id` and `rules` (`gate`, `cookie_hosts`,
`private_hosts`, `denied_hosts`); the app labels the window with the run's task. The ops:

    navigate {tab|null, url, new_tab}        opens the run's window if needed; loads url in the tab
    history {tab, direction}                 back, forward or reload
    snapshot {tab, max_chars}                the page as an outline with refs (e1, e2, ...) for its elements
    read {tab, ref|null, max_chars}          the page's text, or one element's
    inspect {tab, ref|null}                  an element's facts (ref null: the focused element), for risk()
    act {tab, action, ref, expect, ...}      click, type, fill, select, check, press, hover, scroll, upload;
                                             refused when the element no longer matches `expect`
    wait {tab, text|ref|url, gone, timeout_ms}
    tabs {} / switch_tab {tab} / close_tab {tab} / close {}
    screenshot {tab, dir, full_page}         a PNG written into dir, a folder this engine made
    download {tab, ref|url, dir, timeout_ms} a click or link whose download is saved into dir
    handoff {node, args_hash, reason, url}   (a notice) the run asks the person to take the window
    end {}                                   (a notice) the run is over: its window closes
"""
from __future__ import annotations

import dataclasses
import ipaddress
import re
import secrets
import threading
from typing import Any, Callable
from urllib.parse import urlsplit

from . import web
from .appjobs import AppJobs
from .permissions import URLPattern
from .risky import IRREVERSIBLE_WORDS
from .runtime.errors import AELRuntimeError, CapabilityError, PermissionDenied

APP_ENV = "AEL_APP_BROWSING"  # "1" when the desktop app starts `ael serve` and opens browser windows for runs
SCOPE = "web.act"
CAPABILITIES = (
    "browser.open", "browser.navigate", "browser.back", "browser.forward", "browser.reload", "browser.snapshot",
    "browser.read", "browser.find", "browser.click", "browser.type", "browser.fill", "browser.select",
    "browser.check", "browser.press", "browser.hover", "browser.scroll", "browser.wait", "browser.screenshot",
    "browser.look", "browser.tabs", "browser.switch_tab", "browser.close_tab", "browser.download",
    "browser.upload", "browser.close",
)
# The calls that act on an element: each is judged by risk() on the element's facts before it runs.
ACTIONS = ("browser.click", "browser.type", "browser.fill", "browser.select", "browser.check", "browser.press",
           "browser.hover", "browser.scroll", "browser.upload", "browser.download")
APPROVE = ("risky", "every")

ATTACH_WAIT_S = 10.0
ACT_TIMEOUT_S = 45.0
LOAD_TIMEOUT_S = 60.0
MAX_CHARS = 40_000
DEFAULT_SNAPSHOT_CHARS = 8_000
MAX_TABS = 8
MAX_FIELDS = 30
MAX_FILES = 10
MAX_TEXT = 20_000

REF = re.compile(r"^e\d{1,5}$")
TAB = re.compile(r"^t\d{1,4}$")
# Fields the agent never types into (decision 0024, item 5): the person signs in and pays themselves.
SECRET_AUTOCOMPLETE = re.compile(r"\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp(-month|"
                                 r"-year)?|cc-name|cc-type)\b")
SECRET_NAMES = re.compile(r"(passw|passcode|\bpin\b|\bcvv|\bcvc|security code|card number|one-time|\botp\b|"
                          r"verification code)", re.IGNORECASE)
# Words of a step that may not be undone (computer use's, decision 0012, item 5), and a few of web shops.
RISKY_WORDS = (*IRREVERSIBLE_WORDS, "checkout", "check out", "unsubscribe", "sign up", "register")
RISKY_NAME = re.compile(r"\b(" + "|".join(RISKY_WORDS) + r")\b", re.IGNORECASE)
# Keys that only move around a page: they run without asking wherever the focus is.
MOVE_KEYS = {"tab", "escape", "arrowup", "arrowdown", "arrowleft", "arrowright", "pageup", "pagedown", "home", "end",
             "shift"}
EDIT_KEYS = {"backspace", "delete", "space"}
EDIT_COMBOS = {"a", "c", "x", "v", "z", "y"}  # with Ctrl or Cmd, in a text field
MODIFIERS = {"control", "ctrl", "meta", "cmd", "command", "alt", "option", "shift"}
KEY_NAMES = {
    "enter", "tab", "escape", "backspace", "delete", "space", "arrowup", "arrowdown", "arrowleft", "arrowright",
    "pageup", "pagedown", "home", "end", "insert", *MODIFIERS, *(f"f{n}" for n in range(1, 13)),
}
TEXT_INPUTS = {"text", "search", "email", "url", "tel", "number", "date", "datetime-local", "month", "week", "time",
               None, ""}

APP_ERRORS = {
    "not_found": ("InputError", "that element is not on the page any more: take a new snapshot"),
    "changed": ("TargetChanged", "the page changed since that step was checked: take a new snapshot"),
    "no_window": ("InputError", "the run has no browser window: call browser.open first"),
    "no_tab": ("InputError", "no such tab: see browser.tabs"),
    "blocked": ("PermissionDenied", "the page was refused"),
    "taken_over": ("TakenOver", "the person has the window now; wait until they hand it back"),
    "refused": ("PermissionDenied", "the app refused that step"),
    "not_editable": ("InputError", "that element does not take text"),
    "timeout": ("Timeout", "the page did not answer in time"),
    "failed": ("BrowserFailed", "the step failed in the browser"),
    "gone": ("BrowserUnavailable", "the app's browser went away"),
    "closed": ("BrowserClosed", "the person closed the window"),
    "unsupported": ("BrowserUnavailable", "the browser in use cannot do that"),
}


# ---------------------------------------------------------------- elements and risk

def _str(value: Any, limit: int = 300) -> str | None:
    return value[:limit] if isinstance(value, str) and value else None


def clean_element(raw: Any) -> dict | None:
    """An element's facts from the app, checked like any input: only known keys, strings cut, flags as booleans."""
    if not isinstance(raw, dict):
        return None
    form = raw.get("form") if isinstance(raw.get("form"), dict) else None
    method = (_str(form.get("method"), 16) or "get").lower() if form is not None else None
    files = raw.get("files")
    return {
        "ref": raw["ref"] if isinstance(raw.get("ref"), str) and REF.fullmatch(raw["ref"]) else None,
        "tag": (_str(raw.get("tag"), 40) or "").lower() or None,
        "role": _str(raw.get("role"), 60),
        "name": _str(raw.get("name")),
        "input_type": (_str(raw.get("input_type"), 40) or "").lower() or None,
        "autocomplete": (_str(raw.get("autocomplete"), 200) or "").lower() or None,
        "field_name": _str(raw.get("field_name"), 200),
        "href": _str(raw.get("href"), 2000),
        "editable": raw.get("editable") is True,
        "disabled": raw.get("disabled") is True,
        "checked": raw.get("checked") if isinstance(raw.get("checked"), bool) else None,
        "submits": raw.get("submits") is True,
        "form": None if form is None else {"method": method if method in ("get", "post", "dialog") else "post",
                                           "action": _str(form.get("action"), 2000)},
        "multiline": raw.get("multiline") is True,
        "file_input": raw.get("file_input") is True,
        "multiple": raw.get("multiple") is True,
        "files": [s for s in (_str(f, 500) for f in files[:MAX_FILES]) if s] if isinstance(files, list) else [],
        "frame_url": _str(raw.get("frame_url"), 2000),
        "fingerprint": _str(raw.get("fingerprint"), 128),
    }


def describe(element: dict | None) -> str:
    if not element:
        return "the page"
    what = element.get("role") or element.get("tag") or "element"
    name = element.get("name")
    return f"{what} {name!r}" if name else what


def secret_field(element: dict | None) -> str | None:
    """Why the agent may not type into this field, or None (decision 0024, item 5)."""
    if not element:
        return None
    if element.get("input_type") == "password":
        return "a password field"
    auto = element.get("autocomplete") or ""
    found = SECRET_AUTOCOMPLETE.search(auto)
    if found:
        return f"a field for {found.group(1)}"
    label = " ".join(filter(None, (element.get("name"), element.get("field_name"))))
    found = SECRET_NAMES.search(label)
    if found and element.get("input_type") in TEXT_INPUTS:
        return f"a field that looks like it takes a secret ({found.group(1).strip()})"
    return None


def _host(url: str | None) -> str:
    try:
        return (urlsplit(url or "").hostname or "").lower()
    except ValueError:
        return ""


def _submit_risk(element: dict, how: str) -> str | None:
    """Why submitting the element's form may not be undone, or None (a search: method GET, or a dialog)."""
    form = element.get("form")
    if form is None:
        return None
    if form["method"] in ("get", "dialog"):
        return None
    where = _host(form.get("action")) or _host(element.get("frame_url")) or "the site"
    return f"{how} submits a form to {where}"


def key_list(keys: Any) -> list[str]:
    if isinstance(keys, str):
        keys = [k for k in re.split(r"\s*\+\s*", keys.strip()) if k]
    if not isinstance(keys, list) or not 1 <= len(keys) <= 5 or not all(isinstance(k, str) and k for k in keys):
        raise CapabilityError("browser.press: keys must be 1 to 5 key names, such as [\"Enter\"] or "
                              "[\"Control\", \"a\"]", type="InputError", retryable=False)
    out = []
    for k in keys:
        low = k.strip().lower()
        if low not in KEY_NAMES and len(k) != 1:
            raise CapabilityError(f"browser.press: unknown key {k!r}", type="InputError", retryable=False)
        out.append(k if len(k) == 1 else low)
    return out


def risk(action: str, element: dict | None, args: dict) -> str | None:
    """Why this step may not be undone, judged on the element it acts on (decision 0024, item 2), or None when it
    runs without asking. `element` is the target, or for press the element that has the keyboard."""
    el = element or {}
    name = el.get("name") or ""
    if action == "upload":
        files = ", ".join(args.get("files") or []) or "files"
        return f"it uploads {files} to {_host(el.get('frame_url')) or 'the site'}"
    if action == "click":
        if el.get("submits"):
            why = _submit_risk(el, f"the click on {describe(el)}")
            if why:
                return why
        if name and RISKY_NAME.search(name):
            return f"it clicks {describe(el)}"
        return None
    if action == "type":
        if args.get("submit"):
            return _enter_risk(el)
        return None
    if action == "press":
        keys = [k.lower() for k in args.get("keys") or []]
        mods = set(keys) & MODIFIERS
        main = [k for k in keys if k not in MODIFIERS]
        if "enter" in main and mods & {"control", "ctrl", "meta", "cmd", "command"}:
            return "Ctrl or Cmd with Enter sends in many sites"
        if not main:
            return None
        if all(k in MOVE_KEYS for k in main):
            return None
        if el.get("editable"):
            if "enter" in main:
                return _enter_risk(el)
            if mods and not (mods - {"shift"}) <= {"control", "ctrl", "meta", "cmd", "command"}:
                return f"{'+'.join(keys)} may be one of the site's shortcuts"
            if mods - {"shift"} and not all(k in EDIT_COMBOS for k in main):
                return f"{'+'.join(keys)} may be one of the site's shortcuts"
            return None
        if main == ["enter"] or main == ["space"]:
            # on a focused button or link these click it: judged as that click
            return risk("click", el, {}) if el.get("role") or el.get("tag") else "Enter may send or submit here"
        return f"{'+'.join(keys)} outside a text field may be one of the site's shortcuts"
    return None


def _enter_risk(el: dict) -> str | None:
    if el.get("multiline") and not el.get("form"):
        return "Enter in this text area may send what it holds"
    if el.get("form") is not None:
        return _submit_risk(el, "Enter in this field")
    return "Enter outside a form may send what the field holds"


def action_approval(capability: str, preview: dict, config: Any) -> str | None:
    """Why a browser step asks the person, or None when the run's sites cover it. `config` is the policy's
    [browser] (ael.browser.BrowserConfig): `approve` is "risky" or "every"."""
    if capability not in ACTIONS:
        return None
    if preview.get("risk"):
        return f"This step may not be undone: {preview['risk']}."
    if getattr(config, "approve", "risky") == "every" and capability not in ("browser.hover", "browser.scroll"):
        return "Your policy asks for every browser action ([browser] approve = \"every\")."
    return None


# ---------------------------------------------------------------- navigation rules

def literal_hosts(patterns: list[str]) -> set[str]:
    """The hosts a grant names itself (with a port when it has one): those may be private addresses."""
    out = set()
    for p in patterns:
        try:
            host = URLPattern.parse(p).host
        except ValueError:
            continue
        if host and "*" not in host:
            out.add(host)
    return out


def cookie_hosts(patterns: list[str]) -> list[dict]:
    """The hosts a run's cookies go to, for the app: `{"host", "subdomains"}` (the port does not matter to cookies)."""
    out: dict[str, dict] = {}
    for p in patterns:
        try:
            host = URLPattern.parse(p).host
        except ValueError:
            continue
        sub = host.startswith("*.")
        name = host[2:] if sub else host
        name = name.rsplit(":", 1)[0] if not name.startswith("[") else name
        if not name or "*" in name:
            continue
        entry = out.setdefault(name, {"host": name, "subdomains": False})
        entry["subdomains"] = entry["subdomains"] or sub
    return sorted(out.values(), key=lambda e: e["host"])


def _is_private_literal(host: str) -> bool:
    bare = host.rsplit(":", 1)[0].strip("[]") if host.count(":") <= 1 or host.startswith("[") else host
    if bare == "localhost" or bare.endswith(".localhost"):
        return True
    try:
        address = ipaddress.ip_address(bare)
    except ValueError:
        return False
    return address.is_private or address.is_loopback or address.is_link_local


class Rules:
    """One run's navigation rules: refreshed by each of its calls, so a site the person grants while it runs counts
    from the next call on. Thread-safe."""

    def __init__(self, run_id: str, gate: str):
        self.run_id, self.gate = run_id, gate
        self.lock = threading.Lock()
        self.allowed: Callable[[str], bool] = lambda url: False
        self.patterns: list[str] = []
        self.web = web.WebConfig()
        self.blocked: list[str] = []

    def update(self, allowed: Callable[[str], bool], patterns: list[str], web_config: web.WebConfig) -> None:
        with self.lock:
            self.allowed, self.patterns, self.web = allowed, list(patterns), web_config

    def public(self) -> dict:
        with self.lock:
            patterns = list(self.patterns)
        private = sorted(h for h in literal_hosts(patterns) if _is_private_literal(h))
        return {"gate": self.gate, "cookie_hosts": cookie_hosts(patterns), "private_hosts": private,
                "denied_hosts": list(web.DENIED_HOSTS)}

    def reason(self, url: str, method: str = "GET", robots: "web.Robots | None" = None,
               pace: "web.Pacer | None" = None) -> str | None:
        """Why a tab of this run may not show `url` while the agent drives, or None."""
        robots, pace = robots or web.ROBOTS, pace or web.PACER  # (ael.web imports the runtime, which imports this)
        with self.lock:
            allowed, patterns, config = self.allowed, list(self.patterns), self.web
        if url in ("about:blank", "about:srcdoc"):
            return None
        try:
            parts = urlsplit(url)
            port = parts.port
        except ValueError:
            return "not a valid address"
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return f"AEL's browser opens http and https pages, not {parts.scheme or 'this'}: addresses"
        why = web.denied(url)
        if why is not None:
            return why
        if not allowed(url):
            return f"{parts.hostname} is not one of the sites this task may use (web.act)"
        host = parts.hostname.lower().rstrip(".")
        port = port or (443 if parts.scheme == "https" else 80)
        named = host if port in (80, 443) else f"{host}:{port}"
        private_ok = config.allow_private or named in literal_hosts(patterns) or host in literal_hosts(patterns)
        try:
            web.resolve(host, port, private_ok)
        except AELRuntimeError as exc:
            return exc.message
        if method.upper() in ("GET", "HEAD"):
            try:
                robots.check(url, dataclasses.replace(config, allow_private=private_ok), pace)
            except AELRuntimeError as exc:
                return exc.message
        return None

    def check(self, url: str, method: str = "GET", **kw) -> str | None:
        why = self.reason(url, method, **kw)
        if why is not None:
            with self.lock:
                self.blocked.append(f"{url[:300]}: {why}")
                del self.blocked[:-20]
        return why


# ---------------------------------------------------------------- the app's side

class AppBrowsing(AppJobs):
    """Browser windows for runs, opened and driven by the desktop app (decision 0024)."""

    what = "the app's browser"
    unavailable = "BrowserUnavailable"
    capability = "the browser"

    def __init__(self, expected: bool = False):
        super().__init__(expected, ATTACH_WAIT_S)
        self.rules: dict[str, Rules] = {}  # run id -> its rules
        self.gates: dict[str, Rules] = {}  # gate id -> the same rules

    def rules_for(self, run_id: str) -> Rules:
        with self.lock:
            rules = self.rules.get(run_id)
            if rules is None:
                rules = Rules(run_id, secrets.token_urlsafe(24))
                self.rules[run_id] = rules
                self.gates[rules.gate] = rules
            return rules

    def request(self, op: str, run_id: str, rules: Rules, timeout_s: float = ACT_TIMEOUT_S, **fields) -> dict:
        public = {"op": op, "run_id": run_id, "rules": rules.public(), **fields}
        answer = self.submit(public, timeout_s, CapabilityError(f"the browser did not finish {op} in time",
                                                                 type="Timeout", retryable=True))
        if not isinstance(answer, dict):
            raise CapabilityError("the app's browser sent no answer", type="BrowserUnavailable", retryable=True)
        error = answer.get("error")
        if error is not None:
            code = error.get("code") if isinstance(error, dict) else None
            message = str(error.get("message", ""))[:500] if isinstance(error, dict) else ""
            kind, default = APP_ERRORS.get(code, ("BrowserFailed", "the browser refused"))
            if code == "blocked" and rules.blocked:
                message = message or rules.blocked[-1]
            text = message or default
            if kind == "PermissionDenied":
                raise PermissionDenied(text)
            raise CapabilityError(text, type=kind, retryable=kind in ("TargetChanged", "Timeout", "TakenOver",
                                                                      "BrowserUnavailable"))
        return answer

    def decide(self, gate: str, url: str, method: str) -> str | None:
        with self.lock:
            rules = self.gates.get(gate)
        if rules is None:
            return "no run has this browser window any more"
        return rules.check(url, method)

    def handoff(self, run_id: str, node: str, args_hash: str, reason: str, url: str | None) -> None:
        """The run waits for the person to take its window (human.handoff): the app gives it to them now. The answer
        comes with the presence token, when they press Hand back."""
        rules = self.rules_for(run_id)
        self.post({"op": "handoff", "run_id": run_id, "rules": rules.public(), "node": node, "args_hash": args_hash,
                   "reason": reason, "url": url})

    def end(self, run_id: str) -> None:
        """The run is over: its window closes. A run that waits keeps it (ael.serve.runs)."""
        with self.lock:
            rules = self.rules.pop(run_id, None)
            if rules is not None:
                self.gates.pop(rules.gate, None)
        self.post({"op": "end", "run_id": run_id})


_APP: AppBrowsing | None = None


def install(hub: AppBrowsing | None, previous: AppBrowsing | None = None) -> None:
    """`ael serve` installs its hub while it runs; uninstalling leaves a newer one in place."""
    global _APP
    if hub is None and previous is not None and _APP is not previous:
        return
    _APP = hub


def app_browsing() -> AppBrowsing | None:
    return _APP if _APP is not None and _APP.active else None


def hub_or_fail() -> AppBrowsing:
    hub = app_browsing()
    if hub is None:
        raise CapabilityError("the browser tools run only in the desktop app, which opens the window and shows it to "
                              "you (browser.fetch reads a page without it)", type="BrowserUnavailable",
                              retryable=False)
    return hub


def check_ref(value: Any, what: str = "ref") -> str:
    text = str(value or "").strip().lower().lstrip("#[").rstrip("]")
    if text.isdigit():
        text = f"e{text}"
    if not REF.fullmatch(text):
        raise CapabilityError(f"{what} must be an element ref from the latest browser.snapshot, such as e12",
                              type="InputError", retryable=False)
    return text


def check_tab(value: Any) -> str | None:
    if value in (None, ""):
        return None
    text = str(value).strip().lower()
    if text.isdigit():
        text = f"t{text}"
    if not TAB.fullmatch(text):
        raise CapabilityError("tab must be a tab id from browser.tabs, such as t2", type="InputError",
                              retryable=False)
    return text
