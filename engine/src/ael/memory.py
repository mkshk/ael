"""The memory index: named collections of texts with their embeddings, kept between runs.

`vector.index` and `vector.search` read and write it, an agent with `memory: read` or
`read_write` keeps its memories in the collection `agent.<name>`, and folder watches
(`[[memory.watch]]` in the policy) feed it. See docs/CAPABILITIES.md, "Memory".

Two backends, chosen by the run store:

- SQLite (the default, and the Minimal tier): a `memory.sqlite3` file next to the run
  store. Vectors are unit-length float32 blobs; a search reads the collection's vectors
  and ranks them in Python, which is fast enough for tens of thousands of chunks.
- PostgreSQL with pgvector (the desktop app's Standard tier and up): tables in the same
  database and schema as the run store, searched with pgvector's cosine distance and an
  HNSW index per collection.

A collection remembers the embedding model and dimensions it was built with. Indexing
or searching it with another model is refused (`EmbeddingModelChanged`): vectors of two
models cannot be compared. Clear the collection and index it again instead.

Every text in the index came from a file or a model. It is data: whoever reads it back
(an agent's context, a search result) treats it as untrusted input.
"""
from __future__ import annotations

import hashlib
import heapq
import json
import math
import os
import re
import sqlite3
import threading
import time
from abc import ABC, abstractmethod
from array import array
from typing import Any, Iterable

COLLECTION_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
MAX_ITEM_CHARS = 100_000
MAX_ID_CHARS = 256
AGENT_PREFIX = "agent."
HNSW_MAX_EF = 1000  # pgvector's largest hnsw.ef_search; also the most results one search returns


class MemoryError_(Exception):  # noqa: N801 - "MemoryError" is a builtin
    """A problem with the memory index. `type` is the error type a capability reports."""

    def __init__(self, message: str, type: str = "MemoryError"):
        super().__init__(message)
        self.type = type


def check_collection(name: str) -> str:
    if not isinstance(name, str) or not COLLECTION_NAME.fullmatch(name):
        raise MemoryError_(f"invalid collection name {name!r}: use 1-128 letters, digits, '_', '.', ':' or '-', "
                           "starting with a letter or digit", "InvalidCollection")
    return name


def agent_collection(agent: str) -> str:
    return check_collection(AGENT_PREFIX + agent)


def item_id(text: str, source: str | None = None) -> str:
    """The id of an item that names none: its source and text, hashed. Indexing the same text from the
    same source twice keeps one item."""
    return hashlib.sha256(f"{source or ''}\0{text}".encode("utf-8")).hexdigest()[:32]


def _meta(metadata: Any) -> str | None:
    """Metadata as compared by MemoryIndex.unchanged: canonical JSON."""
    return None if metadata is None else json.dumps(metadata, sort_keys=True, ensure_ascii=False)


def unit(vector: Iterable[float]) -> list[float]:
    values = [float(v) for v in vector]
    if not values or not all(math.isfinite(v) for v in values):
        raise MemoryError_("an embedding is empty or not finite", "ModelError")
    norm = math.sqrt(math.fsum(v * v for v in values))
    if norm == 0:
        raise MemoryError_("an embedding is all zeros", "ModelError")
    return [v / norm for v in values]


_sumprod = getattr(math, "sumprod", None)  # Python 3.12; 3.11 falls back to a generator


def _dot(a, b) -> float:
    if _sumprod is not None:
        return _sumprod(a, b)
    return sum(x * y for x, y in zip(a, b))


def _now_ms() -> int:
    return int(time.time() * 1000)


