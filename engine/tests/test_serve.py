"""`ael serve`: a real uvicorn server on a loopback port, driven with the standard library's http.client."""
from __future__ import annotations

import http.client
import json
import os
import threading
import time
from pathlib import Path

import pytest

pytest.importorskip("starlette")
pytest.importorskip("uvicorn")

from ael.cli import main  # noqa: E402
from ael.serve import Profile, Tokens, TokenError, build_app  # noqa: E402
from ael.serve.security import MAX_BODY_BYTES, read_launch_line, read_token_file, read_token_line  # noqa: E402
from ael.serve.server import bind, make_server  # noqa: E402
from ael.store import open_store  # noqa: E402

ROOT = Path(__file__).parent.parent
EXAMPLES = ROOT / "examples"
SUMMARIZE = (EXAMPLES / "summarize_documents.ael").read_text(encoding="utf-8")
SUMMARIZE_MOCKS = json.loads((EXAMPLES / "mocks" / "summarize_documents.json").read_text(encoding="utf-8"))

SAVE = """\
workflow save {
  input { text: String }
  permissions { filesystem.write: ["out"] }
  step saved {
    use filesystem.write
    path: "out/hello.txt"
    content: input.text
  }
  output { path = saved.path }
}
"""
# relative paths in a profile's policy are relative to the profile folder; runs work in ./work
SAVE_POLICY = """\
[permissions]
"filesystem.write" = ["./work/out"]

[approvals]
capabilities = ["filesystem.write"]
"""


class Client:
    def __init__(self, port: int, tokens: Tokens, profile: Profile, manager):
        self.port, self.tokens, self.profile, self.manager = port, tokens, profile, manager

    def request(self, method: str, path: str, body=None, *, token: str | None = "app", presence: bool = False,
                headers: dict | None = None, raw: bytes | None = None, host: str | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        hdrs = {"Host": f"127.0.0.1:{self.port}" if host is None else host}
        if token is not None:
            hdrs["Authorization"] = f"Bearer {getattr(self.tokens, token, token)}"
        if presence:
            hdrs["X-AEL-Presence"] = self.tokens.presence
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        if data is not None:
            hdrs["Content-Type"] = "application/json"
            hdrs["Content-Length"] = str(len(data))
        hdrs.update(headers or {})
        for k, v in hdrs.items():
            if v is not None:
                conn.putheader(k, v)
        conn.endheaders(data)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            decoded = json.loads(payload) if payload else None
        except json.JSONDecodeError:
            decoded = payload
        return resp.status, {k.lower(): v for k, v in resp.getheaders()}, decoded

    def get(self, path, **kw):
        return self.request("GET", path, **kw)

    def post(self, path, body=None, **kw):
        return self.request("POST", path, body if body is not None else {}, **kw)

    def events(self, run_id: str, *, after: str | None = None, last_event_id: str | None = None,
               stop=None, token: str = "app", timeout: float = 30) -> list[dict]:
        """Read the SSE stream until `end` (included, as {"event": "end", ...}) or until stop(event) is true."""
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        path = f"/v1/runs/{run_id}/events" + (f"?after={after}" if after else "")
        headers = {"Authorization": f"Bearer {getattr(self.tokens, token)}"}
        if last_event_id:
            headers["Last-Event-ID"] = last_event_id
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        assert resp.status == 200, resp.read()
        assert resp.getheader("content-type").startswith("text/event-stream")
        out: list[dict] = []
        fields: dict = {}
        try:
            while True:
                line = resp.readline().decode("utf-8")
                assert line, "the stream closed before its end event"
                line = line.rstrip("\r\n")
                if line.startswith(":"):
                    continue
                if line:
                    key, _, value = line.partition(": ")
                    fields[key] = value
                    continue
                if not fields:
                    continue
                data = json.loads(fields["data"])
                if fields.get("event") == "end":
                    out.append({"event": "end", **data})
                    return out
                data["_id"] = fields.get("id")
                out.append(data)
                fields = {}
                if stop is not None and stop(data):
                    return out
        finally:
            conn.close()

    def wait_status(self, run_id: str, *statuses: str, timeout: float = 20) -> dict:
        deadline = time.monotonic() + timeout
        while True:
            status, _, data = self.get(f"/v1/runs/{run_id}")
            assert status == 200, data
            if data["run"]["status"] in statuses and not data["active"]:
                return data
            assert time.monotonic() < deadline, f"run {run_id} is {data['run']['status']}"
            time.sleep(0.05)


@pytest.fixture
def serve(tmp_path):
    started = []

    def start(policy: str | None = None, allow_origins: tuple[str, ...] = ()) -> Client:
        tokens = Tokens.generate()
        profile = Profile.open(tmp_path / f"data{len(started)}")
        if policy is not None:
            profile.policy_path.write_text(policy, encoding="utf-8")
        store = open_store(profile.store_url)
        app = build_app(profile, store, tokens, allow_origins=allow_origins)
        sock = bind("127.0.0.1", 0)
        server = make_server(app)
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        deadline = time.monotonic() + 15
        while not server.started:
            assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
            time.sleep(0.01)
        started.append((server, thread, sock, store))
        return Client(sock.getsockname()[1], tokens, profile, app.manager)

    yield start
    for server, thread, sock, store in started:
        server.should_exit = True
        thread.join(20)
        sock.close()
        store.close()


@pytest.fixture
def client(serve):
    return serve()


# ------------------------------------------------------------------ tokens


def test_tokens_are_validated_and_never_shown(tmp_path):
    tokens = Tokens.generate()
    assert len({tokens.app, tokens.editor, tokens.presence}) == 3
    assert tokens.app not in repr(tokens) and "***" in repr(tokens)
    good = tokens.to_dict()
    assert Tokens.from_dict(good) == tokens
    for bad in ({**good, "app": "short"}, {**good, "editor": good["app"]}, {**good, "extra": "x" * 40},
                {"app": good["app"], "editor": good["editor"]}, {**good, "presence": "has space " + "x" * 40}, []):
        with pytest.raises(TokenError):
            Tokens.from_dict(bad)
    assert read_token_line(json.dumps(good).encode() + b"\n") == tokens
    with pytest.raises(TokenError):
        read_token_line(b"not json\n")
    assert tokens.role_of(tokens.app) == "app" and tokens.role_of(tokens.editor) == "editor"
    assert tokens.role_of(tokens.presence) is None and tokens.role_of("") is None
    assert tokens.is_presence(tokens.presence) and not tokens.is_presence(tokens.app)


def test_token_file_is_created_owner_only_and_reused(tmp_path):
    path = tmp_path / "tokens.json"
    first = read_token_file(path)
    assert read_token_file(path) == first
    if os.name == "posix":
        assert path.stat().st_mode & 0o777 == 0o600
        path.chmod(0o644)
        with pytest.raises(TokenError, match="readable by other users"):
            read_token_file(path)


# ------------------------------------------------------------------ the guard


def test_health_needs_a_valid_token(client):
    status, headers, data = client.get("/v1/health")
    assert status == 200 and data["version"] and data["ir_version"] == "ael-ir/2" and data["role"] == "app"
    assert client.get("/v1/health", token="editor")[2]["role"] == "editor"
    for token in (None, "x" * 43, client.tokens.presence):
        status, headers, data = client.get("/v1/health", token=token)
        assert status == 401 and data["error"]["code"] == "unauthorized"
        assert headers["www-authenticate"].startswith("Bearer")
    status, _, _ = client.get("/v1/health", token=None, headers={"Authorization": f"Basic {client.tokens.app}"})
    assert status == 401
    status, _, _ = client.get(f"/v1/health?token={client.tokens.app}", token=None)  # never from the URL
    assert status == 401


@pytest.mark.parametrize("host", ["evil.example", "evil.example:{port}", "127.0.0.1.evil.example:{port}",
                                  "127.0.0.1", "127.0.0.1:{other}", "localhost.:{port}", "0.0.0.0:{port}",
                                  "[::ffff:127.0.0.1]:{port}", ""])
def test_dns_rebinding_hosts_are_refused(client, host):
    value = host.format(port=client.port, other=client.port + 1 if client.port < 65535 else 1)
    status, _, data = client.get("/v1/health", host=value)
    assert status == 403 and data["error"]["code"] == "bad_host"


def test_missing_or_repeated_host_is_refused(client):
    conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=10)
    conn.putrequest("GET", "/v1/health", skip_host=True)
    conn.putheader("Host", f"127.0.0.1:{client.port}")
    conn.putheader("Host", "evil.example")
    conn.putheader("Authorization", f"Bearer {client.tokens.app}")
    conn.endheaders()
    assert conn.getresponse().status in (400, 403)  # h11 itself may refuse a repeated Host
    conn.close()


