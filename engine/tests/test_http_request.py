"""http.request: methods, bodies, redirects, API keys from [keys], errors (docs/decisions/0014, item 1)."""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from ael import httpapi, keys, web
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.policy import Policy, PolicyError
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.errors import CapabilityError, PermissionDenied

REG = Registry.default()
CONFIG = web.WebConfig(allow_private=True, min_interval_ms=0)
SECRET = "sk-test-0123456789"


class Api:
    """A local API: routes[(method, path)] = (status, headers, body); every request is kept."""

    def __init__(self):
        self.routes, self.seen = {}, []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                api.seen.append({"method": self.command, "path": self.path, "headers": self.headers,
                                 "body": body})
                route = self.path.split("?")[0]
                status, headers, out = api.routes.get((self.command, route), (404, {}, b'{"error": "none"}'))
                out = out.encode() if isinstance(out, str) else out
                self.send_response(status)
                headers = {"Content-Type": "application/json", **headers}
                for k, v in headers.items():
                    for one in v if isinstance(v, list) else [v]:
                        self.send_header(k, one)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(out)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = answer

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.host = f"127.0.0.1:{self.httpd.server_address[1]}"
        self.url = f"http://{self.host}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def route(self, method, path, body="{}", status=200, **headers):
        self.routes[(method, path)] = (status, {k.replace("_", "-"): v for k, v in headers.items()}, body)

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def api():
    a = Api()
    yield a
    a.close()


@pytest.fixture
def other():
    a = Api()
    yield a
    a.close()


def call(args, keyring=None, allowed=lambda url: True, config=CONFIG, log=None):
    return httpapi.call(args, config, keyring or {}, allowed, log=log or (lambda *a, **k: None))


def test_get_with_a_query_and_headers(api):
    api.route("GET", "/items", '{"items": [1, 2]}', Set_Cookie=["a=1", "b=2"], X_Total="2")
    r = call({"url": api.url + "/items?page=1", "query": {"q": "a b", "all": "yes"}, "headers": {"X-Trace": "t1"}})
    assert r["status"] == 200 and r["json"] == {"items": [1, 2]} and r["text"] == '{"items": [1, 2]}'
    assert r["content_type"] == "application/json" and r["bytes"] == 17 and not r["truncated"]
    assert r["headers"]["x-total"] == "2" and "set-cookie" not in r["headers"]
    assert r["url"] == api.url + "/items"  # the final URL, without its query
    seen = api.seen[-1]
    assert seen["path"] == "/items?page=1&q=a+b&all=yes" and seen["headers"]["X-Trace"] == "t1"
    assert seen["headers"]["Accept"].startswith("application/json") and seen["headers"]["User-Agent"] == web.USER_AGENT


def test_bodies(api):
    api.route("POST", "/things", '{"id": 7}', status=201)
    r = call({"url": api.url + "/things", "method": "post", "json": {"name": "Ada", "tags": ["x"]}})
    assert r["status"] == 201 and r["json"] == {"id": 7}
    assert json.loads(api.seen[-1]["body"]) == {"name": "Ada", "tags": ["x"]}
    assert api.seen[-1]["headers"]["Content-Type"] == "application/json"
    api.route("PUT", "/things", "")
    call({"url": api.url + "/things", "method": "PUT", "form": {"a": "1", "b": "x y"}})
    assert api.seen[-1]["body"] == b"a=1&b=x+y"
    assert api.seen[-1]["headers"]["Content-Type"] == "application/x-www-form-urlencoded"
    api.route("PATCH", "/things", "ok", Content_Type="text/plain")
    r = call({"url": api.url + "/things", "method": "PATCH", "body": "héllo",
              "headers": {"content-type": "text/markdown"}})
    assert r["text"] == "ok" and r["json"] is None
    assert api.seen[-1]["body"] == "héllo".encode() and api.seen[-1]["headers"]["Content-Type"] == "text/markdown"
    api.route("HEAD", "/things", "", X_Count="3")
    r = call({"url": api.url + "/things", "method": "HEAD"})
    assert r["status"] == 200 and r["text"] is None and r["headers"]["x-count"] == "3"
    api.route("DELETE", "/things", "", status=204)
    assert call({"url": api.url + "/things", "method": "DELETE"})["status"] == 204


