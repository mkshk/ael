"""The tool index (ael.toolindex): records, sync by hash, keyword and hybrid search, filters, the eval gate."""
import copy
import hashlib
import json
import math
import sqlite3
import time
from pathlib import Path

import pytest

from ael import toolindex as ti
from ael.capabilities import Registry
from ael.mcp import ServerConfig, contract
from ael.toolindex import Searcher, ToolIndex, ToolIndexError, records
from ael.toolindex_eval import (connector_queries, evaluate, evaluate_connectors, labelled, pack_tasks,
                                planner_tasks)

REG = Registry.default()
PACKS = Path(__file__).resolve().parents[2] / "packs"


def bag_of_words(texts: list[str]) -> tuple[list[list[float]], str]:
    """A stand-in embedding model: each word adds to one of 64 dimensions. Similar words, similar vectors."""
    out = []
    for text in texts:
        v = [0.0] * 64
        for word in ti.terms(text.split("Query: ")[-1]):
            v[int(hashlib.sha256(word.encode()).hexdigest(), 16) % 64] += 1.0
        v[0] += 0.01  # never all zeros
        out.append(v)
    return out, "bow"


@pytest.fixture(scope="module")
def index():
    idx = ToolIndex()
    idx.sync(records(REG.all()))
    return idx


def names(hits):
    return [h.record["name"] for h in hits]


def test_this_python_has_fts5():
    assert ti.has_fts5()  # CI runs this on macOS, Windows and Linux: the index needs FTS5


def test_every_builtin_tool_has_a_record_with_its_own_catalog():
    recs = records(REG.all())
    assert len(recs) == len(REG.names()) and all(not r["derived"] and r["source"] == "builtin" for r in recs)
    move = next(r for r in recs if r["name"] == "filesystem.move")
    assert move["domain"] == "files" and move["verb"] == "update" and "rename" in move["tags"]
    assert {"name": "from", "type": "Path", "required": True} in move["inputs"]
    assert move["permissions"] == [{"scope": "filesystem.delete", "target": "from"},
                                   {"scope": "filesystem.write", "target": "to"}]


def test_an_mcp_tool_gets_a_derived_catalog():
    reg = Registry.default()
    config = ServerConfig("crm", ("crm-server",))
    tool = {"name": "createInvoice", "description": "Create an invoice for a customer. Returns its id.",
            "inputSchema": {"type": "object", "properties": {"customer": {"type": "string"}}}}
    reg.add_manifest({"manifest_version": 1, "capabilities": [contract(tool, config)]}, "mcp-crm.json")
    rec = next(r for r in records(reg.all()) if r["name"].startswith("mcp.crm."))
    assert rec["derived"] and rec["source"] == "mcp" and rec["domain"] == "mcp" and rec["verb"] == "create"
    assert rec["use_when"] == "Create an invoice for a customer." and "crm" in rec["tags"]
    idx = ToolIndex()
    idx.sync(records(reg.all()))
    assert names(idx.search("make an invoice for a client", sources=["mcp"])) == [rec["name"]]


def test_sync_adds_updates_and_removes_by_content_hash():
    idx = ToolIndex()
    recs = records(REG.all())
    assert idx.sync(recs) == {"added": len(recs), "updated": 0, "removed": 0, "total": len(recs)}
    assert idx.sync(recs) == {"added": 0, "updated": 0, "removed": 0, "total": len(recs)}
    changed = copy.deepcopy(recs)
    changed[0]["phrases"].append("a brand new way to say it")
    assert idx.sync(changed[:-1])["updated"] == 1 and idx.status()["tools"] == len(recs) - 1
    assert idx.describe(recs[-1]["name"]) is None and idx.describe(recs[0]["name"]) == changed[0]
    assert names(idx.search("brand new way", connected=()))[0] == recs[0]["name"]


