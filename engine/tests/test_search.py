"""web.search: providers, keys, grants, the policy table, errors, and the key kept out of every message."""
import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest

from ael import search, web
from ael.capabilities import Registry
from ael.checker import check_source
from ael.ir import lower
from ael.policy import Policy, PolicyError
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.errors import CapabilityError, PermissionDenied

REG = Registry.default()
KEY = "BSA-test-key-0123456789"
EXAMPLES = Path(__file__).resolve().parent.parent / "examples"


class Provider:
    """A local search API: answers every GET with `status`, `body` and `headers`, and records each request."""

    def __init__(self):
        self.status, self.body, self.headers = 200, {}, {}
        self.requests = []
        api = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                parts = urlsplit(self.path)
                api.requests.append({"path": parts.path, "query": parse_qs(parts.query),
                                     "headers": {k.lower(): v for k, v in self.headers.items()}})
                body = api.body if isinstance(api.body, bytes) else json.dumps(api.body).encode()
                self.send_response(api.status)
                self.send_header("Content-Type", "application/json")
                for k, v in api.headers.items():
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def api():
    p = Provider()
    yield p
    p.close()


@pytest.fixture(autouse=True)
def fresh_pacer():
    web.PACER.reset()


@pytest.fixture
def local_endpoints(api, monkeypatch):
    """Brave and Mojeek at the local API instead of their real hosts."""
    monkeypatch.setitem(search.PROVIDERS, "brave", search.Provider("brave", "Brave Search API",
                                                                   api.url + "/res/v1/web/search", "AEL_KEY_BRAVE"))
    monkeypatch.setitem(search.PROVIDERS, "mojeek", search.Provider("mojeek", "Mojeek Search API",
                                                                    api.url + "/search", "AEL_KEY_MOJEEK"))


def config(**table):
    return web.WebConfig(allow_private=True, min_interval_ms=0,
                         search=search.SearchConfig.from_dict(table, "test"))


def run(cfg, query="cats purring", count=None, env=None, allowed=lambda url: True, log=None):
    events = [] if log is None else log
    out = search.search(query, count, cfg, allowed, log=lambda what, **kw: events.append((what, kw)),
                        env={"AEL_KEY_BRAVE": KEY, "AEL_KEY_MOJEEK": KEY} if env is None else env)
    return out


BRAVE = {"web": {"results": [
    {"title": "Why <strong>cats</strong> purr", "url": "https://example.org/purr", "description": "Cats purr &amp; more.",
     "page_age": "2026-11-02T10:00:00"},
    {"title": "Duplicate", "url": "https://example.org/purr", "description": "again"},
    {"title": "A script", "url": "javascript:alert(1)", "description": "not a page"},
    {"title": "", "url": "http://example.net/x", "description": "  spaced\n  out  "},
]}}


# ------------------------------------------------------------------ providers


def test_brave_request_and_results(api, local_endpoints):
    api.body = BRAVE
    events = []
    out = run(config(provider="brave"), count=5, log=events)
    assert out == {"query": "cats purring", "provider": "brave", "results": [
        {"title": "Why cats purr", "url": "https://example.org/purr", "snippet": "Cats purr & more.",
         "published": "2026-11-02T10:00:00"},
        {"title": "http://example.net/x", "url": "http://example.net/x", "snippet": "spaced out", "published": None},
    ]}
    sent = api.requests[0]
    assert sent["path"] == "/res/v1/web/search"
    assert sent["query"] == {"q": ["cats purring"], "count": ["5"], "safesearch": ["moderate"],
                             "text_decorations": ["false"]}
    assert sent["headers"]["x-subscription-token"] == KEY and sent["headers"]["accept"] == "application/json"
    assert sent["headers"]["user-agent"] == web.USER_AGENT
    assert events == [("searched", {"provider": "brave", "status": 200, "results": 2, "waited_ms": 0})]
    assert KEY not in json.dumps(events)


def test_mojeek_request_and_results(api, local_endpoints):
    api.body = {"response": {"status": "OK", "head": {}, "results": [
        {"url": "https://example.org/a", "title": "A", "desc": "first", "score": 1.2, "pdate": 1767225600},
        {"url": "https://example.org/b", "title": "B", "desc": "second"}]}}
    out = run(config(provider="mojeek", safesearch="off"), count=1)
    assert out["results"] == [{"title": "A", "url": "https://example.org/a", "snippet": "first",
                               "published": "2026-01-01"}]
    assert api.requests[0]["query"] == {"q": ["cats purring"], "t": ["1"], "fmt": ["json"], "safe": ["0"],
                                        "api_key": [KEY]}