@pytest.mark.parametrize("args, message", [
    ({"method": "TRACE"}, "method must be one of"),
    ({"method": "GET", "json": {}}, "a GET request has no body"),
    ({"method": "POST", "json": {}, "body": "x"}, "give one of json, form and body"),
    ({"method": "POST", "body": "x" * (httpapi.MAX_BODY + 1)}, "sends at most"),
    ({"headers": {"Host": "evil.example"}}, "cannot set the Host header"),
    ({"headers": {"Transfer-Encoding": "chunked"}}, "cannot set the Transfer-Encoding"),
    ({"headers": {"Proxy-Authorization": "x"}}, "cannot set the Proxy-Authorization"),
    ({"headers": {"X-A": "one\r\nX-B: two"}}, "one line of text"),
    ({"headers": {"Bad Name": "x"}}, "not an HTTP header name"),
    ({"headers": {"X-A": "1", "x-a": "2"}}, "given twice"),
    ({"url": "ftp://example.com/x"}, "http and https URLs only"),
    ({"url": "https://user:pw@example.com/x"}, "not in the URL"),
])
def test_bad_requests_are_refused_before_anything_is_sent(api, args, message):
    with pytest.raises(CapabilityError, match=message) as info:
        call({"url": api.url + "/x", **args})
    assert info.value.type == "InputError" and api.seen == []


def test_errors_fail_the_step_unless_asked_not_to(api):
    api.route("GET", "/missing", '{"error": "no such item"}', status=404)
    with pytest.raises(CapabilityError, match="HTTP 404: {\"error\": \"no such item\"}") as info:
        call({"url": api.url + "/missing"})
    assert info.value.type == "HTTPError" and info.value.retryable is False
    api.route("POST", "/busy", "", status=503)
    with pytest.raises(CapabilityError) as info:
        call({"url": api.url + "/busy", "method": "POST", "json": 1})
    assert info.value.retryable is False  # never retried: the call may have changed something
    r = call({"url": api.url + "/missing", "fail_on_error": False})
    assert r["status"] == 404 and r["json"] == {"error": "no such item"}


def test_the_answer_is_capped(api):
    api.route("GET", "/big", json.dumps({"x": "y" * 500}))
    r = call({"url": api.url + "/big", "max_bytes": 100})
    assert r["truncated"] and r["bytes"] == 100 and r["json"] is None and len(r["text"]) == 100
    r = call({"url": api.url + "/big", "max_bytes": 10 ** 9}, config=web.WebConfig(allow_private=True, max_bytes=50))
    assert r["bytes"] == 50


def test_private_addresses_are_refused_by_default(api):
    with pytest.raises(PermissionDenied, match="AEL refuses those"):
        call({"url": api.url + "/x"}, config=web.WebConfig())
    assert api.seen == []


def test_redirects(api, other):
    api.route("GET", "/old", "", status=301, Location="/new")
    api.route("GET", "/new", '{"ok": true}')
    r = call({"url": api.url + "/old"})
    assert r["json"] == {"ok": True} and r["url"] == api.url + "/new"
    api.route("GET", "/away", "", status=302, Location=other.url + "/there")
    with pytest.raises(PermissionDenied, match="redirects to .*which no web.request grant covers"):
        call({"url": api.url + "/away"}, allowed=lambda url: url.startswith(api.url))
    assert other.seen == []
    # another origin: the workflow's Authorization and Cookie stay behind
    other.route("GET", "/there", "{}")
    call({"url": api.url + "/away", "headers": {"Authorization": "Basic abc", "Cookie": "s=1", "X-Keep": "k"}})
    assert "Authorization" not in other.seen[-1]["headers"] and "Cookie" not in other.seen[-1]["headers"]
    assert other.seen[-1]["headers"]["X-Keep"] == "k"
    # only GET and HEAD follow redirects
    api.route("POST", "/old", "", status=307, Location="/new")
    r = call({"url": api.url + "/old", "method": "POST", "json": {}})
    assert r["status"] == 307 and r["headers"]["location"] == "/new" and api.seen[-1]["method"] == "POST"
    api.route("GET", "/loop", "", status=302, Location="/loop")
    with pytest.raises(CapabilityError, match="more than 5 redirects"):
        call({"url": api.url + "/loop"})


