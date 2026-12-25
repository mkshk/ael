"""Watched memory folders ([[memory.watch]]) and the /v1/memory endpoints of `ael serve`."""
from __future__ import annotations

import os
import shutil
import threading
import time

import pytest

from ael.ingest import Ingest, MemoryConfig
from ael.memory import SQLiteMemory
from ael.policy import Policy, PolicyError
from fake_server import FakeServer
from test_memory import Embedder, bag


@pytest.fixture
def server():
    s = FakeServer()
    yield s
    s.close()


@pytest.fixture
def mem(tmp_path):
    m = SQLiteMemory(str(tmp_path / "memory.sqlite3"))
    yield m
    m.close()


def watch_policy(server, folder, embed=True, extra=""):
    roles = '"default" = "chat:1"' + ('\n"embed" = "emb:1"' if embed else "")
    text = f"""
[models]
url = "{server.url}"
[models.roles]
{roles}

[[memory.watch]]
folder = "{folder.as_posix()}"
collection = "notes"
{extra}
"""
    import tomllib

    return Policy.from_dict(tomllib.loads(text), base=str(folder.parent), source="test")


# ------------------------------------------------------------------ the policy section


def test_the_policy_section(tmp_path):
    base = str(tmp_path)
    cfg = MemoryConfig.from_dict({"watch": [{"folder": "notes", "collection": "notes"},
                                            {"folder": "~/x", "collection": "x", "pattern": "*.md",
                                             "recursive": False}]}, "p", base)
    a, b = cfg.watches
    assert a.folder == os.path.realpath(os.path.join(base, "notes")) and a.recursive and a.pattern == "*"
    assert b.folder == os.path.realpath(os.path.expanduser("~/x")) and not b.recursive and b.written == "~/x"
    for bad, why in (({"watch": [{"folder": "a"}]}, "collection"),
                     ({"watch": [{"collection": "a"}]}, "folder"),
                     ({"watch": [{"folder": "a", "collection": "a b"}]}, "invalid collection"),
                     ({"watch": [{"folder": "a", "collection": "a", "extra": 1}]}, "unknown keys"),
                     ({"watch": [{"folder": "a", "collection": "a", "pattern": "x/*.md"}]}, "pattern"),
                     ({"watch": [{"folder": "a", "collection": "a", "recursive": "yes"}]}, "recursive"),
                     ({"watch": [{"folder": "a", "collection": "a"}] * 2}, "already watched"),
                     ({"watch": [{"folder": f"f{i}", "collection": "a"} for i in range(33)]}, "at most 32"),
                     ({"other": 1}, r"unknown \[memory\] keys"),
                     ({"watch": {"folder": "a"}}, "array of tables")):
        with pytest.raises(ValueError, match=why):
            MemoryConfig.from_dict(bad, "p", base)
    with pytest.raises(PolicyError, match="collection"):
        Policy.from_dict({"memory": {"watch": [{"folder": "a"}]}}, base=base)
    policy = Policy.from_dict({"memory": {"watch": [{"folder": "notes", "collection": "notes"}]}}, base=base)
    assert "memory: notes is watched into the collection notes" in policy.describe()
    assert Policy.from_dict({}, base=base).memory.watches == []


# ------------------------------------------------------------------ indexing


def make_ingest(mem, policy_box, tmp_path):
    later = lambda: time.time() + 100  # noqa: E731 - every file has settled
    return Ingest(mem, lambda: policy_box[0], tmp_path / "state", clock=later)