@pytest.mark.parametrize("name", ["127.0.0.1", "localhost", "LOCALHOST", "[::1]"])
def test_loopback_hosts_are_accepted(client, name):
    assert client.get("/v1/health", host=f"{name}:{client.port}")[0] == 200


def test_origins_are_refused_unless_allowed(serve):
    client = serve(allow_origins=("app://ael",))
    for origin in ("http://evil.example", "null", f"http://127.0.0.1:{client.port}", "app://ael.evil"):
        status, headers, data = client.get("/v1/health", headers={"Origin": origin})
        assert status == 403 and data["error"]["code"] == "bad_origin"
    status, headers, _ = client.get("/v1/health", headers={"Origin": "app://ael"})
    assert status == 200
    assert not any(k.startswith("access-control-") for k in headers)  # no CORS, ever
    assert headers["cache-control"] == "no-store" and headers["x-content-type-options"] == "nosniff"
    assert "server" not in headers


def test_preflight_gets_no_cors(client):
    status, headers, _ = client.request("OPTIONS", "/v1/runs", headers={"Origin": "http://evil.example",
                                                                         "Access-Control-Request-Method": "POST"})
    assert status == 403 and not any(k.startswith("access-control-") for k in headers)


def test_bodies_are_limited(client):
    status, _, data = client.post("/v1/check", raw=b"x" * (MAX_BODY_BYTES + 1))
    assert status == 413 and data["error"]["code"] == "too_large"
    status, _, data = client.post("/v1/check", raw=b"{not json")
    assert status == 400 and data["error"]["code"] == "bad_json"
    status, _, data = client.post("/v1/check", {"source": "", "nope": 1})
    assert status == 400 and data["error"]["code"] == "unknown_fields"
    status, _, data = client.post("/v1/check", {"source": None})
    assert status == 400 and data["error"]["code"] == "bad_field"
    status, _, data = client.post("/v1/check", {})
    assert status == 400 and data["error"]["code"] == "missing_fields"
    status, _, data = client.get("/v1/nothing-here")
    assert status == 404 and data["error"]["code"] == "not_found"


# ------------------------------------------------------------------ check, compile, capabilities


def test_check_matches_the_cli(client, tmp_path, capsys, monkeypatch):
    monkeypatch.chdir(tmp_path)  # no ael.toml here, as for the server's empty profile
    bad = tmp_path / "bad.ael"
    bad.write_text("workflow w {\n  step s { use filesystem.nope path: \"x\" }\n  output { o = s }\n}\n")
    for path in (EXAMPLES / "summarize_documents.ael", bad):
        main(["check", str(path), "--json"])
        expected = json.loads(capsys.readouterr().out)
        status, _, data = client.post("/v1/check", {"source": path.read_text(encoding="utf-8")}, token="editor")
        assert status == 200 and data == expected
    assert expected["ok"] is False and expected["diagnostics"]
    status, _, data = client.post("/v1/check", {"source": "workflow {", "syntax_only": True})
    assert status == 200 and data["ok"] is False


def test_compile_returns_ir_and_plan(client, tmp_path, capsys):
    main(["compile", str(EXAMPLES / "summarize_documents.ael"), "-o", str(tmp_path / "ir.json")])
    capsys.readouterr()
    expected = json.loads((tmp_path / "ir.json").read_text(encoding="utf-8"))
    status, _, data = client.post("/v1/compile", {"source": SUMMARIZE}, token="editor")
    assert status == 200 and data["ok"]
    strip = lambda d: {k: v for k, v in d.items() if k != "source"}  # noqa: E731 - the file name differs
    assert strip(data["ir"]) == strip(expected)
    assert data["plan"]["summarize_documents"].startswith("workflow summarize_documents")
    status, _, data = client.post("/v1/compile", {"source": "workflow w { output { o = nope } }"})
    assert status == 422 and data["ok"] is False and data["diagnostics"][0]["code"]


def test_capabilities(client):
    status, _, data = client.get("/v1/capabilities", token="editor")
    names = {c["name"] for c in data["capabilities"]}
    assert status == 200 and {"filesystem.read", "filesystem.write"} <= names
    assert all(c["ui"]["category"] for c in data["capabilities"])
    status, _, data = client.get("/v1/capabilities/filesystem.write@1")
    assert status == 200 and data["effect"] == "write" and data["ui"]["category"] == "files"
    assert client.get("/v1/capabilities/filesystem.nope")[0] == 404
    status, _, data = client.get("/v1/capabilities?category=models")
    assert status == 200 and {c["name"] for c in data["capabilities"]} == {
        "llm.generate", "llm.classify", "llm.embed", "llm.summarize", "llm.rewrite", "llm.translate", "llm.compare",
        "llm.critique", "llm.answer", "llm.outline", "llm.tag"}
    assert all(c["requirements"] == {"modules": ["models"]} for c in data["capabilities"])
    assert client.get("/v1/capabilities?category=tools")[2] == {"capabilities": []}
    status, _, data = client.get("/v1/capabilities?category=nope")
    assert status == 400 and data["error"]["code"] == "bad_query"


