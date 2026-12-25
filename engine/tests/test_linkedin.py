"""linkedin.post (ael.linkedin): the person's own profile, through the Posts API, with the app's sign-in
(decision 0015, item 3). A loopback server plays LinkedIn's API; a thread plays the app's token jobs."""
from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from ael import linkedin
from ael.capabilities import Registry
from ael.capabilities.impl import social
from ael.checker import check_source
from ael.ir import lower
from ael.personal import tokens
from ael.policy import ALWAYS_APPROVED, Policy, PolicyError
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError
from test_export import FakeDesktopApp

REG = Registry.default()


class FakeLinkedIn:
    """POST /rest/posts: answers from `self.answers` (status, headers, body), one per request; the last repeats."""

    def __init__(self):
        self.requests: list[dict] = []
        self.answers = [(201, {"x-restli-id": "urn:li:share:7001"}, b"")]
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                fake.requests.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()},
                                      "body": json.loads(body)})
                status, headers, data = fake.answers.pop(0) if len(fake.answers) > 1 else fake.answers[0]
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def api():
    server = FakeLinkedIn()
    yield server
    server.close()


@pytest.fixture
def signed_in():
    """The app's side: each token job gets the next of `tokens_` (with the member id), or an error when none is left."""
    started = []

    def start(tokens_=("tok-linkedin-1",)):
        hub = tokens.AppAccounts()
        tokens.install(hub)
        left = list(tokens_)

        def answer(job):
            assert job["op"] == "token" and job["kind"] == "linkedin"
            if not left:
                return {"error": {"code": "not_signed_in", "message": "sign in to LinkedIn in Settings → LinkedIn"}}
            return {"access_token": left.pop(0), "expires_in": 5_184_000, "member": "abc123"}

        app = FakeDesktopApp(hub, answer)
        started.append((hub, app))
        return hub, app

    yield start
    for hub, app in started:
        app.stop()
        tokens.install(None, hub)


def config(api) -> linkedin.LinkedInConfig:
    return linkedin.LinkedInConfig.from_dict({"name": "Ada", "version": "202609", "api_url": api.url}, "test")


def test_a_post_goes_to_the_posts_api_as_the_member(api, signed_in):
    hub, app = signed_in()
    out = linkedin.post("  Hello #AEL (local-first) @ home_  ", "connections", config(api), hub)
    assert out == {"id": "urn:li:share:7001", "url": "https://www.linkedin.com/feed/update/urn:li:share:7001/",
                   "visibility": "CONNECTIONS"}
    [sent] = api.requests
    assert sent["path"] == "/rest/posts"
    headers = sent["headers"]
    assert headers["authorization"] == "Bearer tok-linkedin-1" and headers["linkedin-version"] == "202609"
    assert headers["x-restli-protocol-version"] == "2.0.0"
    body = sent["body"]
    assert body["author"] == "urn:li:person:abc123" and body["lifecycleState"] == "PUBLISHED"
    assert body["commentary"] == "Hello \\#AEL \\(local-first\\) \\@ home\\_"  # little text format
    assert body["visibility"] == "CONNECTIONS" and body["distribution"]["feedDistribution"] == "MAIN_FEED"
    linkedin.post("Again", None, config(api), hub)
    assert len(app.jobs) == 1  # the token is kept in memory until it expires


def test_the_sign_in_is_cached_apart_from_accounts_and_forgotten_on_sign_out(api, signed_in):
    hub, app = signed_in(("tok-linkedin-1", "tok-linkedin-2"))
    hub.cache["linkedin"] = ("an account named linkedin", float("inf"))  # an account's token, not the sign-in
    linkedin.post("Hi", None, config(api), hub)
    assert api.requests[-1]["headers"]["authorization"] == "Bearer tok-linkedin-1"
    hub.forget(tokens.LINKEDIN_KEY)
    assert "linkedin" in hub.cache  # the account's token stays
    linkedin.post("Hi", None, config(api), hub)
    assert api.requests[-1]["headers"]["authorization"] == "Bearer tok-linkedin-2" and len(app.jobs) == 2


