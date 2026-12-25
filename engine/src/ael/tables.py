"""The local tables store: rows of JSON by table and key, in one SQLite file (decision 0015, item 10).

    Tables.at(base).upsert("leads", "example.com", {"name": "Example", "score": 72})

The file is `<base>/.ael/tables.sqlite3`, where `<base>` is the policy file's folder (the profile under
`ael serve`). Rows are JSON objects of at most 256 KB; a table holds at most 100,000 rows. Times are UTC.
Standard library only.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

TABLE_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")
MAX_KEY = 512
MAX_ROW_BYTES = 256 * 1024
MAX_ROWS = 100_000
MAX_LIMIT = 1000
FILE = "tables.sqlite3"
SCHEMA = """
CREATE TABLE IF NOT EXISTS rows (
    tbl TEXT NOT NULL,
    key TEXT NOT NULL,
    data TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    PRIMARY KEY (tbl, key)
);
CREATE INDEX IF NOT EXISTS rows_updated ON rows (tbl, updated);
"""

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


class TableError(Exception):
    pass


def check_table(name: Any) -> str:
    if not isinstance(name, str) or not TABLE_NAME.fullmatch(name):
        raise TableError(f"invalid table name {name!r}: use 1-64 lower-case letters, digits or '_', starting with "
                         "a letter")
    return name


def check_key(key: Any) -> str:
    if not isinstance(key, str) or not key.strip() or len(key) > MAX_KEY:
        raise TableError(f"a row's key must be text of 1 to {MAX_KEY} characters")
    return key


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _encode(row: Any) -> str:
    if not isinstance(row, dict):
        raise TableError("a row must be an object of fields")
    try:
        text = json.dumps(row, ensure_ascii=False, sort_keys=True, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise TableError(f"a row must be plain JSON: {exc}") from None
    if len(text.encode("utf-8")) > MAX_ROW_BYTES:
        raise TableError(f"a row is at most {MAX_ROW_BYTES // 1024} KB of JSON")
    return text


def _row(tbl: str, key: str, data: str, created: str, updated: str) -> dict:
    return {"table": tbl, "key": key, "row": json.loads(data), "created": created, "updated": updated}


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


class Tables:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        with _locks_guard:
            self.lock = _locks.setdefault(str(self.path), threading.Lock())

    @classmethod
    def at(cls, base: str | Path) -> "Tables":
        return cls(Path(base) / ".ael" / FILE)

    @contextmanager
    def _db(self, write: bool) -> Iterator[sqlite3.Connection]:
        if not write and not self.path.is_file():
            conn = sqlite3.connect(":memory:")
            conn.executescript(SCHEMA)
        else:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            conn = sqlite3.connect(self.path, timeout=10)
            if os.name != "nt":
                try:
                    os.chmod(self.path, 0o600)
                except OSError:
                    pass
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    # ---------------------------------------------------------------- rows
    def upsert(self, table: str, key: str, row: dict, merge: bool = True) -> dict:
        check_table(table)
        check_key(key)
        _encode(row)
        with self.lock, self._db(write=True) as db:
            found = db.execute("SELECT data, created FROM rows WHERE tbl = ? AND key = ?", (table, key)).fetchone()
            now = _now()
            if found is None:
                (count,) = db.execute("SELECT COUNT(*) FROM rows WHERE tbl = ?", (table,)).fetchone()
                if count >= MAX_ROWS:
                    raise TableError(f"table {table} is full ({MAX_ROWS} rows)")
                data = _encode(row)
                db.execute("INSERT INTO rows VALUES (?, ?, ?, ?, ?)", (table, key, data, now, now))
                return {"table": table, "key": key, "created": True, "row": json.loads(data)}
            merged = {**json.loads(found[0]), **row} if merge else row
            data = _encode(merged)
            db.execute("UPDATE rows SET data = ?, updated = ? WHERE tbl = ? AND key = ?", (data, now, table, key))
            return {"table": table, "key": key, "created": False, "row": json.loads(data)}

    def get(self, table: str, key: str) -> dict | None:
        check_table(table)
        check_key(key)
        with self._db(write=False) as db:
            found = db.execute("SELECT tbl, key, data, created, updated FROM rows WHERE tbl = ? AND key = ?",
                               (table, key)).fetchone()
        return _row(*found) if found else None

    def query(self, table: str, where: dict | None = None, exclude: dict | None = None,
              at_least: dict | None = None, order_by: str | None = None, descending: bool = True,
              limit: int = 100, offset: int = 0) -> list[dict]:
        check_table(table)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= MAX_LIMIT:
            raise TableError(f"limit must be 1 to {MAX_LIMIT}")
        for name, given in (("where", where), ("exclude", exclude), ("at_least", at_least)):
            if given is not None and not isinstance(given, dict):
                raise TableError(f"{name} must map fields to values")
        with self._db(write=False) as db:
            rows = [_row(*r) for r in db.execute(
                "SELECT tbl, key, data, created, updated FROM rows WHERE tbl = ?", (table,))]
        out = []
        for r in rows:
            fields = r["row"]
            if where and any(fields.get(k) != v for k, v in where.items()):
                continue
            if exclude and any(fields.get(k) == v for k, v in exclude.items()):
                continue
            if at_least and any((_number(fields.get(k)) is None or _number(fields.get(k)) < float(v))
                                for k, v in at_least.items()):
                continue
            out.append(r)
        field = order_by or "updated"

        def sort_key(r: dict):
            if field in ("updated", "created", "key"):
                value = r[field]
            else:
                value = r["row"].get(field)
            number = _number(value)
            if number is not None:
                return (0, number, "")
            return (1 if value is not None else 2, 0.0, "" if value is None else str(value))

        # numbers first, then text, each in the order asked; rows without the field come last either way
        numbers = sorted((r for r in out if sort_key(r)[0] == 0), key=sort_key, reverse=descending)
        texts = sorted((r for r in out if sort_key(r)[0] == 1), key=sort_key, reverse=descending)
        missing = [r for r in out if sort_key(r)[0] == 2]
        return (numbers + texts + missing)[offset:offset + limit]

    def delete(self, table: str, key: str) -> bool:
        check_table(table)
        check_key(key)
        with self.lock, self._db(write=True) as db:
            cur = db.execute("DELETE FROM rows WHERE tbl = ? AND key = ?", (table, key))
            return cur.rowcount > 0

    # ---------------------------------------------------------------- for the app
    def tables(self) -> list[dict]:
        with self._db(write=False) as db:
            return [{"table": t, "rows": n, "updated": u} for t, n, u in db.execute(
                "SELECT tbl, COUNT(*), MAX(updated) FROM rows GROUP BY tbl ORDER BY tbl")]

    def dump(self, table: str) -> list[dict]:
        """Every row of a table, oldest first (for the app's CSV export)."""
        check_table(table)
        with self._db(write=False) as db:
            return [_row(*r) for r in db.execute(
                "SELECT tbl, key, data, created, updated FROM rows WHERE tbl = ? ORDER BY created, key", (table,))]

    def count(self, table: str) -> int:
        check_table(table)
        with self._db(write=False) as db:
            (n,) = db.execute("SELECT COUNT(*) FROM rows WHERE tbl = ?", (table,)).fetchone()
        return n

    def drop(self, table: str) -> int:
        check_table(table)
        with self.lock, self._db(write=True) as db:
            return db.execute("DELETE FROM rows WHERE tbl = ?", (table,)).rowcount
