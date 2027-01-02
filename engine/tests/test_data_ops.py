"""Rows of data (decision 0025): data.filter, sort, select, join, group, pivot, unpivot, describe, dedupe, compute,
slice, union, flatten, get, convert, to_csv and chart; and data.calculate (decision 0031). Pure functions: no
context is needed beyond a log."""
from __future__ import annotations

import pytest

from ael.capabilities.impl import dataops as d
from ael.runtime.errors import CapabilityError


class Ctx:
    def __init__(self):
        self.logs = []

    def log(self, message, **data):
        self.logs.append(message)


C = Ctx()
SALES = [
    {"region": "North", "month": "Jan", "sales": 120, "rep": "Ana"},
    {"region": "South", "month": "Jan", "sales": "95", "rep": "Bo"},  # a number written as text, as in a CSV file
    {"region": "North", "month": "Feb", "sales": 80.5, "rep": "ana"},
    {"region": "West", "month": "Feb", "sales": None, "rep": ""},
]


def test_numbers_written_as_text_count_as_numbers():
    assert [d.number(v) for v in (12, 12.5, "12", " 7 ", "1,234.5", "12%", "-0.5", ".5")] == \
        [12, 12.5, 12, 7, 1234.5, 0.12, -0.5, 0.5]
    assert [d.number(v) for v in ("12a", "", None, True, "1,23", "nan", "inf")] == [None] * 7


def test_filter():
    f = lambda where, **kw: [r["region"] for r in d.filter_rows({"rows": SALES, "where": where, **kw}, C)]
    assert f([{"column": "sales", "op": "gt", "value": 90}]) == ["North", "South"]
    assert f([{"column": "region", "op": "eq", "value": "north"}]) == ["North", "North"]  # case ignored
    assert f([{"column": "region", "op": "eq", "value": "north"}], case_sensitive=True) == []
    assert f([{"column": "sales", "op": "eq", "value": 95}]) == ["South"]  # "95" == 95
    assert f([{"column": "sales", "op": "empty"}]) == ["West"]
    assert f([{"column": "rep", "op": "in", "value": ["ANA", "Bo"]}]) == ["North", "South", "North"]
    assert f([{"column": "sales", "op": "between", "value": [80, 100]}]) == ["South", "North"]
    assert f([{"column": "region", "op": "starts_with", "value": "no"},
              {"column": "month", "op": "eq", "value": "Feb"}]) == ["North"]
    assert f([{"column": "region", "op": "eq", "value": "West"}, {"column": "sales", "op": "gt", "value": 100}],
             match="any") == ["North", "West"]
    assert f([]) == ["North", "South", "North", "West"]
    with pytest.raises(CapabilityError, match="op is one of"):
        f([{"column": "x", "op": "like"}])


def test_sort_select_slice_dedupe_union():
    by_sales = d.sort_rows({"rows": SALES, "by": ["-sales"]}, C)
    assert [r["sales"] for r in by_sales] == [120, "95", 80.5, None]  # numbers by value; empty last
    assert [r["sales"] for r in d.sort_rows({"rows": SALES, "by": ["sales"]}, C)] == [80.5, "95", 120, None]
    two = d.sort_rows({"rows": SALES, "by": ["region", "-month"]}, C)
    assert [(r["region"], r["month"]) for r in two] == [("North", "Jan"), ("North", "Feb"), ("South", "Jan"),
                                                         ("West", "Feb")]
    assert d.select({"rows": SALES[:1], "columns": ["rep", "region"], "rename": {"rep": "Rep"}}, C) == \
        [{"Rep": "Ana", "region": "North"}]
    assert d.select({"rows": SALES[:1], "drop": ["month", "rep"]}, C) == [{"region": "North", "sales": 120}]
    assert [r["region"] for r in d.slice_rows({"rows": SALES, "start": -2}, C)] == ["North", "West"]
    assert len(d.slice_rows({"rows": SALES, "count": 1}, C)) == 1
    assert [r["rep"] for r in d.dedupe({"rows": SALES, "columns": ["region"]}, C)] == ["Ana", "Bo", ""]
    assert [r["rep"] for r in d.dedupe({"rows": SALES, "columns": ["region"], "keep": "last"}, C)] == ["Bo", "ana", ""]
    assert [r["rep"] for r in d.dedupe({"rows": SALES, "columns": ["rep"]}, C)] == ["Ana", "Bo", ""]  # Ana is ana
    assert len(d.dedupe({"rows": SALES + SALES[:2], }, C)) == 4
    assert d.union({"lists": [[{"a": 1}], [{"b": 2}]]}, C) == [{"a": 1, "b": None}, {"a": None, "b": 2}]