def test_an_expired_sign_in_is_asked_for_again_once(api, signed_in):
    hub, app = signed_in(("tok-old-000001", "tok-new-000002", "tok-newer-0003"))
    api.answers = [(401, {}, b'{"message": "expired"}'), (201, {"x-restli-id": "urn:li:share:7002"}, b"")]
    assert linkedin.post("Hi", None, config(api), hub)["id"] == "urn:li:share:7002"
    assert [j["fresh"] for j in app.jobs] == [False, True]
    assert api.requests[-1]["headers"]["authorization"] == "Bearer tok-new-000002"
    api.answers = [(401, {}, b"{}")]
    with pytest.raises(CapabilityError, match="sign in again") as e:
        linkedin.post("Hi", None, config(api), hub)
    assert e.value.type == "LinkedInNotReady"


@pytest.mark.parametrize("status, message, kind", [
    (403, "Share on LinkedIn", "LinkedInRefused"),
    (426, "retired API version 202609", "LinkedInRefused"),
    (429, "too many posts", "LinkedInRefused"),
    (500, "HTTP 500: boom", "LinkedInRefused"),
])
def test_refusals_say_what_to_do(api, signed_in, status, message, kind):
    hub, _ = signed_in()
    api.answers = [(status, {}, b'{"message": "boom"}')]
    with pytest.raises(CapabilityError, match=message) as e:
        linkedin.post("Hi", None, config(api), hub)
    assert e.value.type == kind and e.value.retryable == (status >= 500)


def test_bad_posts_are_refused_before_anything_is_sent(api, signed_in):
    hub, app = signed_in()
    for text, visibility, message in (("", None, "needs text"), ("x" * 3001, None, "at most 3000"),
                                      ("Hi", "friends", "PUBLIC or CONNECTIONS")):
        with pytest.raises(CapabilityError, match=message):
            linkedin.post(text, visibility, config(api), hub)
    with pytest.raises(CapabilityError, match="not set up"):
        linkedin.post("Hi", None, None, hub)
    with pytest.raises(CapabilityError, match="desktop app"):
        linkedin.post("Hi", None, config(api), None)
    assert not api.requests and not app.jobs


def test_without_a_sign_in_the_app_says_so(api, signed_in):
    hub, _ = signed_in(())
    with pytest.raises(CapabilityError, match="Settings → LinkedIn") as e:
        linkedin.post("Hi", None, config(api), hub)
    assert e.value.type == "LinkedInNotReady"


def test_the_policy_section(tmp_path):
    pol = Policy.from_dict({"linkedin": {"name": "Ada", "version": "202612"}}, base=str(tmp_path))
    assert pol.linkedin.version == "202612" and "as Ada" in pol.describe()
    assert Policy.from_dict({}, base=str(tmp_path)).linkedin is None
    for bad in ({"version": "2026-09"}, {"api_url": "https://api.linkedin.example"}, {"token": "x"}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"linkedin": bad}, base=str(tmp_path))


def test_every_post_waits_for_approval_whatever_the_policy(tmp_path, api, signed_in):
    assert "linkedin.post" in ALWAYS_APPROVED
    pol = Policy.from_dict({"permissions": {"linkedin.post": ["*"]}, "approvals": {"effects": []},
                            "linkedin": {"api_url": api.url}}, base=str(tmp_path))
    assert pol.needs_approval("linkedin.post", "external")
    assert "approval" in pol.approval_reason("linkedin.post")
    source = """workflow share {
  input { text: String }
  permissions { linkedin.post: ["*"] }
  step posted { use linkedin.post  text: input.text }
  output { url = posted.url }
}"""
    result = check_source(source, REG)
    assert result.ok
    doc = lower(result, source, "share.ael")
    hub, _ = signed_in()

    def run(approver):
        bindings = Bindings()
        bindings.bind_contracts(doc["capabilities"])
        opts = RunOptions(policy=pol, approver=approver, workdir=str(tmp_path))
        return asyncio.run(Runtime(doc, bindings, opts).run("share", {"text": "Hello"}))

    asked = []
    refused = run(lambda request: asked.append(request) or False)
    assert refused.status == "failed" and refused.error["type"] == "ApprovalDenied" and not api.requests
    assert asked[0]["args"]["text"] == "Hello"  # the person sees the exact text
    done = run(lambda request: True)
    assert done.status == "succeeded" and done.outputs["url"].endswith("urn:li:share:7001/")


def test_the_capability_uses_the_policy_and_the_installed_hub(tmp_path, api, signed_in):
    pol = Policy.from_dict({"linkedin": {"api_url": api.url}}, base=str(tmp_path))
    signed_in()
    ctx = CallContext("run-1", "posted", "linkedin.post@1.0.0", 0, policy=pol)
    assert social.post({"text": "Hi", "visibility": None}, ctx)["id"] == "urn:li:share:7001"