def test_a_watched_folder_is_indexed_and_followed(server, mem, tmp_path):
    emb = Embedder(server)
    folder = tmp_path / "notes"
    (folder / "sub").mkdir(parents=True)
    (folder / "cats.md").write_text("Cats purr when they are happy.", encoding="utf-8")
    (folder / "sub" / "dogs.txt").write_text("Dogs bark at the moon.", encoding="utf-8")
    (folder / "photo.bin").write_bytes(b"\x00\x01")
    (folder / ".hidden.md").write_text("secret", encoding="utf-8")
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    real = os.path.realpath(folder)
    assert sorted(mem.sources("notes")) == [os.path.join(real, "cats.md"), os.path.join(real, "sub", "dogs.txt")]
    (status,) = ingest.status()["watches"]
    assert status["state"] == "watching" and status["files"] == {"indexed": 2, "failed": 0, "skipped": 1}
    assert status["collection"] == "notes" and status["pending"] == 0
    hits = mem.search("notes", "emb:1", bag("why do cats purr"), 1)
    assert hits[0]["text"] == "Cats purr when they are happy." and hits[0]["metadata"]["index"] == 0
    calls = len(emb.texts)
    ingest.tick()
    assert len(emb.texts) == calls  # nothing changed: nothing embedded again
    # a changed file replaces its chunks; a deleted one loses them
    (folder / "cats.md").write_text("Cats sleep most of the day.", encoding="utf-8")
    os.utime(folder / "cats.md", (time.time() + 5, time.time() + 5))
    (folder / "sub" / "dogs.txt").unlink()
    ingest.tick()
    assert [i["text"] for i in mem.items("notes")] == ["Cats sleep most of the day."]
    assert ingest.status()["watches"][0]["files"]["indexed"] == 1


def test_a_missing_folder_deletes_nothing(server, mem, tmp_path):
    Embedder(server)
    folder = tmp_path / "drive"
    folder.mkdir()
    (folder / "a.md").write_text("Alpha notes.", encoding="utf-8")
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    assert len(mem.items("notes")) == 1
    shutil.move(str(folder), str(tmp_path / "unplugged"))
    ingest.tick()
    (status,) = ingest.status()["watches"]
    assert status["state"] == "error" and "nothing is deleted" in status["error"]
    assert len(mem.items("notes")) == 1
    shutil.move(str(tmp_path / "unplugged"), str(folder))
    ingest.tick()
    assert ingest.status()["watches"][0]["state"] == "watching" and len(mem.items("notes")) == 1


def test_without_an_embed_model_files_wait(server, mem, tmp_path):
    Embedder(server)
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "a.md").write_text("Alpha notes.", encoding="utf-8")
    box = [watch_policy(server, folder, embed=False)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    (status,) = ingest.status()["watches"]
    assert "ModelUnavailable" in status["error"] and status["pending"] == 1 and mem.collections() == []
    box[0] = watch_policy(server, folder)  # the person adds the embed role: the file is indexed
    ingest.tick()
    assert ingest.status()["watches"][0]["error"] is None and len(mem.items("notes")) == 1


def test_bad_files_are_reported_and_other_files_still_indexed(server, mem, tmp_path):
    Embedder(server)
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "broken.docx").write_bytes(b"not a zip")
    (folder / "good.md").write_text("Good notes.", encoding="utf-8")
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    (status,) = ingest.status()["watches"]
    assert status["files"] == {"indexed": 1, "failed": 1, "skipped": 0}
    assert status["problems"][0]["file"] == "broken.docx" and "InvalidDocument" in status["problems"][0]["error"]


def test_a_watch_removed_from_the_policy_stops(server, mem, tmp_path):
    Embedder(server)
    folder = tmp_path / "notes"
    folder.mkdir()
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    assert len(ingest.status()["watches"]) == 1
    box[0] = Policy.from_dict({}, base=str(tmp_path))
    ingest.tick()
    assert ingest.status()["watches"] == []
    (folder / "a.md").write_text("Alpha.", encoding="utf-8")
    ingest.tick()
    assert mem.collections() == []


def test_a_deleted_collection_is_indexed_again(server, mem, tmp_path):
    Embedder(server)
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "a.md").write_text("Alpha notes.", encoding="utf-8")
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    assert mem.drop("notes")  # the person deletes the collection while the folder is watched
    ingest.tick()
    assert [i["text"] for i in mem.items("notes")] == ["Alpha notes."]
    assert ingest.status()["watches"][0]["files"]["indexed"] == 1