# ------------------------------------------------------------------ saved tools

KEEP = """\
workflow keep {
  description: "Write a text to a file"
  input { text: String, dest: Path }
  permissions { filesystem.write: [input.dest] }
  step saved {
    use filesystem.write
    path: input.dest
    content: input.text
  }
  output { path = saved.path }
}
"""

NOTE = """\
workflow note {
  input { text: String }
  permissions { filesystem.write: ["out"] }
  step kept {
    use tool.keep
    text: input.text
    dest: "out/hello.txt"
  }
  output { path = kept.path }
}
"""


def test_tools_are_saved_listed_and_deleted(client):
    assert client.get("/v1/tools", token="editor")[2] == {"tools": []}
    status, _, data = client.post("/v1/tools", {"name": "keep", "source": KEEP}, token="editor")
    assert status == 403
    status, _, data = client.post("/v1/tools", {"name": "keep", "source": KEEP, "ui": {"icon": "save"}})
    assert status == 201, data
    assert data["ref"] == "tool.keep@1.0.0" and data["ok"] and data["problems"] == [] and data["updated"]
    contract = data["contract"]
    assert contract["name"] == "tool.keep" and contract["tool"] is True and contract["effect"] == "write"
    assert contract["ui"]["icon"] == "save" and contract["ui"]["category"] == "tools"
    assert contract["permissions"] == [{"scope": "filesystem.write", "target": "dest"}]
    assert (client.profile.tools_dir / "keep.ael").read_text(encoding="utf-8") == KEEP

    status, _, data = client.post("/v1/tools", {"name": "keep", "source": KEEP, "version": "1.1.0"})
    assert status == 200 and data["version"] == "1.1.0"
    tools = client.get("/v1/tools", token="editor")[2]["tools"]
    assert [t["name"] for t in tools] == ["keep"] and "source" not in tools[0]
    status, _, data = client.get("/v1/tools/keep", token="editor")
    assert status == 200 and data["source"] == KEEP
    assert client.get("/v1/tools/nope")[0] == 404 and client.get("/v1/tools/Bad-Name")[0] == 404
    status, _, data = client.get("/v1/capabilities?category=tools")
    assert [c["name"] for c in data["capabilities"]] == ["tool.keep"]

    # a caller compiles against the saved tool; the editor cannot change the library
    status, _, data = client.post("/v1/compile", {"source": NOTE}, token="editor")
    assert status == 200 and list(data["ir"]["workflows"]) == ["note", "tool.keep"] and list(data["plan"]) == ["note"]
    assert client.request("DELETE", "/v1/tools/keep", token="editor")[0] == 403
    status, _, data = client.request("DELETE", "/v1/tools/keep")
    assert status == 200 and data == {"name": "keep", "deleted": True}
    assert client.request("DELETE", "/v1/tools/keep")[0] == 404
    status, _, data = client.post("/v1/compile", {"source": NOTE})
    assert status == 422 and data["diagnostics"][0]["code"] == "E0301"


def test_saving_a_bad_tool_is_refused(client):
    status, _, data = client.post("/v1/tools", {"name": "bad", "source": "workflow w { output { o = nope } }"})
    assert status == 422 and data["error"]["code"] == "invalid_tool" and data["diagnostics"][0]["code"] == "E0205"
    status, _, data = client.post("/v1/tools", {"name": "two", "source": "workflow a { } workflow b { }"})
    assert status == 422 and data["diagnostics"][0]["code"] == "E0313"
    for body in ({"name": "Bad", "source": KEEP}, {"name": "x", "source": KEEP, "version": "1"},
                 {"name": "x", "source": KEEP, "ui": {"category": "nope"}}, {"name": "x"}):
        assert client.post("/v1/tools", body)[0] in (400, 422), body
    assert client.get("/v1/tools")[2] == {"tools": []}
    assert not any(client.profile.tools_dir.iterdir())


def test_a_broken_tool_file_is_listed_with_its_problems(client):
    (client.profile.tools_dir / "odd.ael").write_text("workflow w { step s { use nope.x } }", encoding="utf-8")
    (tool,) = client.get("/v1/tools")[2]["tools"]
    assert tool["name"] == "odd" and not tool["ok"] and tool["contract"] is None
    assert tool["problems"][0]["code"] == "E0301"
    status, _, data = client.post("/v1/runs", {"tool_ref": "tool.odd", "mode": "dry_run"})
    assert status == 404 and data["error"]["code"] == "no_tool"


def test_tool_runs_and_approvals_inside_a_tool(serve):
    client = serve(SAVE_POLICY)
    assert client.post("/v1/tools", {"name": "keep", "source": KEEP})[0] == 201

    # the tool on its own, by reference: the editor may dry-run it but not run it for real
    status, _, data = client.post("/v1/runs", {"tool_ref": "tool.keep@1", "mode": "dry_run"}, token="editor")
    assert status == 202 and data["workflow"] == "keep"
    assert client.events(data["run_id"], token="editor")[-1]["status"] == "succeeded"
    assert client.post("/v1/runs", {"tool_ref": "tool.keep"}, token="editor")[0] == 403
    assert client.post("/v1/runs", {"tool_ref": "filesystem.write", "mode": "dry_run"})[0] == 404
    assert client.post("/v1/runs", {"tool_ref": "tool.keep@2", "mode": "dry_run"})[0] == 404
    assert client.post("/v1/runs", {"tool_ref": "tool.keep", "source": NOTE})[0] == 400

    # a caller: the approval inside the tool pauses the caller's run; approving resumes it
    run_id = start_run(client, {"source": NOTE, "inputs": {"text": "from a tool"}})
    request = wait_for_approval(client, run_id)
    assert request["path"] == "kept/saved" and request["capability"].startswith("filesystem.write")
    target = client.profile.workdir / "out" / "hello.txt"
    assert not target.exists()
    status, _, data = client.post(f"/v1/runs/{run_id}/approvals/kept/saved",
                                  {"decision": "approve", "args_hash": request["args_hash"]}, presence=True)
    assert status == 200 and data["resumed"], data
    assert client.events(run_id)[-1]["status"] == "succeeded"
    assert target.read_text(encoding="utf-8") == "from a tool"
    run = client.get(f"/v1/runs/{run_id}?ir=1")[2]["run"]
    assert Path(run["outputs"]["path"]).parts[-2:] == ("out", "hello.txt")
    assert run["ir"]["workflows"]["tool.keep"]["tool"]["ref"] == "tool.keep@1.0.0"

    # the stored run is self-contained: deleting the tool does not change it, and replay still matches
    assert client.request("DELETE", "/v1/tools/keep")[0] == 200
    assert client.post(f"/v1/runs/{run_id}/replay")[2]["matches"] is True


