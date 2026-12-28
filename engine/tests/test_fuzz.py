"""Fuzz tests (plan M10, "IPC and engine-API fuzzing"; SECURITY.md): inputs Hypothesis makes up, against
the local HTTP API `ael serve` gives the desktop app, the AEL parser and checker, the policy loader and the
IR validator.

What must hold, whatever arrives:
- the API answers every request without a token, or with a wrong one, with 401, on every route;
- with the app's token, malformed paths and bodies get a 4xx with an error code, never a 500, and the
  server keeps answering;
- only a loopback Host with the server's port is accepted (DNS rebinding), and no Origin but the allowed one;
- the parser, the checker and the compiler turn any text into diagnostics, the policy loader any TOML into a
  policy or a PolicyError, and the IR validator any JSON into a list of problems: no other exception.
"""
from __future__ import annotations

import json
import os
import threading
import time
import tomllib
import urllib.parse

import pytest

pytest.importorskip("hypothesis")  # the test extra
pytest.importorskip("starlette")  # the serve extra
from hypothesis import HealthCheck, given, settings, strategies as st  # noqa: E402

from ael.capabilities import Registry  # noqa: E402
from ael.ir import validate  # noqa: E402
from ael.parser import parse  # noqa: E402
from ael.policy import Policy, PolicyError  # noqa: E402
from ael.serve import Profile, Tokens, build_app  # noqa: E402
from ael.serve.app import compile_source  # noqa: E402
from ael.serve.server import bind, make_server  # noqa: E402
from ael.store import open_store  # noqa: E402

from test_serve import Client  # noqa: E402

# AEL_FUZZ_EXAMPLES=5000 for a deeper run than CI's (each example of the API tests is an HTTP request)
EXAMPLES = int(os.environ.get("AEL_FUZZ_EXAMPLES", "150"))
FUZZ = settings(max_examples=EXAMPLES, deadline=None, suppress_health_check=[HealthCheck.too_slow])
PARSERS = settings(max_examples=max(EXAMPLES, 400), deadline=None)


@pytest.fixture(scope="module")
def api(tmp_path_factory):
    """One server for the whole module (Hypothesis runs many examples against it)."""
    tokens = Tokens.generate()
    profile = Profile.open(tmp_path_factory.mktemp("fuzz") / "data")
    store = open_store(profile.store_url)
    app = build_app(profile, store, tokens, allow_origins=("app://ael",))
    sock = bind("127.0.0.1", 0)
    server = make_server(app)
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
        time.sleep(0.01)
    client = Client(sock.getsockname()[1], tokens, profile, app.manager)
    client.routes = [(m, r.path) for r in app.app.routes for m in sorted(r.methods or []) if m != "HEAD"]
    yield client
    server.should_exit = True
    thread.join(20)
    sock.close()
    store.close()


# Long polls (the app's job queues) and streams wait for work by design; they get the auth checks only.
WAITS = {"/v1/browser/jobs", "/v1/browsing/jobs", "/v1/computer/jobs", "/v1/accounts/jobs", "/v1/desktop/jobs", "/v1/runs/{run_id}/events",
         "/v1/draft"}

segment = st.one_of(
    st.text(alphabet=st.characters(codec="utf-8", exclude_categories=("Cs",)), min_size=1, max_size=40),
    st.sampled_from(["..", "../..", "%2e%2e", "..%2f..%2fetc%2fpasswd", ".", "~", "con", "aux.txt", "a" * 300,
                     "%00", "\\..\\..", "/etc/passwd", "C:\\Windows", "r_0000000000000000"]),
)


def fill(path: str, values: list[str]) -> str:
    """The route's path with each {param} replaced by a value, URL-quoted (a slash stays where the route allows)."""
    out, i = [], 0
    for part in path.split("/"):
        if part.startswith("{") and part.endswith("}"):
            raw = values[i % len(values)]
            i += 1
            out.append(urllib.parse.quote(raw, safe="/" if ":path" in part else ""))
        else:
            out.append(part)
    return "/".join(out)


json_value = st.recursive(
    st.none() | st.booleans() | st.integers(-2**63, 2**63) | st.floats(allow_nan=False) | st.text(max_size=50),
    lambda inner: st.lists(inner, max_size=5) | st.dictionaries(st.text(max_size=20), inner, max_size=5),
    max_leaves=20,
)
body = st.one_of(
    st.none(),
    json_value.map(lambda v: json.dumps(v).encode()),
    st.binary(max_size=200),
    st.sampled_from([b"{", b"[]", b"null", b'{"source": 1}', b'{"__proto__": {}}', b"\xff\xfe", b'{"a":' * 50]),
)


