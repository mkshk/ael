"""SQL stores: SQLite (default) and Postgres share one schema and one set of statements.

JSON values are stored as text so both engines behave identically.
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any

from .. import redact
from .base import Store, StoreError, canonical

SCHEMA = [
    """CREATE TABLE IF NOT EXISTS {p}runs (
        run_id TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'run',
        parent_run_id TEXT,
        executions INTEGER NOT NULL DEFAULT 1,
        ir TEXT NOT NULL,
        ir_sha256 TEXT,
        inputs TEXT NOT NULL,
        outputs TEXT,
        error TEXT,
        workdir TEXT NOT NULL,
        policy_source TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS {p}nodes (
        run_id TEXT NOT NULL,
        path TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        call TEXT,
        effect TEXT,
        idempotent INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        args_hash TEXT,
        started_ms REAL,
        finished_ms REAL,
        error TEXT,
        result TEXT,
        execution INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (run_id, path)
    )""",
    """CREATE TABLE IF NOT EXISTS {p}events (
        run_id TEXT NOT NULL,
        execution INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        t_ms REAL NOT NULL,
        event TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, execution, seq)
    )""",
    """CREATE TABLE IF NOT EXISTS {p}approvals (
        run_id TEXT NOT NULL,
        path TEXT NOT NULL,
        capability TEXT NOT NULL,
        effect TEXT NOT NULL,
        args TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT,
        preview TEXT,
        PRIMARY KEY (run_id, path)
    )""",
    # engine 0.9 (M12): what a run asked the person (human.*), and the messages they wrote into a running task
    """CREATE TABLE IF NOT EXISTS {p}questions (
        run_id TEXT NOT NULL,
        path TEXT NOT NULL,
        capability TEXT NOT NULL,
        request TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        answer TEXT,
        note TEXT,
        asked_at TEXT NOT NULL,
        answered_at TEXT,
        answered_by TEXT,
        PRIMARY KEY (run_id, path)
    )""",
    """CREATE TABLE IF NOT EXISTS {p}messages (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        text TEXT NOT NULL,
        sent_to TEXT,
        sent_at TEXT NOT NULL,
        sent_by TEXT,
        delivered_to TEXT,
        delivered_at TEXT,
        PRIMARY KEY (run_id, seq)
    )""",
    "CREATE INDEX IF NOT EXISTS {i}runs_created ON {p}runs (created_at)",
]

# Columns added after a store may have been created: (table, column, type). Added when missing.
ADDED_COLUMNS = [("approvals", "preview", "TEXT")]  # engine 0.8: what an approved call would change

NODE_FIELDS = ("kind", "state", "call", "effect", "idempotent", "attempts", "args_hash", "started_ms", "finished_ms",
               "error", "result", "execution")
JSON_NODE_FIELDS = {"error", "result"}


def _kept(value: Any) -> str:
    """A run's results, errors, events and approvals as stored: JSON, with secrets masked (ael.redact)."""
    return canonical(redact.value(value))


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _load(text: str | None) -> Any:
    return None if text is None else json.loads(text)