# ------------------------------------------------------------------ runs and events


def start_run(client, body, token="app"):
    status, _, data = client.post("/v1/runs", body, token=token)
    assert status == 202, data
    return data["run_id"]


def test_mock_run_streams_its_events(client):
    run_id = start_run(client, {"source": SUMMARIZE, "mode": "mock", "mocks": SUMMARIZE_MOCKS,
                                "inputs": {"directory": "/docs"}})
    events = client.events(run_id)
    assert events[0]["event"] == "run_started" and events[0]["run_id"] == run_id
    assert events[-1] == {"event": "end", "run_id": run_id, "status": "succeeded"}
    assert events[-2]["event"] == "run_finished" and events[-2]["status"] == "succeeded"
    ids = [e["_id"] for e in events[:-1]]
    assert ids == [f"1.{i}" for i in range(len(ids))]
    data = client.wait_status(run_id, "succeeded")
    assert data["run"]["outputs"] == {"report": "out/report.md", "count": 2} and "ir" not in data["run"]
    assert data["launch"]["mode"] == "mock" and data["launch"]["creator"] == "app"
    assert "ir" in client.get(f"/v1/runs/{run_id}?ir=1")[2]["run"]

    # resumption: Last-Event-ID (or ?after=) skips what the client has seen
    again = client.events(run_id, last_event_id=ids[2])
    assert [e["_id"] for e in again[:-1]] == ids[3:] and again[-1]["event"] == "end"
    assert [e["_id"] for e in client.events(run_id, after=ids[-2])[:-1]] == ids[-1:]
    assert client.events(run_id, after=ids[-1]) == [{"event": "end", "run_id": run_id, "status": "succeeded"}]
    status, _, data = client.get(f"/v1/runs/{run_id}/events", headers={"Last-Event-ID": "nope"})
    assert status == 400 and data["error"]["code"] == "bad_cursor"

    runs = client.get("/v1/runs")[2]["runs"]
    assert [r["run_id"] for r in runs] == [run_id] and runs[0]["launch_mode"] == "mock"


def test_dry_run_and_ir_input(client):
    run_id = start_run(client, {"source": SUMMARIZE, "mode": "dry_run"})
    assert client.events(run_id)[-1]["status"] == "succeeded"
    ir = client.post("/v1/compile", {"source": SUMMARIZE})[2]["ir"]
    run_id = start_run(client, {"ir": ir, "mode": "mock", "mocks": SUMMARIZE_MOCKS, "inputs": {"directory": "/docs"}})
    assert client.events(run_id)[-1]["status"] == "succeeded"
    status, _, data = client.post("/v1/runs", {"ir": ir, "mode": "run"})  # a real run never trusts client IR
    assert status == 422 and data["error"]["code"] == "source_required"
    status, _, data = client.post("/v1/runs", {"ir": {"version": "nope"}, "mode": "mock", "mocks": {}})
    assert status in (400, 422)
    status, _, data = client.post("/v1/runs", {"source": "workflow w { output { o = nope } }"})
    assert status == 422 and data["diagnostics"]
    status, _, data = client.post("/v1/runs", {"source": SUMMARIZE, "mode": "mock"})
    assert status == 400  # a mock run needs mocks
    status, _, data = client.post("/v1/runs", {"source": SUMMARIZE, "mode": "mock", "mocks": {"x": 1}})
    assert status == 422 and data["error"]["code"] == "bad_binding"


def test_real_run_under_the_deny_all_profile_policy(client):
    run_id = start_run(client, {"source": SUMMARIZE, "inputs": {"directory": "/docs"}})
    data = client.wait_status(run_id, "failed")
    assert data["run"]["error"]["type"] == "PermissionDenied"
    assert data["run"]["workdir"] == str(client.profile.workdir)


def test_editor_scope(client):
    mine = start_run(client, {"source": SUMMARIZE, "mode": "mock", "mocks": SUMMARIZE_MOCKS,
                              "inputs": {"directory": "/docs"}}, token="editor")
    theirs = start_run(client, {"source": SUMMARIZE, "mode": "dry_run"})
    assert client.events(mine, token="editor")[-1]["status"] == "succeeded"
    assert client.get(f"/v1/runs/{mine}", token="editor")[0] == 200
    assert client.get(f"/v1/runs/{theirs}", token="editor")[0] == 404
    assert [r["run_id"] for r in client.get("/v1/runs", token="editor")[2]["runs"]] == [mine]
    status, _, data = client.post("/v1/runs", {"source": SUMMARIZE}, token="editor")
    assert status == 403
    for method, path in (("POST", f"/v1/runs/{mine}/resume"), ("POST", f"/v1/runs/{mine}/replay"),
                         ("GET", "/v1/approvals"), ("GET", "/v1/policy"), ("GET", "/v1/models"),
                         ("POST", f"/v1/runs/{mine}/approvals/saved")):
        status, _, data = client.request(method, path, {} if method == "POST" else None, token="editor")
        assert status == 403, path
    status, _, data = client.request("PUT", "/v1/policy", {"text": ""}, token="editor")
    assert status == 403


def wait_for_approval(client, run_id):
    events = client.events(run_id, stop=lambda e: e["event"] == "run_finished")
    assert events[-1]["status"] == "waiting", events[-1]
    pending = [a for a in client.get("/v1/approvals")[2]["approvals"] if a["run_id"] == run_id]
    assert len(pending) == 1
    return pending[0]


def test_approval_pause_and_resume_through_the_api(serve):
    client = serve(SAVE_POLICY)
    run_id = start_run(client, {"source": SAVE, "inputs": {"text": "hello"}})
    request = wait_for_approval(client, run_id)
    assert request["path"] == "saved" and request["capability"].startswith("filesystem.write")
    assert request["args"]["content"] == "hello"
    target = client.profile.workdir / "out" / "hello.txt"
    assert not target.exists()

    url = f"/v1/runs/{run_id}/approvals/saved"
    good = {"decision": "approve", "args_hash": request["args_hash"]}
    assert client.post(url, good)[2]["error"]["code"] == "presence_required"
    assert client.post(url, good, token="editor", presence=True)[0] == 403
    assert client.post(url, good, headers={"X-AEL-Presence": client.tokens.app})[0] == 403
    status, _, data = client.post(url, {**good, "args_hash": "0" * 64}, presence=True)
    assert status == 409 and data["error"]["code"] == "args_changed"
    assert client.post(url, {**good, "decision": "maybe"}, presence=True)[0] == 400
    assert client.post(f"/v1/runs/{run_id}/approvals/other", good, presence=True)[0] == 404

    status, _, data = client.post(url, good, presence=True)
    assert status == 200 and data == {"run_id": run_id, "node": "saved", "decision": "approved", "resumed": True}
    events = client.events(run_id)
    assert events[-1]["status"] == "succeeded"
    second = [e for e in events if e.get("execution") == 2]
    assert second[0]["event"] == "run_started" and second[0]["mode"] == "resume"
    assert any(e["event"] == "approval_granted" and e.get("stored") for e in second)
    assert target.read_text(encoding="utf-8") == "hello"

    status, _, data = client.post(url, good, presence=True)
    assert status == 409 and data["error"]["code"] == "already_decided"
    approvals = client.get(f"/v1/runs/{run_id}")[2]["approvals"]
    assert approvals[0]["status"] == "approved" and approvals[0]["decided_by"] == "app-user"
    assert client.post(f"/v1/runs/{run_id}/resume")[2]["error"]["code"] == "not_resumable"
    report = client.post(f"/v1/runs/{run_id}/replay")[2]
    assert report["matches"] is True and report["replay_run_id"] != run_id