def test_keyword_search_finds_tools_by_their_words(index):
    assert names(index.search("rename a file", limit=3))[0] == "filesystem.move"
    assert names(index.search("zip up the reports"))[0] == "filesystem.zip"
    assert names(index.search("send an email to a client"))[0] == "mail.send"
    assert names(index.search("transcribe a recording"))[0] == "media.transcribe"
    assert names(index.search("erase the folder"))[0] == "filesystem.delete_dir"  # erase: a synonym of delete


def test_a_tool_named_in_the_query_comes_first(index):
    assert names(index.search("use filesystem.hash on the download"))[0] == "filesystem.hash"
    assert names(index.search("filesystem.nope"))[0:1] != ["filesystem.nope"]


def test_filters(index):
    files = index.search("delete", domains=["files"], limit=20)
    assert files and all(h.record["domain"] == "files" for h in files)
    assert set(names(index.search("delete", effects=["irreversible"], domains=["files"]))) == {
        "filesystem.delete", "filesystem.delete_dir"}
    assert all(h.record["verb"] == "search" for h in index.search("find", verbs=["search"]))
    assert index.search("mail", sources=["mcp"]) == []
    listed = index.search("", domains=["git"])
    assert names(listed) == ["git.commit", "git.diff", "git.status"] and listed[0].score == 0.0
    for bad in ({"domains": ["nowhere"]}, {"verbs": ["frobnicate"]}, {"effects": ["any"]}, {"sources": ["web"]}):
        with pytest.raises(ToolIndexError):
            index.search("x", **bad)


@pytest.mark.parametrize("query", ['"', 'AND OR NOT', "(((", "name: *", "a^b", "NEAR(a b)", "' OR 1=1 --", "\0",
                                   "ünïcödé fïlé", "..", "*"])
def test_no_query_is_fts5_syntax(index, query):
    index.search(query)  # never raises


def test_hybrid_search_uses_embeddings_and_a_changed_record_is_embedded_again():
    idx = ToolIndex()
    recs = records(REG.all())
    idx.sync(recs)
    assert len(idx.pending("bow")) == len(recs)
    assert idx.embed_pending(bag_of_words, "bow", batch=10) == len(recs)
    assert idx.pending("bow") == [] and idx.status("bow")["embedded"] == len(recs)
    searcher = Searcher(idx, bag_of_words, "bow")
    hits, mode = searcher.search("rename a file", connected=())
    assert mode == "hybrid" and "filesystem.move" in names(hits[:3])
    move = next(h for h in hits if h.record["name"] == "filesystem.move")
    assert move.to_dict()["matched"] == ["keyword", "meaning"] and move.keyword_rank == 1
    changed = copy.deepcopy(recs)
    changed[0]["description"] += " Changed."
    idx.sync(changed)
    assert [n for n, _, _ in idx.pending("bow")] == [recs[0]["name"]]
    stale = idx.pending("bow")[0]
    changed[0]["description"] += " Again."
    idx.sync(changed)
    assert idx.store("bow", [(stale[0], stale[2], [1.0] * 64)]) == 0  # embedded from text that has since changed


def test_a_search_falls_back_to_keywords_when_the_model_is_away():
    idx = ToolIndex()
    idx.sync(records(REG.all()))
    idx.embed_pending(bag_of_words, "bow")

    def down(texts):
        raise ConnectionRefusedError("no model server")

    hits, mode = Searcher(idx, down, "bow").search("rename a file")
    assert mode == "keyword" and hits[0].record["name"] == "filesystem.move"
    assert Searcher(ToolIndex(), bag_of_words, "bow").search("x")[1] == "keyword"  # nothing embedded yet


def test_bad_vectors_are_refused():
    for vector in ([], [0.0, 0.0], [math.nan, 1.0], [math.inf]):
        with pytest.raises(ToolIndexError):
            ti._unit(vector)


