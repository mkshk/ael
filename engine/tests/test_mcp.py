"""The MCP bridge: configuration, schema and effect mapping, sync, calls, drift, and workflows."""
import asyncio
import json
import sys
from pathlib import Path

import pytest

from ael import mcp
from ael.capabilities import Registry
from ael.checker import check_source
from ael.cli import main
from ael.ir import lower
from ael.policy import Policy, PolicyError
from ael.runtime import Bindings, RunOptions, Runtime, resume
from ael.runtime.errors import CapabilityError
from ael.store import SQLiteStore

SERVER = str(Path(__file__).parent / "fake_mcp_server.py")


def policy(tmp_path, grants=None, approvals=None, **server):
    data = {"permissions": grants if grants is not None else {"mcp.notes": ["*"]},
            "mcp": {"servers": {"notes": {"command": [sys.executable, SERVER], "timeout": "5s", **server}}}}
    if approvals is not None:
        data["approvals"] = {"effects": approvals}
    return Policy.from_dict(data, base=str(tmp_path), source="test")


@pytest.fixture(autouse=True)
def fresh_pool():
    yield
    mcp.POOL.close()


def synced(tmp_path, **server):
    p = policy(tmp_path, **server)
    path = mcp.sync(p.mcp.servers["notes"], p.base)
    reg = Registry.default([str(path)])
    return p, reg, json.loads(path.read_text())


# ------------------------------------------------------------------ mapping


@pytest.mark.parametrize("schema,text", [
    ({"type": "string"}, "String"), ({"type": "integer"}, "Int"), ({"type": "number"}, "Float"),
    ({"type": "boolean"}, "Bool"), ({"type": "array", "items": {"type": "string"}}, "List<String>"),
    ({"type": "object", "additionalProperties": {"type": "integer"}}, "Map<String, Int>"),
    ({"type": "object", "properties": {"a": {}}}, "Any"), ({"enum": ["a", "b"]}, "String"),
    ({"type": ["string", "null"]}, "String?"), ({"anyOf": [{"type": "string"}]}, "Any"), ({}, "Any"),
])
def test_json_schema_to_types(schema, text):
    assert mcp.type_text(schema) == text


def test_names_become_snake_case():
    assert [mcp.snake(n) for n in ("searchNotes", "max-results", "HTTPGet", "9lives", "a__b")] == \
        ["search_notes", "max_results", "httpget", "t_9lives", "a_b"]


def test_effects_are_conservative_unless_trusted():
    read_only = {"name": "t", "annotations": {"readOnlyHint": True}}
    plain = {"name": "t"}
    server = mcp.ServerConfig("s", ("x",))
    assert mcp.effect_of(read_only, server) == ("external", False)  # hints are untrusted by default
    trusted = mcp.ServerConfig("s", ("x",), trust_annotations=True)
    assert mcp.effect_of(read_only, trusted) == ("read", True)
    assert mcp.effect_of(plain, trusted) == ("irreversible", False)  # MCP: destructive unless said otherwise
    assert mcp.effect_of({"name": "t", "annotations": {"destructiveHint": False, "openWorldHint": False}},
                         trusted) == ("write", False)
    override = mcp.ServerConfig("s", ("x",), effects=(("t", "read"),))
    assert mcp.effect_of(plain, override) == ("read", True)


def test_mcp_policy_section(tmp_path):
    p = policy(tmp_path, env={"A": "1"}, env_pass=["HOME"], effects={"searchNotes": "read"})
    server = p.mcp.servers["notes"]
    assert server.timeout_ms == 5000 and server.cwd == str(tmp_path) and server.env == (("A", "1"),)
    assert "mcp server notes" in p.describe()
    for bad in ({"command": "x", "shell": True}, {"command": []}, {"command": ["x"], "effects": {"t": "huge"}},
                {"command": ["x"], "env": {"A": 1}}, {"command": ["x"], "trust_annotations": "yes"}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"mcp": {"servers": {"notes": bad}}}, base="/")
    with pytest.raises(PolicyError, match="lower_case"):
        Policy.from_dict({"mcp": {"servers": {"Bad-Name": {"command": ["x"]}}}}, base="/")


# ------------------------------------------------------------------ sync and calls


