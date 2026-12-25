"""browser.fetch with a fake Playwright: every request the page makes goes through the gate.

These tests do not start a real browser (Playwright is an optional extra). They drive the same code paths:
the route handler, the checks before and after navigation, and the result."""
import pytest

from ael import browser, web
from ael.capabilities import Registry
from ael.permissions import URLPattern
from ael.policy import Policy, PolicyError
from ael.runtime.errors import CapabilityError, PermissionDenied

PAGE = "https://1.1.1.1/app"


class Request:
    def __init__(self, url, method="GET", navigation=False):
        self.url, self.method, self.navigation = url, method, navigation

    def is_navigation_request(self):
        return self.navigation


class Route:
    def __init__(self, request, log):
        self.request, self.log = request, log

    def continue_(self):
        self.log.append(("continue", self.request.method, self.request.url))

    def abort(self, reason):
        self.log.append(("abort", self.request.method, self.request.url))


class Page:
    def __init__(self, site, context):
        self.site, self.context, self.url = site, context, "about:blank"

    def goto(self, url, wait_until, timeout):
        plan = self.site["requests"]
        for i, req in enumerate([Request(url, navigation=True)] + plan):
            self.context.handler(Route(req, self.context.log))
            if i == 0 and self.context.log[-1][0] == "abort":  # only the main document fails the load
                raise RuntimeError("net::ERR_BLOCKED_BY_CLIENT")
        self.url = self.site.get("final", url)
        return type("Response", (), {"status": self.site.get("status", 200)})()

    def query_selector(self, sel):
        return True

    def inner_text(self, sel):
        return self.site["text"]

    def title(self):
        return self.site.get("title", "")


class Context:
    def __init__(self, site, options):
        self.site, self.options, self.log, self.handler, self.ws = site, options, [], None, False

    def route(self, pattern, handler):
        self.handler = handler

    def route_web_socket(self, pattern, handler):
        self.ws = True

    def new_page(self):
        return Page(self.site, self)


class FakePlaywright:
    def __init__(self, site):
        self.site, self.contexts, self.closed = site, [], False
        fake = self

        class Browser:
            def new_context(self, **options):
                ctx = Context(site, options)
                fake.contexts.append(ctx)
                return ctx

            def close(self):
                fake.closed = True

        self.chromium = type("Chromium", (), {"launch": lambda self_, headless: Browser()})()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass


class Robots:
    def __init__(self, deny=()):
        self.deny, self.checked = deny, []

    def check(self, url, config, pace):
        self.checked.append(url)
        if any(url.startswith(d) for d in self.deny):
            raise PermissionDenied(f"robots.txt does not allow {url}", type="RobotsDisallowed")
        return 0.0


CONFIG = web.WebConfig(min_interval_ms=0)


def render(site, grants=("1.1.1.1",), robots=None, config=CONFIG):
    patterns = [URLPattern.parse(g) for g in grants]
    fake = FakePlaywright(site)
    out = browser.fetch(PAGE, browser.BrowserConfig(max_bytes=site.get("max", 1000)), config,
                        lambda u: any(p.matches(u) for p in patterns), robots=robots or Robots(),
                        pace=web.Pacer(), launcher=lambda: fake)
    return out, fake


def test_requests_are_filtered_by_grant_method_and_address():
    site = {"text": "Hello from JS", "title": "App", "requests": [
        Request("https://1.1.1.1/app.js"),
        Request("https://8.8.8.8/tracker.js"),            # not granted
        Request("https://1.1.1.1/api/save", "POST"),       # not a GET
        Request("http://127.0.0.1:11434/api/tags"),        # a local service
        Request("data:image/png;base64,AAAA"),
    ]}
    out, fake = render(site, grants=("1.1.1.1", "127.0.0.1:11434"))
    assert out["text"] == "Hello from JS" and out["title"] == "App" and out["status"] == 200
    log = fake.contexts[0].log
    assert [(a, u) for a, _, u in log] == [
        ("continue", PAGE), ("continue", "https://1.1.1.1/app.js"), ("abort", "https://8.8.8.8/tracker.js"),
        ("abort", "https://1.1.1.1/api/save"), ("abort", "http://127.0.0.1:11434/api/tags"),
        ("continue", "data:image/png;base64,AAAA")]
    assert out["blocked"] == 3
    assert any("private or local address" in b for b in out["blocked_requests"])
    options = fake.contexts[0].options
    assert options["accept_downloads"] is False and options["service_workers"] == "block"
    assert options["user_agent"].startswith("ael-runtime/") and fake.contexts[0].ws and fake.closed