class MemoryIndex(ABC):
    """Collections of items: {id, text, source, metadata} with a unit embedding each."""

    def __init__(self) -> None:
        self.lock = threading.RLock()

    # ------------------------------------------------------------ collections
    def collection(self, name: str) -> dict | None:
        """{name, model, dimensions, count, created_ms, updated_ms}, or None."""
        found = self.collections(name)
        return found[0] if found else None

    @abstractmethod
    def collections(self, name: str | None = None) -> list[dict]:
        """Every collection, or only the one named."""

    @abstractmethod
    def exists(self, name: str) -> bool: ...

    def ensure(self, name: str, model: str, dimensions: int) -> None:
        """Create the collection for this model, or check that it was built with it. Under the lock, so two
        writers cannot create it with different models."""
        check_collection(name)
        with self.lock:
            existing = self.collection(name)
            if existing is None:
                self._create(name, model, dimensions)
                existing = self.collection(name)
        if existing is None:  # pragma: no cover - dropped in between
            raise MemoryError_(f"collection {name!r} could not be created", "MemoryUnavailable")
        if existing["model"] != model or existing["dimensions"] != dimensions:
            raise MemoryError_(
                f"collection {name!r} was indexed with {existing['model']} ({existing['dimensions']} dimensions), "
                f"not {model} ({dimensions}): vectors of two models cannot be compared. Use the same embedding "
                "model, or clear the collection and index it again", "EmbeddingModelChanged")

    @abstractmethod
    def _create(self, name: str, model: str, dimensions: int) -> None: ...

    @abstractmethod
    def drop(self, name: str) -> bool:
        """Delete a collection and its items. False if there was none."""

    # ------------------------------------------------------------ items
    def unchanged(self, name: str, model: str, items: list[dict]) -> set[str]:
        """Ids of the items stored already with the same text, source and metadata, in a collection of this
        model: they need no new embedding."""
        existing = self.collection(check_collection(name))
        if existing is None or existing["model"] != model:
            return set()
        wanted: dict[str, tuple] = {}
        for item in items:
            text = item.get("text")
            if isinstance(text, str) and isinstance(item.get("metadata"), (dict, type(None))):
                ident = item.get("id") or item_id(text, item.get("source"))
                wanted[ident] = (text, item.get("source"), _meta(item.get("metadata")))
        ids = list(wanted)
        with self.lock:
            stored = {}
            for start in range(0, len(ids), 500):
                stored.update(self._stored(name, ids[start:start + 500]))
        return {i for i, row in stored.items() if wanted.get(i) == row}

    @abstractmethod
    def _stored(self, name: str, ids: list[str]) -> dict[str, tuple]:
        """{id: (text, source, metadata as _meta gives it)} for the ids that exist."""

    def upsert(self, name: str, model: str, items: list[dict], vectors: list[list[float]],
               replace_source: str | None = None, keep: set[str] | frozenset = frozenset()) -> tuple[int, int]:
        """Add or replace items (by id); returns (written, removed). With `replace_source`, the source's other
        items are removed in the same transaction, so a changed file leaves no stale chunks; `keep` names
        items left as they are (unchanged), which are not removed."""
        if len(items) != len(vectors):
            raise MemoryError_("each item needs one embedding", "ModelError")
        if not vectors and replace_source is None:
            return 0, 0
        dims = len(vectors[0]) if vectors else None
        if vectors:
            self.ensure(name, model, dims)
        elif self.collection(check_collection(name)) is None:
            return 0, 0
        rows = []
        for item, vector in zip(items, vectors):
            text = item["text"]
            if not isinstance(text, str) or not text.strip():
                raise MemoryError_("an item's text is empty", "InvalidItem")
            if len(text) > MAX_ITEM_CHARS:
                raise MemoryError_(f"an item has {len(text)} characters; at most {MAX_ITEM_CHARS} are kept per "
                                   "item: chunk the text first (document.chunk)", "InputTooLong")
            if len(vector) != dims:
                raise MemoryError_("the embeddings have different lengths", "ModelError")
            source = item.get("source")
            ident = item.get("id") or item_id(text, source)
            if len(ident) > MAX_ID_CHARS:
                raise MemoryError_(f"an item id has more than {MAX_ID_CHARS} characters", "InvalidItem")
            metadata = item.get("metadata")
            if metadata is not None and not isinstance(metadata, dict):
                raise MemoryError_("an item's metadata must be a record (a JSON object)", "InvalidItem")
            rows.append((ident, text, source, metadata, unit(vector)))
        with self.lock:
            return self._write(name, rows, replace_source, sorted(keep))

    @abstractmethod
    def _write(self, name: str, rows: list[tuple], replace_source: str | None,
               keep: list[str]) -> tuple[int, int]: ...

    @abstractmethod
    def search(self, name: str, model: str, vector: list[float], top_k: int = 5, min_score: float | None = None,
               source: str | None = None) -> list[dict]:
        """The `top_k` items most similar to `vector` (cosine), best first: {id, text, source, metadata, score}."""

    @abstractmethod
    def items(self, name: str, offset: int = 0, limit: int = 50, source: str | None = None) -> list[dict]:
        """Items without their vectors, newest first."""

    @abstractmethod
    def item(self, name: str, ident: str) -> dict | None:
        """One item, without its vector, or None."""

    @abstractmethod
    def delete(self, name: str, ids: list[str] | None = None, source: str | None = None) -> int:
        """Delete items by id or by source. Returns how many were deleted."""

    @abstractmethod
    def sources(self, name: str) -> list[str]: ...

    @abstractmethod
    def rows(self, name: str, after: str = "", limit: int = 500) -> list[tuple]:
        """Items with their vectors, by id, after the id `after`: (id, text, source, metadata, vector). For copying
        a collection to another index (backups, docs/backups.md)."""

    def check_search(self, name: str, model: str, dimensions: int) -> dict | None:
        """The collection to search, or None when it does not exist (nothing found)."""
        existing = self.collection(check_collection(name))
        if existing is None:
            return None
        if existing["model"] != model or existing["dimensions"] != dimensions:
            raise MemoryError_(
                f"collection {name!r} was indexed with {existing['model']} ({existing['dimensions']} dimensions), "
                f"so it cannot be searched with {model} ({dimensions}). Use the same embedding model, or clear "
                "the collection and index it again", "EmbeddingModelChanged")
        return existing

    def close(self) -> None:  # pragma: no cover - optional
        pass