def test_watching_a_folder_again(server, mem, tmp_path):
    emb = Embedder(server)
    folder = tmp_path / "notes"
    folder.mkdir()
    (folder / "a.md").write_text("Alpha notes.", encoding="utf-8")
    (folder / "b.md").write_text("Beta notes.", encoding="utf-8")
    box = [watch_policy(server, folder)]
    ingest = make_ingest(mem, box, tmp_path)
    ingest.tick()
    assert len(list((tmp_path / "state").glob("*.json"))) == 1
    watched = box[0]
    box[0] = Policy.from_dict({}, base=str(tmp_path))  # stop watching: the progress is forgotten
    ingest.tick()
    assert list((tmp_path / "state").glob("*.json")) == []
    (folder / "b.md").unlink()  # deleted while not watched
    calls = len(emb.texts)
    box[0] = watched
    ingest.tick()
    assert [i["text"] for i in mem.items("notes")] == ["Alpha notes."]  # b.md's items went
    assert len(emb.texts) == calls  # a.md was read again, but not embedded again
    assert ingest.status()["watches"][0]["files"] == {"indexed": 1, "failed": 0, "skipped": 0}


def test_symlinks_are_not_followed(server, mem, tmp_path):
    if os.name == "nt":
        pytest.skip("symlinks need privileges on Windows")
    Embedder(server)
    outside = tmp_path / "outside.md"
    outside.write_text("Private outside text.", encoding="utf-8")
    folder = tmp_path / "notes"
    folder.mkdir()
    os.symlink(outside, folder / "link.md")
    os.symlink(tmp_path, folder / "linkdir")
    ingest = make_ingest(mem, [watch_policy(server, folder)], tmp_path)
    ingest.tick()
    assert mem.collections() == []


# ------------------------------------------------------------------ ael serve: /v1/memory

pytest.importorskip("starlette")

from ael.serve import Profile, Tokens, build_app  # noqa: E402
from ael.serve.server import bind, make_server  # noqa: E402
from ael.store import open_store  # noqa: E402
from test_serve import Client  # noqa: E402