def test_mojeek_error_status(api, local_endpoints):
    api.body = {"response": {"status": "ERROR: Daily Limit Reached"}}
    with pytest.raises(CapabilityError) as e:
        run(config(provider="mojeek"))
    assert e.value.type == "SearchLimited" and not e.value.retryable and KEY not in e.value.message
    api.body = {"response": {"status": "ERROR: Something else"}}
    with pytest.raises(CapabilityError) as e:
        run(config(provider="mojeek"))
    assert e.value.type == "SearchFailed"


def test_searxng_request_and_results(api):
    api.body = {"query": "x", "results": [
        {"url": "https://example.org/s", "title": "S", "content": "from SearXNG", "engine": "wikipedia",
         "publishedDate": None}]}
    out = run(config(provider="searxng", url=api.url + "/", safesearch="strict"), env={})
    assert out["provider"] == "searxng" and out["results"][0]["snippet"] == "from SearXNG"
    assert api.requests[0]["path"] == "/search"
    assert api.requests[0]["query"] == {"q": ["cats purring"], "format": ["json"], "pageno": ["1"],
                                        "safesearch": ["2"]}


def test_searxng_on_this_machine_even_when_private_addresses_are_refused(api):
    cfg = web.WebConfig(min_interval_ms=0, search=search.SearchConfig.from_dict(
        {"provider": "searxng", "url": api.url}, "test"))
    assert not cfg.allow_private
    api.body = {"results": []}
    assert run(cfg)["results"] == []


def test_brave_refuses_private_addresses_unless_the_policy_allows_them(api, local_endpoints):
    cfg = web.WebConfig(min_interval_ms=0, search=search.SearchConfig.from_dict({"provider": "brave"}, "test"))
    with pytest.raises(PermissionDenied) as e:
        run(cfg)
    assert e.value.type == "PrivateAddressRefused" and api.requests == []


# ------------------------------------------------------------------ refusals and errors


def test_no_provider_no_key_bad_input():
    with pytest.raises(CapabilityError) as e:
        search.search("x", None, web.WebConfig(), lambda url: True)
    assert e.value.type == "SearchNotConfigured" and "Settings" in e.value.message
    with pytest.raises(CapabilityError) as e:
        run(config(provider="brave"), env={})
    assert e.value.type == "SearchNotConfigured" and "$AEL_KEY_BRAVE" in e.value.message
    with pytest.raises(CapabilityError) as e:
        run(config(provider="brave"), env={"AEL_KEY_BRAVE": "two words"})
    assert e.value.type == "SearchNotConfigured" and "two words" not in e.value.message
    for query, count in (("   ", None), ("x" * 401, None), ("x", 0), ("x", 21), ("x", True), (3, None)):
        with pytest.raises(CapabilityError) as e:
            run(config(provider="brave"), query=query, count=count)
        assert e.value.type == "InputError"


def test_the_grant_must_cover_the_endpoint(api, local_endpoints):
    seen = []
    with pytest.raises(PermissionDenied) as e:
        run(config(provider="brave"), allowed=lambda url: seen.append(url) or False)
    assert seen == [api.url + "/res/v1/web/search"] and api.requests == []
    assert "web.search needs a grant covering" in e.value.message


@pytest.mark.parametrize("status,body,kind,retryable,said", [
    (422, {"error": {"code": "SUBSCRIPTION_TOKEN_INVALID", "detail": "The provided API key is invalid."}},
     "SearchRefused", False, "refused the key in $AEL_KEY_BRAVE"),
    (404, {"error": {"code": "SUBSCRIPTION_NOT_FOUND", "detail": "No plan found."}}, "SearchRefused", False,
     "No plan found."),
    (429, {"error": {"code": "RATE_LIMITED"}}, "SearchLimited", True, "too many searches"),
    (429, {"error": {"code": "QUOTA_LIMITED"}}, "SearchLimited", False, "quota is used up"),
    (502, b"bad gateway", "SearchFailed", True, "HTTP 502"),
    (200, b"<html>not json</html>", "SearchFailed", False, "did not answer with JSON"),
])
def test_brave_errors(api, local_endpoints, status, body, kind, retryable, said):
    api.status, api.body = status, body
    with pytest.raises(CapabilityError) as e:
        run(config(provider="brave"))
    assert (e.value.type, e.value.retryable) == (kind, retryable)
    assert said in e.value.message and KEY not in e.value.message