class _SQLStore(Store):
    placeholder = "?"
    prefix = ""
    index_prefix = ""

    def __init__(self) -> None:
        self.lock = threading.Lock()

    # subclass hooks -------------------------------------------------
    def _execute(self, sql: str, params: tuple = ()) -> list[tuple]:
        raise NotImplementedError

    def _columns(self, sql: str, params: tuple = ()) -> list[dict]:
        raise NotImplementedError

    def _update(self, sql: str, params: tuple = ()) -> int:
        """Run an UPDATE; the number of rows it changed."""
        raise NotImplementedError

    def _sql(self, sql: str) -> str:
        sql = sql.replace("{p}", self.prefix).replace("{i}", self.index_prefix)
        return sql.replace("?", self.placeholder) if self.placeholder != "?" else sql

    def _init_schema(self) -> None:
        for stmt in SCHEMA:
            self._execute(self._sql(stmt))
        for table, column, kind in ADDED_COLUMNS:
            if column not in self._column_names(table):
                self._execute(self._sql(f"ALTER TABLE {{p}}{table} ADD COLUMN {column} {kind}"))

    def _column_names(self, table: str) -> set[str]:
        """The table's columns, from an empty SELECT's description."""
        raise NotImplementedError

    # runs -----------------------------------------------------------
    def begin_run(self, run: dict) -> int:
        with self.lock:
            existing = self._columns(self._sql("SELECT executions FROM {p}runs WHERE run_id = ?"), (run["run_id"],))
            now = _now()
            if existing:
                executions = existing[0]["executions"] + 1
                self._execute(self._sql("UPDATE {p}runs SET status = 'running', executions = ?, error = NULL, "
                                        "policy_source = ?, updated_at = ? WHERE run_id = ?"),
                              (executions, run.get("policy_source"), now, run["run_id"]))
                return executions
            self._execute(self._sql(
                "INSERT INTO {p}runs (run_id, workflow, status, mode, parent_run_id, executions, ir, ir_sha256, inputs, "
                "workdir, policy_source, created_at, updated_at) VALUES (?, ?, 'running', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)"),
                (run["run_id"], run["workflow"], run.get("mode", "run"), run.get("parent_run_id"),
                 # key order kept: record fields and tool parameters are ordered, and a resumed run must build
                 # the same prompts as the first execution
                 json.dumps(run["ir"], separators=(",", ":"), ensure_ascii=False), run.get("ir_sha256"), canonical(run["inputs"]), run["workdir"],
                 run.get("policy_source"), now, now))
            return 1

    def finish_run(self, run_id: str, status: str, outputs: Any, error: Any) -> None:
        with self.lock:
            self._execute(self._sql("UPDATE {p}runs SET status = ?, outputs = ?, error = ?, updated_at = ? "
                                    "WHERE run_id = ?"),
                          (status, _kept(outputs) if outputs is not None else None,
                           _kept(error) if error is not None else None, _now(), run_id))

    def get_run(self, run_id: str) -> dict | None:
        with self.lock:
            rows = self._columns(self._sql("SELECT * FROM {p}runs WHERE run_id = ?"), (run_id,))
            if not rows and len(run_id) >= 4:  # unique prefix, like git
                rows = self._columns(self._sql("SELECT * FROM {p}runs WHERE run_id LIKE ?"), (run_id + "%",))
                if len(rows) > 1:
                    raise StoreError(f"run id prefix {run_id!r} is ambiguous")
        if not rows:
            return None
        row = rows[0]
        for key in ("ir", "inputs", "outputs", "error"):
            row[key] = _load(row[key])
        return row

    def list_runs(self, limit: int = 20) -> list[dict]:
        with self.lock:
            rows = self._columns(self._sql(
                "SELECT run_id, workflow, status, mode, parent_run_id, executions, created_at, updated_at, error "
                "FROM {p}runs ORDER BY created_at DESC LIMIT ?"), (limit,))
        for row in rows:
            row["error"] = _load(row["error"])
        return rows

    # nodes and events -----------------------------------------------
    def save_node(self, run_id: str, node: dict) -> None:
        values = []
        for f in NODE_FIELDS:
            v = node.get(f)
            if v is None and f in ("attempts", "execution"):
                v = 0 if f == "attempts" else 1
            if f in JSON_NODE_FIELDS:
                v = _kept(v) if v is not None else None
            elif f == "idempotent" and v is not None:
                v = int(bool(v))
            values.append(v)
        cols = ", ".join(NODE_FIELDS)
        marks = ", ".join("?" for _ in NODE_FIELDS)
        updates = ", ".join(f"{f} = excluded.{f}" for f in NODE_FIELDS)
        with self.lock:
            self._execute(self._sql(f"INSERT INTO {{p}}nodes (run_id, path, {cols}) VALUES (?, ?, {marks}) "
                                    f"ON CONFLICT (run_id, path) DO UPDATE SET {updates}"),
                          (run_id, node["path"], *values))

    def nodes(self, run_id: str) -> list[dict]:
        with self.lock:
            rows = self._columns(self._sql("SELECT * FROM {p}nodes WHERE run_id = ? ORDER BY "
                                           "COALESCE(started_ms, 1e18), path"), (run_id,))
        for row in rows:
            for f in JSON_NODE_FIELDS:
                row[f] = _load(row[f])
            if row.get("idempotent") is not None:
                row["idempotent"] = bool(row["idempotent"])
        return rows

    def add_event(self, run_id: str, execution: int, seq: int, event: dict) -> None:
        data = {k: v for k, v in event.items() if k not in ("t_ms", "event")}
        with self.lock:
            self._execute(self._sql("INSERT INTO {p}events (run_id, execution, seq, t_ms, event, data) "
                                    "VALUES (?, ?, ?, ?, ?, ?)"),
                          (run_id, execution, seq, event["t_ms"], event["event"], _kept(data)))

    def events(self, run_id: str) -> list[dict]:
        with self.lock:
            rows = self._columns(self._sql("SELECT execution, seq, t_ms, event, data FROM {p}events "
                                           "WHERE run_id = ? ORDER BY execution, seq"), (run_id,))
        return [{"execution": r["execution"], "t_ms": r["t_ms"], "event": r["event"], **_load(r["data"])}
                for r in rows]

    def events_after(self, run_id: str, execution: int = 0, seq: int = -1) -> list[dict]:
        with self.lock:
            rows = self._columns(self._sql(
                "SELECT execution, seq, t_ms, event, data FROM {p}events WHERE run_id = ? "
                "AND (execution > ? OR (execution = ? AND seq > ?)) ORDER BY execution, seq"),
                (run_id, execution, execution, seq))
        return [{"execution": r["execution"], "seq": r["seq"], "t_ms": r["t_ms"], "event": r["event"],
                 **_load(r["data"])} for r in rows]

    # approvals ------------------------------------------------------
    def request_approval(self, run_id: str, path: str, request: dict) -> None:
        with self.lock:
            self._execute(self._sql(
                "INSERT INTO {p}approvals AS a (run_id, path, capability, effect, args, args_hash, reason, status, "
                "requested_at, preview) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT (run_id, path) "
                "DO UPDATE SET capability = excluded.capability, effect = excluded.effect, args = excluded.args, "
                "args_hash = excluded.args_hash, reason = excluded.reason, status = 'pending', "
                "requested_at = excluded.requested_at, decided_at = NULL, decided_by = NULL, "
                "preview = excluded.preview WHERE a.args_hash <> excluded.args_hash"),
                (run_id, path, request["capability"], request["effect"], _kept(request.get("args", {})),
                 request["args_hash"], request.get("reason"), _now(),
                 _kept(request["preview"]) if request.get("preview") is not None else None))

    def decide(self, run_id: str, path: str, approved: bool, by: str, args_hash: str | None = None) -> bool:
        sql = "UPDATE {p}approvals SET status = ?, decided_at = ?, decided_by = ? WHERE run_id = ? AND path = ?"
        params: tuple = ("approved" if approved else "denied", _now(), by, run_id, path)
        if args_hash is not None:
            sql += " AND status = 'pending' AND args_hash = ?"
            params += (args_hash,)
        with self.lock:
            return self._update(self._sql(sql), params) > 0

    def approval(self, run_id: str, path: str) -> dict | None:
        with self.lock:
            rows = self._columns(self._sql("SELECT * FROM {p}approvals WHERE run_id = ? AND path = ?"),
                                 (run_id, path))
        if not rows:
            return None
        rows[0]["args"] = _load(rows[0]["args"])
        rows[0]["preview"] = _load(rows[0].get("preview"))
        return rows[0]

    def approvals(self, run_id: str | None = None, status: str | None = "pending") -> list[dict]:
        sql, params = "SELECT * FROM {p}approvals WHERE 1 = 1", []
        if run_id is not None:
            sql += " AND run_id = ?"
            params.append(run_id)
        if status is not None:
            sql += " AND status = ?"
            params.append(status)
        with self.lock:
            rows = self._columns(self._sql(sql + " ORDER BY requested_at"), tuple(params))
        for row in rows:
            row["args"] = _load(row["args"])
            row["preview"] = _load(row.get("preview"))
        return rows

    # questions (human.*) ---------------------------------------------
    def ask(self, run_id: str, path: str, capability: str, request: dict, args_hash: str) -> None:
        with self.lock:
            self._execute(self._sql(
                "INSERT INTO {p}questions AS q (run_id, path, capability, request, args_hash, status, asked_at) "
                "VALUES (?, ?, ?, ?, ?, 'pending', ?) ON CONFLICT (run_id, path) DO UPDATE SET "
                "capability = excluded.capability, request = excluded.request, args_hash = excluded.args_hash, "
                "status = 'pending', answer = NULL, note = NULL, asked_at = excluded.asked_at, answered_at = NULL, "
                "answered_by = NULL WHERE q.args_hash <> excluded.args_hash"),
                (run_id, path, capability, _kept(request), args_hash, _now()))

    def answer(self, run_id: str, path: str, status: str, answer: Any, by: str, args_hash: str | None = None,
               note: str | None = None) -> bool:
        if status not in ("answered", "declined"):
            raise StoreError(f"an answer's status is answered or declined, not {status!r}")
        sql = ("UPDATE {p}questions SET status = ?, answer = ?, note = ?, answered_at = ?, answered_by = ? "
               "WHERE run_id = ? AND path = ? AND status = 'pending'")
        params: tuple = (status, _kept(answer) if answer is not None else None, note, _now(), by, run_id, path)
        if args_hash is not None:
            sql += " AND args_hash = ?"
            params += (args_hash,)
        with self.lock:
            return self._update(self._sql(sql), params) > 0

    def question(self, run_id: str, path: str) -> dict | None:
        with self.lock:
            rows = self._columns(self._sql("SELECT * FROM {p}questions WHERE run_id = ? AND path = ?"),
                                 (run_id, path))
        return self._question(rows[0]) if rows else None

    def questions(self, run_id: str | None = None, status: str | None = "pending") -> list[dict]:
        sql, params = "SELECT * FROM {p}questions WHERE 1 = 1", []
        if run_id is not None:
            sql += " AND run_id = ?"
            params.append(run_id)
        if status is not None:
            sql += " AND status = ?"
            params.append(status)
        with self.lock:
            rows = self._columns(self._sql(sql + " ORDER BY asked_at, path"), tuple(params))
        return [self._question(r) for r in rows]

    @staticmethod
    def _question(row: dict) -> dict:
        row["request"] = _load(row["request"])
        row["answer"] = _load(row.get("answer"))
        return row

    # messages to a running task --------------------------------------
    def add_message(self, run_id: str, text: str, by: str, to: str | None = None) -> int:
        with self.lock:
            rows = self._execute(self._sql("SELECT COALESCE(MAX(seq), 0) FROM {p}messages WHERE run_id = ?"),
                                 (run_id,))
            seq = int(rows[0][0]) + 1
            self._execute(self._sql("INSERT INTO {p}messages (run_id, seq, text, sent_to, sent_at, sent_by) "
                                    "VALUES (?, ?, ?, ?, ?, ?)"), (run_id, seq, redact.value(text), to, _now(), by))
        return seq

    def deliver(self, run_id: str, path: str, claim: bool = True, prefix: str | None = None) -> list[dict]:
        """The messages delivered at `path`. If there are none yet and `claim` is set, the messages not yet
        delivered (sent to no one in particular, or to an agent at `prefix`) are delivered there now: a resumed
        or replayed run finds the same messages at the same turn."""
        with self.lock:
            rows = self._columns(self._sql("SELECT * FROM {p}messages WHERE run_id = ? AND delivered_to = ? "
                                           "ORDER BY seq"), (run_id, path))
            if rows or not claim:
                return rows
            pending = self._columns(self._sql("SELECT * FROM {p}messages WHERE run_id = ? AND delivered_to IS NULL "
                                              "ORDER BY seq"), (run_id,))
            mine = [r for r in pending if not r.get("sent_to") or (prefix is not None and r["sent_to"] == prefix)]
            now = _now()
            for r in mine:
                self._update(self._sql("UPDATE {p}messages SET delivered_to = ?, delivered_at = ? WHERE run_id = ? "
                                       "AND seq = ? AND delivered_to IS NULL"), (path, now, run_id, r["seq"]))
                r["delivered_to"], r["delivered_at"] = path, now
            return mine

    def messages(self, run_id: str) -> list[dict]:
        with self.lock:
            return self._columns(self._sql("SELECT * FROM {p}messages WHERE run_id = ? ORDER BY seq"), (run_id,))


