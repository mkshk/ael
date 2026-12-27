"""Tool search over the local API: /v1/capabilities/search and /v1/capabilities/index (docs/SERVE.md)."""
import json
import time
import urllib.parse

import pytest

pytest.importorskip("starlette")

from ael import toolindex  # noqa: E402
from test_serve import serve  # noqa: E402,F401  (the fixture)

KEEP = """\
workflow keep {
  description: "Keep a recipe card in the kitchen notebook"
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


def search(client, query="", token="app", **params):
    qs = urllib.parse.urlencode({"q": query, **params}, doseq=True)
    return client.get(f"/v1/capabilities/search?{qs}", token=token)


def test_search_ranks_tools_and_says_how(serve):  # noqa: F811
    client = serve()
    status, _, data = search(client, "rename a file", limit=3)
    assert status == 200 and data["query"] == "rename a file" and data["mode"] == "keyword"  # no embed role
    assert [r["name"] for r in data["results"]][0] == "filesystem.move" and len(data["results"]) == 3
    first = data["results"][0]
    assert first["status"] == {"state": "ready", "reasons": []} and first["matched"] == ["keyword"]
    assert first["title"] == "Move or rename" and first["domain"] == "files" and first["effect"] == "write"
    assert search(client, "rename a file", token="editor")[0] == 200  # the editor may search too
    assert (client.profile.root / ".ael" / "tools-index.sqlite3").is_file()


def test_filters_and_listing(serve):  # noqa: F811
    client = serve()
    status, _, data = search(client, "", domain="git")
    assert status == 200 and data["mode"] == "list" and [r["name"] for r in data["results"]] == [
        "git.commit", "git.diff", "git.status"]
    status, _, data = search(client, "delete", effect="irreversible", domain=["files", "mail"])
    assert status == 200 and {r["name"] for r in data["results"]} >= {"filesystem.delete", "filesystem.delete_dir"}
    assert all(r["effect"] == "irreversible" for r in data["results"])
    status, _, data = search(client, "generate text and zip files", ready="1")
    assert status == 200 and data["results"] and all(r["status"]["state"] == "ready" for r in data["results"])
    assert "filesystem.zip" in {r["name"] for r in data["results"]}
    assert "llm.generate" not in {r["name"] for r in data["results"]}  # no models in the profile: needs setup
    assert "llm.generate" in {r["name"] for r in search(client, "generate text and zip files")[2]["results"]}


@pytest.mark.parametrize("params", [{"limit": "0"}, {"limit": "101"}, {"limit": "x"}, {"domain": "nowhere"},
                                    {"verb": "zap"}, {"effect": "maybe"}, {"source": "web"}, {"q": "x" * 501}])
def test_bad_queries_are_refused(serve, params):  # noqa: F811
    client = serve()
    status, _, data = search(client, **{"q": "files", **params})
    assert status == 400 and data["error"]["code"] == "bad_query", data


def test_saved_tools_are_found_and_the_index_follows_changes(serve):  # noqa: F811
    client = serve()
    assert "tool.keep" not in {r["name"] for r in search(client, "recipe card kitchen")[2]["results"]}
    status, _, _ = client.post("/v1/tools", {"name": "keep", "source": KEEP})
    assert status == 201
    status, _, data = search(client, "recipe card kitchen", source="tool")
    assert status == 200 and [r["name"] for r in data["results"]] == ["tool.keep"]
    assert data["results"][0]["domain"] == "tools" and data["results"][0]["source"] == "tool"
    assert client.request("DELETE", "/v1/tools/keep")[0] == 200
    assert search(client, "recipe card kitchen", source="tool")[2]["results"] == []


def test_index_status_and_embedding_in_the_background(serve, monkeypatch):  # noqa: F811
    client = serve("""
[models]
provider = "ollama"
url = "http://127.0.0.1:9"

[models.roles]
embed = "fake-embedder"
""")
    calls = []

    def fake_embed(policy):
        def embed(texts):
            calls.append(len(texts))
            return [[1.0 + (hash(t) % 7), 2.0, 3.0] for t in texts], "fake-embedder"

        return embed, "fake-embedder"

    monkeypatch.setattr("ael.serve.tools_api.policy_embedder", fake_embed)
    status, _, data = client.get("/v1/capabilities/index")
    assert status == 200 and data["model"] == "fake-embedder" and data["tools"] > 80
    deadline = time.monotonic() + 20
    while data["embedding"]["state"] != "done":
        assert time.monotonic() < deadline, data
        time.sleep(0.05)
        data = client.get("/v1/capabilities/index")[2]
    assert data["embedded"] == data["tools"] and sum(calls) == data["tools"]
    status, _, found = search(client, "rename a file")
    assert status == 200 and found["mode"] == "hybrid"
    assert client.post("/v1/capabilities/index", token="editor")[0] == 403  # starting work: the app only
    assert client.post("/v1/capabilities/index")[2]["embedding"]["state"] == "done"


def test_a_model_server_that_is_away_leaves_keyword_search(serve, monkeypatch):  # noqa: F811
    client = serve("""
[models]
provider = "ollama"
url = "http://127.0.0.1:9"

[models.roles]
embed = "nothing-listens-there"
""")
    status, _, data = search(client, "rename a file")
    assert status == 200 and data["mode"] == "keyword" and data["results"][0]["name"] == "filesystem.move"
    deadline = time.monotonic() + 30
    state = client.get("/v1/capabilities/index")[2]["embedding"]
    while state["state"] == "running":
        assert time.monotonic() < deadline
        time.sleep(0.1)
        state = client.get("/v1/capabilities/index")[2]["embedding"]
    assert state["state"] == "failed" and state["error"]
    assert search(client, "rename a file")[2]["mode"] == "keyword"


def test_a_broken_policy_still_searches_by_keyword(serve):  # noqa: F811
    client = serve("this is not [toml")
    status, _, data = search(client, "zip up the reports")
    assert status == 200 and data["results"][0]["name"] == "filesystem.zip"
    assert data["results"][0]["status"]["state"] in ("ready", "needs_setup")


def test_the_index_file_is_not_in_a_backup(serve):  # noqa: F811
    from ael.backup import _profile_files

    client = serve()
    search(client, "anything")
    assert (client.profile.root / ".ael" / toolindex.INDEX_FILE).is_file()
    skipped = []
    names = [name for name, _ in _profile_files(client.profile.root, skipped)]
    assert not any(toolindex.INDEX_FILE in n for n in names + skipped), (names, skipped)
    assert "profile/ael.toml" in names and json.dumps(names)  # the rest goes in as before