def test_searxng_hints(api):
    cfg = config(provider="searxng", url=api.url)
    api.status, api.body = 403, b"Forbidden"
    with pytest.raises(CapabilityError) as e:
        run(cfg)
    assert e.value.type == "SearchRefused" and "search.formats" in e.value.message
    api.status, api.headers = 302, {"Location": "https://search.example.org/search"}
    with pytest.raises(CapabilityError) as e:
        run(cfg)
    assert "redirects to" in e.value.message and "https://search.example.org/search" in e.value.message


def test_an_answer_over_the_byte_limit(api, local_endpoints):
    api.body = BRAVE
    cfg = web.WebConfig(allow_private=True, min_interval_ms=0, max_bytes=50,
                        search=search.SearchConfig.from_dict({"provider": "brave"}, "test"))
    with pytest.raises(CapabilityError) as e:
        run(cfg)
    assert e.value.type == "SearchFailed" and "web.max_bytes" in e.value.message


def test_the_mojeek_key_stays_out_of_a_connection_error(monkeypatch):
    with socket.socket() as s:  # a port nothing listens on
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    monkeypatch.setitem(search.PROVIDERS, "mojeek", search.Provider("mojeek", "Mojeek Search API",
                                                                    f"http://127.0.0.1:{port}/search",
                                                                    "AEL_KEY_MOJEEK"))
    with pytest.raises(CapabilityError) as e:
        run(config(provider="mojeek"))
    assert e.value.type == "FetchFailed" and KEY not in e.value.message
    assert f"http://127.0.0.1:{port}/search" in e.value.message


def test_plain_http_only_to_this_machine_or_a_private_network(monkeypatch):
    cfg = web.WebConfig(min_interval_ms=0, search=search.SearchConfig.from_dict(
        {"provider": "searxng", "url": "http://search.example.org"}, "test"))
    monkeypatch.setattr(search, "_local", lambda host, port: False)
    with pytest.raises(PermissionDenied) as e:
        run(cfg)
    assert e.value.type == "InsecureSearchURL"


# ------------------------------------------------------------------ the policy


def test_the_policy_table():
    p = Policy.from_dict({"permissions": {"web.search": ["api.search.brave.com"]},
                          "web": {"search": {"provider": "brave"}}}, base="/")
    assert p.web.search == search.SearchConfig("brave", None, "AEL_KEY_BRAVE", "moderate")
    assert "Brave Search API at https://api.search.brave.com/res/v1/web/search, key in $AEL_KEY_BRAVE" in p.describe()
    assert "leaves this machine" in p.describe()
    p = Policy.from_dict({"permissions": {"web.search": ["*"]}}, base="/")
    assert "no provider" in p.describe()
    p = Policy.from_dict({"web": {"search": {"provider": "searxng", "url": "https://search.example.org/"}}}, base="/")
    assert p.web.search.endpoint() == "https://search.example.org/search"
    for bad in ({"provider": "google"}, {"provider": "searxng"}, {"provider": "searxng", "url": "ftp://x"},
                {"provider": "searxng", "url": "https://u:p@search.example.org"},
                {"provider": "searxng", "url": "https://search.example.org/?q=1"},
                {"provider": "searxng", "url": "https://s.example.org", "key_env": "AEL_KEY_X"},
                {"provider": "brave", "url": "https://elsewhere.example.org"},
                {"provider": "brave", "key_env": "not a name"}, {"provider": "brave", "safesearch": "maybe"},
                {"provider": "brave", "engines": ["x"]}, "brave"):
        with pytest.raises(PolicyError):
            Policy.from_dict({"web": {"search": bad}}, base="/")


SRC = """
workflow find {
  input { query: String }
  permissions { web.search: ["*"] }
  step found { use web.search  query: input.query  count: 3 }
  output { first = found.results[0].url  provider = found.provider }
}
"""


def run_workflow(api, grants):
    result = check_source(SRC, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, SRC)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {"web.search": grants},
                               "web": {"min_interval": "0s", "search": {"provider": "searxng", "url": api.url}}},
                              base="/", source="test")
    return Runtime(doc, b, RunOptions(policy=policy)).run_sync("find", {"query": "lisbon tiles"})