def test_the_index_file_persists_and_an_old_schema_is_rebuilt(tmp_path):
    path = ti.index_path(tmp_path)
    assert path == tmp_path / ".ael" / "tools-index.sqlite3"
    idx = ToolIndex(path)
    idx.sync(records(REG.all()))
    idx.close()
    again = ToolIndex(path)
    assert again.status()["tools"] == len(REG.names())
    again.close()
    con = sqlite3.connect(path)
    con.execute("UPDATE meta SET value = '0' WHERE key = 'schema'")
    con.commit()
    con.close()
    rebuilt = ToolIndex(path)
    assert rebuilt.status()["tools"] == 0  # derived data: an index of another schema starts again
    rebuilt.close()
    (tmp_path / "junk.sqlite3").write_bytes(b"not a database at all" * 100)
    with pytest.raises(ToolIndexError):
        ToolIndex(tmp_path / "junk.sqlite3")


def test_searcher_syncs_once_per_registry():
    searcher = Searcher(ToolIndex())
    assert searcher.ensure(REG)["added"] == len(REG.names())
    assert searcher.ensure(REG) is None
    assert searcher.ensure(REG, key="other")["added"] == 0


def test_the_eval_set_names_real_tools():
    known = set(REG.names())
    for item in labelled():
        assert item["expect"] and set(item["expect"]) <= known, item
    for task in planner_tasks() + pack_tasks(PACKS):
        assert task["need"] and all(set(alts) <= known for alts in task["need"]), task


def test_keyword_retrieval_meets_the_gate(index):
    """Keyword-only, as CI has no model. Hybrid search is measured on a machine with the embed model
    (docs/TOOLS.md); these bounds sit just under the keyword-only results, so a regression fails here."""
    report = evaluate(Searcher(index), labelled(), planner_tasks() + pack_tasks(PACKS))
    assert report["mode"] == "keyword" and report["queries"] >= 100 and report["tasks"] >= 25
    assert report["recall"]["@10"] >= 0.90 and report["recall"]["@5"] >= 0.87 and report["mrr"] >= 0.72, report
    assert report["coverage"]["@20"] >= 0.75, report


def test_connector_retrieval_meets_the_gate(index):
    """Requests for connector operations: named services, and services the person has but the request does not
    name. Keyword-only; the bounds sit just under the results (docs/TOOLS.md)."""
    queries = connector_queries()
    known = set(REG.names())
    assert len(queries) >= 150 and all(q["expect"] and set(q["expect"]) <= known for q in queries)
    report = evaluate_connectors(Searcher(index), queries)
    assert report["unnamed"] >= 25
    assert report["recall"]["@1"] >= 0.82 and report["recall"]["@5"] >= 0.95 and report["mrr"] >= 0.88, report
    unnamed = evaluate_connectors(Searcher(index), [q for q in queries if q.get("connected")])
    assert unnamed["recall"]["@5"] >= 0.84 and unnamed["mrr"] >= 0.77, unnamed


def test_every_account_connected_leaves_the_built_in_tools_first(index):
    """A person with an account at every service: the built-in eval is barely changed, as a connector's tool
    comes after the person's own unless it matches more of the request (ael.toolindex.UNNAMED_CONNECTOR)."""
    from ael.connectors import spec

    report = evaluate(Searcher(index), labelled(), planner_tasks() + pack_tasks(PACKS),
                      connected=tuple(spec.services()))
    assert report["recall"]["@10"] >= 0.90 and report["recall"]["@5"] >= 0.87 and report["mrr"] >= 0.72, report
    assert report["coverage"]["@20"] >= 0.75, report


def test_a_request_that_does_not_name_a_service_prefers_the_persons_own_tools(index):
    dropbox = ("dropbox",)
    assert names(index.search("rename a file", connected=dropbox))[0] == "filesystem.move"
    assert names(index.search("rename the file in Dropbox", connected=dropbox))[0] == "dropbox.move"
    assert names(index.search("refund the order", connected=("shopify",)))[0] == "shopify.refund_order"
    assert not any(n.startswith("shopify.") for n in names(index.search("refund the order", connected=())))


