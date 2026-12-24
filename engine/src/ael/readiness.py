"""Whether a capability can run here now: the roster's status (desktop plan M6, "the roster shows the right status
per machine profile").

- `ready`: everything its manifest asks for (`requirements`) is in place;
- `needs_setup`: something is missing that the person can add; `reasons` says what and how;
- `unsupported`: it cannot run on this computer (`hardware.os` does not list this system).

Modules, checked against the policy and this machine:
- `models`: the policy names models (`[models]`). The model server itself is not asked; Setup and Settings show it;
- `browser`: the desktop app renders pages (docs/decisions/0011), or Playwright is installed;
- `docker`: the sandbox's container command (`sandbox.docker`, by default `docker`) is on PATH;
- `git`: git is on PATH;
- `search`: the policy names a web.search provider (`[web.search]`);
- any other module is not known here and counts as missing.

Only cheap checks (no network, no processes started): the roster asks for every capability. Hardware keys other than
`os` are not checked yet. The status says what is in place, not that a call will succeed.
"""
from __future__ import annotations

import importlib.util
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
                 has_module: Callable[[str], bool] | None = None, app_renders: Callable[[], bool] | None = None):
        self.platform = platform
        self.which = which
        self.has_module = has_module or (lambda name: importlib.util.find_spec(name) is not None)
        if app_renders is None:
            def app_renders() -> bool:
                from .browser import app_renderer

                return app_renderer() is not None
        self.app_renders = app_renders


def _models(policy: Any, machine: Machine) -> str | None:
    if policy is not None and policy.models is not None:
        return None
    return "no models: Setup installs them, or name them in the policy's [models]"


def _browser(policy: Any, machine: Machine) -> str | None:
    if machine.app_renders() or machine.has_module("playwright"):
        return None
    return "no browser: pip install 'ael[browser]' && playwright install chromium (the desktop app has its own)"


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


MODULES: dict[str, Callable[[Any, Machine], str | None]] = {
    "models": _models, "browser": _browser, "docker": _docker, "git": _git, "search": _search}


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
        why = check(policy, machine) if check is not None else f"needs the {module} module, which this engine does not know"
        if why is not None:
            reasons.append(why)
    return {"state": "needs_setup" if reasons else "ready", "reasons": reasons}