def test_denied_approval_fails_the_run(serve):
    client = serve(SAVE_POLICY)
    run_id = start_run(client, {"source": SAVE, "inputs": {"text": "no"}})
    request = wait_for_approval(client, run_id)
    status, _, data = client.post(f"/v1/runs/{run_id}/approvals/saved",
                                  {"decision": "deny", "args_hash": request["args_hash"]}, presence=True)
    assert status == 200 and data["decision"] == "denied" and data["resumed"]
    assert client.events(run_id)[-1]["status"] == "failed"
    assert client.wait_status(run_id, "failed")["run"]["error"]["type"] == "ApprovalDenied"
    assert not (client.profile.workdir / "out" / "hello.txt").exists()


def test_decide_without_resuming_then_resume(serve):
    client = serve(SAVE_POLICY)
    run_id = start_run(client, {"source": SAVE, "inputs": {"text": "later"}})
    request = wait_for_approval(client, run_id)
    status, _, data = client.post(f"/v1/runs/{run_id}/approvals/saved",
                                  {"decision": "approve", "args_hash": request["args_hash"], "resume": False},
                                  presence=True)
    assert status == 200 and data["resumed"] is False
    assert client.get(f"/v1/runs/{run_id}")[2]["run"]["status"] == "waiting"
    assert client.post(f"/v1/runs/{run_id}/resume")[0] == 202
    assert client.events(run_id)[-1]["status"] == "succeeded"
    assert (client.profile.workdir / "out" / "hello.txt").read_text(encoding="utf-8") == "later"


def test_cancel_a_waiting_run_then_resume(serve):
    client = serve(SAVE_POLICY)
    run_id = start_run(client, {"source": SAVE, "inputs": {"text": "stop"}})
    wait_for_approval(client, run_id)
    status, _, data = client.post(f"/v1/runs/{run_id}/cancel")
    assert status == 200 and data["status"] == "cancelled"
    run = client.get(f"/v1/runs/{run_id}")[2]["run"]
    assert run["status"] == "cancelled" and run["error"]["type"] == "Cancelled"
    assert not [a for a in client.get("/v1/approvals")[2]["approvals"] if a["run_id"] == run_id]
    assert client.post(f"/v1/runs/{run_id}/cancel")[2]["error"]["code"] == "not_active"
    # a resume reaches the same request and waits for it again
    assert client.post(f"/v1/runs/{run_id}/resume")[0] == 202
    client.wait_status(run_id, "waiting")
    pending = [a for a in client.get("/v1/approvals")[2]["approvals"] if a["run_id"] == run_id]
    assert [a["path"] for a in pending] == ["saved"]
    assert not (client.profile.workdir / "out" / "hello.txt").exists()


def test_cancel_and_resume(client):
    slow = {**SUMMARIZE_MOCKS, "filesystem.scan": {**SUMMARIZE_MOCKS["filesystem.scan"], "delay_ms": 60000}}
    run_id = start_run(client, {"source": SUMMARIZE, "mode": "mock", "mocks": slow, "inputs": {"directory": "/docs"}})
    client.events(run_id, stop=lambda e: e["event"] == "node_started" and e["node"] == "files")
    status, _, data = client.post(f"/v1/runs/{run_id}/cancel")
    assert status == 200 and data["status"] == "cancelled"
    assert client.post(f"/v1/runs/{run_id}/cancel")[2]["error"]["code"] == "not_active"
    assert client.events(run_id)[-1]["status"] == "cancelled"
    assert client.post(f"/v1/runs/{run_id}/replay")[2]["error"]["code"] == "not_replayable"
    assert client.post(f"/v1/runs/{run_id}/resume")[0] == 202  # the launch spec brings the same mocks back
    assert client.post(f"/v1/runs/{run_id}/resume")[2]["error"]["code"] == "active"
    assert client.post(f"/v1/runs/{run_id}/cancel")[2]["status"] == "cancelled"


def test_unknown_runs(client):
    for path in ("/v1/runs/0123456789ab", "/v1/runs/%25", "/v1/runs/0123"):
        assert client.get(path)[0] == 404
    assert client.post("/v1/runs/0123456789ab/resume")[0] == 404


# ------------------------------------------------------------------ policy, models, draft


def test_policy_needs_presence_to_change(client):
    status, _, data = client.get("/v1/policy")
    assert status == 200 and "grants nothing" in data["text"] and data["problem"] is None
    text = '[permissions]\n"filesystem.read" = ["./work"]\n'
    assert client.request("PUT", "/v1/policy", {"text": text})[2]["error"]["code"] == "presence_required"
    for bad in ("[permissions", "[nonsense]\n", '[permissions]\n"filesystem.read" = "x"\n'):
        status, _, data = client.request("PUT", "/v1/policy", {"text": bad}, presence=True)
        assert status == 422 and data["error"]["code"] == "bad_policy"
    status, _, data = client.request("PUT", "/v1/policy", {"text": text}, presence=True)
    assert status == 200 and "filesystem.read" in data["describe"]
    assert client.profile.policy_path.read_text(encoding="utf-8") == text
    if os.name == "posix":
        assert client.profile.policy_path.stat().st_mode & 0o777 == 0o600
    assert client.get("/v1/policy")[2]["text"] == text


def test_policy_answer_names_the_search_provider_and_its_grants(client):
    assert client.get("/v1/policy")[2]["web"] == {"search": None, "search_grants": [], "search_granted": False}
    text = ('[permissions]\n"web.search" = ["https://api.search.brave.com/res/v1/web/search"]\n\n'
            '[web.search]\nprovider = "brave"\n')
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    web = client.get("/v1/policy")[2]["web"]
    assert web["search_grants"] == ["https://api.search.brave.com/res/v1/web/search"] and web["search_granted"]
    assert web["search"] == {"provider": "brave", "label": "Brave Search API", "url": None, "key_env": "AEL_KEY_BRAVE",
                             "safesearch": "moderate", "endpoint": "https://api.search.brave.com/res/v1/web/search"}
    text = '[permissions]\n"web.search" = ["api.mojeek.com"]\n\n[web.search]\nprovider = "brave"\n'
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    assert client.get("/v1/policy")[2]["web"]["search_granted"] is False  # granted, but not for Brave
    bad = client.request("PUT", "/v1/policy", {"text": '[web.search]\nprovider = "google"\n'}, presence=True)
    assert bad[0] == 422 and "web.search.provider" in bad[2]["error"]["message"]