class SQLiteMemory(MemoryIndex):
    SCHEMA = """
    CREATE TABLE IF NOT EXISTS memory_collections (
        name TEXT PRIMARY KEY, model TEXT NOT NULL, dimensions INTEGER NOT NULL,
        created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_items (
        collection TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, source TEXT, metadata TEXT,
        vector BLOB NOT NULL, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL,
        PRIMARY KEY (collection, id));
    CREATE INDEX IF NOT EXISTS memory_items_source ON memory_items (collection, source);
    """

    def __init__(self, path: str):
        super().__init__()
        self.path = path
        if path != ":memory:":  # memories hold file contents: owner-only when AEL creates the file
            os.makedirs(os.path.dirname(os.path.abspath(path)), mode=0o700, exist_ok=True)
            os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA busy_timeout=5000")
        with self.lock:
            self.conn.executescript(self.SCHEMA)

    def collections(self, name: str | None = None) -> list[dict]:
        where, params = (" WHERE c.name = ?", (name,)) if name is not None else ("", ())
        with self.lock:
            rows = self.conn.execute(
                "SELECT c.name, c.model, c.dimensions, c.created_ms, c.updated_ms, "
                "(SELECT COUNT(*) FROM memory_items i WHERE i.collection = c.name) "
                f"FROM memory_collections c{where} ORDER BY c.name", params).fetchall()
        return [{"name": r[0], "model": r[1], "dimensions": r[2], "created_ms": r[3], "updated_ms": r[4],
                 "count": r[5]} for r in rows]

    def exists(self, name: str) -> bool:
        with self.lock:
            return self.conn.execute("SELECT 1 FROM memory_collections WHERE name = ?", (name,)).fetchone() is not None

    def _create(self, name: str, model: str, dimensions: int) -> None:
        now = _now_ms()
        with self.lock:
            self.conn.execute("INSERT OR IGNORE INTO memory_collections VALUES (?, ?, ?, ?, ?)",
                              (name, model, dimensions, now, now))

    def drop(self, name: str) -> bool:
        with self.lock:
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                self.conn.execute("DELETE FROM memory_items WHERE collection = ?", (name,))
                gone = self.conn.execute("DELETE FROM memory_collections WHERE name = ?", (name,)).rowcount
                self.conn.execute("COMMIT")
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise
        return bool(gone)

    def _write(self, name: str, rows: list[tuple], replace_source: str | None,
               keep: list[str]) -> tuple[int, int]:
        now = _now_ms()
        removed = 0
        self.conn.execute("BEGIN IMMEDIATE")
        try:
            if replace_source is not None:
                # the source's items that are neither written nor kept; a temporary table, not an IN list, so
                # a long file's thousands of chunks stay under SQLite's limit on parameters
                self.conn.execute("CREATE TEMP TABLE IF NOT EXISTS memory_keep (id TEXT PRIMARY KEY)")
                self.conn.execute("DELETE FROM memory_keep")
                self.conn.executemany("INSERT OR IGNORE INTO memory_keep VALUES (?)",
                                      [(r[0],) for r in rows if r[2] == replace_source] + [(i,) for i in keep])
                removed = self.conn.execute(
                    "DELETE FROM memory_items WHERE collection = ? AND source = ? AND id NOT IN "
                    "(SELECT id FROM memory_keep)", (name, replace_source)).rowcount
                self.conn.execute("DELETE FROM memory_keep")
            for ident, text, source, metadata, vector in rows:
                blob = array("f", vector).tobytes()
                meta = json.dumps(metadata, sort_keys=True, ensure_ascii=False) if metadata is not None else None
                self.conn.execute(
                    "INSERT INTO memory_items VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (collection, id) DO UPDATE "
                    "SET text = excluded.text, source = excluded.source, metadata = excluded.metadata, "
                    "vector = excluded.vector, updated_ms = excluded.updated_ms",
                    (name, ident, text, source, meta, blob, now, now))
            if rows or removed:
                self.conn.execute("UPDATE memory_collections SET updated_ms = ? WHERE name = ?", (now, name))
            self.conn.execute("COMMIT")
        except BaseException:
            self.conn.execute("ROLLBACK")
            raise
        return len(rows), removed

    def search(self, name, model, vector, top_k=5, min_score=None, source=None):
        query = unit(vector)
        if self.check_search(name, model, len(query)) is None:
            return []
        sql = "SELECT id, text, source, metadata, vector FROM memory_items WHERE collection = ?"
        params: tuple = (name,)
        if source is not None:
            sql, params = sql + " AND source = ?", (name, source)
        q = array("f", query)
        scored = []
        with self.lock:
            cursor = self.conn.execute(sql, params)
            for ident, text, src, meta, blob in cursor:
                v = array("f")
                v.frombytes(blob)
                score = _dot(q, v)
                if min_score is not None and score < min_score:
                    continue
                scored.append((score, ident, text, src, meta))
        best = heapq.nlargest(max(0, min(int(top_k), HNSW_MAX_EF)), scored, key=lambda s: (s[0], s[1]))
        return [{"id": i, "text": t, "source": s, "metadata": json.loads(m) if m else None,
                 "score": round(float(score), 6)} for score, i, t, s, m in best]

    def items(self, name, offset=0, limit=50, source=None):
        sql = "SELECT id, text, source, metadata, created_ms, updated_ms FROM memory_items WHERE collection = ?"
        params: tuple = (name,)
        if source is not None:
            sql, params = sql + " AND source = ?", (name, source)
        with self.lock:
            rows = self.conn.execute(sql + " ORDER BY updated_ms DESC, id LIMIT ? OFFSET ?",
                                     (*params, limit, offset)).fetchall()
        return [{"id": r[0], "text": r[1], "source": r[2], "metadata": json.loads(r[3]) if r[3] else None,
                 "created_ms": r[4], "updated_ms": r[5]} for r in rows]

    def _stored(self, name, ids):
        marks = ",".join("?" for _ in ids) or "NULL"
        rows = self.conn.execute(f"SELECT id, text, source, metadata FROM memory_items WHERE collection = ? AND id "
                                 f"IN ({marks})", (name, *ids)).fetchall()
        return {r[0]: (r[1], r[2], _meta(json.loads(r[3])) if r[3] else None) for r in rows}

    def item(self, name, ident):
        with self.lock:
            r = self.conn.execute("SELECT id, text, source, metadata, created_ms, updated_ms FROM memory_items "
                                  "WHERE collection = ? AND id = ?", (name, ident)).fetchone()
        return None if r is None else {"id": r[0], "text": r[1], "source": r[2], "metadata": json.loads(r[3]) if r[3]
                                       else None, "created_ms": r[4], "updated_ms": r[5]}

    def delete(self, name, ids=None, source=None):
        with self.lock:
            if ids is not None:
                marks = ",".join("?" for _ in ids) or "NULL"
                return self.conn.execute(f"DELETE FROM memory_items WHERE collection = ? AND id IN ({marks})",
                                         (name, *ids)).rowcount
            if source is not None:
                return self.conn.execute("DELETE FROM memory_items WHERE collection = ? AND source = ?",
                                         (name, source)).rowcount
        return 0

    def rows(self, name, after="", limit=500):
        with self.lock:
            found = self.conn.execute("SELECT id, text, source, metadata, vector FROM memory_items WHERE collection = ? "
                                      "AND id > ? ORDER BY id LIMIT ?", (name, after, limit)).fetchall()
        out = []
        for ident, text, source, meta, blob in found:
            vector = array("f")
            vector.frombytes(blob)
            out.append((ident, text, source, json.loads(meta) if meta else None, list(vector)))
        return out

    def sources(self, name):
        with self.lock:
            rows = self.conn.execute("SELECT DISTINCT source FROM memory_items WHERE collection = ? AND source "
                                     "IS NOT NULL ORDER BY source", (name,)).fetchall()
        return [r[0] for r in rows]

    def close(self) -> None:
        self.conn.close()