def test_frames_and_navigations_obey_robots():
    robots = Robots(deny=("https://1.1.1.1/private",))
    site = {"text": "x", "requests": [Request("https://1.1.1.1/private/frame", navigation=True)]}
    out, fake = render(site, robots=robots)
    assert robots.checked == [PAGE, PAGE, "https://1.1.1.1/private/frame"]  # before loading, then each navigation
    assert out["blocked"] == 1 and "robots.txt does not allow" in out["blocked_requests"][0]
    with pytest.raises(PermissionDenied) as e:
        render({"text": "x", "requests": []}, robots=Robots(deny=(PAGE,)))
    assert e.value.type == "RobotsDisallowed"


def test_the_page_and_where_it_ends_must_be_granted():
    with pytest.raises(PermissionDenied, match="web.browse grant"):
        render({"text": "x", "requests": []}, grants=("example.com",))
    with pytest.raises(PermissionDenied, match="ended at https://8.8.8.8/"):
        render({"text": "x", "requests": [], "final": "https://8.8.8.8/"})
    with pytest.raises(CapabilityError) as e:
        render({"text": "x", "requests": [], "status": 503})
    assert e.value.type == "HTTPError" and e.value.retryable


def test_text_is_capped():
    out, _ = render({"text": "é" * 1000, "requests": [], "max": 11})
    assert out["truncated"] and out["text"] == "é" * 5


def test_without_playwright_the_error_says_how_to_install():
    import importlib.util

    if importlib.util.find_spec("playwright") is not None:
        pytest.skip("Playwright is installed here")
    with pytest.raises(CapabilityError) as e:
        browser.fetch(PAGE, browser.BrowserConfig(), CONFIG, lambda u: True, robots=Robots(), pace=web.Pacer())
    assert e.value.type == "BrowserUnavailable" and "playwright install chromium" in str(e.value)


def test_contract_and_policy():
    spec = Registry.default().resolve("browser.fetch")
    assert spec.effect == "read" and [(p.scope, p.target) for p in spec.permissions] == [("web.browse", "url")]
    p = Policy.from_dict({"permissions": {"web.browse": ["example.com"]},
                          "browser": {"timeout": "45s", "wait_until": "networkidle"}}, base="/")
    assert p.browser.timeout_ms == 45_000 and p.browser.wait_until == "networkidle"
    assert "robots.txt obeyed" in p.describe()
    with pytest.raises(PolicyError):
        Policy.from_dict({"browser": {"wait_until": "forever"}}, base="/")


# ---------------------------------------------------------------- rendering in the desktop app (decision 0011)

import asyncio  # noqa: E402
import json  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402