def test_sync_writes_pinned_contracts(tmp_path):
    p, reg, manifest = synced(tmp_path, effects={"searchNotes": "read"})
    names = [c["name"] for c in manifest["capabilities"]]
    assert names == ["mcp.notes.ask_back", "mcp.notes.delete_note", "mcp.notes.env", "mcp.notes.fail",
                     "mcp.notes.search_notes", "mcp.notes.slow"]  # both pages of tools/list
    search = reg.resolve("mcp.notes.search_notes")
    assert search.effect == "read" and [q.scope for q in search.permissions] == ["mcp.notes"]
    assert search.inputs["query"].required and not search.inputs["max_results"].required
    assert search.binding["mcp"]["args"] == {"query": "query", "max_results": "maxResults"}
    assert reg.resolve("mcp.notes.delete_note").effect == "external"  # not trusted, not overridden


def test_calls_map_arguments_and_results(tmp_path):
    p, reg, manifest = synced(tmp_path)
    binding = reg.resolve("mcp.notes.search_notes").binding["mcp"]
    out = mcp.call(binding, {"query": "purr", "max_results": 1}, p.mcp.servers["notes"])
    assert out["text"] == "Cats purr when content."
    assert out["structured"] == {"hits": ["cats"], "args": {"query": "purr", "maxResults": 1}}
    binding = reg.resolve("mcp.notes.fail").binding["mcp"]
    with pytest.raises(CapabilityError) as e:
        mcp.call(binding, {}, p.mcp.servers["notes"])
    assert e.value.type == "McpToolError" and "on fire" in str(e.value)
    ask = reg.resolve("mcp.notes.ask_back").binding["mcp"]
    assert mcp.call(ask, {}, p.mcp.servers["notes"])["text"] == "-32601"  # server requests are refused


def test_servers_get_only_the_environment_they_are_given(tmp_path, monkeypatch):
    monkeypatch.setenv("SECRET_TOKEN", "hunter2")
    monkeypatch.setenv("PASSED_ON", "yes")
    p, reg, _ = synced(tmp_path, env={"NOTES_DIR": "/n"}, env_pass=["PASSED_ON"])
    seen = mcp.call(reg.resolve("mcp.notes.env").binding["mcp"], {}, p.mcp.servers["notes"])["text"].split(",")
    assert "SECRET_TOKEN" not in seen and "NOTES_DIR" in seen and "PASSED_ON" in seen and "PATH" in seen


def test_ael_node_is_the_desktop_apps_node(tmp_path, monkeypatch):
    # the curated local servers of Settings → MCP servers run on the app's Node.js, named in $AEL_NODE
    p = Policy.from_dict({"permissions": {"mcp.notes": ["*"]}, "mcp": {"servers": {"notes": {
        "command": ["ael-node", SERVER], "timeout": "5s"}}}}, base=str(tmp_path), source="test")
    server = p.mcp.servers["notes"]
    monkeypatch.delenv("AEL_NODE", raising=False)
    with pytest.raises(mcp.MCPError, match="Node.js of the AEL desktop app") as err:
        mcp.sync(server, p.base)
    assert err.value.type == "McpUnavailable"
    monkeypatch.setenv("AEL_NODE", "relative/node")
    with pytest.raises(mcp.MCPError, match="desktop app"):
        server.argv()
    monkeypatch.setenv("AEL_NODE", sys.executable)  # any program stands in for node here
    assert server.argv() == [sys.executable, SERVER] and server.where == f"ael-node {SERVER}"
    assert mcp.sync(server, p.base).is_file()


def test_a_changed_tool_is_refused_until_synced_again(tmp_path):
    p, reg, _ = synced(tmp_path)
    binding = reg.resolve("mcp.notes.search_notes").binding["mcp"]
    changed = policy(tmp_path, env={"FAKE_MCP_V2": "1"}).mcp.servers["notes"]
    with pytest.raises(CapabilityError) as e:
        mcp.call(binding, {"query": "purr"}, changed)
    assert e.value.type == "McpContractChanged" and "ael mcp sync" in str(e.value)


