"""Whether a capability can run here now: the roster's status (desktop plan M6, "the roster shows the right status
per machine profile").

- `ready`: everything its manifest asks for (`requirements`) is in place;
- `needs_setup`: something is missing that the person can add; `reasons` says what and how;
- `unsupported`: it cannot run on this computer (`hardware.os` does not list this system).

Modules, checked against the policy and this machine:
- `models`: the policy names models (`[models]`). The model server itself is not asked; Setup and Settings show it;
- `browser`: the desktop app renders pages (docs/decisions/0011), or Playwright is installed;
- `browsing`: the desktop app opens browser windows for runs (decision 0024): it runs the engine and is connected;
- `docker`: the sandbox's container command (`sandbox.docker`, by default `docker`) is on PATH;
- `git`: git is on PATH;
- `search`: the policy names a web.search provider (`[web.search]`);
- `computer`: the desktop app does computer use here (decision 0012): it is connected, this is not a Wayland
  session (X11 only for now), and the OS has given the app what it needs (macOS: Accessibility and Screen
  Recording), as the app reports;
- `vision`: the policy has a `computer` or `vision` model role;
- `mail`, `calendar`, `contacts`, `notes`: the policy has an account with that service (`[accounts.*]`,
  decision 0013). Whether its server answers, or the app has its sign-in, is not checked;
- a name with a dot (`media.transcribe`, `image.generate`, ...) is a capability an installable module provides
  (desktop plan M8, ael.modules): ready when an installed module provides it; else `needs_setup` (install it in
  Modules) when one fits this computer, or `unsupported` with the reason when none does. The machine profile
  for that comes from `ael doctor`, probed once and kept for ten minutes;
- any other module is not known here and counts as missing.

A connector's tools (`requirements.connector`, ael.connectors) are ready once an account of their service is
connected in the policy with its secrets set; whether the service accepts them is not checked here.

Only cheap checks (no network, no processes started): the roster asks for every capability. Hardware keys other than
`os` are not checked yet. The status says what is in place, not that a call will succeed.
"""
from __future__ import annotations

import importlib.util
import os
import shutil
import sys
from typing import Any, Callable

STATES = ("ready", "needs_setup", "unsupported")
SYSTEMS = {"darwin": "macos", "win32": "windows"}


def this_system(platform: str = sys.platform) -> str:
    return SYSTEMS.get(platform, "linux" if platform.startswith("linux") else platform)


class Machine:
    """What the checks look at; tests replace it."""

    def __init__(self, platform: str = sys.platform, which: Callable[[str], str | None] = shutil.which,
                 has_module: Callable[[str], bool] | None = None, app_renders: Callable[[], bool] | None = None,
                 computer: Callable[[], Any] | None = None, environ: dict | None = None,
                 module_capability: Callable[[str], str | None] | None = None,
                 browsing: Callable[[], Any] | None = None):
        self.platform = platform
        self.which = which
        self.has_module = has_module or (lambda name: importlib.util.find_spec(name) is not None)
        if app_renders is None:
            def app_renders() -> bool:
                from .browser import app_renderer

                return app_renderer() is not None
        self.app_renders = app_renders
        if computer is None:
            def computer():
                from .computer import app_computer

                return app_computer()
        self.computer = computer  # the app's computer-use hub, or None
        if browsing is None:
            def browsing():
                from .browsing import app_browsing

                return app_browsing()
        self.browsing = browsing  # the app's browser windows (ael.browsing), or None
        self.environ = os.environ if environ is None else environ
        if module_capability is None:
            def module_capability(capability: str) -> str | None:
                from . import modules

                return modules.capability_status(capability)
        self.module_capability = module_capability  # None when an installed module provides it (ael.modules)


def _models(policy: Any, machine: Machine) -> str | None:
    if policy is not None and policy.models is not None:
        return None
    return "no models: Setup installs them, or name them in the policy's [models]"


def _browser(policy: Any, machine: Machine) -> str | None:
    if machine.app_renders() or machine.has_module("playwright"):
        return None
    return "no browser: pip install 'ael[browser]' && playwright install chromium (the desktop app has its own)"


def _browsing(policy: Any, machine: Machine) -> str | None:
    if machine.browsing() is not None:
        return None
    return "runs only in the desktop app, which opens the browser window and shows it to you"