class FakeApp:
    """Plays the desktop app: follows the renderer's job stream on its own event loop, asks the gate about the
    page's requests and answers each job with answer(job) (None: never answers)."""

    def __init__(self, hub, requests=(), answer=None):
        self.hub, self.requests, self.answer, self.decisions, self.jobs = hub, list(requests), answer, [], []
        before = hub.queue
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.task = asyncio.run_coroutine_threadsafe(self.follow(), self.loop)
        deadline = time.monotonic() + 5
        while hub.queue is None or hub.queue is before:  # this app's own connection
            assert time.monotonic() < deadline, "the fake app did not connect"
            time.sleep(0.01)

    async def follow(self):
        async for chunk in self.hub.follow():
            if chunk.startswith("event: job"):
                job = json.loads(chunk.split("data: ", 1)[1])
                self.jobs.append(job)
                await asyncio.to_thread(self.handle, job)

    def handle(self, job):
        for url, method, navigation in [(job["url"], "GET", True)] + self.requests:
            self.decisions.append((url, self.hub.decide(job["gate"], url, method, navigation)))
        result = self.answer(job) if self.answer else None
        if result is not None:
            assert self.hub.complete(job["id"], result)

    def stop(self):
        self.loop.call_soon_threadsafe(self.task.cancel)
        deadline = time.monotonic() + 5
        while self.hub.attached:
            assert time.monotonic() < deadline, "the fake app did not disconnect"
            time.sleep(0.01)
        self.loop.call_soon_threadsafe(self.loop.stop)


def page(text="Hello from JS", **extra):
    return lambda job: {"final_url": job["url"], "status": 200, "title": "App", "text": text, "truncated": False,
                        "blocked": [], "blocked_count": 0, **extra}


def in_app(hub, grants=("1.1.1.1",), config=browser.BrowserConfig(max_bytes=1000), robots=None):
    patterns = [URLPattern.parse(g) for g in grants]
    return browser.fetch(PAGE, config, CONFIG, lambda u: any(p.matches(u) for p in patterns),
                         robots=robots or Robots(), pace=web.Pacer(), renderer=hub,
                         launcher=lambda: pytest.fail("Playwright must not start while the app renders"))


def test_the_app_renders_under_the_same_gate():
    hub = browser.AppRenderer()
    app = FakeApp(hub, requests=[("https://1.1.1.1/app.js", "GET", False), ("https://8.8.8.8/t.js", "GET", False),
                                 ("https://1.1.1.1/api/save", "POST", False),
                                 ("http://127.0.0.1:11434/api/tags", "GET", False),
                                 ("https://1.1.1.1/private/frame", "GET", True)],
                  answer=page(blocked=["GET ws://1.1.1.1/live: not http(s)"], blocked_count=1))
    try:
        out = in_app(hub, grants=("1.1.1.1", "127.0.0.1:11434"), robots=Robots(deny=("https://1.1.1.1/private",)))
    finally:
        app.stop()
    job = app.jobs[0]
    assert job["url"] == PAGE and job["wait_until"] == "load" and job["user_agent"].startswith("ael-runtime/")
    assert job["allow_private"] is False and job["max_bytes"] == 1000
    reasons = dict(app.decisions)
    assert reasons[PAGE] is None and reasons["https://1.1.1.1/app.js"] is None
    assert "no web.browse grant" in reasons["https://8.8.8.8/t.js"]
    assert reasons["https://1.1.1.1/api/save"] == "method POST"
    assert "private or local address" in reasons["http://127.0.0.1:11434/api/tags"]
    assert "robots.txt does not allow" in reasons["https://1.1.1.1/private/frame"]
    assert out["text"] == "Hello from JS" and out["title"] == "App" and out["status"] == 200
    assert out["blocked"] == 5 and out["blocked_requests"][-1] == "GET ws://1.1.1.1/live: not http(s)"
    # the call is over: its gate refuses everything, and its job cannot be answered again
    assert hub.decide(job["gate"], PAGE, "GET", True) == "no browser.fetch call is running for this page"
    assert not hub.complete(job["id"], {"text": "late"})