def test_join():
    orders = [{"id": 1, "customer": 10, "qty": 2}, {"id": 2, "customer": "11", "qty": 1}, {"id": 3, "customer": 99}]
    people = [{"customer": 10, "name": "Ana"}, {"customer": 11, "name": "Bo"}, {"customer": 12, "name": "Cy"}]
    inner = d.join({"left": orders, "right": people, "on": ["customer"]}, C)
    assert [(r["id"], r["name"]) for r in inner] == [(1, "Ana"), (2, "Bo")]  # "11" matches 11
    left = d.join({"left": orders, "right": people, "on": ["customer"], "how": "left"}, C)
    assert left[-1] == {"id": 3, "customer": 99, "qty": None, "name": None}
    outer = d.join({"left": orders, "right": people, "on": ["customer"], "how": "outer"}, C)
    assert outer[-1] == {"id": None, "customer": 12, "qty": None, "name": "Cy"}
    named = d.join({"left": [{"id": 1, "name": "x"}], "right": [{"ref": 1, "name": "y"}], "left_on": ["id"],
                    "right_on": ["ref"]}, C)
    assert named == [{"id": 1, "name": "x", "ref": 1, "name_right": "y"}]
    with pytest.raises(CapabilityError, match="give on"):
        d.join({"left": orders, "right": people}, C)


def test_group_pivot_unpivot():
    totals = d.group({"rows": SALES, "by": ["region"], "aggregates": [
        {"column": "sales", "op": "sum", "as": "total"}, {"op": "count"}, {"column": "rep", "op": "count_distinct"},
        {"column": "sales", "op": "mean"}]}, C)
    assert totals == [{"region": "North", "total": 200.5, "count": 2, "count_distinct_rep": 1, "mean_sales": 100.25},
                      {"region": "South", "total": 95, "count": 1, "count_distinct_rep": 1, "mean_sales": 95},
                      {"region": "West", "total": None, "count": 1, "count_distinct_rep": 0, "mean_sales": None}]
    assert d.group({"rows": SALES}, C) == [{"count": 4}]
    assert d.group({"rows": SALES, "aggregates": [{"column": "sales", "op": "median"}, {"column": "rep", "op": "max"}]},
                   C) == [{"median_sales": 95, "max_rep": "ana"}]
    with pytest.raises(CapabilityError, match="both named"):
        d.group({"rows": SALES, "aggregates": [{"op": "count"}, {"op": "count"}]}, C)
    table = d.pivot({"rows": SALES, "index": ["region"], "columns": "month", "values": "sales", "fill": 0}, C)
    assert table == [{"region": "North", "Jan": 120, "Feb": 80.5}, {"region": "South", "Jan": 95, "Feb": 0},
                     {"region": "West", "Jan": 0, "Feb": None}]
    counts = d.pivot({"rows": SALES, "index": ["month"], "columns": "region"}, C)
    assert counts[0] == {"month": "Jan", "North": 1, "South": 1, "West": None}
    long = d.unpivot({"rows": [{"region": "N", "jan": 5, "feb": 7}], "keep": ["region"], "name": "month",
                      "value": "sales"}, C)
    assert long == [{"region": "N", "month": "jan", "sales": 5}, {"region": "N", "month": "feb", "sales": 7}]


def test_describe():
    cols = {c["column"]: c for c in d.describe({"rows": SALES + [{"region": "x", "day": "2026-01-02"}]}, C)}
    s = cols["sales"]
    assert (s["type"], s["count"], s["empty"], s["min"], s["max"], s["sum"], s["median"]) == \
        ("number", 3, 2, 80.5, 120, 295.5, 95)
    assert cols["region"]["type"] == "text" and cols["region"]["top"][0] == {"value": "North", "count": 2}
    assert cols["day"]["type"] == "date" and cols["day"]["min"] == "2026-01-02"


def test_calculate_works_figures_out_exactly_and_takes_numbers_only():
    # M22 (decision 0031): a 9B model added up wrong, so a block that adds up is given data.calculate
    calc = lambda expr: d.calculate({"expression": expr}, C)  # noqa: E731
    assert calc("12.4 + 7.5 + 38 + 56.2 + 21.9") == 136
    assert calc("round(136 * 0.45, 2)") == 61.2
    assert calc("$120.00 + 45.50 + 310.25 + 89.99") == 565.74  # a currency sign is left out
    assert calc("0.1 + 0.2") == 0.3 and calc("sum(6500, 12000, 5100)") == 23600
    assert calc("(2.35 - 2.10) / 2.10 * 100") == pytest.approx(11.9047619)
    for bad, said in (("miles * 0.45", "miles is not a number"), ("1 / 0", "no number"), ('"a" & "b"', "no number"),
                      ("1,234.50 + 2", "unexpected"), ("__import__('os')", "no function")):
        with pytest.raises(CapabilityError, match=said):
            calc(bad)


