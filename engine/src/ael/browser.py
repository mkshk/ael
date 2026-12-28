"""Rendering pages in a browser: `browser.fetch`, for pages that need JavaScript.

Fetching with `web.fetch` is preferred: it is smaller, faster and needs no browser. Two renderers:

- **the desktop app**, when `ael serve` runs under it: the page renders in the app's own Chromium
  (`AppRenderer`, docs/decisions/0011). Nothing is downloaded;
- otherwise **Playwright's Chromium**, which is optional: `pip install 'ael[browser]'`, then
  `playwright install chromium`.

The rules are those of `web.fetch`, applied to **every request the page makes**, not only the first, by the
same `Gate` for both renderers:

- the page URL must match a `web.browse` grant, robots.txt must allow it, and requests to its host are paced;
- each request the page makes (scripts, styles, images, XHR, frames, workers) is aborted unless it is GET or
  HEAD, over http(s), matches a `web.browse` grant, and its host does not resolve to a private address (unless
  `web.allow_private`). Frames and navigations must also pass robots.txt;
- no downloads, no service workers, no permission prompts, a fresh profile per call. WebSockets are refused
  (by Playwright only when the installed version can intercept them);
- after loading, the final URL must still be granted.

The result says how many requests were blocked. Limits: `[browser]` in the policy, which also says when the
`browser.*` tools ask (`approve = "risky"`, the default, or `"every"`; ael.browsing).
"""
from __future__ import annotations

import secrets
import threading
from dataclasses import dataclass
from typing import Any, Callable
from urllib.parse import urlsplit

from . import web
from .appjobs import AppJobs
from .runtime.errors import AELRuntimeError, CapabilityError, PermissionDenied

KEYS = {"timeout", "max_bytes", "wait_until", "approve"}
WAITS = ("load", "domcontentloaded", "networkidle")
INSTALL = "pip install 'ael[browser]' && playwright install chromium"


@dataclass(frozen=True)
class BrowserConfig:
    timeout_ms: int = 30_000
    max_bytes: int = 2_000_000
    wait_until: str = "load"
    approve: str = "risky"  # the browser.* tools (ael.browsing): "risky" steps ask, or "every" step does

    @classmethod
    def from_dict(cls, data: dict, where: str, duration: Callable[[Any, str], int]) -> "BrowserConfig":
        if not isinstance(data, dict):
            raise ValueError(f"{where}: [browser] must be a table")
        unknown = set(data) - KEYS
        if unknown:
            raise ValueError(f"{where}: unknown [browser] keys {', '.join(sorted(unknown))}")
        out: dict[str, Any] = {}
        if "timeout" in data:
            out["timeout_ms"] = duration(data["timeout"], "browser.timeout")
        if "max_bytes" in data:
            if isinstance(data["max_bytes"], bool) or not isinstance(data["max_bytes"], int) or data["max_bytes"] < 1:
                raise ValueError(f"{where}: browser.max_bytes must be a positive whole number")
            out["max_bytes"] = data["max_bytes"]
        if "wait_until" in data:
            if data["wait_until"] not in WAITS:
                raise ValueError(f"{where}: browser.wait_until must be one of {', '.join(WAITS)}")
            out["wait_until"] = data["wait_until"]
        if "approve" in data:
            if data["approve"] not in ("risky", "every"):
                raise ValueError(f"{where}: browser.approve must be \"risky\" or \"every\"")
            out["approve"] = data["approve"]
        return cls(**out)


class Gate:
    """Decides every request a page makes. Thread-safe; remembers host checks for the call."""

    def __init__(self, config: web.WebConfig, allowed: Callable[[str], bool], robots: web.Robots, pace: web.Pacer):
        self.config, self.allowed, self.robots, self.pace = config, allowed, robots, pace
        self.lock = threading.Lock()
        self.hosts: dict[tuple[str, int], str | None] = {}  # (host, port) -> refusal reason, None if fine
        self.blocked: list[str] = []
        self.navigations: list[str] = []  # the blocked navigations, which explain a page that did not load

    def reason(self, url: str, method: str, navigation: bool) -> str | None:
        """Why the request must be aborted, or None to let it through."""
        parts = urlsplit(url)
        if parts.scheme in ("data", "blob", "about"):
            return None  # never leaves the browser
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return f"scheme {parts.scheme!r}"
        why = web.denied(url)
        if why is not None:
            return why
        if method not in ("GET", "HEAD"):
            return f"method {method}"
        if not self.allowed(url):
            return "no web.browse grant"
        key = (parts.hostname.lower(), parts.port or (443 if parts.scheme == "https" else 80))
        with self.lock:
            known = key in self.hosts
            why = self.hosts.get(key)
        if not known:
            try:
                web.resolve(key[0], key[1], self.config.allow_private)
                why = None
            except PermissionDenied as exc:
                why = exc.message
            except CapabilityError as exc:
                why = exc.message
            with self.lock:
                self.hosts[key] = why
        if why:
            return why
        if navigation:
            try:
                self.robots.check(url, self.config, self.pace)
            except AELRuntimeError as exc:
                return exc.message
        return None

    def check(self, url: str, method: str, navigation: bool) -> str | None:
        """Like reason(), and remembers what it refused."""
        why = self.reason(url, method, navigation)
        if why is not None:
            entry = f"{method} {url}: {why}"
            with self.lock:
                self.blocked.append(entry)
                if navigation:
                    self.navigations.append(entry)
        return why

    def route(self, route) -> None:
        request = route.request
        if self.check(request.url, request.method, request.is_navigation_request()) is None:
            route.continue_()
        else:
            route.abort("blockedbyclient")