class SQLiteStore(_SQLStore):
    def __init__(self, path: str):
        super().__init__()
        self.path = path
        if path != ":memory:":  # results can hold file contents: owner-only when AEL creates the files
            os.makedirs(os.path.dirname(os.path.abspath(path)), mode=0o700, exist_ok=True)
            os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        # one connection shared across threads (capability logs may come from worker threads), guarded by a lock
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA busy_timeout=5000")
        self.conn.execute("PRAGMA synchronous=NORMAL")  # with WAL: safe when the process crashes; a power cut may lose the last few writes
        with self.lock:
            self._init_schema()

    def _execute(self, sql: str, params: tuple = ()) -> list[tuple]:
        return self.conn.execute(sql, params).fetchall()

    def _columns(self, sql: str, params: tuple = ()) -> list[dict]:
        cur = self.conn.execute(sql, params)
        names = [d[0] for d in cur.description]
        return [dict(zip(names, row)) for row in cur.fetchall()]

    def _column_names(self, table: str) -> set[str]:
        return {d[0] for d in self.conn.execute(self._sql(f"SELECT * FROM {{p}}{table} LIMIT 0")).description}

    def _update(self, sql: str, params: tuple = ()) -> int:
        return self.conn.execute(sql, params).rowcount

    def close(self) -> None:
        self.conn.close()


