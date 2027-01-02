"""Rows of data (decision 0025): filter, sort, select, join, group, pivot, unpivot, describe, dedupe, compute,
slice, union, flatten, get, convert, to_csv and chart; and figures worked out with calculate (decision 0031). Pure
and deterministic: the same rows give the same result, so a step is safe to retry and its result is recorded like
any other.

A row is a map from column to value; rows come from sheet.read, data.parse_csv, data.parse_json, table.query or a
step's output. Numbers written as text ("12.5", as CSV files hold them) count as numbers where a number is asked
for (gt, sum, a numeric sort), so a CSV file and the same sheet in Excel give the same answers. Keys (group,
join, pivot, dedupe) match as a spreadsheet matches them: "12" is 12, and text matches without regard to case or
surrounding spaces.
"""
from __future__ import annotations

import json
import math
import re
import statistics
from datetime import date, datetime

from ...runtime.errors import CapabilityError

MAX_ROWS = 100_000
MAX_RESULT = 200_000  # rows a join may make
MAX_PIVOT_COLUMNS = 200
NUMBERISH = re.compile(r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$")
THOUSANDS = re.compile(r"^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$")


def _bad(message: str) -> CapabilityError:
    return CapabilityError(message, type="InputError", retryable=False)


def _rows(value, name: str = "rows") -> list[dict]:
    if not isinstance(value, list) or not all(isinstance(r, dict) for r in value):
        raise _bad(f"{name}: a list of rows, each a map from column to value")
    if len(value) > MAX_ROWS:
        raise _bad(f"{name}: at most {MAX_ROWS} rows")
    return value


def _names(value, name: str, required: bool = True) -> list[str]:
    if value is None and not required:
        return []
    if not isinstance(value, list) or not all(isinstance(c, str) and c for c in value) or (required and not value):
        raise _bad(f"{name}: a list of column names")
    return list(dict.fromkeys(value))


def number(value):
    """A number, or None: 12, 12.5, "12.5", "1,234.5" (thousands), " 7 " and "12%" (as 0.12) count."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        s = value.strip().replace("\u00a0", "")
        percent = s.endswith("%")
        if percent:
            s = s[:-1].strip()
        if THOUSANDS.match(s):
            s = s.replace(",", "")
        if not NUMBERISH.match(s):
            return None
        f = float(s)
        if not math.isfinite(f):
            return None
        if percent:
            return f / 100
        return int(f) if f.is_integer() and "." not in s and "e" not in s.lower() and abs(f) < 1e15 else f
    return None


def _empty(value) -> bool:
    return value is None or (isinstance(value, str) and not value.strip()) or value == [] or value == {}


def _text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    return str(value)


def _key(value):
    """A value as a key for grouping, joining, pivoting and de-duplicating, as spreadsheets match them: 12, 12.0
    and "12" are one key, and text matches without regard to case or the spaces around it ("Ana" is "ana ")."""
    n = number(value)
    if n is not None:
        return ("n", float(n))
    if _empty(value):
        return ("e", "")
    return ("t", _text(value).strip().casefold())


def _clean(value):
    """Numbers as tidy as they can be: 3.0 -> 3."""
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
        return int(value)
    if isinstance(value, float):
        return round(value, 10)
    return value


# ---------------------------------------------------------------- filter

OPS = ("eq", "ne", "gt", "gte", "lt", "lte", "contains", "not_contains", "starts_with", "ends_with", "in", "not_in",
       "empty", "not_empty", "between")


def _compare(a, b) -> int | None:
    """-1, 0 or 1; numbers by value, other values as text (ISO dates sort right); None when either is empty."""
    if _empty(a) or _empty(b):
        return None
    na, nb = number(a), number(b)
    if na is not None and nb is not None:
        return (na > nb) - (na < nb)
    ta, tb = _text(a).casefold(), _text(b).casefold()
    return (ta > tb) - (ta < tb)


def _same(a, b, case: bool = False) -> bool:
    """Equal as numbers when both are numbers (12, 12.0 and "12"), else as text, ignoring case unless asked."""
    na, nb = number(a), number(b)
    if na is not None and nb is not None:
        return na == nb
    ta, tb = _text(a).strip(), _text(b).strip()
    return ta == tb if case else ta.casefold() == tb.casefold()


def _matches(row: dict, cond: dict, case: bool) -> bool:
    column, op, want = cond.get("column"), cond.get("op") or "eq", cond.get("value")
    have = row.get(column)
    fold = (lambda s: s) if case else (lambda s: s.casefold())
    if op == "empty":
        return _empty(have)
    if op == "not_empty":
        return not _empty(have)
    if op in ("eq", "ne"):
        return _same(have, want, case) == (op == "eq")
    if op in ("in", "not_in"):
        if not isinstance(want, list):
            raise _bad(f"{op}: value is a list")
        return any(_same(have, w, case) for w in want) == (op == "in")
    if op in ("gt", "gte", "lt", "lte"):
        c = _compare(have, want)
        return c is not None and {"gt": c > 0, "gte": c >= 0, "lt": c < 0, "lte": c <= 0}[op]
    if op == "between":
        if not isinstance(want, list) or len(want) != 2:
            raise _bad("between: value is [low, high]")
        lo, hi = _compare(have, want[0]), _compare(have, want[1])
        return lo is not None and hi is not None and lo >= 0 and hi <= 0
    h, w = fold(_text(have)), fold(_text(want))
    return {"contains": w in h, "not_contains": w not in h, "starts_with": h.startswith(w),
            "ends_with": h.endswith(w)}[op]


def filter_rows(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    where = args.get("where") or []
    if not isinstance(where, list) or not all(isinstance(c, dict) for c in where):
        raise _bad("where: a list of conditions, each {column, op, value}")
    for c in where:
        if not isinstance(c.get("column"), str) or not c["column"]:
            raise _bad("each condition names its column")
        if (c.get("op") or "eq") not in OPS:
            raise _bad(f"op is one of {', '.join(OPS)}")
    match = args.get("match") or "all"
    if match not in ("all", "any"):
        raise _bad("match is all or any")
    case = args.get("case_sensitive", False) is True
    test = all if match == "all" else any
    return [r for r in rows if not where or test(_matches(r, c, case) for c in where)]


# ---------------------------------------------------------------- sort, select, slice, dedupe, union

def sort_rows(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    keys = _names(args.get("by"), "by")
    descending = args.get("descending", False) is True
    out = list(rows)
    for raw in reversed(keys):  # stable sorts, last key first
        down = descending != raw.startswith("-")
        col = raw[1:] if raw.startswith("-") and raw[1:] else raw
        values = [r.get(col) for r in out]
        numeric = all(number(v) is not None for v in values if not _empty(v))

        def sort_key(row, col=col, numeric=numeric):
            v = row.get(col)
            if _empty(v):
                return (1, 0)
            return (0, number(v)) if numeric else (0, _text(v).casefold())

        filled = [r for r in out if not _empty(r.get(col))]
        blank = [r for r in out if _empty(r.get(col))]
        filled.sort(key=sort_key, reverse=down)
        out = filled + blank  # empty cells last, either way
    return out


def select(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    columns = _names(args.get("columns"), "columns", required=False)
    drop = set(_names(args.get("drop"), "drop", required=False))
    rename = args.get("rename") or {}
    if not isinstance(rename, dict) or not all(isinstance(k, str) and isinstance(v, str) and v for k, v in rename.items()):
        raise _bad("rename: a map from a column's name to its new name")
    if not columns and not drop and not rename:
        raise _bad("give columns to keep, columns to drop, or columns to rename")
    out = []
    for r in rows:
        keep = columns or [k for k in r if k not in drop]
        out.append({rename.get(c, c): r.get(c) for c in keep if c not in drop})
    return out


def slice_rows(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    start, count = args.get("start", 0), args.get("count")
    if isinstance(start, bool) or not isinstance(start, int):
        raise _bad("start: a whole number (negative counts from the end)")
    if count is not None and (isinstance(count, bool) or not isinstance(count, int) or count < 0):
        raise _bad("count: a whole number, 0 or more")
    begin = start if start >= 0 else max(0, len(rows) + start)
    return rows[begin:] if count is None else rows[begin:begin + count]


def dedupe(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    columns = _names(args.get("columns"), "columns", required=False)
    keep = args.get("keep") or "first"
    if keep not in ("first", "last"):
        raise _bad("keep is first or last")
    seen: dict = {}
    for i, r in enumerate(rows):
        cols = columns or sorted(r)
        k = tuple(_key(r.get(c)) for c in cols) if columns else tuple((c, _key(r.get(c))) for c in cols)
        if k not in seen or keep == "last":
            seen[k] = i
    kept = sorted(seen.values())
    return [rows[i] for i in kept]


def union(args: dict, ctx) -> list[dict]:
    lists = args.get("lists")
    if not isinstance(lists, list) or not lists:
        raise _bad("lists: a list of row lists")
    out: list[dict] = []
    columns: dict[str, None] = {}
    for i, rows in enumerate(lists, 1):
        for r in _rows(rows, f"list {i}"):
            for k in r:
                columns.setdefault(k, None)
        out.extend(lists[i - 1])
        if len(out) > MAX_ROWS:
            raise _bad(f"at most {MAX_ROWS} rows in all")
    return [{c: r.get(c) for c in columns} for r in out]


# ---------------------------------------------------------------- join

def join(args: dict, ctx) -> list[dict]:
    left, right = _rows(args["left"], "left"), _rows(args["right"], "right")
    on = _names(args.get("on"), "on", required=False)
    left_on = _names(args.get("left_on"), "left_on", required=False) or on
    right_on = _names(args.get("right_on"), "right_on", required=False) or on
    if not left_on or len(left_on) != len(right_on):
        raise _bad("give on (columns both sides have), or left_on and right_on of the same length")
    how = args.get("how") or "inner"
    if how not in ("inner", "left", "right", "outer"):
        raise _bad("how is inner, left, right or outer")
    suffix = args.get("suffix") or "_right"
    index: dict[tuple, list[int]] = {}
    for j, r in enumerate(right):
        k = tuple(_key(r.get(c)) for c in right_on)
        if not any(part == ("e", "") for part in k):
            index.setdefault(k, []).append(j)
    right_cols: dict[str, None] = {}
    for r in right:
        for c in r:
            right_cols.setdefault(c, None)
    left_cols: dict[str, None] = {}
    for r in left:
        for c in r:
            left_cols.setdefault(c, None)
    shared_keys = {rc for lc, rc in zip(left_on, right_on) if lc == rc}

    def name(c: str) -> str | None:
        if c in shared_keys:
            return None  # the key, once
        return c + suffix if c in left_cols else c

    def merged(lrow: dict | None, rrow: dict | None) -> dict:
        out = {c: (lrow or {}).get(c) for c in left_cols}
        if lrow is None and rrow is not None:
            for lc, rc in zip(left_on, right_on):
                out[lc] = rrow.get(rc)
        for c in right_cols:
            n = name(c)
            if n is not None:
                out[n] = (rrow or {}).get(c)
        return out

    out, used = [], set()
    for lrow in left:
        k = tuple(_key(lrow.get(c)) for c in left_on)
        hits = index.get(k, [])
        for j in hits:
            used.add(j)
            out.append(merged(lrow, right[j]))
            if len(out) > MAX_RESULT:
                raise _bad(f"the join makes more than {MAX_RESULT} rows: join on columns that tell rows apart")
        if not hits and how in ("left", "outer"):
            out.append(merged(lrow, None))
    if how in ("right", "outer"):
        out.extend(merged(None, right[j]) for j in range(len(right)) if j not in used)
    return out


# ---------------------------------------------------------------- group and pivot

AGGREGATES = ("count", "count_distinct", "sum", "mean", "median", "min", "max", "first", "last", "list")


def _aggregate(op: str, values: list):
    present = [v for v in values if not _empty(v)]
    if op == "count":
        return len(present)
    if op == "count_distinct":
        return len({_key(v) for v in present})
    if op == "first":
        return present[0] if present else None
    if op == "last":
        return present[-1] if present else None
    if op == "list":
        return present
    nums = [n for n in (number(v) for v in present) if n is not None]
    if op in ("min", "max"):
        if nums and len(nums) == len(present):
            return _clean(min(nums) if op == "min" else max(nums))
        texts = [_text(v) for v in present]
        return (min(texts) if op == "min" else max(texts)) if texts else None
    if not nums:
        return None
    if op == "sum":
        return _clean(math.fsum(nums))
    if op == "mean":
        return _clean(math.fsum(nums) / len(nums))
    return _clean(statistics.median(nums))


def _aggregates(raw) -> list[tuple[str | None, str, str]]:
    if not isinstance(raw, list) or not raw or not all(isinstance(a, dict) for a in raw):
        raise _bad("aggregates: a list of {column, op, as}; op is " + ", ".join(AGGREGATES))
    out, names = [], set()
    for a in raw:
        op, column = a.get("op") or "count", a.get("column")
        if op not in AGGREGATES:
            raise _bad(f"op is one of {', '.join(AGGREGATES)}")
        if column is None and op != "count":
            raise _bad(f"{op} needs a column")
        name = a.get("as") or (f"{op}_{column}" if column else "count")
        if not isinstance(name, str) or name in names:
            raise _bad(f"two aggregates are both named {name!r}: give each an as")
        names.add(name)
        out.append((column, op, name))
    return out


def group(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    by = _names(args.get("by"), "by", required=False)
    aggs = _aggregates(args.get("aggregates") or [{"op": "count"}])
    groups: dict[tuple, list[dict]] = {}
    firsts: dict[tuple, dict] = {}
    for r in rows:
        k = tuple(_key(r.get(c)) for c in by)
        groups.setdefault(k, []).append(r)
        firsts.setdefault(k, r)
    out = []
    for k, members in groups.items():
        row = {c: firsts[k].get(c) for c in by}
        for column, op, name in aggs:
            row[name] = len(members) if column is None else _aggregate(op, [m.get(column) for m in members])
        out.append(row)
    return out


def pivot(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    index = _names(args.get("index"), "index", required=False)
    column, values = args.get("columns"), args.get("values")
    if not isinstance(column, str) or not column:
        raise _bad("columns: the column whose values become the new columns")
    op = args.get("op") or ("sum" if values else "count")
    if op not in AGGREGATES:
        raise _bad(f"op is one of {', '.join(AGGREGATES)}")
    if values is None and op != "count":
        raise _bad(f"{op} needs values: the column to {op}")
    heads: dict[tuple, str] = {}
    for r in rows:
        v = r.get(column)
        k = _key(v)
        if k not in heads:
            heads[k] = _text(_clean(number(v)) if number(v) is not None and not isinstance(v, str) else v) or "(empty)"
            if len(heads) > MAX_PIVOT_COLUMNS:
                raise _bad(f"{column} has more than {MAX_PIVOT_COLUMNS} different values: too many columns")
    taken = set(index)
    names = {}
    for k, h in heads.items():
        n, i = h, 2
        while n in taken:
            n, i = f"{h}_{i}", i + 1
        taken.add(n)
        names[k] = n
    cells: dict[tuple, dict[tuple, list]] = {}
    firsts: dict[tuple, dict] = {}
    for r in rows:
        rk = tuple(_key(r.get(c)) for c in index)
        firsts.setdefault(rk, r)
        cells.setdefault(rk, {}).setdefault(_key(r.get(column)), []).append(r.get(values) if values else 1)
    fill = args.get("fill")
    out = []
    for rk, by_head in cells.items():
        row = {c: firsts[rk].get(c) for c in index}
        for hk, name in names.items():
            got = by_head.get(hk)
            row[name] = fill if got is None else (len(got) if op == "count" and values is None else _aggregate(op, got))
        out.append(row)
    return out


def unpivot(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    keep = _names(args.get("keep"), "keep", required=False)
    columns = _names(args.get("columns"), "columns", required=False)
    name, value = args.get("name") or "column", args.get("value") or "value"
    out = []
    for r in rows:
        melt = columns or [c for c in r if c not in keep]
        for c in melt:
            out.append({**{k: r.get(k) for k in keep}, name: c, value: r.get(c)})
            if len(out) > MAX_RESULT:
                raise _bad(f"the result would be more than {MAX_RESULT} rows")
    return out


# ---------------------------------------------------------------- describe

def describe(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    columns = _names(args.get("columns"), "columns", required=False)
    if not columns:
        seen: dict[str, None] = {}
        for r in rows:
            for c in r:
                seen.setdefault(c, None)
        columns = list(seen)
    out = []
    for c in columns:
        values = [r.get(c) for r in rows]
        present = [v for v in values if not _empty(v)]
        nums = [number(v) for v in present]
        numeric = bool(present) and all(n is not None for n in nums)
        kinds = {type(v).__name__ for v in present}
        kind = "empty" if not present else "number" if numeric else "bool" if kinds == {"bool"} else \
            "date" if all(isinstance(v, str) and _is_date(v) for v in present) else "text"
        counts: dict = {}
        for v in present:
            counts.setdefault(_key(v), [v, 0])[1] += 1
        top = sorted(counts.values(), key=lambda p: (-p[1], _text(p[0])))[:5]
        entry = {"column": c, "type": kind, "count": len(present), "empty": len(values) - len(present),
                 "distinct": len(counts), "top": [{"value": v, "count": n} for v, n in top]}
        if numeric:
            ns = [float(n) for n in nums]
            entry.update({"min": _clean(min(ns)), "max": _clean(max(ns)), "sum": _clean(math.fsum(ns)),
                          "mean": _clean(math.fsum(ns) / len(ns)), "median": _clean(statistics.median(ns))})
        elif present and kind in ("date", "text"):
            texts = sorted(_text(v) for v in present)
            entry.update({"min": texts[0], "max": texts[-1]})
        out.append(entry)
    return out


def _is_date(s: str) -> bool:
    try:
        datetime.fromisoformat(s.strip())
        return bool(re.match(r"^\d{4}-\d{2}-\d{2}", s.strip()))
    except ValueError:
        return False


# ---------------------------------------------------------------- compute: a column from an expression

class _Expr:
    """A small, safe expression language for data.compute: numbers, "text", column names (bare, or [in brackets]
    when they have spaces), + - * / %, comparisons, and, or, not, and the functions in FUNCTIONS. Nothing else:
    no attribute access, no calls but these, nothing from Python."""

    TOKEN = re.compile(r"\s*(?:(?P<num>\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(?P<str>\"(?:[^\"\\]|\\.)*\"|'(?:[^'\\]|\\.)*')"
                       r"|(?P<col>\[[^\]]+\])|(?P<name>[A-Za-z_][A-Za-z0-9_]*)|(?P<op><=|>=|!=|==|<>|[-+*/%(),<>=&]))")
    MAX_LEN = 1000

    def __init__(self, text: str):
        if not isinstance(text, str) or not text.strip() or len(text) > self.MAX_LEN:
            raise _bad(f"expression: up to {self.MAX_LEN} characters, such as [Price] * Qty")
        self.tokens, pos = [], 0
        while pos < len(text):
            m = self.TOKEN.match(text, pos)
            if not m or m.end() == pos:
                if text[pos:].strip() == "":
                    break
                raise _bad(f"expression: cannot read {text[pos:pos + 20]!r}")
            pos = m.end()
            kind = m.lastgroup
            self.tokens.append((kind, m.group(kind)))
        self.i = 0
        try:
            self.tree = self._or()
        except RecursionError:
            raise _bad("expression: nested too deeply") from None
        if self.i != len(self.tokens):
            raise _bad(f"expression: unexpected {self.tokens[self.i][1]!r}")

    def _peek(self):
        return self.tokens[self.i] if self.i < len(self.tokens) else (None, None)

    def _word(self, word: str) -> bool:
        kind, v = self._peek()
        return kind == "name" and v.lower() == word

    def _take(self, value=None):
        kind, v = self._peek()
        if kind is None or (value is not None and v.lower() != value):
            raise _bad(f"expression: expected {value or 'more'}" + (f" before {v!r}" if v else " at the end"))
        self.i += 1
        return kind, v

    def _or(self):
        left = self._and()
        while self._word("or"):
            self._take()
            left = ("or", left, self._and())
        return left

    def _and(self):
        left = self._not()
        while self._word("and"):
            self._take()
            left = ("and", left, self._not())
        return left

    def _not(self):
        if self._word("not"):
            self._take()
            return ("not", self._not())
        return self._cmp()

    def _cmp(self):
        left = self._concat()
        kind, v = self._peek()
        if kind == "op" and v in ("<", ">", "<=", ">=", "=", "==", "!=", "<>"):
            self._take()
            return ("cmp", {"==": "=", "<>": "!="}.get(v, v), left, self._concat())
        return left

    def _concat(self):  # & joins text after the sums are done: "n" & 1 + 2 is "n3", as in a spreadsheet
        left = self._add()
        while self._peek() == ("op", "&"):
            self._take()
            left = ("&", left, self._add())
        return left

    def _add(self):
        left = self._mul()
        while self._peek()[0] == "op" and self._peek()[1] in ("+", "-"):
            op = self._take()[1]
            left = (op, left, self._mul())
        return left

    def _mul(self):
        left = self._unary()
        while self._peek()[0] == "op" and self._peek()[1] in ("*", "/", "%"):
            op = self._take()[1]
            left = (op, left, self._unary())
        return left

    def _unary(self):
        if self._peek() == ("op", "-"):
            self._take()
            return ("neg", self._unary())
        if self._peek() == ("op", "+"):
            self._take()
            return self._unary()
        return self._atom()

    def _atom(self):
        kind, v = self._take()
        if kind == "num":
            return ("lit", float(v) if any(ch in v for ch in ".eE") else int(v))
        if kind == "str":
            return ("lit", re.sub(r"\\(.)", r"\1", v[1:-1]))
        if kind == "col":
            return ("col", v[1:-1].strip())
        if kind == "name":
            low = v.lower()
            if low in ("true", "false"):
                return ("lit", low == "true")
            if low in ("null", "none"):
                return ("lit", None)
            if self._peek() == ("op", "("):
                if low not in FUNCTIONS:
                    raise _bad(f"expression: no function {v}; the functions are {', '.join(sorted(FUNCTIONS))}")
                self._take("(")
                args = []
                if self._peek() != ("op", ")"):
                    args.append(self._or())
                    while self._peek() == ("op", ","):
                        self._take()
                        args.append(self._or())
                self._take(")")
                return ("call", low, args)
            return ("col", v)
        if kind == "op" and v == "(":
            inner = self._or()
            self._take(")")
            return inner
        raise _bad(f"expression: unexpected {v!r}")

    def columns(self, node=None) -> set[str]:
        node = self.tree if node is None else node
        if node[0] == "col":
            return {node[1]}
        out = set()
        for part in node[1:]:
            if isinstance(part, tuple):
                out |= self.columns(part)
            elif isinstance(part, list):
                for p in part:
                    out |= self.columns(p)
        return out

    def run(self, row: dict):
        try:
            return self._eval(self.tree, row)
        except RecursionError:
            raise _bad("expression: nested too deeply") from None

    def _eval(self, node, row):
        kind = node[0]
        if kind == "lit":
            return node[1]
        if kind == "col":
            return row.get(node[1])
        if kind == "neg":
            n = number(self._eval(node[1], row))
            return None if n is None else -n
        if kind == "not":
            return not _truthy(self._eval(node[1], row))
        if kind == "and":
            return _truthy(self._eval(node[1], row)) and _truthy(self._eval(node[2], row))
        if kind == "or":
            return _truthy(self._eval(node[1], row)) or _truthy(self._eval(node[2], row))
        if kind == "cmp":
            a, b = self._eval(node[2], row), self._eval(node[3], row)
            if node[1] in ("=", "!="):
                return _same(a, b) == (node[1] == "=")
            c = _compare(a, b)
            return None if c is None else {"<": c < 0, ">": c > 0, "<=": c <= 0, ">=": c >= 0}[node[1]]
        if kind == "call":
            return FUNCTIONS[node[1]]([self._eval(a, row) for a in node[2]])
        a, b = self._eval(node[1], row), self._eval(node[2], row)
        if kind == "&":
            return _text(a) + _text(b)
        if kind == "+" and number(a) is None and number(b) is None and (isinstance(a, str) or isinstance(b, str)):
            return _text(a) + _text(b)
        na, nb = number(a), number(b)
        if na is None or nb is None:
            return None
        if kind == "+":
            return _clean(na + nb)
        if kind == "-":
            return _clean(na - nb)
        if kind == "*":
            return _clean(na * nb)
        if nb == 0:
            return None  # a division by zero is an empty cell, as in a spreadsheet's IFERROR
        return _clean(na / nb) if kind == "/" else _clean(math.fmod(na, nb))


def _truthy(v) -> bool:
    if isinstance(v, str):
        return v.strip().lower() not in ("", "false", "0", "no")
    return bool(v)


def _round(args):
    if not 1 <= len(args) <= 2:
        raise _bad("round(value) or round(value, places)")
    n = number(args[0])
    places = number(args[1]) if len(args) > 1 else 0
    if n is None or places is None:
        return None
    return _clean(round(n, int(places)))


def _if(args):
    return args[1] if _truthy(args[0]) else args[2]


def _numbers(args):
    return [n for n in (number(a) for a in args) if n is not None]


def _nargs(name: str, count: int):
    def check(args):
        if len(args) != count:
            raise _bad(f"{name} takes {count} value{'s' if count != 1 else ''}")
        return args
    return check


FUNCTIONS = {
    "round": _round,
    "abs": lambda a: None if number(_nargs("abs", 1)(a)[0]) is None else _clean(abs(number(a[0]))),
    "min": lambda a: _clean(min(_numbers(a))) if _numbers(a) else None,
    "max": lambda a: _clean(max(_numbers(a))) if _numbers(a) else None,
    "sum": lambda a: _clean(math.fsum(_numbers(a))),
    "concat": lambda a: "".join(_text(x) for x in a),
    "lower": lambda a: _text(_nargs("lower", 1)(a)[0]).lower(),
    "upper": lambda a: _text(_nargs("upper", 1)(a)[0]).upper(),
    "trim": lambda a: _text(_nargs("trim", 1)(a)[0]).strip(),
    "len": lambda a: len(_text(_nargs("len", 1)(a)[0])),
    "coalesce": lambda a: next((x for x in a if not _empty(x)), None),
    "if": lambda a: _if(_nargs("if", 3)(a)),
    "empty": lambda a: _empty(_nargs("empty", 1)(a)[0]),
    "number": lambda a: number(_nargs("number", 1)(a)[0]),
    "text": lambda a: _text(_nargs("text", 1)(a)[0]),
    "year": lambda a: _date_part(_nargs("year", 1)(a)[0], "year"),
    "month": lambda a: _date_part(_nargs("month", 1)(a)[0], "month"),
    "day": lambda a: _date_part(_nargs("day", 1)(a)[0], "day"),
    "days_between": lambda a: _days(*_nargs("days_between", 2)(a)),
}


def _as_date(v):
    if isinstance(v, (date, datetime)):
        return v
    if isinstance(v, str) and re.match(r"^\d{4}-\d{2}-\d{2}", v.strip()):
        try:
            return datetime.fromisoformat(v.strip())
        except ValueError:
            return None
    return None


def _date_part(v, part: str):
    d = _as_date(v)
    return None if d is None else getattr(d, part)


def _days(a, b):
    da, db = _as_date(a), _as_date(b)
    if da is None or db is None:
        return None
    return (db.date() if isinstance(db, datetime) else db).toordinal() - \
        (da.date() if isinstance(da, datetime) else da).toordinal()


def compute(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    column = args.get("column")
    if not isinstance(column, str) or not column:
        raise _bad("column: the name of the new (or replaced) column")
    expr = _Expr(args.get("expression"))
    known: set[str] = set()
    for r in rows:
        known.update(r)
    missing = sorted(expr.columns() - known)
    if rows and missing:
        raise _bad(f"the expression names {', '.join(missing)}, which no row has; the columns are "
                   f"{', '.join(sorted(known)[:30])}")
    return [{**r, column: expr.run(r)} for r in rows]


# ---------------------------------------------------------------- calculate: arithmetic on figures (M22)

CURRENCY = re.compile(r"[£$€¥\u00a0]")


def calculate(args: dict, ctx):
    """data.calculate: an expression of numbers worked out as a calculator does, in data.compute's language with no
    columns. A 9B model added up wrong (M21: three of the sales task's six runs), so a block that adds up is given
    this tool (decision 0031)."""
    text = args.get("expression")
    if not isinstance(text, str):
        raise _bad("expression: arithmetic on numbers, such as 12.4 + 7.5 + 38")
    expr = _Expr(CURRENCY.sub("", text))
    names = sorted(expr.columns())
    if names:
        raise _bad(f"expression: numbers only, with + - * / % ( ) and round, abs, min, max and sum; "
                   f"{', '.join(names[:5])} {'is' if len(names) == 1 else 'are'} not a number: put in the figures "
                   "themselves")
    value = expr.run({})
    n = None if isinstance(value, (bool, str)) else number(value)
    if n is None:
        raise _bad("the expression gives no number (a division by zero, or text?)")
    return _clean(n)


# ---------------------------------------------------------------- JSON: flatten and get

def flatten(args: dict, ctx) -> list[dict]:
    value = args["value"]
    path = args.get("path")
    if path:
        value = get({"value": value, "path": path}, ctx)
    items = value if isinstance(value, list) else [value]
    sep = args.get("separator") or "."
    out = []
    for item in items[:MAX_ROWS]:
        row: dict = {}

        def walk(v, prefix: str, depth: int) -> None:
            if isinstance(v, dict) and v and depth < 20:
                for k, x in v.items():
                    walk(x, f"{prefix}{sep}{k}" if prefix else str(k), depth + 1)
            elif isinstance(v, list) and all(not isinstance(x, (dict, list)) for x in v):
                row[prefix or "value"] = ", ".join(_text(x) for x in v)
            elif isinstance(v, list):
                row[prefix or "value"] = json.dumps(v, ensure_ascii=False)
            else:
                row[prefix or "value"] = v

        walk(item, "", 0)
        out.append(row)
    return out


PATH_PART = re.compile(r"\.?([^.\[\]]+)|\[(\*|-?\d+)\]|\[\"([^\"]*)\"\]")


def get(args: dict, ctx):
    value, path = args["value"], args.get("path")
    if not isinstance(path, str) or not path.strip():
        raise _bad("path: such as items[0].name, items[*].price or data.\"odd key\"")
    parts, pos = [], 0
    text = path.strip().lstrip("$").lstrip(".")
    while pos < len(text):
        m = PATH_PART.match(text, pos)
        if not m or m.end() == pos:
            raise _bad(f"path: cannot read {text[pos:pos + 20]!r}")
        parts.append(m.group(1) or m.group(2) or m.group(3))
        pos = m.end()
    current = [value]
    many = False
    for p in parts:
        nxt = []
        for v in current:
            if p == "*":
                many = True
                if isinstance(v, list):
                    nxt.extend(v)
                elif isinstance(v, dict):
                    nxt.extend(v.values())
            elif isinstance(v, list) and re.fullmatch(r"-?\d+", p):
                i = int(p)
                if -len(v) <= i < len(v):
                    nxt.append(v[i])
            elif isinstance(v, dict) and p in v:
                nxt.append(v[p])
        current = nxt
    if many:
        return current
    return current[0] if current else args.get("default")


# ---------------------------------------------------------------- convert, to_csv

TYPES = ("number", "integer", "text", "bool", "date")


def convert(args: dict, ctx) -> list[dict]:
    rows = _rows(args["rows"])
    types = args.get("types")
    if not isinstance(types, dict) or not types or not all(t in TYPES for t in types.values()):
        raise _bad("types: a map from column to number, integer, text, bool or date")
    fmt = args.get("date_format")
    bad = 0

    def one(v, t):
        nonlocal bad
        if _empty(v):
            return None
        if t == "text":
            return _text(_clean(v))
        if t in ("number", "integer"):
            n = number(v)
            if n is None:
                bad += 1
                return None
            return _clean(n) if t == "number" else int(round(n))
        if t == "bool":
            s = _text(v).strip().lower()
            if s in ("true", "yes", "y", "1", "on", "x"):
                return True
            if s in ("false", "no", "n", "0", "off"):
                return False
            bad += 1
            return None
        s = _text(v).strip()
        try:
            d = datetime.strptime(s, fmt) if fmt else datetime.fromisoformat(s)
        except (ValueError, TypeError):
            bad += 1
            return None
        return d.date().isoformat() if (d.hour, d.minute, d.second) == (0, 0, 0) else d.isoformat(timespec="seconds")

    out = [{k: (one(v, types[k]) if k in types else v) for k, v in r.items()} for r in rows]
    if bad:
        ctx.log(f"{bad} values could not be converted and are left empty")
    return out


def to_csv(args: dict, ctx) -> str:
    from .sheet import csv_text

    rows = _rows(args["rows"])
    columns = _names(args.get("columns"), "columns", required=False)
    if not columns:
        seen: dict[str, None] = {}
        for r in rows:
            for c in r:
                seen.setdefault(c, None)
        columns = list(seen)
    delimiter = args.get("delimiter") or ","
    if delimiter in ("\\t", "tab"):
        delimiter = "\t"
    if len(delimiter) != 1 or delimiter in "\r\n\"":
        raise _bad("delimiter must be one character, such as , ; or a tab")
    return csv_text(columns, rows, delimiter, args.get("protect_formulas", True) is not False)


# ---------------------------------------------------------------- chart

def chart(args: dict, ctx) -> dict:
    from ... import charts

    rows = _rows(args["rows"])
    x = args.get("x")
    if not isinstance(x, str) or not x:
        raise _bad("x: the column that names each bar, point or slice")
    y = _names(args.get("y"), "y")
    if len(rows) > charts.MAX_LABELS:
        raise _bad(f"a chart shows at most {charts.MAX_LABELS} rows: group or slice the rows first")
    labels = [_text(r.get(x)) or "(empty)" for r in rows]
    series = []
    for col in y:
        values = []
        for r in rows:
            n = number(r.get(col))
            values.append(0 if n is None else n)
        series.append({"name": col, "values": values})
    spec = {"kind": args.get("kind") or "bar", "title": args.get("title") or "", "labels": labels,
            "series": series, "y_label": args.get("y_label") or ""}
    try:
        svg = charts.render(spec)
        alt = charts.describe(spec)
    except charts.ChartError as exc:
        raise _bad(f"the chart: {exc}") from None
    return {"svg": svg, "description": alt, "labels": labels, "series": series}


__all__ = ["filter_rows", "sort_rows", "select", "slice_rows", "dedupe", "union", "join", "group", "pivot",
           "unpivot", "describe", "compute", "calculate", "flatten", "get", "convert", "to_csv", "chart", "number"]