# ---------------------------------------------------------------- rendering in the desktop app

APP_ENV = "AEL_APP_RENDERER"  # "1" when the desktop app starts `ael serve`: the app renders pages itself
ATTACH_WAIT_S = 15.0  # how long a call waits for the app's renderer to connect after the engine starts
MARGIN_S = 30.0  # added to the page timeout: the app renders one page at a time
WAIT_UNTIL = {"load", "domcontentloaded", "networkidle"}


class AppRenderer(AppJobs):
    """Pages rendered by the desktop app's own Chromium (docs/decisions/0011).

    The app follows `GET /v1/browser/jobs` (ael.appjobs); each `browser.fetch` call becomes one `job` event
    there. For every request of the page the app asks `POST /v1/browser/gate`, which this call's `Gate`
    answers, and it sends the page back with `POST /v1/browser/jobs/{id}`. A gate id is random and exists only
    while its call runs, so the gate answers nothing outside a `browser.fetch` call.
    """

    what = "the app's browser"
    unavailable = "BrowserUnavailable"
    capability = "browser.fetch"

    def __init__(self, expected: bool = False):
        super().__init__(expected)
        self.gates: dict[str, Gate] = {}

    @property
    def attach_wait_s(self) -> float:  # read when used, so tests can shorten it
        return ATTACH_WAIT_S

    @attach_wait_s.setter
    def attach_wait_s(self, value: float) -> None:
        pass

    def render(self, url: str, config: BrowserConfig, web_config: web.WebConfig, gate: Gate) -> dict:
        """Sends one page to the app and waits for it (from a worker thread). The app's answer, unchecked."""
        gate_id = secrets.token_urlsafe(24)
        with self.lock:
            self.gates[gate_id] = gate
        try:
            return self.submit({"gate": gate_id, "url": url, "timeout_ms": config.timeout_ms,
                                "max_bytes": config.max_bytes, "wait_until": config.wait_until,
                                "user_agent": web_config.user_agent, "allow_private": web_config.allow_private},
                               config.timeout_ms / 1000 + MARGIN_S,
                               CapabilityError(f"{url}: the app's browser did not send the page in time",
                                               type="FetchFailed", retryable=True))
        finally:
            with self.lock:
                self.gates.pop(gate_id, None)

    def decide(self, gate_id: str, url: str, method: str, navigation: bool) -> str | None:
        """Why the app must refuse this request of the page, or None to let it through."""
        with self.lock:
            gate = self.gates.get(gate_id)
        if gate is None:
            return "no browser.fetch call is running for this page"
        return gate.check(url, method, navigation)


_APP: AppRenderer | None = None


def install(renderer: AppRenderer | None, previous: AppRenderer | None = None) -> None:
    """`ael serve` installs its AppRenderer while it runs; uninstalling leaves a newer one in place."""
    global _APP
    if renderer is None and previous is not None and _APP is not previous:
        return
    _APP = renderer


def app_renderer() -> AppRenderer | None:
    return _APP if _APP is not None and _APP.active else None


def _launch():
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise CapabilityError(f"browser.fetch needs Playwright, which is not installed ({INSTALL})",
                              type="BrowserUnavailable", retryable=False) from None
    return sync_playwright()