class PostgresStore(_SQLStore):
    placeholder = "%s"

    def __init__(self, dsn: str, schema: str = "ael"):
        super().__init__()
        try:
            import psycopg
        except ImportError:
            raise StoreError("the Postgres store needs psycopg: pip install 'ael[postgres]'") from None
        if not schema.isidentifier():
            raise StoreError(f"invalid schema name {schema!r}")
        self.prefix = f"{schema}."
        self.index_prefix = f"{schema}_"
        try:
            self.conn = psycopg.connect(dsn, autocommit=True)
        except psycopg.Error as exc:
            # libpq's message names the host, port, user and database, never the password.
            raise StoreError(f"cannot connect to the Postgres store: {str(exc).strip()}") from None
        with self.lock:
            self._execute(f"CREATE SCHEMA IF NOT EXISTS {schema}")
            self._init_schema()

    def _sql(self, sql: str) -> str:
        sql = super()._sql(sql)
        return sql.replace("COALESCE(started_ms, 1e18)", "COALESCE(started_ms, 1e18::float8)")

    def _execute(self, sql: str, params: tuple = ()) -> list[tuple]:
        with self.conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall() if cur.description else []

    def _columns(self, sql: str, params: tuple = ()) -> list[dict]:
        with self.conn.cursor() as cur:
            cur.execute(sql, params)
            names = [d.name for d in cur.description]
            return [dict(zip(names, row)) for row in cur.fetchall()]

    def _column_names(self, table: str) -> set[str]:
        with self.conn.cursor() as cur:
            cur.execute(self._sql(f"SELECT * FROM {{p}}{table} LIMIT 0"))
            return {d.name for d in cur.description}

    def _update(self, sql: str, params: tuple = ()) -> int:
        with self.conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.rowcount

    def close(self) -> None:
        self.conn.close()


