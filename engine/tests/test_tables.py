"""Local tables (ael.tables and table.*), data.parse_csv and time.now (decision 0015, item 10)."""
from __future__ import annotations

import asyncio
import json
import os
import re

import pytest

from ael.capabilities import Registry
from ael.capabilities.impl import data as data_impl
from ael.capabilities.impl import table as table_impl
from ael.checker import Checker
from ael.ir import lower
from ael.parser import parse
from ael.permissions import PermissionSet, is_name_scope
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError
from ael.tables import MAX_ROW_BYTES, MAX_ROWS, TableError, Tables

REG = Registry.default()


def compile_doc(source: str) -> dict:
    module, diags = parse(source)
    assert diags.ok, diags.sorted()
    result = Checker(module, REG, diags).check()
    assert diags.ok, [d.message for d in diags.sorted()]
    return lower(result, source, "test.ael")


def test_rows_are_added_merged_replaced_and_deleted(tmp_path):
    t = Tables.at(tmp_path)
    made = t.upsert("leads", "northwind.example", {"company": "Northwind", "score": 7})
    assert made == {"table": "leads", "key": "northwind.example", "created": True,
                    "row": {"company": "Northwind", "score": 7}}
    assert (tmp_path / ".ael" / "tables.sqlite3").is_file()
    if os.name != "nt":
        assert (tmp_path / ".ael" / "tables.sqlite3").stat().st_mode & 0o077 == 0
    merged = t.upsert("leads", "northwind.example", {"score": 9, "email": "hello@northwind.example"})
    assert merged["created"] is False and merged["row"] == {"company": "Northwind", "score": 9,
                                                            "email": "hello@northwind.example"}
    row = t.get("leads", "northwind.example")
    assert row["row"]["score"] == 9 and row["created"] <= row["updated"]
    replaced = t.upsert("leads", "northwind.example", {"company": "Northwind Ltd"}, merge=False)
    assert replaced["row"] == {"company": "Northwind Ltd"}
    assert t.get("leads", "nope") is None and t.get("other", "northwind.example") is None
    assert t.delete("leads", "northwind.example") is True and t.delete("leads", "northwind.example") is False
    assert t.tables() == []


def test_queries_filter_and_sort(tmp_path):
    t = Tables.at(tmp_path)
    for key, row in [("a", {"score": 3, "status": "new"}), ("b", {"score": 9, "status": "new"}),
                     ("c", {"score": "high", "status": "contacted"}), ("d", {"status": "new"}),
                     ("e", {"score": 6.5, "status": "new", "outreach": "queued"})]:
        t.upsert("leads", key, row)
    keys = lambda rows: [r["key"] for r in rows]  # noqa: E731
    assert keys(t.query("leads", order_by="score")) == ["b", "e", "a", "c", "d"]  # numbers, text, then missing
    assert keys(t.query("leads", order_by="score", descending=False)) == ["a", "e", "b", "c", "d"]
    assert keys(t.query("leads", where={"status": "new"}, order_by="key", descending=False)) == ["a", "b", "d", "e"]
    assert keys(t.query("leads", exclude={"outreach": "queued"}, at_least={"score": 5})) == ["b"]
    assert keys(t.query("leads", order_by="key", descending=False, limit=2, offset=1)) == ["b", "c"]
    assert t.count("leads") == 5 and t.tables()[0]["rows"] == 5
    assert keys(t.dump("leads")) == ["a", "b", "c", "d", "e"]
    assert t.drop("leads") == 5 and t.count("leads") == 0
    with pytest.raises(TableError, match="limit"):
        t.query("leads", limit=0)
    with pytest.raises(TableError, match="where"):
        t.query("leads", where=["status"])


def test_reading_a_missing_store_creates_nothing(tmp_path):
    t = Tables.at(tmp_path)
    assert t.query("leads") == [] and t.get("leads", "x") is None and t.tables() == []
    assert not (tmp_path / ".ael").exists()


@pytest.mark.parametrize("table, key, row, message", [
    ("Leads", "k", {}, "invalid table name"),
    ("1leads", "k", {}, "invalid table name"),
    ("leads", "", {}, "key"),
    ("leads", "x" * 513, {}, "key"),
    ("leads", "k", ["not", "a", "row"], "object"),
    ("leads", "k", {"n": float("nan")}, "plain JSON"),
    ("leads", "k", {"big": "x" * MAX_ROW_BYTES}, "256 KB"),
])
def test_bad_rows_are_refused(tmp_path, table, key, row, message):
    with pytest.raises(TableError, match=message):
        Tables.at(tmp_path).upsert(table, key, row)


def test_a_full_table_refuses_new_rows(tmp_path, monkeypatch):
    import ael.tables as tables_mod

    monkeypatch.setattr(tables_mod, "MAX_ROWS", 2)
    t = Tables.at(tmp_path)
    t.upsert("leads", "a", {})
    t.upsert("leads", "b", {})
    with pytest.raises(TableError, match="full"):
        t.upsert("leads", "c", {})
    t.upsert("leads", "a", {"still": "updatable"})
    assert MAX_ROWS == 100_000