def test_models_and_draft_without_models(client):
    assert client.get("/v1/models")[2] == {"roles": [], "allow_remote": False, "remote": []}
    status, _, data = client.post("/v1/draft", {"objective": "list my files"}, token="editor")
    assert status == 409 and data["error"]["code"] == "no_models"
    assert client.post("/v1/draft", {"objective": "  "})[0] == 400


def test_models_check_reports_an_unreachable_server(client):
    with __import__("socket").socket() as s:  # a port nobody listens on
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    text = f'[models]\nurl = "http://127.0.0.1:{port}"\ntimeout = "2s"\n\n[models.roles]\ndefault = "m"\n'
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    status, _, data = client.get("/v1/models?check=1")
    assert status == 200 and data["roles"][0]["model"] == "m" and data["roles"][0]["available"] is False


def test_models_name_the_roles_that_send_data_off_this_machine(client):
    text = ('[models]\nurl = "http://127.0.0.1:11434"\n\n[models.roles]\ndefault = "m"\n'
            'coder = { model = "claude-opus-5-5", provider = "anthropic", url = "https://8.8.8.8", '
            'api_key_env = "AEL_KEY_ANTHROPIC", allow_remote = true, options = {} }\n'
            'later = { model = "gpt", provider = "openai", url = "https://8.8.4.4" }\n')
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    data = client.get("/v1/models")[2]
    assert data["remote"] == ["coder"]  # "later" is not allowed to leave, so nothing does through it
    assert [r["remote"] for r in data["roles"]] == [False, True, False]


def test_draft_streams_attempts_and_the_result(client):
    import sys

    sys.path.insert(0, str(Path(__file__).parent))
    from fake_server import FakeServer, ollama_chat

    fake = FakeServer()
    try:
        fake.routes["/api/chat"] = ollama_chat(
            "workflow hello {\n  input { directory: Path }\n  permissions { filesystem.read: [input.directory] }\n"
            "  step files { use filesystem.scan path: input.directory }\n  output { count = len(files) }\n}\n")
        fake.routes["/api/tags"] = lambda body: (200, {"models": [{"name": "m:latest"}]})
        text = f'[models]\nurl = "{fake.url}"\n\n[models.roles]\ndefault = "m"\n'
        assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
        assert client.get("/v1/models?check=1")[2]["roles"][0]["available"] is True

        conn = http.client.HTTPConnection("127.0.0.1", client.port, timeout=30)
        body = json.dumps({"objective": "say hi", "context": "be brief"})
        conn.request("POST", "/v1/draft", body=body, headers={"Authorization": f"Bearer {client.tokens.editor}",
                                                               "Content-Type": "application/json"})
        resp = conn.getresponse()
        assert resp.status == 200 and resp.getheader("content-type").startswith("text/event-stream")
        frames = [f for f in resp.read().decode("utf-8").split("\n\n") if f.strip()]
        conn.close()
        kinds = [f.split("\n")[0].removeprefix("event: ") for f in frames]
        assert kinds[0] == "started" and kinds[-1] == "result" and "attempt" in kinds
        result = json.loads(frames[-1].split("data: ", 1)[1])
        assert result["ok"] is True and result["workflows"] == ["hello"]
        assert "be brief" in json.dumps(fake.bodies("/api/chat")[0])
    finally:
        fake.close()


# ------------------------------------------------------------------ end to end: `ael serve` as a process


def drive(client: Client, body: dict) -> dict:
    """Start a run and approve every request it makes (with the presence token) until it finishes."""
    run_id = start_run(client, body)
    approved = []
    while True:
        data = client.wait_status(run_id, "waiting", "succeeded", "failed", "cancelled")
        if data["run"]["status"] != "waiting":
            return {**data, "approved": approved}
        for a in data["approvals"]:
            if a["status"] == "pending":
                status, _, answer = client.post(f"/v1/runs/{run_id}/approvals/{a['path']}",
                                                {"decision": "approve", "args_hash": a["args_hash"]}, presence=True)
                assert status == 200 and answer["resumed"], answer
                approved.append(a["path"])