def test_timeouts_and_crashes(tmp_path):
    p, reg, _ = synced(tmp_path, timeout="1s")
    server = p.mcp.servers["notes"]
    with pytest.raises(CapabilityError) as e:
        mcp.call(reg.resolve("mcp.notes.slow").binding["mcp"], {"seconds": 3}, server)
    assert e.value.type == "McpTimeout"
    # the stuck server was dropped: the next call gets a fresh one
    assert mcp.call(reg.resolve("mcp.notes.search_notes").binding["mcp"], {"query": "bark"}, server)["text"]
    broken = mcp.ServerConfig("notes", (sys.executable, "-c", "import sys; print('bye', file=sys.stderr)"))
    with pytest.raises(CapabilityError) as e:
        mcp.Client(broken)
    assert e.value.type == "McpUnavailable" and "bye" in str(e.value)
    with pytest.raises(CapabilityError) as e:
        mcp.Client(mcp.ServerConfig("notes", ("/no/such/program",)))
    assert e.value.type == "McpUnavailable"


# ------------------------------------------------------------------ workflows


SRC = """
workflow find {
  input { word: String }
  permissions { mcp.notes: ["*"] }
  step hits { use mcp.notes.search_notes  query: input.word  max_results: 5 }
  step gone { use mcp.notes.delete_note  name: "cats" }
  output { text = hits.text  deleted = gone.text }
}
"""


def run_find(p, reg, **opts):
    result = check_source(SRC, reg)
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, SRC)
    assert doc["capabilities"]["mcp.notes.search_notes@1.0.0"]["binding"]["mcp"]["tool"] == "searchNotes"
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    return Runtime(doc, b, RunOptions(policy=p, workdir=p.base, **opts)).run_sync("find", {"word": "purr"})


def test_workflow_calls_mcp_tools_under_the_policy(tmp_path):
    _, reg, _ = synced(tmp_path)
    r = run_find(policy(tmp_path, approvals=[]), reg)
    assert r.ok, r.error
    assert r.outputs == {"text": "Cats purr when content.", "deleted": "deleted cats"}
    assert "E0304" in [d.code for d in check_source(SRC.replace('mcp.notes: ["*"]', 'mcp.other: ["*"]'),
                                                    reg).diagnostics.errors]
    r = run_find(policy(tmp_path, grants={}), reg)
    assert r.error["type"] == "PermissionDenied" and "mcp.notes" in r.error["message"]


def test_untrusted_tools_need_approval_and_can_wait(tmp_path):
    _, reg, _ = synced(tmp_path)
    store = SQLiteStore(str(tmp_path / "runs.sqlite3"))
    p = policy(tmp_path)  # default approvals: external and irreversible
    first = run_find(p, reg, store=store)
    assert first.status == "waiting" and first.pending_approvals == ["hits"]  # effects run in source order
    b = Bindings()
    b.bind_contracts(store.get_run(first.run_id)["ir"]["capabilities"])  # the pinned contracts, binding included
    store.decide(first.run_id, "hits", True, "tester")
    second = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=p)))
    assert second.status == "waiting" and second.pending_approvals == ["gone"]
    store.decide(first.run_id, "gone", True, "tester")
    done = asyncio.run(resume(store, first.run_id, b, RunOptions(policy=p)))
    assert done.ok and done.outputs["deleted"] == "deleted cats" and done.nodes["hits"].restored
    store.close()


def test_cli_sync_list_and_check(tmp_path, monkeypatch, capsys):
    (tmp_path / "ael.toml").write_text(
        f'[permissions]\n"mcp.notes" = ["*"]\n\n[mcp.servers.notes]\ncommand = [{json.dumps(sys.executable)}, {json.dumps(str(SERVER))}]\n'
        'effects = { searchNotes = "read" }\n')
    (tmp_path / "find.ael").write_text(SRC)
    monkeypatch.chdir(tmp_path)
    assert main(["check", "find.ael"]) != 0  # not synced yet: the tools are unknown
    capsys.readouterr()
    assert main(["mcp", "sync"]) == 0
    out = capsys.readouterr().out
    assert "notes: 6 tools" in out and "mcp.notes.search_notes  [read]" in out
    assert (tmp_path / ".ael" / "mcp" / "notes.json").is_file()
    assert main(["mcp", "list"]) == 0 and "needs mcp.notes" in capsys.readouterr().out
    assert main(["check", "find.ael"]) == 0
    assert main(["mcp", "sync", "nope"]) != 0