class PostgresMemory(MemoryIndex):
    """pgvector. The `vector` extension is created by the desktop app's setup, as the database's owner; this
    class only checks that it is there."""

    def __init__(self, dsn: str, schema: str = "ael"):
        super().__init__()
        try:
            import psycopg
        except ImportError:
            raise MemoryError_("memory on Postgres needs psycopg: pip install 'ael[postgres]'",
                               "MemoryUnavailable") from None
        if not schema.isidentifier():
            raise MemoryError_(f"invalid schema name {schema!r}", "MemoryUnavailable")
        self.schema = schema
        try:
            self.conn = psycopg.connect(dsn, autocommit=True)
        except psycopg.Error as exc:  # libpq's message names host, port, user and database, never the password
            raise MemoryError_(f"cannot connect to the Postgres memory index: {str(exc).strip()}",
                               "MemoryUnavailable") from None
        with self.lock:
            if not self._rows("SELECT 1 FROM pg_extension WHERE extname = 'vector'"):
                try:
                    self._rows("CREATE EXTENSION IF NOT EXISTS vector")
                except psycopg.Error:
                    raise MemoryError_("the database has no pgvector extension, and AEL may not create it: run "
                                       "CREATE EXTENSION vector as the database owner", "MemoryUnavailable") from None
            s = schema
            self._rows(f"CREATE SCHEMA IF NOT EXISTS {s}")
            self._rows(f"CREATE TABLE IF NOT EXISTS {s}.memory_collections (name TEXT PRIMARY KEY, model TEXT NOT "
                       "NULL, dimensions INTEGER NOT NULL, created_ms BIGINT NOT NULL, updated_ms BIGINT NOT NULL)")
            self._rows(f"CREATE TABLE IF NOT EXISTS {s}.memory_items (collection TEXT NOT NULL, id TEXT NOT NULL, "
                       "text TEXT NOT NULL, source TEXT, metadata JSONB, embedding vector NOT NULL, created_ms "
                       "BIGINT NOT NULL, updated_ms BIGINT NOT NULL, PRIMARY KEY (collection, id))")
            self._rows(f"CREATE INDEX IF NOT EXISTS memory_items_source ON {s}.memory_items (collection, source)")

    def _rows(self, sql: str, params: tuple = ()) -> list[tuple]:
        with self.conn.cursor() as cur:
            cur.execute(sql, params)
            return cur.fetchall() if cur.description else []

    @staticmethod
    def _literal(vector: list[float]) -> str:
        return "[" + ",".join(repr(float(v)) for v in vector) + "]"

    def _index_name(self, name: str) -> str:
        return "memory_hnsw_" + hashlib.sha256(name.encode()).hexdigest()[:16]

    def collections(self, name: str | None = None) -> list[dict]:
        where, params = (" WHERE c.name = %s", (name,)) if name is not None else ("", ())
        with self.lock:
            rows = self._rows(
                f"SELECT c.name, c.model, c.dimensions, c.created_ms, c.updated_ms, (SELECT COUNT(*) FROM "
                f"{self.schema}.memory_items i WHERE i.collection = c.name) FROM {self.schema}.memory_collections c"
                f"{where} ORDER BY c.name", params)
        return [{"name": r[0], "model": r[1], "dimensions": r[2], "created_ms": r[3], "updated_ms": r[4],
                 "count": r[5]} for r in rows]

    def exists(self, name: str) -> bool:
        with self.lock:
            return bool(self._rows(f"SELECT 1 FROM {self.schema}.memory_collections WHERE name = %s", (name,)))

    def _create(self, name: str, model: str, dimensions: int) -> None:
        now = _now_ms()
        with self.lock:
            self._rows(f"INSERT INTO {self.schema}.memory_collections VALUES (%s, %s, %s, %s, %s) "
                       "ON CONFLICT DO NOTHING", (name, model, dimensions, now, now))
            if dimensions <= 2000:  # pgvector's HNSW indexes take at most 2000 dimensions
                # The name is checked (COLLECTION_NAME) and quoted as a literal; the index covers this
                # collection's rows, cast to its dimensions, which is what search() orders by.
                literal = "'" + name.replace("'", "''") + "'"
                self._rows(f"CREATE INDEX IF NOT EXISTS {self._index_name(name)} ON {self.schema}.memory_items "
                           f"USING hnsw ((embedding::vector({int(dimensions)})) vector_cosine_ops) "
                           f"WHERE collection = {literal}")

    def drop(self, name: str) -> bool:
        with self.lock, self.conn.transaction():
            self._rows(f"DELETE FROM {self.schema}.memory_items WHERE collection = %s", (name,))
            gone = self._rows(f"DELETE FROM {self.schema}.memory_collections WHERE name = %s RETURNING name", (name,))
            self._rows(f"DROP INDEX IF EXISTS {self.schema}.{self._index_name(name)}")
        return bool(gone)

    def _write(self, name: str, rows: list[tuple], replace_source: str | None,
               keep: list[str]) -> tuple[int, int]:
        now = _now_ms()
        removed = 0
        with self.conn.transaction():
            if replace_source is not None:
                kept = [r[0] for r in rows if r[2] == replace_source] + keep
                removed = len(self._rows(f"DELETE FROM {self.schema}.memory_items WHERE collection = %s AND "
                                         "source = %s AND NOT (id = ANY(%s)) RETURNING id",
                                         (name, replace_source, kept)))
            for ident, text, source, metadata, vector in rows:
                meta = json.dumps(metadata, sort_keys=True, ensure_ascii=False) if metadata is not None else None
                self._rows(
                    f"INSERT INTO {self.schema}.memory_items VALUES (%s, %s, %s, %s, %s::jsonb, %s::vector, %s, %s) "
                    "ON CONFLICT (collection, id) DO UPDATE SET text = EXCLUDED.text, source = EXCLUDED.source, "
                    "metadata = EXCLUDED.metadata, embedding = EXCLUDED.embedding, updated_ms = EXCLUDED.updated_ms",
                    (name, ident, text, source, meta, self._literal(vector), now, now))
            if rows or removed:
                self._rows(f"UPDATE {self.schema}.memory_collections SET updated_ms = %s WHERE name = %s",
                           (now, name))
        return len(rows), removed

    def search(self, name, model, vector, top_k=5, min_score=None, source=None):
        query = unit(vector)
        found = self.check_search(name, model, len(query))
        if found is None:
            return []
        dims = int(found["dimensions"])
        top_k = max(0, min(int(top_k), HNSW_MAX_EF))
        # ORDER BY the distance alone, so the collection's HNSW index can serve it (a second sort key would
        # force a full scan); ties are ordered by id below. The index is approximate: it looks at ef_search
        # candidates (40 by default), so a larger top_k raises it, and a source filter scans on until enough
        # rows pass (pgvector's iterative scans, 0.8 and later).
        distance = f"(embedding::vector({dims})) <=> %s::vector({dims})"
        where = "collection = %s" + (" AND source = %s" if source is not None else "")
        params: list[Any] = [self._literal(query), name] + ([source] if source is not None else [])
        with self.lock, self.conn.transaction():
            if top_k > 40:
                self._rows(f"SET LOCAL hnsw.ef_search = {top_k}")
            if source is not None:
                self._rows("SET LOCAL hnsw.iterative_scan = strict_order")
            rows = self._rows(f"SELECT id, text, source, metadata, 1 - ({distance}) AS score FROM "
                              f"{self.schema}.memory_items WHERE {where} ORDER BY {distance} LIMIT %s",
                              (*params, self._literal(query), top_k))
        hits = [{"id": r[0], "text": r[1], "source": r[2], "metadata": r[3], "score": round(float(r[4]), 6)}
                for r in rows]
        hits.sort(key=lambda h: (-h["score"], h["id"]))
        return [h for h in hits if min_score is None or h["score"] >= min_score]

    def items(self, name, offset=0, limit=50, source=None):
        where = "collection = %s" + (" AND source = %s" if source is not None else "")
        params = (name,) + ((source,) if source is not None else ())
        with self.lock:
            rows = self._rows(f"SELECT id, text, source, metadata, created_ms, updated_ms FROM "
                              f"{self.schema}.memory_items WHERE {where} ORDER BY updated_ms DESC, id "
                              "LIMIT %s OFFSET %s", (*params, limit, offset))
        return [{"id": r[0], "text": r[1], "source": r[2], "metadata": r[3], "created_ms": r[4], "updated_ms": r[5]}
                for r in rows]

    def _stored(self, name, ids):
        rows = self._rows(f"SELECT id, text, source, metadata FROM {self.schema}.memory_items WHERE collection = %s "
                          "AND id = ANY(%s)", (name, ids))
        return {r[0]: (r[1], r[2], _meta(r[3])) for r in rows}

    def item(self, name, ident):
        with self.lock:
            rows = self._rows(f"SELECT id, text, source, metadata, created_ms, updated_ms FROM {self.schema}."
                              "memory_items WHERE collection = %s AND id = %s", (name, ident))
        return None if not rows else {"id": rows[0][0], "text": rows[0][1], "source": rows[0][2],
                                      "metadata": rows[0][3], "created_ms": rows[0][4], "updated_ms": rows[0][5]}

    def delete(self, name, ids=None, source=None):
        with self.lock:
            if ids is not None:
                return len(self._rows(f"DELETE FROM {self.schema}.memory_items WHERE collection = %s AND "
                                      "id = ANY(%s) RETURNING id", (name, list(ids))))
            if source is not None:
                return len(self._rows(f"DELETE FROM {self.schema}.memory_items WHERE collection = %s AND "
                                      "source = %s RETURNING id", (name, source)))
        return 0

    def rows(self, name, after="", limit=500):
        with self.lock:
            found = self._rows(f"SELECT id, text, source, metadata, embedding::text FROM {self.schema}.memory_items "
                               "WHERE collection = %s AND id > %s ORDER BY id LIMIT %s", (name, after, limit))
        return [(r[0], r[1], r[2], r[3], [float(v) for v in json.loads(r[4])]) for r in found]

    def sources(self, name):
        with self.lock:
            rows = self._rows(f"SELECT DISTINCT source FROM {self.schema}.memory_items WHERE collection = %s AND "
                              "source IS NOT NULL ORDER BY source", (name,))
        return [r[0] for r in rows]

    def close(self) -> None:
        self.conn.close()