def keyring(*tables):
    return keys.parse_keys(dict(tables), "test")


def test_keys_are_added_by_the_engine(api, monkeypatch):
    monkeypatch.setenv("AEL_APIKEY_SERVICE", SECRET)
    ring = keyring(("service", {"urls": [api.host]}))
    api.route("GET", "/me", '{"me": "ada"}')
    lines = []
    r = call({"url": api.url + "/me?token=abc"}, ring, log=lambda event, **kw: lines.append((event, kw)))
    assert api.seen[-1]["headers"]["Authorization"] == f"Bearer {SECRET}"
    assert SECRET not in json.dumps(r)
    assert lines == [("requested", {"method": "GET", "url": api.url + "/me", "status": 200, "bytes": 13,
                                    "key": "service"})]  # no query, no key
    with pytest.raises(CapabilityError, match="the workflow cannot set it"):
        call({"url": api.url + "/me", "headers": {"authorization": "Bearer mine"}}, ring)
    # a key with its own header and no prefix
    monkeypatch.setenv("AEL_APIKEY_OTHER_ONE", "k2")
    ring = keyring(("other-one", {"urls": [f"http://{api.host}/v2"], "header": "X-Api-Key", "prefix": ""}))
    call({"url": api.url + "/me"}, ring)
    assert "X-Api-Key" not in api.seen[-1]["headers"]  # /me is not under /v2
    api.route("GET", "/v2/me", "{}")
    call({"url": api.url + "/v2/me"}, ring)
    assert api.seen[-1]["headers"]["X-Api-Key"] == "k2"


def test_choosing_a_key(api, monkeypatch):
    monkeypatch.setenv("AEL_APIKEY_A", "ka")
    monkeypatch.setenv("AEL_APIKEY_B", "kb")
    ring = keyring(("a", {"urls": [api.host]}), ("b", {"urls": [f"{api.host}/b"]}), ("c", {"urls": ["example.com"]}))
    api.route("GET", "/b/x", "{}")
    with pytest.raises(CapabilityError, match="keys a, b all cover this address: name one with `key`"):
        call({"url": api.url + "/b/x"}, ring)
    call({"url": api.url + "/b/x", "key": "b"}, ring)
    assert api.seen[-1]["headers"]["Authorization"] == "Bearer kb"
    with pytest.raises(PermissionDenied, match="the key 'c' may not be sent to this address"):
        call({"url": api.url + "/b/x", "key": "c"}, ring)
    with pytest.raises(CapabilityError, match="there is no key 'zz'"):
        call({"url": api.url + "/b/x", "key": "zz"}, ring)
    with pytest.raises(CapabilityError, match="Settings → API keys .*AEL_APIKEY_C") as info:
        call({"url": "https://example.com/", "key": "c"}, ring, config=web.WebConfig())
    assert info.value.type == "KeyMissing"


def test_a_key_goes_over_https_or_to_this_computer_only(monkeypatch):
    ring = keyring(("svc", {"urls": ["api.example.com", "localhost", "[::1]"]}))
    assert keys.pick(ring, "https://api.example.com/x", None).name == "svc"
    with pytest.raises(PermissionError, match="over https only"):
        keys.pick(ring, "http://api.example.com/x", None)
    assert keys.pick(ring, "http://localhost:8080/x", None) is None  # localhost:8080 is another host pattern
    ring = keyring(("svc", {"urls": ["localhost:8080", "127.0.0.1:9"]}))
    assert keys.pick(ring, "http://localhost:8080/x", None).name == "svc"
    assert keys.pick(ring, "http://127.0.0.1:9/x", None).name == "svc"


def test_a_redirect_takes_the_key_only_where_it_may_go(api, other, monkeypatch):
    monkeypatch.setenv("AEL_APIKEY_SVC", SECRET)
    ring = keyring(("svc", {"urls": [api.host]}))
    api.route("GET", "/dl", "", status=302, Location=other.url + "/file")
    other.route("GET", "/file", "data", Content_Type="text/plain")
    for named in (None, "svc"):
        r = call({"url": api.url + "/dl", "key": named}, ring)
        assert r["text"] == "data"
        assert api.seen[-1]["headers"]["Authorization"] == f"Bearer {SECRET}"
        assert "Authorization" not in other.seen[-1]["headers"]