@FUZZ
@given(data=st.data())
def test_every_route_needs_the_token(api, data):
    method, path = data.draw(st.sampled_from(api.routes))
    url = fill(path, data.draw(st.lists(segment, min_size=1, max_size=3)))
    wrong = data.draw(st.one_of(
        st.none(),
        st.text(alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_", min_size=1, max_size=60),
        st.just(api.tokens.presence),
    ))
    headers = {"Authorization": f"Bearer {wrong}"} if wrong is not None else None
    status, response_headers, answer = api.request(method, url, token=None, headers=headers, raw=data.draw(body))
    assert status == 401, (method, url, status, answer)
    assert answer["error"]["code"] == "unauthorized" and response_headers["www-authenticate"].startswith("Bearer")


@FUZZ
@given(data=st.data())
def test_malformed_requests_never_break_the_server(api, data):
    method, path = data.draw(st.sampled_from([r for r in api.routes if r[1] not in WAITS]))
    url = fill(path, data.draw(st.lists(segment, min_size=1, max_size=3)))
    if data.draw(st.booleans()):
        url += "?" + urllib.parse.urlencode(data.draw(st.dictionaries(st.text(max_size=10), st.text(max_size=20), max_size=3)))
    status, _, answer = api.request(method, url, raw=data.draw(body))
    assert status != 500 and status < 600, (method, url, status, answer)
    if status >= 400:
        assert isinstance(answer, dict) and isinstance(answer["error"]["code"], str), (method, url, status, answer)


def test_the_server_still_answers_after_the_fuzzing(api):
    assert api.get("/v1/health")[0] == 200


host = st.one_of(
    st.text(alphabet=st.characters(min_codepoint=33, max_codepoint=126), max_size=40),
    st.sampled_from(["localhost", "127.0.0.1", "[::1]", "127.0.0.2:{port}", "localhost.:{port}", "LOCALHOST:{port}x",
                     "127.0.0.1:{port}@evil.example", "evil.example#127.0.0.1:{port}", "127.0.0.1:0{port}",
                     "127.1:{port}", "2130706433:{port}", "[::ffff:7f00:1]:{port}", "0x7f.0.0.1:{port}"]),
)
LOOPBACK = {"127.0.0.1", "localhost", "[::1]"}


@FUZZ
@given(value=host)
def test_only_a_loopback_host_with_this_port_is_accepted(api, value):
    value = value.replace("{port}", str(api.port))
    status, _, answer = api.get("/v1/health", host=value)
    name, sep, port = value.rpartition(":")
    accepted = sep == ":" and port == str(api.port) and name.lower() in LOOPBACK
    assert (status == 200) == accepted, (value, status, answer)
    if not accepted:
        assert status in (400, 403)


@FUZZ
@given(origin=st.one_of(st.text(alphabet=st.characters(min_codepoint=33, max_codepoint=126), max_size=40),
                        st.sampled_from(["app://ael.evil", "app://ael:1", "APP://AEL", "app://ael/", "null",
                                         "http://127.0.0.1", "app://evil"])))
def test_no_origin_but_the_allowed_one(api, origin):
    status, headers, _ = api.get("/v1/health", headers={"Origin": origin})
    # trailing slashes are dropped before the comparison: "app://ael/" names the same origin
    assert (status == 200) == (origin.rstrip("/") == "app://ael"), (origin, status)
    assert not any(k.startswith("access-control-") for k in headers)


# ------------------------------------------------------------------ parsers

REGISTRY = Registry.default()
WORDS = ["workflow", "agent", "step", "use", "input", "output", "permissions", "if", "else", "for", "in", "let",
         "approve", "{", "}", "(", ")", "[", "]", ":", ",", "=", ".", "\"", '"""', "${", "//", "/*", "*/", "\n",
         "filesystem.read", "x", "String", "List<String>", "1", "true", "null", "->", "?", "!", "@", "#", "\\"]
source = st.one_of(
    st.text(max_size=300),
    st.lists(st.sampled_from(WORDS), max_size=80).map(" ".join),
)


@PARSERS
@given(text=source)
def test_the_parser_and_checker_turn_any_text_into_diagnostics(text):
    module, diags = parse(text)
    assert all(isinstance(d.to_dict(), dict) for d in diags.sorted())
    doc, items = compile_source(text, REGISTRY)
    assert (doc is None) == any(i.get("severity") == "error" for i in items)
    if doc is not None:
        # a module with no workflow (types or agents only) compiles; the runtime then refuses to run it
        assert validate(doc) in ([], ["the IR has no workflows"])


toml_value = st.recursive(
    st.booleans() | st.integers(-1000, 10**9) | st.text(max_size=30) | st.floats(allow_nan=False, allow_infinity=False),
    lambda inner: st.lists(inner, max_size=4) | st.dictionaries(st.text(min_size=1, max_size=15), inner, max_size=4),
    max_leaves=15,
)
SECTIONS = ["permissions", "approvals", "limits", "resources", "models", "sandbox", "web", "mcp", "browser", "terminal",
            "workspace", "memory", "computer", "accounts", "mail", "keys", "triggers", "webhooks", "linkedin", "packs"]


@PARSERS
@given(data=st.dictionaries(st.sampled_from(SECTIONS) | st.text(max_size=10), toml_value, max_size=4))
def test_the_policy_loader_gives_a_policy_or_a_policy_error(tmp_path_factory, data):
    try:
        Policy.from_dict(data, base=str(tmp_path_factory.getbasetemp()), source="fuzz.toml")
    except PolicyError:
        pass


@PARSERS
@given(text=st.text(max_size=200))
def test_policy_files_that_are_not_toml_give_a_policy_error(tmp_path_factory, text):
    path = tmp_path_factory.mktemp("policy") / "ael.toml"
    path.write_text(text, encoding="utf-8")
    try:
        tomllib.loads(path.read_text(encoding="utf-8"))  # as the loader reads it (newlines translated)
    except tomllib.TOMLDecodeError:
        with pytest.raises(PolicyError):
            Policy.load(path)
        return
    try:
        Policy.load(path)
    except PolicyError:
        pass


ir_like = st.fixed_dictionaries(
    {"version": st.sampled_from(["ael-ir/1", "ael-ir/3", None])},
    optional={"workflows": st.dictionaries(st.text(max_size=8), json_value, max_size=3), "capabilities": json_value},
)


@PARSERS
@given(doc=st.one_of(json_value, ir_like))
def test_the_ir_validator_lists_problems_for_any_json(doc):
    problems = validate(doc)
    assert isinstance(problems, list) and all(isinstance(p, str) for p in problems)