def test_a_workflow_searches_under_the_policy(api):
    api.body = {"results": [{"url": "https://example.org/tiles", "title": "Tiles", "content": "azulejos"}]}
    r = run_workflow(api, ["*"])
    assert r.ok, r.error
    assert r.outputs == {"first": "https://example.org/tiles", "provider": "searxng"}
    r = run_workflow(api, ["https://other.example.org"])  # granted, but not for this provider's endpoint
    assert r.error["type"] == "PermissionDenied" and len(api.requests) == 1
    r = run_workflow(api, [])
    assert r.error["type"] == "PermissionDenied" and len(api.requests) == 1


def test_the_web_answer_example_with_mocks(tmp_path, capsys):
    from ael.cli import main

    policy = tmp_path / "ael.toml"
    policy.write_text('[permissions]\n"web.search" = ["*"]\n"web.fetch" = ["*"]\n')
    example, mocks = str(EXAMPLES / "web_answer.ael"), str(EXAMPLES / "mocks" / "web_answer.json")
    assert main(["run", example, "-i", "question=Why do cats purr?", "--mock", mocks, "-q",
                 "--policy", str(policy)]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["source"] == "https://example.org/purr" and "purr" in out["answer"]


# ------------------------------------------------------------------ results are not kept


WAITS = """
workflow find_then_save {
  input { query: String  out: Path }
  permissions { web.search: ["*"]  filesystem.write: [input.out] }
  step found { use web.search  query: input.query  count: 1 }
  step saved { use filesystem.write  path: input.out  content: found.results[0].title  overwrite: true }
  output { title = found.results[0].title }
}
"""


def test_the_run_record_does_not_keep_search_results(api, tmp_path):
    import asyncio

    from ael.runtime import replay, resume
    from ael.store import SQLiteStore

    api.body = {"results": [{"url": "https://example.org/tiles", "title": "Lisbon tiles", "content": "azulejos"}]}
    result = check_source(WAITS, REG)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, WAITS)
    assert doc["capabilities"][doc["workflows"]["find_then_save"]["graph"]["nodes"][0]["call"]["ref"]]["keep_result"] is False
    store = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    out = tmp_path / "title.txt"
    policy = Policy.from_dict({"permissions": {"web.search": ["*"], "filesystem.write": [str(tmp_path)]},
                               "approvals": {"capabilities": ["filesystem.write"]},
                               "web": {"min_interval": "0s", "search": {"provider": "searxng", "url": api.url}}},
                              base=str(tmp_path), source="test")

    def options():
        b = Bindings()
        b.bind_contracts(doc["capabilities"])
        return b, RunOptions(store=store, policy=policy, workdir=str(tmp_path))

    b, o = options()
    first = Runtime(doc, b, o).run_sync("find_then_save", {"query": "tiles", "out": str(out)})
    assert first.status == "waiting" and len(api.requests) == 1
    nodes = {n["path"]: n for n in store.nodes(first.run_id)}
    assert nodes["found"]["state"] == "SUCCEEDED" and nodes["found"]["result"] is None  # not stored
    # what the workflow passes on (the title, in the next step's arguments) is the workflow's; the results
    # themselves are not kept: the snippet it did not use is nowhere in the record
    record = json.dumps(store.nodes(first.run_id)) + json.dumps(store.events(first.run_id)) + \
        json.dumps(store.approvals(first.run_id)) + json.dumps(store.get_run(first.run_id))
    assert "azulejos" not in record and "Lisbon tiles" in record
    assert store.decide(first.run_id, "saved", True, "tester")
    b, o = options()
    done = asyncio.run(resume(store, first.run_id, b, o))
    assert done.ok and done.outputs == {"title": "Lisbon tiles"} and out.read_text() == "Lisbon tiles"
    assert len(api.requests) == 2  # resuming searched again
    report = asyncio.run(replay(store, first.run_id))
    assert not report.matches and report.result.error["type"] == "ReplayDiverged"
    assert "does not keep what web.search" in report.result.error["message"] and len(api.requests) == 2
    store.close()


def test_keep_result_false_is_only_for_reads():
    from ael.capabilities.contract import ManifestError, parse_manifest

    base = {"manifest_version": 1, "capabilities": [{"name": "x.y", "version": "1.0.0", "input": {}, "output": "String",
                                                     "effect": "write", "permissions": [{"scope": "x.y"}],
                                                     "keep_result": False, "implementation": "m:f"}]}
    with pytest.raises(ManifestError, match="keep_result"):
        parse_manifest(base, "test", {})