STORE_TABLES = ("runs", "nodes", "events", "approvals", "questions", "messages")


def clear_runs(store: Store) -> None:
    """Delete every run, node, event, approval, question and message of a SQL store (a restore, before the backup's runs are
    copied in)."""
    if not isinstance(store, _SQLStore):
        raise StoreError("only SQL stores can be cleared")
    with store.lock:
        for table in reversed(STORE_TABLES):
            store._update(store._sql(f"DELETE FROM {{p}}{table}"))


def copy_runs(source: Store, target: Store) -> dict[str, int]:
    """Copy every run, node, event and approval from one SQL store into another.

    Rows the target already has (by primary key) are left alone, so copying twice changes
    nothing. Used when a profile moves from its SQLite file to Postgres (`ael serve`)."""
    if not isinstance(source, _SQLStore) or not isinstance(target, _SQLStore):
        raise StoreError("only SQL stores can be copied")
    copied: dict[str, int] = {}
    with source.lock, target.lock:
        for table in STORE_TABLES:
            rows = source._columns(source._sql(f"SELECT * FROM {{p}}{table}"))
            count = 0
            for row in rows:
                names = ", ".join(row)
                marks = ", ".join("?" for _ in row)
                count += target._update(target._sql(
                    f"INSERT INTO {{p}}{table} ({names}) VALUES ({marks}) ON CONFLICT DO NOTHING"), tuple(row.values()))
            copied[table] = count
    return copied


def open_store(url: str) -> Store:
    if url.startswith(("postgresql://", "postgres://")):
        schema = "ael"
        if "#schema=" in url:
            url, schema = url.split("#schema=", 1)
        return PostgresStore(url, schema)
    if url.startswith("sqlite:///"):  # sqlite:///relative/path, sqlite:////absolute/path
        url = url[len("sqlite:///"):]
    return SQLiteStore(url)