def test_the_keys_policy_section(monkeypatch):
    p = Policy.from_dict({"keys": {"github": {"urls": ["https://api.github.com"]},
                                   "maps": {"urls": ["*.maps.example.com"], "header": "X-Goog-Api-Key",
                                            "prefix": ""}}}, base="/")
    assert p.keys["github"].env == "AEL_APIKEY_GITHUB" and p.keys["github"].header == "Authorization"
    assert p.keys["maps"].covers("https://tiles.maps.example.com/a")
    assert "key github: sent in Authorization to https://api.github.com (from $AEL_APIKEY_GITHUB)" in p.describe()
    assert not p.keys["maps"].covers("https://maps.example.com.evil.org/a")
    monkeypatch.delenv("AEL_APIKEY_GITHUB", raising=False)
    assert p.keys["github"].to_dict() == {"name": "github", "urls": ["https://api.github.com"],
                                          "header": "Authorization", "prefix": "Bearer ", "env": None, "set": False}
    for bad in ({"Bad": {"urls": ["a.com"]}}, {"x": {"urls": []}}, {"x": {"urls": ["*"]}},
                {"x": {"urls": ["*.com"]}}, {"x": {"urls": ["https://*/"]}}, {"x": {"urls": ["/path"]}},
                {"x": {"urls": ["a.com"], "header": "Host"}}, {"x": {"urls": ["a.com"], "header": "Cookie"}},
                {"x": {"urls": ["a.com"], "header": "Proxy-Authorization"}},
                {"x": {"urls": ["a.com"], "env": "PATH"}}, {"x": {"urls": ["a.com"], "env": "LD_PRELOAD"}},
                {"x": {"urls": ["a.com"], "env": "AEL_APIKEY_X"}}, {"x": {"urls": ["a.com"], "env": "lower"}},
                {"x": {"urls": ["a.com"], "env": "NODE_OPTIONS"}}, {"x": {"urls": ["a.com"], "env": "A B"}},
                {"x": {"urls": ["a.com"], "prefix": "a\nb"}}, {"x": {"urls": ["a.com"], "secret": "no"}},
                {"x": "a.com"}, []):
        with pytest.raises(PolicyError):
            Policy.from_dict({"keys": bad}, base="/")


SRC = """
workflow star {
  input { repo: String }
  permissions { web.request: ["API/repos"] }
  step answer {
    use http.request
      url: "API/repos/" + input.repo + "/star"
      method: "PUT"
      json: {starred: true}
  }
  output { status = answer.status  who = answer.json }
}
"""


def run_star(api, grants, approvals=False):
    src = SRC.replace("API", api.url)
    result = check_source(src, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, src)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {"web.request": grants},
                               "approvals": {"effects": ["external"] if approvals else []},
                               "keys": {"svc": {"urls": [api.host]}},
                               "web": {"allow_private": True}}, base="/", source="test")
    return Runtime(doc, b, RunOptions(policy=policy)).run_sync("star", {"repo": "ada/x"})


def test_a_workflow_calls_an_api_under_the_policy(api, monkeypatch):
    monkeypatch.setenv("AEL_APIKEY_SVC", SECRET)
    api.route("PUT", "/repos/ada/x/star", '{"by": "ada"}')
    r = run_star(api, [api.host])
    assert r.ok, r.error
    assert r.outputs == {"status": 200, "who": {"by": "ada"}}
    assert api.seen[-1]["headers"]["Authorization"] == f"Bearer {SECRET}"
    assert json.loads(api.seen[-1]["body"]) == {"starred": True}
    assert SECRET not in json.dumps(r.outputs, default=str) and SECRET not in repr(r.trace if hasattr(r, "trace")
                                                                                     else r)
    r = run_star(api, ["example.com"])  # the policy does not grant the URL
    assert r.error["type"] == "PermissionDenied" and len(api.seen) == 1


def test_http_request_needs_approval_by_default():
    p = Policy.from_dict({"permissions": {"web.request": ["api.example.com"]}}, base="/")
    assert p.needs_approval("http.request", REG.resolve("http.request").effect)