def test_what_the_app_sends_back_is_checked():
    hub = browser.AppRenderer()
    app = FakeApp(hub, answer=lambda job: {"final_url": "https://8.8.8.8/elsewhere", "status": 200, "text": "x"})
    try:
        with pytest.raises(PermissionDenied, match="ended at https://8.8.8.8/elsewhere"):
            in_app(hub)
        app.answer = page(status=503)
        with pytest.raises(CapabilityError) as e:
            in_app(hub)
        assert e.value.type == "HTTPError" and e.value.retryable
        app.answer = page(text="é" * 1000)
        out = in_app(hub, config=browser.BrowserConfig(max_bytes=11))
        assert out["truncated"] and out["text"] == "é" * 5
        app.answer = lambda job: {"final_url": "file:///etc/passwd", "status": True, "title": 5, "text": ["x"],
                                  "blocked": "many", "blocked_count": -1}
        out = in_app(hub)
        assert out["final_url"] == PAGE and out["status"] == 0 and out["title"] is None and out["text"] == ""
        assert out["blocked"] == 0
    finally:
        app.stop()


def test_a_refused_page_a_timeout_and_a_lost_app():
    hub = browser.AppRenderer()
    app = FakeApp(hub, requests=[("https://1.1.1.1/private", "GET", True)],
                  answer=lambda job: {"error": {"code": "blocked", "message": "the app's own words"}})
    try:
        with pytest.raises(PermissionDenied, match="robots.txt does not allow https://1.1.1.1/private"):
            in_app(hub, robots=Robots(deny=("https://1.1.1.1/private",)))
        app.requests = []
        with pytest.raises(PermissionDenied, match="the app's own words"):
            in_app(hub)
        app.answer = lambda job: {"error": {"code": "timeout", "message": ""}}
        with pytest.raises(CapabilityError, match="did not load within 30 s") as e:
            in_app(hub)
        assert e.value.type == "FetchFailed" and e.value.retryable
        app.answer = None  # takes the job and never answers; then the app goes away
        threading.Timer(0.3, app.stop).start()
        with pytest.raises(CapabilityError, match="went away") as e:
            in_app(hub)
        assert e.value.type == "FetchFailed" and e.value.retryable
    finally:
        if hub.attached:
            app.stop()


def test_a_newer_app_connection_replaces_the_older():
    hub = browser.AppRenderer()
    first = FakeApp(hub, answer=page(text="first"))
    second = FakeApp(hub, answer=page(text="second"))
    try:
        assert in_app(hub)["text"] == "second" and first.jobs == []
    finally:
        second.stop()


def test_closing_ends_the_app_stream_at_once():
    """When the engine stops, the app's endless job stream ends first, so the server need not wait it out."""
    hub = browser.AppRenderer(expected=True)
    app = FakeApp(hub, answer=page())
    hub.close()
    app.task.result(timeout=2)  # the stream ended by itself
    assert not hub.attached
    with pytest.raises(CapabilityError, match="the engine is stopping") as e:
        in_app(hub)
    assert e.value.type == "BrowserUnavailable" and e.value.retryable

    async def chunks():
        return [chunk async for chunk in hub.follow()]

    assert asyncio.run(chunks()) == []  # a connection that comes after gets nothing
    app.loop.call_soon_threadsafe(app.loop.stop)


def test_which_renderer_is_used(monkeypatch):
    hub = browser.AppRenderer()
    assert browser.app_renderer() is None
    browser.install(hub)
    try:
        assert browser.app_renderer() is None  # not connected, and the app did not say it would be
        out, fake = render({"text": "from Playwright", "requests": []})
        assert out["text"] == "from Playwright" and fake.closed
        monkeypatch.setattr(browser, "ATTACH_WAIT_S", 0.2)
        hub.expected = True  # AEL_APP_RENDERER=1: wait for the app, never fall back to Playwright
        assert browser.app_renderer() is hub
        with pytest.raises(CapabilityError, match="the app's browser is not connected") as e:
            render({"text": "x", "requests": []})
        assert e.value.type == "BrowserUnavailable" and e.value.retryable
    finally:
        browser.install(None, hub)
    other = browser.AppRenderer()
    browser.install(other)
    browser.install(None, hub)  # an older server stopping leaves the newer one's renderer in place
    assert browser._APP is other
    browser.install(None, other)
    assert browser._APP is None