def memory_url(store_url: str) -> str:
    """The memory index that goes with a run store: the same Postgres database, or a `memory.sqlite3`
    next to the SQLite file."""
    if store_url.startswith(("postgresql://", "postgres://")):
        return store_url
    path = store_url[len("sqlite:///"):] if store_url.startswith("sqlite:///") else store_url
    if path == ":memory:":
        return ":memory:"
    return os.path.join(os.path.dirname(os.path.abspath(path)), "memory.sqlite3")


def open_memory(url: str) -> MemoryIndex:
    if url.startswith(("postgresql://", "postgres://")):
        schema = "ael"
        if "#schema=" in url:
            url, schema = url.split("#schema=", 1)
        return PostgresMemory(url, schema)
    if url.startswith("sqlite:///"):
        url = url[len("sqlite:///"):]
    return SQLiteMemory(url)


def copy_memory(source: MemoryIndex, target: MemoryIndex, replace: bool = False) -> dict[str, int]:
    """Copy every collection, with its items and vectors, from one memory index into another (backups and
    restores between SQLite and pgvector). With `replace`, the target's collections are deleted first.
    The items keep their ids, texts, sources, metadata and vectors; their times become the copy's."""
    if replace:
        for existing in target.collections():
            target.drop(existing["name"])
    collections = items = 0
    for found in source.collections():
        name = found["name"]
        target.ensure(name, found["model"], found["dimensions"])
        collections += 1
        after = ""
        while True:
            batch = source.rows(name, after)
            if not batch:
                break
            with target.lock:
                written, _ = target._write(name, batch, None, [])
            items += written
            after = batch[-1][0]
    return {"collections": collections, "items": items}
