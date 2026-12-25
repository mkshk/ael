"""`/v1/browser` in `ael serve`: the desktop app renders browser.fetch pages (docs/decisions/0011).

A thread plays the app over real HTTP: it follows GET /v1/browser/jobs, asks POST /v1/browser/gate about the
page's requests and sends the page back with POST /v1/browser/jobs/{id}."""
from __future__ import annotations

import http.client
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from test_serve import serve, start_run  # noqa: E402,F401  (the fixture and a helper)

WORKFLOW = """\
workflow page {
  input { url: String }
  permissions { web.browse: ["HOST"] }
  step got {
    use browser.fetch
    url: input.url
  }
  output { text = got.text, blocked = got.blocked, title = got.title }
}
"""
POLICY = """\
[permissions]
"web.browse" = ["HOST"]

[web]
allow_private = true
min_interval = "0s"
"""


@pytest.fixture
def site():
    """A local site with a robots.txt that keeps /private out."""
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            body = b"User-agent: *\nDisallow: /private\n" if self.path == "/robots.txt" else b"<p>static</p>"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


class App(threading.Thread):
    """The app's side: one job, then it stops following."""

    def __init__(self, client, requests, answer):
        super().__init__(daemon=True)
        self.client, self.requests, self.answer = client, requests, answer
        self.decisions, self.job, self.error = [], None, None
        self.connected = threading.Event()

    def run(self):
        try:
            conn = http.client.HTTPConnection("127.0.0.1", self.client.port, timeout=30)
            conn.request("GET", "/v1/browser/jobs", headers={"Authorization": f"Bearer {self.client.tokens.app}"})
            resp = conn.getresponse()
            assert resp.status == 200 and resp.getheader("content-type").startswith("text/event-stream")
            self.connected.set()
            event = None
            while True:
                line = resp.readline().decode()
                assert line, "the job stream closed"
                if line.startswith("event: "):
                    event = line[7:].strip()
                elif line.startswith("data: ") and event == "job":
                    self.job = json.loads(line[6:])
                    break
            for url, method, navigation in self.requests(self.job):
                status, _, data = self.client.post("/v1/browser/gate", {"gate": self.job["gate"], "url": url,
                                                                        "method": method, "navigation": navigation})
                assert status == 200, data
                self.decisions.append((url, data))
            status, _, data = self.client.post(f"/v1/browser/jobs/{self.job['id']}", self.answer(self.job))
            assert status == 200, data
            conn.close()
        except BaseException as exc:  # reported by the test
            self.error = exc
            self.connected.set()


def test_a_workflow_page_rendered_by_the_app(serve, site):
    host = site.split("//", 1)[1]
    client = serve(POLICY.replace("HOST", host))
    app = App(client,
              requests=lambda job: [(job["url"], "GET", True), (f"{site}/app.js", "GET", False),
                                    (f"{site}/save", "POST", False), (f"{site}/private/frame", "GET", True),
                                    ("http://127.0.0.2/x.js", "GET", False)],
              answer=lambda job: {"final_url": job["url"], "status": 200, "title": "App", "text": "rendered by JS",
                                  "truncated": False, "blocked": ["GET ws://127.0.0.1/live: not http(s)"],
                                  "blocked_count": 1})
    app.start()
    assert app.connected.wait(10) and app.error is None, app.error
    run_id = start_run(client, {"source": WORKFLOW.replace("HOST", host), "inputs": {"url": f"{site}/page"}, "mode": "run"})
    data = client.wait_status(run_id, "succeeded", "failed", timeout=30)
    app.join(10)
    assert app.error is None, app.error
    assert data["run"]["status"] == "succeeded", (data["run"].get("error"), data["nodes"])
    assert data["run"]["outputs"] == {"text": "rendered by JS", "blocked": 4, "title": "App"}
    assert app.job["allow_private"] is True and app.job["url"] == f"{site}/page"
    decisions = dict(app.decisions)
    assert decisions[f"{site}/page"] == {"allow": True} and decisions[f"{site}/app.js"] == {"allow": True}
    assert decisions[f"{site}/save"] == {"allow": False, "reason": "method POST"}
    assert "does not allow" in decisions[f"{site}/private/frame"]["reason"]
    assert decisions["http://127.0.0.2/x.js"] == {"allow": False, "reason": "no web.browse grant"}


def test_the_browser_endpoints_need_the_app_token_and_a_running_call(serve):
    client = serve()
    gate = {"gate": "g" * 32, "url": "https://example.com/", "method": "GET"}
    for token in ("editor", None):
        assert client.get("/v1/browser/jobs", token=token)[0] in (401, 403)
        assert client.post("/v1/browser/gate", gate, token=token)[0] in (401, 403)
        assert client.post("/v1/browser/jobs/" + "j" * 22, {"text": "x"}, token=token)[0] in (401, 403)
    status, _, data = client.post("/v1/browser/gate", gate)
    assert status == 200 and data == {"allow": False, "reason": "no browser.fetch call is running for this page"}
    status, _, data = client.post("/v1/browser/jobs/" + "j" * 22, {"final_url": "https://example.com/"})
    assert status == 404 and data["error"]["code"] == "no_job"
    for bad in ({**gate, "gate": "../x"}, {**gate, "url": ""}, {**gate, "navigation": "yes"}, {**gate, "extra": 1}):
        assert client.post("/v1/browser/gate", bad)[0] == 400, bad
    for bad in ({"error": {"code": "explode"}}, {"final_url": "https://example.com/", "blocked": [1]},
                {"final_url": "https://example.com/", "status": "200"}):
        assert client.post("/v1/browser/jobs/" + "j" * 22, bad)[0] == 400, bad


def test_the_engine_stops_at_once_while_the_app_follows_its_jobs(tmp_path):
    """The app's job stream never ends by itself; uvicorn would wait 5 s for it at each stop or restart."""
    import time

    from ael.serve.app import build_app
    from ael.serve.profile import Profile
    from ael.serve.security import Tokens
    from ael.serve.server import bind, make_server
    from ael.store import open_store

    tokens = Tokens.generate()
    profile = Profile.open(tmp_path / "data")
    store = open_store(profile.store_url)
    sock = bind("127.0.0.1", 0)
    server = make_server(build_app(profile, store, tokens))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 15
        while not server.started:
            assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
            time.sleep(0.01)
        conn = http.client.HTTPConnection("127.0.0.1", sock.getsockname()[1], timeout=10)
        conn.request("GET", "/v1/browser/jobs", headers={"Authorization": f"Bearer {tokens.app}"})
        resp = conn.getresponse()
        assert resp.status == 200 and resp.readline() == b": connected\n"
        started = time.monotonic()
        server.should_exit = True  # what a closed stdin or SIGTERM does
        thread.join(10)
        assert not thread.is_alive() and time.monotonic() - started < 3
        assert resp.read() == b"\n"  # the rest of the stream: it ended cleanly
        conn.close()
    finally:
        server.should_exit = True
        thread.join(10)
        sock.close()
        store.close()