def test_compute_is_a_small_safe_formula_language():
    rows = [{"Unit price": 2.5, "qty": "4", "sold": "2026-01-01", "back": "2026-01-31"}, {"Unit price": 3, "qty": ""}]
    run = lambda expr, rs=rows: [r["x"] for r in d.compute({"rows": rs, "column": "x", "expression": expr}, C)]
    assert run("[Unit price] * qty") == [10, None]  # an empty cell makes an empty result
    assert run("round([Unit price] / 3, 2)") == [0.83, 1]
    assert run('if(qty > 3, "many", "few")') == ["many", "few"]
    assert run('concat(upper("a"), "-", len("abc"))') == ["A-3", "A-3"]
    assert run('"n" & 1 + 2') == ["n3", "n3"]
    assert run("qty / 0") == [None, None]
    assert run("not empty(qty) and qty >= 4") == [True, False]
    assert run("days_between(sold, back)") == [30, None]
    assert run("coalesce(qty, 0) + 1") == [5, 1]
    assert run("-(2 + 3) * 2 % 4") == [-2, -2]
    for bad, message in (("__import__('os')", "no function __import__"), ("qty.real", "cannot read"),
                         ("(1", "expected \\)"), ("nope * 2", "names nope"), ("1 +", "expected more"),
                         ("(" * 400 + "1" + ")" * 400, "nested too deeply"), ("", "up to 1000")):
        with pytest.raises(CapabilityError, match=message):
            run(bad)


def test_flatten_and_get():
    api = {"data": {"items": [{"id": 1, "owner": {"name": "Ana"}, "tags": ["a", "b"]},
                              {"id": 2, "owner": {"name": "Bo"}, "tags": [], "extra": [{"k": 1}]}]}}
    rows = d.flatten({"value": api, "path": "data.items"}, C)
    assert rows == [{"id": 1, "owner.name": "Ana", "tags": "a, b"},
                    {"id": 2, "owner.name": "Bo", "tags": "", "extra": '[{"k": 1}]'}]
    assert d.get({"value": api, "path": "data.items[*].owner.name"}, C) == ["Ana", "Bo"]
    assert d.get({"value": api, "path": "$.data.items[-1].id"}, C) == 2
    assert d.get({"value": api, "path": 'data["items"][0].tags[1]'}, C) == "b"
    assert d.get({"value": api, "path": "data.nothing", "default": 0}, C) == 0


def test_convert_and_to_csv():
    ctx = Ctx()
    rows = [{"day": "31/12/2026", "n": "1,5", "ok": "yes", "zip": 7}, {"day": "2026-13-01", "n": "2.5", "ok": "maybe"}]
    out = d.convert({"rows": rows, "types": {"day": "date", "n": "number", "ok": "bool", "zip": "text"},
                     "date_format": "%d/%m/%Y"}, ctx)
    assert out[0] == {"day": "2026-12-31", "n": None, "ok": True, "zip": "7"}
    assert out[1] == {"day": None, "n": 2.5, "ok": None}
    assert ctx.logs == ["3 values could not be converted and are left empty"]
    text = d.to_csv({"rows": [{"a": 1, "b": "=cmd"}, {"a": 2.0, "b": True}]}, C)
    assert text == "a,b\r\n1,'=cmd\r\n2,TRUE\r\n"
    assert d.to_csv({"rows": [{"a": "=x"}], "protect_formulas": False, "delimiter": ";"}, C) == "a\r\n=x\r\n"


def test_chart():
    out = d.chart({"rows": SALES[:3], "x": "region", "y": ["sales"], "title": "Sales"}, C)
    assert out["svg"].startswith("<svg") and out["labels"] == ["North", "South", "North"]
    assert out["series"] == [{"name": "sales", "values": [120, 95, 80.5]}]
    assert "Sales" in out["description"]
    with pytest.raises(CapabilityError, match="at most 60"):
        d.chart({"rows": [{"x": i, "y": i} for i in range(61)], "x": "x", "y": ["y"]}, C)