@pytest.fixture
def serve_memory(tmp_path, server):
    started = []

    def start(with_memory=True, watch=None) -> Client:
        tokens = Tokens.generate()
        profile = Profile.open(tmp_path / f"data{len(started)}")
        policy = (f'[permissions]\n"memory.read" = ["*"]\n\n[models]\nurl = "{server.url}"\n'
                  f'[models.roles]\n"default" = "chat:1"\n"embed" = "emb:1"\n')
        if watch is not None:
            policy += f'\n[[memory.watch]]\nfolder = "{watch.as_posix()}"\ncollection = "notes"\n'
        profile.policy_path.write_text(policy, encoding="utf-8")
        store = open_store(profile.store_url)
        memory = SQLiteMemory(str(profile.root / "memory.sqlite3")) if with_memory else None
        app = build_app(profile, store, tokens, memory=memory, watch_interval_s=0.1,
                        memory_error=None if with_memory else "pgvector is missing")
        sock = bind("127.0.0.1", 0)
        srv = make_server(app)
        thread = threading.Thread(target=srv.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        deadline = time.monotonic() + 15
        while not srv.started:
            assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
            time.sleep(0.01)
        started.append((srv, thread, sock, store, memory))
        c = Client(sock.getsockname()[1], tokens, profile, app.manager)
        c.memory = memory
        return c

    yield start
    for srv, thread, sock, store, memory in started:
        srv.should_exit = True
        thread.join(20)
        sock.close()
        store.close()
        if memory is not None:
            memory.close()


def test_the_memory_endpoints(serve_memory, server):
    Embedder(server)
    c = serve_memory()
    texts = ["Cats purr when happy.", "Dogs bark at night.", "Invoices are due monthly."]
    c.memory.upsert("notes", "emb:1", [{"text": t, "source": "a.md"} for t in texts[:2]] +
                    [{"text": texts[2], "source": "b.md"}], [bag(t) for t in texts])
    c.memory.upsert("agent.helper", "emb:1", [{"text": "Remember the milk."}], [bag("Remember the milk.")])
    status, _, data = c.get("/v1/memory")
    assert status == 200 and data["available"] and data["backend"] == "sqlite"
    assert [(x["name"], x["count"], x["agent"]) for x in data["collections"]] == [
        ("agent.helper", 1, "helper"), ("notes", 3, None)]
    status, _, data = c.get("/v1/memory/collections/notes?limit=2")
    assert status == 200 and len(data["items"]) == 2 and data["sources"] == ["a.md", "b.md"]
    status, _, data = c.get("/v1/memory/collections/notes?source=b.md")
    assert [i["text"] for i in data["items"]] == [texts[2]]
    status, _, data = c.post("/v1/memory/collections/notes/search", {"query": "why do cats purr", "top_k": 1})
    assert status == 200 and data["hits"][0]["text"] == texts[0]
    ident = data["hits"][0]["id"]
    status, _, data = c.request("PUT", f"/v1/memory/collections/notes/items/{ident}", {"text": "Cats purr a lot."})
    assert status == 200 and data["text"] == "Cats purr a lot." and data["source"] == "a.md"
    status, _, data = c.post("/v1/memory/collections/notes/delete", {"ids": [ident]})
    assert status == 200 and data["deleted"] == 1
    status, _, data = c.post("/v1/memory/collections/notes/delete", {"source": "b.md"})
    assert data["deleted"] == 1 and len(c.memory.items("notes")) == 1
    status, _, data = c.request("DELETE", "/v1/memory/collections/agent.helper")
    assert status == 200 and c.memory.collection("agent.helper") is None
    # refusals
    assert c.get("/v1/memory", token="editor")[0] == 403
    assert c.post("/v1/memory/collections/notes/search", {"query": "x"}, token="editor")[0] == 403
    assert c.get("/v1/memory/collections/nope")[0] == 404
    assert c.get("/v1/memory/collections/a%20b")[2]["error"]["code"] == "InvalidCollection"
    assert c.post("/v1/memory/collections/notes/delete", {"ids": ["x"], "source": "y"})[0] == 400
    assert c.post("/v1/memory/collections/notes/search", {"query": ""})[0] == 400
    assert c.request("PUT", "/v1/memory/collections/notes/items/nope", {"text": "x"})[0] == 404


def test_without_a_memory_index_the_endpoints_say_why(serve_memory):
    c = serve_memory(with_memory=False)
    status, _, data = c.get("/v1/memory")
    assert status == 200 and not data["available"] and data["error"] == "pgvector is missing"
    status, _, data = c.get("/v1/memory/collections/notes")
    assert status == 503 and data["error"]["code"] == "MemoryUnavailable"


def test_serve_runs_the_watches(serve_memory, server, tmp_path):
    Embedder(server)
    folder = tmp_path / "watched"
    folder.mkdir()
    (folder / "a.md").write_text("Alpha notes about cats.", encoding="utf-8")
    old = time.time() - 60
    os.utime(folder / "a.md", (old, old))
    c = serve_memory(watch=folder)
    deadline = time.monotonic() + 15
    while True:
        data = c.get("/v1/memory")[2]
        if data["watches"] and data["watches"][0]["files"]["indexed"] == 1:
            break
        assert time.monotonic() < deadline, data
        time.sleep(0.1)
    assert data["collections"][0]["name"] == "notes" and data["watches"][0]["state"] == "watching"
    status, _, policy = c.get("/v1/policy")
    assert policy["memory"]["watch"][0]["collection"] == "notes"