def _docker(policy: Any, machine: Machine) -> str | None:
    command = policy.sandbox.docker if policy is not None and policy.sandbox is not None else "docker"
    if machine.which(command):
        return None
    return f"no container runtime: {command!r} is not on PATH (install Docker or Podman; sandbox.docker names it)"


def _git(policy: Any, machine: Machine) -> str | None:
    return None if machine.which("git") else "git is not installed"


def _search(policy: Any, machine: Machine) -> str | None:
    if policy is not None and policy.web is not None and policy.web.search is not None:
        return None
    return "no search provider: choose one in Settings → Web search, or set [web.search] in the policy"


def _computer(policy: Any, machine: Machine) -> str | None:
    hub = machine.computer()
    if hub is None:
        return "runs only in the desktop app, which holds the overlay, the stop key and your consent"
    status = hub.status or {}
    if status.get("error"):
        return str(status["error"])[:300]
    missing = [name for name, ok in (status.get("permissions") or {}).items() if ok is False]
    if missing:
        names = {"accessibility": "Accessibility", "screen_recording": "Screen Recording"}
        return ("macOS has not given AEL " + " and ".join(names.get(m, m) for m in missing)
                + ": System Settings → Privacy & Security")
    return None


def _vision(policy: Any, machine: Machine) -> str | None:
    models = policy.models if policy is not None else None
    if models is not None and ("computer" in models.roles or "vision" in models.roles):
        return None
    return "no vision model: Setup offers one, or add a computer or vision role to the policy's [models]"


def _desktop(policy: Any, machine: Machine) -> str | None:
    from .desktop import app_desktop

    return None if app_desktop() is not None else "shows notifications only while the AEL desktop app runs the engine"


def _linkedin(policy: Any, machine: Machine) -> str | None:
    if getattr(policy, "linkedin", None) is None:
        return "not signed in to LinkedIn: Settings → LinkedIn"
    from .personal.tokens import app_accounts

    return None if app_accounts() is not None else "posts go through the AEL desktop app, which holds your sign-in"


def _service(service: str) -> Callable[[Any, Machine], str | None]:
    def check(policy: Any, machine: Machine) -> str | None:
        accounts = getattr(policy, "accounts", None) or {}
        if any(service in a.services for a in accounts.values()):
            return None
        return f"no account with {service}: add one in Settings → Accounts, or in the policy's [accounts]"

    return check


MODULES: dict[str, Callable[[Any, Machine], str | None]] = {
    "models": _models, "browser": _browser, "browsing": _browsing, "docker": _docker, "git": _git, "search": _search,
    "computer": _computer, "vision": _vision, "desktop": _desktop, "linkedin": _linkedin,
    **{s: _service(s) for s in ("mail", "calendar", "contacts", "notes")}}


def status(requirements: dict | None, policy: Any, machine: Machine | None = None) -> dict:
    """`{"state": ..., "reasons": [...]}` for a capability's `requirements`, under `policy` (None: no policy)."""
    machine = machine or Machine()
    requirements = requirements or {}
    systems = (requirements.get("hardware") or {}).get("os")
    here = this_system(machine.platform)
    if systems and here not in systems:
        return {"state": "unsupported", "reasons": [f"runs on {', '.join(systems)}, not on {here}"]}
    reasons = []
    for module in requirements.get("modules") or []:
        check = MODULES.get(module)
        if check is None and "." in module:  # a capability that an installable module provides (M8)
            why = machine.module_capability(module)
            if why is not None and why.startswith("unsupported: "):
                return {"state": "unsupported", "reasons": [why[len("unsupported: "):]]}
        else:
            why = check(policy, machine) if check is not None else f"needs the {module} module, which this engine does not know"
        if why is not None:
            reasons.append(why)
    if requirements.get("connector"):
        why = _connector(requirements["connector"], policy)
        if why is not None:
            reasons.append(why)
    return {"state": "needs_setup" if reasons else "ready", "reasons": reasons}


def _connector(service: str, policy: Any) -> str | None:
    """A connector's tools are ready once an account of its service is connected and complete (its secrets set)."""
    from .connectors.spec import services

    svc = services().get(service)
    title = svc.title if svc else service
    accounts = [a for a in (getattr(policy, "connectors", None) or {}).values() if a.service == service]
    if not accounts:
        return f"no {title} account is connected: connect one in Settings → Connectors"
    if all(a.missing() for a in accounts):
        return f"the {title} account is not complete: finish it in Settings → Connectors"
    return None