def test_scripted_client_runs_the_examples_through_ael_serve(tmp_path):
    import shutil
    import subprocess
    import sys

    examples = tmp_path / "examples"
    shutil.copytree(EXAMPLES, examples, ignore=shutil.ignore_patterns("out"))
    tokens = Tokens.generate()
    # AEL_TEST_SERVE_COMMAND (a JSON list) runs another engine, e.g. a relocated bundle (scripts/bundle)
    command = json.loads(os.environ.get("AEL_TEST_SERVE_COMMAND") or "null") or [sys.executable, "-m", "ael"]
    proc = subprocess.Popen([*command, "serve", "--data-dir", str(tmp_path / "data"),
                             "--tokens-stdin"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, cwd=str(tmp_path))
    try:
        proc.stdin.write(json.dumps(tokens.to_dict()).encode() + b"\n")
        proc.stdin.flush()
        line: list[bytes] = []
        reader = threading.Thread(target=lambda: line.append(proc.stdout.readline()), daemon=True)
        reader.start()
        reader.join(60)
        assert line and line[0], f"no ready line; stderr: {proc.stderr.read().decode()[-2000:] if proc.poll() else ''}"
        ready = json.loads(line[0])
        assert ready["event"] == "ready" and ready["url"] == f"http://127.0.0.1:{ready['port']}"
        assert tokens.app not in line[0].decode()
        client = Client(ready["port"], tokens, None, None)

        def toml_list(*paths) -> str:
            return "[" + ", ".join(json.dumps(str(examples / p)) for p in paths) + "]"

        policy = (f'[permissions]\n"filesystem.read" = {toml_list("data", "out")}\n'
                  f'"filesystem.write" = {toml_list("out")}\n\n'
                  '[approvals]\ncapabilities = ["filesystem.write", "filesystem.copy"]\n')
        assert client.request("PUT", "/v1/policy", {"text": policy}, presence=True)[0] == 200

        def example(name: str, inputs: dict, mocks: str | None = None) -> dict:
            body = {"source": (examples / f"{name}.ael").read_text(encoding="utf-8"), "inputs": inputs,
                    "workdir": str(examples)}
            if mocks:
                body["mocks"] = json.loads((examples / "mocks" / mocks).read_text(encoding="utf-8"))
            return drive(client, body)

        r = example("summarize_documents", {"directory": "data/docs", "pattern": "*"})
        assert r["run"]["status"] == "succeeded" and r["approved"] == ["saved"], r["run"]["error"]
        assert (examples / "out" / "report.md").read_text(encoding="utf-8").startswith("# Report (3 files)")

        r = example("triage_invoices", {"invoice": "data/invoices/acme-2026-11.txt"}, "data_extract.json")
        assert r["run"]["status"] == "succeeded" and r["run"]["outputs"] == {"needs_review": True}
        assert len(r["approved"]) == 1
        assert (examples / "out" / "reviewed" / "ACME-acme-2026-11.txt").is_file()

        r = example("compare_sources", {"left": "data/compare/left.txt", "right": "data/compare/right.txt"})
        assert r["run"]["status"] == "succeeded" and r["run"]["outputs"] == {"same": True} and not r["approved"]

        r = example("ask_documents", {"question": "why local?"}, "ask_documents.json")  # models are mocked
        assert r["run"]["status"] == "succeeded", r["run"]["error"]

        runs = client.get("/v1/runs")[2]["runs"]
        assert len(runs) == 4 and all(r["status"] == "succeeded" for r in runs)
    finally:
        proc.stdin.close()  # the parent is gone: the server stops by itself
        try:
            code = proc.wait(30)
        except subprocess.TimeoutExpired:
            proc.kill()
            raise
        stderr = proc.stderr.read().decode()
        proc.stdout.close()
        proc.stderr.close()
    assert code == 0, stderr
    assert tokens.app not in stderr and tokens.presence not in stderr


# ------------------------------------------------------------------ the store on stdin, doctor


def test_the_launch_line_may_carry_the_store_url():
    tokens = Tokens.generate()
    line = json.dumps({**tokens.to_dict(), "store": "postgresql://ael:secret@127.0.0.1:5999/ael_default"}).encode()
    assert read_launch_line(line) == (tokens, "postgresql://ael:secret@127.0.0.1:5999/ael_default")
    assert read_launch_line(json.dumps(tokens.to_dict()).encode()) == (tokens, None)
    with pytest.raises(TokenError, match="unexpected key store"):
        read_token_line(line)  # the strict reader still refuses it
    for bad in (5, "mysql://x", ""):
        with pytest.raises(TokenError, match="store must be"):
            read_launch_line(json.dumps({**tokens.to_dict(), "store": bad}).encode())
    with pytest.raises(TokenError):  # the other keys are still checked
        read_launch_line(json.dumps({**tokens.to_dict(), "store": "sqlite:///x.db", "extra": 1}).encode())


def test_serve_refuses_a_store_given_twice(tmp_path, monkeypatch, capsys):
    import io
    import sys

    tokens = Tokens.generate()
    line = json.dumps({**tokens.to_dict(), "store": f"sqlite:///{tmp_path / 'a.db'}"}) + "\n"
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(line.encode())))
    code = main(["serve", "--data-dir", str(tmp_path), "--tokens-stdin", "--store", f"sqlite:///{tmp_path / 'b.db'}"])
    assert code == 2 and "not both" in capsys.readouterr().err


def test_a_postgres_store_that_cannot_connect_is_a_store_error():
    pytest.importorskip("psycopg")
    from ael.store import StoreError

    with pytest.raises(StoreError, match="cannot connect to the Postgres store") as info:
        open_store("postgresql://ael:hunter2-secret@127.0.0.1:1/nowhere?connect_timeout=2")
    assert "hunter2-secret" not in str(info.value)


def test_doctor_is_for_the_app_only(client):
    status, _, report = client.get("/v1/doctor?ollama=http://192.0.2.1:11434")
    assert status == 200, report
    assert report["schema"] == "ael-doctor/1" and report["tier"]["id"] in ("T0", "T1", "T2", "T3")
    assert report["ollama"]["not_probed"] == ["http://192.0.2.1:11434"]
    assert report["disk"]["path"] == str(client.profile.root.parent.parent)
    status, _, data = client.get("/v1/doctor", token="editor")
    assert status == 403, data
    status, _, data = client.get("/v1/doctor?" + "&".join(["ollama=127.0.0.1:1"] * 5))
    assert status == 400 and data["error"]["code"] == "bad_request"


# ------------------------------------------------------------------ computer use (ael.computer)

def test_computer_status_reaches_the_roster_and_only_the_app_may_post_it(client):
    status, _, data = client.get("/v1/capabilities/computer.observe")
    assert status == 200 and data["status"]["state"] == "needs_setup"
    assert "desktop app" in " ".join(data["status"]["reasons"])
    assert client.post("/v1/computer/status", {"backend": "x11"}, token="editor")[0] == 403
    assert client.get("/v1/computer/jobs", token="editor")[0] == 403
    status, _, _ = client.post("/v1/computer/status", {"backend": "mac", "accessibility": True,
                                                      "permissions": {"accessibility": True, "screen_recording": False,
                                                                      "evil": "x"}, "extra": 1})
    assert status == 200
    hub = client.manager.computer
    assert hub.status == {"backend": "mac", "accessibility": True,
                          "permissions": {"accessibility": True, "screen_recording": False}}


def test_computer_answers_for_unknown_jobs_are_refused(client):
    assert client.post("/v1/computer/jobs/not-a-job-id-at-all", {"screen": {}})[0] == 404
    assert client.post("/v1/computer/jobs/!!", {})[0] == 404
    assert client.post("/v1/computer/jobs/abcdefgh12345678", {"error": "nope"})[0] == 400


# ------------------------------------------------------------------ accounts and mail (decision 0013)

ACCOUNTS_POLICY = """\
[permissions]
"mail.send" = ["home"]
"calendar.read" = ["cal"]

[accounts.home]
kind = "imap"
address = "me@example.org"
imap_host = "imap.example.org"
smtp_host = "smtp.example.org"

[accounts.cal]
kind = "local"
calendar = "cal"

[mail]
daily_limit = 7
postal_address = "1 Main St, Springfield"
"""


def test_the_policy_shows_accounts_grants_and_mail_settings(serve):
    client = serve(ACCOUNTS_POLICY)
    status, _, data = client.get("/v1/policy")
    assert status == 200 and data["problem"] is None
    section = data["accounts"]
    assert section["accounts"]["home"]["kind"] == "imap" and section["accounts"]["home"]["smtp_port"] == 465
    assert section["accounts"]["cal"]["calendar"].endswith("cal") and section["grants"]["mail.send"] == ["home"]
    assert section["mail"]["daily_limit"] == 7
    bad = ACCOUNTS_POLICY.replace('kind = "local"', 'kind = "pop3"')
    status, _, data = client.request("PUT", "/v1/policy", {"text": bad}, presence=True)
    assert status == 422 and "kind must be" in data["error"]["message"]