def fetch(url: str, config: BrowserConfig, web_config: web.WebConfig, allowed: Callable[[str], bool],
          log: Callable[..., None] = lambda *a, **k: None, robots: web.Robots = web.ROBOTS,
          pace: web.Pacer = web.PACER, launcher: Callable[[], Any] = _launch,
          renderer: AppRenderer | None = None) -> dict:
    """Renders `url`: in the desktop app when it renders pages (`renderer`, else the installed one), otherwise
    in Playwright's Chromium."""
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise CapabilityError(f"browser.fetch only opens http and https URLs, not {url!r}", type="InputError",
                              retryable=False)
    web.refuse_denied(url)
    if not allowed(url):
        raise PermissionDenied(f"browser.fetch needs a web.browse grant covering {url}")
    web.resolve(parts.hostname.lower(), parts.port or (443 if parts.scheme == "https" else 80),
                web_config.allow_private)
    delay = robots.check(url, web_config, pace)
    pace.wait(url, max(web_config.min_interval_ms / 1000, delay))
    gate = Gate(web_config, allowed, robots, pace)
    renderer = renderer if renderer is not None else app_renderer()
    if renderer is not None:
        page = _in_app(renderer, url, config, web_config, gate)
    else:
        page = _in_playwright(url, config, web_config, gate, launcher)
    final, status = page["final_url"], page["status"]
    if final != url and not allowed(final):
        raise PermissionDenied(f"{url} ended at {final}, which no web.browse grant covers")
    if status and not 200 <= status < 300:
        raise CapabilityError(f"{final} answered HTTP {status}", type="HTTPError",
                              retryable=status == 429 or status >= 500)
    text = page["text"]
    data = text.encode("utf-8")
    truncated = page["truncated"] or len(data) > config.max_bytes
    if len(data) > config.max_bytes:
        text = data[:config.max_bytes].decode("utf-8", "ignore")
    blocked = gate.blocked + page["blocked"]
    count = len(gate.blocked) + page["blocked_count"]
    log("rendered", url=final, status=status, blocked=count, renderer="app" if renderer is not None else "playwright")
    return {"url": url, "final_url": final, "status": status, "title": page["title"], "text": text,
            "truncated": truncated, "blocked": count, "blocked_requests": blocked[:50]}


def _in_playwright(url: str, config: BrowserConfig, web_config: web.WebConfig, gate: Gate,
                   launcher: Callable[[], Any]) -> dict:
    manager = launcher()
    try:
        pw = manager.__enter__()
    except AELRuntimeError:
        raise
    except Exception as exc:
        raise CapabilityError(f"the browser could not start: {exc} ({INSTALL})", type="BrowserUnavailable",
                              retryable=False) from None
    try:
        try:
            browser = pw.chromium.launch(headless=True)
        except Exception as exc:
            raise CapabilityError(f"Chromium could not start: {str(exc)[:500]} ({INSTALL})",
                                  type="BrowserUnavailable", retryable=False) from None
        try:
            context = browser.new_context(user_agent=web_config.user_agent, accept_downloads=False,
                                          service_workers="block", permissions=[])
            context.route("**/*", gate.route)
            if hasattr(context, "route_web_socket"):
                context.route_web_socket("**/*", lambda ws: ws.close())
            page = context.new_page()
            try:
                response = page.goto(url, wait_until=config.wait_until, timeout=config.timeout_ms)
            except Exception as exc:
                if gate.blocked and not gate.allowed(url):
                    raise PermissionDenied(f"{url}: {gate.blocked[0]}") from None
                raise CapabilityError(f"{url} did not load: {str(exc)[:300]}", type="FetchFailed",
                                      retryable=True) from None
            text = page.inner_text("body") if page.query_selector("body") else ""
            return {"final_url": page.url, "status": response.status if response is not None else 0,
                    "title": page.title() or None, "text": text, "truncated": False, "blocked": [],
                    "blocked_count": 0}
        finally:
            browser.close()
    finally:
        manager.__exit__(None, None, None)


def _in_app(renderer: AppRenderer, url: str, config: BrowserConfig, web_config: web.WebConfig, gate: Gate) -> dict:
    """The page from the desktop app. Its answer is checked like any input: types, sizes and URLs."""
    answer = renderer.render(url, config, web_config, gate)
    error = answer.get("error") if isinstance(answer, dict) else {"code": "bad_answer", "message": "no answer"}
    if error is not None:
        code = error.get("code") if isinstance(error, dict) else None
        message = str(error.get("message", ""))[:300] if isinstance(error, dict) else ""
        if code == "blocked":
            raise PermissionDenied(f"{url}: {gate.navigations[-1] if gate.navigations else message}")
        if code == "timeout":
            raise CapabilityError(f"{url} did not load within {config.timeout_ms / 1000:g} s", type="FetchFailed",
                                  retryable=True)
        raise CapabilityError(f"{url} did not load: {message or code}", type="FetchFailed", retryable=True)
    final = answer.get("final_url")
    if not isinstance(final, str) or urlsplit(final).scheme not in ("http", "https"):
        final = url
    status = answer.get("status")
    status = status if isinstance(status, int) and not isinstance(status, bool) and 0 <= status < 1000 else 0
    title = answer.get("title")
    title = title[:1000] if isinstance(title, str) and title else None
    text = answer.get("text")
    text = text if isinstance(text, str) else ""
    blocked = [str(b)[:500] for b in answer.get("blocked", []) if isinstance(b, str)][:50] \
        if isinstance(answer.get("blocked"), list) else []
    count = answer.get("blocked_count")
    count = count if isinstance(count, int) and not isinstance(count, bool) and count >= len(blocked) else len(blocked)
    return {"final_url": final, "status": status, "title": title, "text": text,
            "truncated": answer.get("truncated") is True, "blocked": blocked, "blocked_count": count}