def test_a_thousand_tools_are_searched_quickly():
    base = records(REG.all())
    recs = []
    for i in range(1000):
        rec = copy.deepcopy(base[i % len(base)])
        rec["name"] = f"{rec['name']}_{i}"
        recs.append(rec)
    idx = ToolIndex()
    idx.sync(recs)
    idx.store("m", [(n, h, [float((i * 7 + j) % 13) + 1 for j in range(256)])
                    for i, (n, _, h) in enumerate(idx.pending("m"))])
    vector = [1.0] * 256
    idx.search("warm up", query_vector=vector, model="m")
    started = time.perf_counter()
    for item in labelled()[:30]:
        assert idx.search(item["q"], query_vector=vector, model="m")
    mean_ms = (time.perf_counter() - started) * 1000 / 30
    assert mean_ms < 500, mean_ms  # about 6 ms on the dev box; the measured figures are in docs/TOOLS.md


def test_hit_dict_is_json(index):
    hit = index.search("rename a file")[0].to_dict()
    assert json.loads(json.dumps(hit))["name"] == "filesystem.move"
    assert set(hit) == {"name", "version", "title", "summary", "category", "icon", "domain", "verb", "effect",
                        "source", "score", "matched"}


# ------------------------------------------------------------------ the catalog block of a contract

from ael.capabilities.contract import ManifestError, parse_manifest  # noqa: E402

GOOD = {"domain": "files", "verb": "read", "objects": ["file"], "tags": ["peek"], "phrases": ["look at a file"],
        "use_when": "To look at a file.", "examples": [{"args": {"path": "a.txt", "count": 3}, "note": "three lines"}]}


def manifest(catalog):
    return {"manifest_version": 1, "capabilities": [{
        "name": "demo.peek", "version": "1.0.0", "description": "Peek.", "effect": "read",
        "input": {"path": "Path", "count": {"type": "Int", "default": 1}}, "output": "String",
        "permissions": [{"scope": "filesystem.read", "target": "path"}], "catalog": catalog}]}


def test_a_good_catalog_is_kept_and_not_part_of_the_contract():
    _, specs = parse_manifest(manifest(GOOD), "test", {})
    assert specs[0].catalog == GOOD
    assert "catalog" not in specs[0].to_dict() and specs[0].roster_dict()["catalog"]["domain"] == "files"


@pytest.mark.parametrize("change, message", [
    ({"domain": "space"}, "catalog.domain"),
    ({"verb": "frobnicate"}, "catalog.verb"),
    ({"phrases": []}, "catalog.phrases"),
    ({"phrases": ["x" * 121]}, "catalog.phrases"),
    ({"phrases": ["ok phrase"] * 9}, "catalog.phrases"),
    ({"tags": ["UPPER"]}, "tags"),
    ({"tags": [f"t{i}" for i in range(13)]}, "tags"),
    ({"objects": ["a" * 31]}, "objects"),
    ({"use_when": "x" * 201}, "use_when"),
    ({"examples": [{"args": {"nope": 1, "path": "a"}}]}, "no input named nope"),
    ({"examples": [{"args": {"count": 2}}]}, "required input path"),
    ({"examples": [{"args": {"path": "a", "count": "two"}}]}, "count"),
    ({"examples": [{"args": {"path": "a"}, "extra": 1}]}, "catalog.examples[0]"),
    ({"examples": [{"args": {"path": "a"}}] * 4}, "at most 3"),
    ({"surprise": True}, "unknown catalog keys"),
])
def test_a_bad_catalog_is_refused(change, message):
    with pytest.raises(ManifestError) as exc:
        parse_manifest(manifest({**GOOD, **change}), "test", {})
    assert message in str(exc.value), str(exc.value)