def test_the_mcp_example_end_to_end(tmp_path, monkeypatch, capsys):
    import shutil

    root = Path(__file__).parent.parent / "examples"
    shutil.copytree(root / "mcp", tmp_path / "mcp")
    shutil.copytree(root / "data", tmp_path / "data")
    toml = (tmp_path / "mcp" / "ael.toml").read_text().replace('"python3"', json.dumps(sys.executable))
    (tmp_path / "mcp" / "ael.toml").write_text(toml)
    monkeypatch.chdir(tmp_path / "mcp")
    assert main(["mcp", "sync"]) == 0
    assert main(["check", "search_notes.ael"]) == 0
    capsys.readouterr()
    assert main(["run", "search_notes.ael", "-i", "word=local", "--no-store", "-q"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["files"]["files"] == ["agents.md", "local-first.txt", "notes.txt"]
    assert out["hits"].startswith("local-first.txt:1: Local-first software")


# ------------------------------------------------------------------ both eras, HTTP, keys and sign-ins

from fake_mcp_server import FakeHttpMcp  # noqa: E402


def test_a_stateless_server_over_stdio(tmp_path):
    p, reg, manifest = synced(tmp_path, env={"FAKE_MCP_ERA": "modern"})
    server = p.mcp.servers["notes"]
    client = mcp.POOL.get(server)
    assert client.era == "modern" and client.version == "2026-07-28" and client.info["supportedVersions"]
    out = mcp.call(reg.resolve("mcp.notes.search_notes").binding["mcp"], {"query": "purr"}, server)
    assert out["text"] == "Cats purr when content."
    with pytest.raises(CapabilityError) as e:  # an InputRequiredResult: AEL offers no elicitation or roots
        mcp.call(reg.resolve("mcp.notes.ask_back").binding["mcp"], {}, server)
    assert e.value.type == "McpUnsupported"


def test_a_server_silent_before_initialize_is_still_reached(tmp_path, monkeypatch):
    monkeypatch.setattr(mcp, "PROBE_S", 0.3)
    p, reg, _ = synced(tmp_path, env={"FAKE_MCP_ERA": "silent"})
    client = mcp.POOL.get(p.mcp.servers["notes"])
    assert client.era == "legacy" and client.version == "2025-11-25"


def test_a_server_of_a_later_version_is_refused(tmp_path):
    p = policy(tmp_path, env={"FAKE_MCP_ERA": "future"})
    with pytest.raises(CapabilityError, match="speaks MCP 2027-01-01") as e:
        mcp.Client(p.mcp.servers["notes"])
    assert e.value.type == "McpUnsupported"


@pytest.fixture
def remote():
    servers = []

    def make(**kw):
        servers.append(FakeHttpMcp(**kw))
        return servers[-1]

    yield make
    for s in servers:
        s.close()


def http_policy(tmp_path, url, **server):
    data = {"permissions": {"mcp.remote": ["*"]}, "mcp": {"servers": {"remote": {"url": url, "timeout": "5s",
                                                                                 **server}}}}
    if "key" in server:
        data["keys"] = {server["key"]: {"urls": [url.rsplit("/", 1)[0]]}}
    return Policy.from_dict(data, base=str(tmp_path), source="test")


def test_a_stateless_server_over_http(tmp_path, remote):
    fake = remote()
    p = http_policy(tmp_path, fake.url)
    server = p.mcp.servers["remote"]
    path = mcp.sync(server, p.base)
    names = [c["name"] for c in json.loads(path.read_text())["capabilities"]]
    assert "mcp.remote.weather" in names and "mcp.remote.bad_header" not in names  # its x-mcp-header is invalid
    client = mcp.POOL.get(server)
    assert client.era == "modern" and "bad_header" in client.excluded
    reg = Registry.default([str(path)])
    out = mcp.call(reg.resolve("mcp.remote.weather").binding["mcp"], {"region": "Zürich", "options": {"metric": True}},
                   server)
    assert out["text"] == "sunny in Zürich"
    sent = fake.seen[-1]["headers"]
    assert sent["Mcp-Method"] == "tools/call" and sent["Mcp-Name"] == "weather"
    assert sent["Mcp-Param-Region"] == "=?base64?WsO8cmljaA==?=" and sent["Mcp-Param-Metric"] == "true"
    assert sent["MCP-Protocol-Version"] == "2026-07-28" and "Mcp-Session-Id" not in sent
    assert "text/event-stream" in sent["Accept"]
    assert fake.seen[-1]["message"]["params"]["_meta"]["io.modelcontextprotocol/clientCapabilities"] == {}
    assert mcp.call(reg.resolve("mcp.remote.search_notes").binding["mcp"], {"query": "bark"}, server)["text"]
    assert "remote:" not in " ".join(p.mcp.describe()).replace("server remote:", "")  # on this computer


def test_event_streams_and_sessions_of_the_handshake_era(tmp_path, remote):
    fake = remote(era="legacy", stream=True)
    p = http_policy(tmp_path, fake.url)
    server = p.mcp.servers["remote"]
    path = mcp.sync(server, p.base)
    reg = Registry.default([str(path)])
    client = mcp.POOL.get(server)
    assert client.era == "legacy" and client.transport.session
    assert "bad_header" in client.list_tools()  # x-mcp-header means nothing in this era
    out = mcp.call(reg.resolve("mcp.remote.search_notes").binding["mcp"], {"query": "purr"}, server)
    assert out["text"] == "Cats purr when content."
    assert fake.answers and fake.answers[-1]["error"]["code"] == -32601  # the sampling request was refused
    assert fake.answers[-1]["id"] == "srv-9"
    fake.sessions.clear()  # the server forgets the session: AEL starts a new one and goes on
    out = mcp.call(reg.resolve("mcp.remote.search_notes").binding["mcp"], {"query": "bark"}, server)
    assert out["text"] == "Dogs bark at the mail."
    assert [m["message"]["method"] for m in fake.seen if (m["message"] or {}).get("method")][-4:] == \
        ["tools/call", "initialize", "notifications/initialized", "tools/call"]  # the 404, a new session, again
    mcp.POOL.close()
    assert fake.seen[-1]["verb"] == "DELETE" and not fake.sessions


def test_a_key_from_the_policy(tmp_path, remote, monkeypatch):
    fake = remote(token="sk-remote-1")
    p = http_policy(tmp_path, fake.url, key="tracker")
    server = p.mcp.servers["remote"]
    monkeypatch.delenv("AEL_APIKEY_TRACKER", raising=False)
    with pytest.raises(CapabilityError) as e:
        mcp.Client(server, mcp.Auth(p.keys))
    assert e.value.type == "KeyMissing" and fake.seen == []
    monkeypatch.setenv("AEL_APIKEY_TRACKER", "wrong")
    with pytest.raises(CapabilityError, match="refused the key 'tracker'") as e:
        mcp.Client(server, mcp.Auth(p.keys))
    assert e.value.type == "McpRefused"
    monkeypatch.setenv("AEL_APIKEY_TRACKER", "sk-remote-1")
    client = mcp.Client(server, mcp.Auth(p.keys))
    assert "weather" in client.list_tools()
    assert fake.seen[-1]["headers"]["Authorization"] == "Bearer sk-remote-1"
    with pytest.raises(CapabilityError, match="refused requests without a key"):
        mcp.Client(http_policy(tmp_path, fake.url).mcp.servers["remote"])


def test_a_sign_in_held_by_the_app(tmp_path, remote):
    fake = remote(token="fresh-token")
    p = http_policy(tmp_path, fake.url, oauth=True)
    server = p.mcp.servers["remote"]
    with pytest.raises(CapabilityError) as e:
        mcp.Client(server)
    assert e.value.type == "McpSignIn"
    asked = []

    def tokens(name, fresh, scope):
        asked.append((name, fresh, scope))
        if scope:
            return "wider-token"
        return "fresh-token" if fresh else "stale-token"

    client = mcp.Client(server, mcp.Auth(tokens=tokens))
    assert asked[:2] == [("remote", False, None), ("remote", True, None)]  # a 401, then a fresh token
    path = mcp.sync(server, p.base, auth=mcp.Auth(tokens=tokens))
    reg = Registry.default([str(path)])
    fake.scope_needed = "notes:write"
    fake.granted = {"wider-token": "notes:read notes:write"}
    out = mcp.call(reg.resolve("mcp.remote.search_notes").binding["mcp"], {"query": "purr"}, server,
                   auth=mcp.Auth(tokens=tokens))
    assert out["text"] and ("remote", True, "notes:write") in asked  # step-up: the scope the server named
    fake.granted = {}
    with pytest.raises(CapabilityError, match="needs more access") as e:
        mcp.call(reg.resolve("mcp.remote.search_notes").binding["mcp"], {"query": "purr"}, server,
                 auth=mcp.Auth(tokens=lambda *a: "fresh-token"))
    assert e.value.type == "McpRefused"
    client.close()


def test_http_server_settings(tmp_path):
    p = http_policy(tmp_path, "https://mcp.example.com/mcp", oauth=True)
    server = p.mcp.servers["remote"]
    assert server.transport == "http" and server.remote and server.cwd is None
    assert "remote: each call's arguments go to this server" in p.describe()
    assert server.to_dict()["where"] == "https://mcp.example.com/mcp"
    for bad in ({"url": "http://mcp.example.com/mcp"}, {"url": "ftp://x/"}, {"url": "https://u:p@x.com/"},
                {"url": "https://x.com/", "command": ["x"]}, {}, {"url": "https://x.com/", "env": {"A": "1"}},
                {"url": "https://x.com/", "key": "k", "oauth": True}, {"command": ["x"], "oauth": True},
                {"url": "https://x.com/", "key": "Bad Key"}, {"url": "https://x.com/", "oauth": "yes"}):
        with pytest.raises(PolicyError):
            Policy.from_dict({"mcp": {"servers": {"s": bad}}}, base="/")
    with pytest.raises(PolicyError, match="which \\[keys\\] does not have"):
        Policy.from_dict({"mcp": {"servers": {"s": {"url": "https://x.com/", "key": "k"}}}}, base="/")
    with pytest.raises(PolicyError, match="may not be sent to"):
        Policy.from_dict({"keys": {"k": {"urls": ["y.com"]}},
                          "mcp": {"servers": {"s": {"url": "https://x.com/", "key": "k"}}}}, base="/")
    assert Policy.from_dict({"mcp": {"servers": {"s": {"url": "http://localhost:3000/mcp"}}}}, base="/")


def test_header_values_and_annotations():
    assert mcp.header_value("Hello, 世界") == "=?base64?SGVsbG8sIOS4lueVjA==?="
    assert mcp.header_value("us-west1") == "us-west1" and mcp.header_value(42) == "42"
    assert mcp.header_value(True) == "true" and mcp.header_value(" padded").startswith("=?base64?")
    assert mcp.header_value("=?base64?abc?=") == "=?base64?" + "PT9iYXNlNjQ/YWJjPz0=" + "?="
    assert mcp.header_value("a\nb").startswith("=?base64?")

    def tool(**props):
        return {"inputSchema": {"type": "object", "properties": props}}

    assert mcp.param_headers(tool(a={"type": "string", "x-mcp-header": "A"},
                                  o={"type": "object", "properties": {"b": {"type": "integer", "x-mcp-header": "B"}}}))
    assert mcp.param_headers(tool(a={"type": "string", "x-mcp-header": "A"}))[0] == [(("a",), "A")]
    for bad in (tool(a={"type": "number", "x-mcp-header": "A"}), tool(a={"type": "string", "x-mcp-header": ""}),
                tool(a={"type": "string", "x-mcp-header": "A B"}),
                tool(a={"type": "string", "x-mcp-header": "Dup"}, b={"type": "string", "x-mcp-header": "dup"})):
        assert mcp.param_headers(bad)[1]


def test_the_app_gives_sign_ins_over_the_accounts_job_stream(tmp_path, remote):
    import threading
    import time

    from ael.capabilities.impl.mcp import auth
    from ael.personal import tokens

    fake = remote(token="tok-mcp-0123456789")
    p = http_policy(tmp_path, fake.url, oauth=True)
    hub = tokens.AppAccounts()
    tokens.install(hub)
    jobs, loop = [], asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, daemon=True).start()

    async def follow():
        async for chunk in hub.follow():
            if chunk.startswith("event: job"):
                job = json.loads(chunk.split("data: ", 1)[1])
                jobs.append(job)
                hub.complete(job["id"], {"access_token": "tok-mcp-0123456789", "expires_in": 3600})

    task = asyncio.run_coroutine_threadsafe(follow(), loop)
    try:
        deadline = time.monotonic() + 5
        while not hub.attached:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        client = mcp.Client(p.mcp.servers["remote"], auth(p))
        assert "weather" in client.list_tools()
        assert [{k: j[k] for k in ("op", "kind", "server", "fresh")} for j in jobs] == \
            [{"op": "token", "kind": "mcp", "server": "remote", "fresh": False}]  # one token, kept in memory
        client.close()
    finally:
        loop.call_soon_threadsafe(task.cancel)
        deadline = time.monotonic() + 5
        while hub.attached and time.monotonic() < deadline:
            time.sleep(0.01)
        tokens.install(None, hub)
        loop.call_soon_threadsafe(loop.stop)