def test_table_names_are_scoped_like_memory_collections(tmp_path):
    assert is_name_scope("table.read") and is_name_scope("table.write") and is_name_scope("memory.read")
    perms = PermissionSet.from_values({"table.write": ["leads", "crm_*"]}, str(tmp_path))
    assert perms.allows("table.write", "leads", str(tmp_path))
    assert perms.allows("table.write", "crm_deals", str(tmp_path))
    assert not perms.allows("table.write", "outreach", str(tmp_path))


def ctx(tmp_path, scopes=("table.read", "table.write")) -> CallContext:
    pol = Policy.from_dict({"permissions": {s: ["*"] for s in scopes}}, base=str(tmp_path))
    return CallContext("run-1", "step", "table.upsert@1.0.0", 0, permissions=pol.permissions, workdir=str(tmp_path),
                       policy=pol)


def test_the_capabilities_keep_tables_next_to_the_policy(tmp_path):
    c = ctx(tmp_path)
    table_impl.upsert({"table": "leads", "key": "a", "row": {"score": 2}, "merge": True}, c)
    assert table_impl.get({"table": "leads", "key": "a"}, c)["row"] == {"score": 2}
    assert len(table_impl.query({"table": "leads", "limit": 10}, c)) == 1
    assert table_impl.delete({"table": "leads", "key": "a"}, c) is True
    with pytest.raises(CapabilityError) as e:
        table_impl.upsert({"table": "Bad", "key": "a", "row": {}}, c)
    assert e.value.type == "TableError"
    nowhere = CallContext("run-1", "step", "table.get@1.0.0", 0, workdir=str(tmp_path), policy=None)
    with pytest.raises(CapabilityError) as e:
        table_impl.get({"table": "leads", "key": "a"}, nowhere)
    assert e.value.type == "NoTables"


WORKFLOW = """\
workflow keep {
  input { company: String  score: Int }
  permissions { table.write: ["leads"]  table.read: ["leads"] }
  step saved {
    use table.upsert
    table: "leads"
    key: lower(input.company)
    row: { company: input.company, score: input.score }
  }
  step best {
    use table.query
    table: "leads"
    at_least: { score: 5 }
    after: [saved]
  }
  output { created = saved.created  best = len(best) }
}
"""


def test_a_workflow_keeps_rows_under_its_grants(tmp_path):
    doc = compile_doc(WORKFLOW)
    pol = Policy.from_dict({"permissions": {"table.write": ["leads"], "table.read": ["leads"]}}, base=str(tmp_path))
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    run = asyncio.run(Runtime(doc, bindings, RunOptions(policy=pol, approver=lambda r: True,
                                                        workdir=str(tmp_path))).run("keep", {"company": "Acme",
                                                                                              "score": 7}))
    assert run.status == "succeeded", run.error
    assert run.outputs == {"created": True, "best": 1}
    # the policy grants another table only: the same workflow is refused
    other = Policy.from_dict({"permissions": {"table.write": ["crm"], "table.read": ["crm"]}}, base=str(tmp_path))
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    run = asyncio.run(Runtime(doc, bindings, RunOptions(policy=other, workdir=str(tmp_path))).run(
        "keep", {"company": "Acme", "score": 7}))
    assert run.status == "failed" and run.error["type"] == "PermissionDenied"


# ---------------------------------------------------------------- data.parse_csv and time.now

def test_parse_csv():
    rows = data_impl.parse_csv({"text": "\ufeffcompany, website\n\nAcme,https://acme.example\n\"Big, Co\",\n",
                                "limit": 10}, None)
    assert rows == [{"company": "Acme", "website": "https://acme.example"}, {"company": "Big, Co", "website": ""}]
    assert data_impl.parse_csv({"text": "a;b\n1;2\n", "delimiter": ";"}, None) == [{"a": "1", "b": "2"}]
    assert data_impl.parse_csv({"text": "a\tb\n1\t2\n", "delimiter": "tab"}, None) == [{"a": "1", "b": "2"}]
    assert data_impl.parse_csv({"text": ",x\n1,2,3\n"}, None) == [{"column_1": "1", "x": "2"}]
    assert len(data_impl.parse_csv({"text": "a\n" + "1\n" * 50, "limit": 3}, None)) == 3
    for bad in ({"text": "a", "delimiter": ";;"}, {"text": "a", "delimiter": '"'}, {"text": "a", "limit": 0}):
        with pytest.raises(CapabilityError):
            data_impl.parse_csv(bad, None)


def test_time_now_is_local_and_consistent():
    got = data_impl.now({}, None)
    assert set(got) == {"now", "today", "yesterday", "tomorrow", "week_ago", "weekday", "hour", "timezone"}
    assert got["now"].startswith(got["today"]) and re.fullmatch(r"\d{4}-\d\d-\d\d", got["week_ago"])
    assert got["yesterday"] < got["today"] < got["tomorrow"] and 0 <= got["hour"] <= 23
    spec = REG.resolve("time.now")
    assert spec.effect == "read" and not spec.permissions


def test_the_new_capabilities_are_in_the_registry():
    for name in ("table.upsert", "table.get", "table.query", "table.delete", "data.parse_csv", "time.now",
                 "feed.read", "document.export", "notify.send", "mail.label", "mail.move", "linkedin.post"):
        assert REG.resolve(name) is not None, name
    assert REG.resolve("table.delete").effect == "irreversible"
    assert REG.resolve("linkedin.post").effect == "external"
    assert json.dumps(REG.resolve("table.query").to_dict())