def test_the_suppression_list_is_read_by_the_app_and_only_the_person_takes_an_address_off(serve):
    from ael.personal.mail import MailState

    client = serve(ACCOUNTS_POLICY)
    state = MailState(client.profile.root / ".ael" / "mail")
    state.suppress(["ada@example.org"], "unsubscribed", "run r1")
    state.count("home", 3)
    status, _, data = client.get("/v1/mail")
    assert status == 200 and data["suppressed"][0]["address"] == "ada@example.org"
    assert data["sent_today"] == {"home": 3} and data["config"]["daily_limit"] == 7
    assert client.get("/v1/mail", token="editor")[0] == 403
    path = "/v1/mail/suppressed/ada%40example.org"
    assert client.request("DELETE", path)[2]["error"]["code"] == "presence_required"
    assert client.request("DELETE", path, presence=True)[0] == 200
    assert client.request("DELETE", path, presence=True)[0] == 404
    assert state.suppressed() == {}


def test_account_tokens_reach_the_engine_only_from_the_app(client):
    assert client.get("/v1/accounts/jobs", token="editor")[0] == 403
    assert client.post("/v1/accounts/jobs/abcdefgh12345678", {"access_token": "x" * 20}, token="editor")[0] == 403
    assert client.post("/v1/accounts/jobs/abcdefgh12345678", {"access_token": "x" * 20})[0] == 404
    assert client.post("/v1/accounts/jobs/abcdefgh12345678", {"token": "x"})[0] == 400
    assert client.post("/v1/accounts/jobs/abcdefgh12345678", {"error": "nope"})[0] == 400
    assert client.post("/v1/accounts/forget", {"account": "Bad Name"})[0] == 400
    assert client.post("/v1/accounts/forget", {"account": "home"})[0] == 200
    assert client.post("/v1/accounts/forget", {})[0] == 200
    assert client.post("/v1/accounts/forget", {"mcp": "tracker"})[0] == 200
    assert client.post("/v1/accounts/forget", {"mcp": "Bad-Name"})[0] == 400
    assert client.post("/v1/accounts/forget", {"mcp": "tracker", "account": "home"})[0] == 400
    assert client.post("/v1/accounts/forget", {"linkedin": True})[0] == 200
    assert client.post("/v1/accounts/forget", {"linkedin": "yes"})[0] == 400
    assert client.post("/v1/accounts/forget", {"linkedin": True, "account": "home"})[0] == 400


# ------------------------------------------------------------------ MCP servers (Settings → MCP servers)


def test_mcp_servers_are_listed_checked_and_synced(client):
    import sys as _sys

    server = Path(__file__).parent / "fake_mcp_server.py"
    text = (f'[permissions]\n"mcp.notes" = ["*"]\n\n[mcp.servers.notes]\ncommand = [{json.dumps(_sys.executable)}, '
            f'{json.dumps(str(server))}]\neffects = {{ searchNotes = "read" }}\n')
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    status, _, data = client.get("/v1/mcp")
    assert status == 200 and data["servers"][0]["name"] == "notes" and data["servers"][0]["transport"] == "stdio"
    assert data["servers"][0]["synced"] is None and data["servers"][0]["tools"] == [] and data["servers"][0]["granted"]
    assert data["servers"][0]["command"][1] == str(server) and data["servers"][0]["url"] is None
    integrations = client.get("/v1/policy")[2]["integrations"]
    assert integrations["mcp"]["notes"]["grants"] == ["*"] and integrations["mcp"]["notes"]["effects"] == {
        "searchNotes": "read"}
    assert integrations["keys"] == {} and integrations["triggers"] == [] and integrations["webhook_port"] == 47100
    status, _, data = client.post("/v1/mcp/notes/check", {})
    assert status == 200 and data["era"] == "legacy" and data["drift"]
    assert {t["status"] for t in data["tools"]} == {"new"}
    assert client.post("/v1/mcp/notes/sync", {})[2]["error"]["code"] == "presence_required"
    status, _, data = client.post("/v1/mcp/notes/sync", {}, presence=True)
    assert status == 200 and data["synced"]
    assert {t["tool"]: t["effect"] for t in data["tools"]}["searchNotes"] == "read"
    status, _, data = client.post("/v1/mcp/notes/check", {})
    assert not data["drift"] and {t["status"] for t in data["tools"]} == {"same"}
    assert "mcp.notes.search_notes" in [c["name"] for c in client.get("/v1/capabilities")[2]["capabilities"]]
    assert client.post("/v1/mcp/nope/check", {})[0] == 404
    assert client.get("/v1/mcp", token="editor")[0] == 403


# ------------------------------------------------------------------ automations (the Automations screen)


def test_triggers_are_listed_run_now_and_paused(client):
    import hashlib as _hashlib

    source = 'workflow note {\n  input { word: String = "hi" }\n  output { got = input.word }\n}\n'
    (client.profile.root / "note.ael").write_bytes(source.encode())  # bytes: the digest is of the bytes
    digest = _hashlib.sha256(source.encode()).hexdigest()
    text = (f'[[triggers]]\nname = "daily"\nworkflow = "note.ael"\nsha256 = "{digest}"\nschedule = "0 8 * * *"\n'
            'inputs = { word = "morning" }\n')
    assert client.request("PUT", "/v1/policy", {"text": text}, presence=True)[0] == 200
    status, _, data = client.get("/v1/triggers")
    assert status == 200 and not data["paused"] and data["triggers"][0]["name"] == "daily"
    assert data["triggers"][0]["kind"] == "schedule" and data["triggers"][0]["next"].endswith("T08:00")
    assert client.post("/v1/triggers/daily/run", {})[2]["error"]["code"] == "presence_required"
    status, _, data = client.post("/v1/triggers/daily/run", {}, presence=True)
    assert status == 202
    run_id = data["run_id"]
    deadline = time.monotonic() + 15
    while client.get(f"/v1/runs/{run_id}")[2]["run"]["status"] != "succeeded":
        assert time.monotonic() < deadline
        time.sleep(0.05)
    run = client.get(f"/v1/runs/{run_id}")[2]["run"]
    assert run["outputs"] == {"got": "morning"} and client.manager.launch_spec(run_id)["creator"] == "trigger:daily"
    assert client.get("/v1/triggers")[2]["triggers"][0]["last_run"]["status"] == "succeeded"
    assert client.post("/v1/triggers/nope/run", {}, presence=True)[0] == 404
    assert client.post("/v1/triggers/pause", {"paused": True})[0] == 403
    assert client.post("/v1/triggers/pause", {"paused": True}, presence=True)[2] == {"paused": True}
    assert client.get("/v1/triggers")[2]["paused"]
    (client.profile.root / "note.ael").write_text(source.replace("hi", "hello"))
    status, _, data = client.post("/v1/triggers/daily/run", {}, presence=True)
    assert status == 409 and "confirm it again" in data["error"]["message"]
