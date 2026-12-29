"""AEL's document store (decision 0025): documents kept in the profile, edited live by the person and by tasks.

    docs = Documents.at(base)                     # <base>/.ael/documents.sqlite3, base being the policy's folder
    meta = docs.create("Quarterly report", markdown="# Quarterly report", by="run:4f1c2a9b7d3e")
    docs.edit(meta["id"], by="run:4f1c2a9b7d3e", fn=lambda doc: ...)  # one Yjs transaction, kept and sent live

Each document is a Yjs document (ael.documents.ydoc). Its updates are kept as they come, from the editor (the
person) or from a task's tools, and merged into one when the document is loaded with many of them. A loaded
document lives in memory with a lock: tools run in worker threads, the editor's sync in the server's loop.
Subscribers (the sync endpoint) get every update with who made it.

A task's edits are recorded block by block: what a block was before the run first changed it, or that the run
added it. `undo_run` puts those blocks back as they were (decision 0025, item 3: history undoes a task's
edits), as one more edit everyone sees.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from pycrdt import Doc

from . import model, ydoc

FILE = "documents.sqlite3"
DOC_ID = re.compile(r"d[0-9a-z]{10}")
RUN_ID = re.compile(r"[0-9a-f]{12}")
MAX_TITLE = 200
MAX_DOCUMENTS = 10_000
MAX_DOC_BYTES = 32 * 1024 * 1024
COMPACT_AFTER = 200  # updates kept before a load merges them
SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    created_by TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS updates (
    doc TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data BLOB NOT NULL,
    by TEXT NOT NULL,
    PRIMARY KEY (doc, seq)
);
CREATE TABLE IF NOT EXISTS run_edits (
    doc TEXT NOT NULL,
    run TEXT NOT NULL,
    block TEXT NOT NULL,
    before TEXT,
    added INTEGER NOT NULL,
    position TEXT,
    at TEXT NOT NULL,
    PRIMARY KEY (doc, run, block)
);
CREATE INDEX IF NOT EXISTS documents_updated ON documents (updated);
"""

Subscriber = Callable[[str, bytes, str], None]  # (document id, update, by)


class DocumentError(Exception):
    def __init__(self, message: str, code: str = "bad_request"):
        super().__init__(message)
        self.code = code


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def check_id(doc_id: Any) -> str:
    if not isinstance(doc_id, str) or not DOC_ID.fullmatch(doc_id):
        raise DocumentError(f"not a document id: {str(doc_id)[:40]!r} (d and ten letters or digits)", "bad_document")
    return doc_id


def check_title(title: Any) -> str:
    if not isinstance(title, str) or not title.strip():
        raise DocumentError("a document needs a title")
    title = " ".join(title.split())
    if len(title) > MAX_TITLE:
        raise DocumentError(f"a title is at most {MAX_TITLE} characters")
    return title


def check_by(by: str) -> str:
    """Who edits: "you" (the person, in the app) or "run:<run id>"."""
    if by == "you" or (by.startswith("run:") and RUN_ID.fullmatch(by[4:])):
        return by
    raise DocumentError(f"not an editor: {by!r}")


def new_doc_id() -> str:
    import secrets
    return "d" + "".join(secrets.choice("0123456789abcdefghijklmnopqrstuvwxyz") for _ in range(10))


class Live:
    """A loaded document: its Yjs state, a lock, and who listens."""

    def __init__(self, doc_id: str, doc: Doc):
        self.id = doc_id
        self.doc = doc
        self.lock = threading.RLock()
        self.subscribers: list[Subscriber] = []
        self.presence: dict[str, dict] = {}  # run id -> {"block", "label", "at"}: where a task is writing


class Documents:
    _by_path: dict[str, "Documents"] = {}
    _guard = threading.Lock()

    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()
        self.live: dict[str, Live] = {}
        self.listeners: list[Callable[[str, str], None]] = []  # (document id, what): the list changed
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self._db() as db:
            db.executescript(SCHEMA)
        if os.name != "nt":  # the person's documents: theirs alone
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass

    @classmethod
    def at(cls, base: str | os.PathLike) -> "Documents":
        path = (Path(base) / ".ael" / FILE).resolve()
        with cls._guard:
            found = cls._by_path.get(str(path))
            if found is None:
                found = cls._by_path[str(path)] = cls(path)
            return found

    @contextmanager
    def _db(self) -> Iterator[sqlite3.Connection]:
        with self.lock:
            db = sqlite3.connect(self.path, timeout=30)
            try:
                db.row_factory = sqlite3.Row
                with db:
                    yield db
            finally:
                db.close()

    # ------------------------------------------------------------ the list

    def _meta(self, row: sqlite3.Row) -> dict:
        return {"id": row["id"], "title": row["title"], "created": row["created"], "updated": row["updated"],
                "created_by": row["created_by"], "size": row["size"]}

    def meta(self, doc_id: str) -> dict:
        check_id(doc_id)
        with self._db() as db:
            row = db.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
        if row is None:
            raise DocumentError(f"no document {doc_id}", "not_found")
        return self._meta(row)

    def exists(self, doc_id: str) -> bool:
        try:
            self.meta(doc_id)
            return True
        except DocumentError:
            return False

    def list(self, query: str | None = None, limit: int = 50, run: str | None = None) -> list[dict]:
        """The newest first; with `query`, the titles that hold it; with `run`, the documents that run created or
        changed (and whose changes are not undone)."""
        limit = max(1, min(int(limit), 500))
        where, args = [], []
        if query and query.strip():
            where.append("title LIKE ?")
            args.append("%" + query.strip().replace("%", "").replace("_", "")[:100] + "%")
        if run is not None:
            if not RUN_ID.fullmatch(run):
                raise DocumentError("a run is its id (twelve hex digits)", "bad_request")
            where.append("(created_by = ? OR id IN (SELECT doc FROM run_edits WHERE run = ?))")
            args += ["run:" + run, run]
        sql = "SELECT * FROM documents" + (" WHERE " + " AND ".join(where) if where else "")
        with self._db() as db:
            rows = db.execute(sql + " ORDER BY updated DESC LIMIT ?", (*args, limit)).fetchall()
        return [self._meta(r) for r in rows]

    def create(self, title: str, by: str, markdown: str | None = None, nodes: list[dict] | None = None) -> dict:
        title, by = check_title(title), check_by(by)
        with self._db() as db:
            count = db.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        if count >= MAX_DOCUMENTS:
            raise DocumentError(f"the store holds {MAX_DOCUMENTS} documents: delete some first", "full")
        content = nodes if nodes is not None else model.parse_markdown(markdown) if markdown and markdown.strip() \
            else [{"type": "p", "id": model.new_id(), "children": [{"text": ""}]}]
        model.check_nodes(content)
        doc = ydoc.new_doc()
        ydoc.ensure_layout(doc)
        with doc.transaction(origin=by):
            ydoc.insert_nodes(doc, 0, content)
        data = doc.get_update()
        doc_id = new_doc_id()
        now = _now()
        with self._db() as db:
            db.execute("INSERT INTO documents (id, title, created, updated, created_by, size) VALUES (?, ?, ?, ?, ?, ?)",
                       (doc_id, title, now, now, by, len(data)))
            db.execute("INSERT INTO updates (doc, seq, data, by) VALUES (?, 1, ?, ?)", (doc_id, data, by))
            if by.startswith("run:"):
                for n in content:
                    db.execute("INSERT OR IGNORE INTO run_edits (doc, run, block, before, added, position, at) "
                               "VALUES (?, ?, ?, NULL, 1, NULL, ?)", (doc_id, by[4:], n["id"], now))
        self._changed(doc_id, "created")
        return self.meta(doc_id)

    def rename(self, doc_id: str, title: str) -> dict:
        title = check_title(title)
        self.meta(doc_id)
        with self._db() as db:
            db.execute("UPDATE documents SET title = ?, updated = ? WHERE id = ?", (title, _now(), doc_id))
        self._changed(doc_id, "renamed")
        return self.meta(doc_id)

    def delete(self, doc_id: str) -> None:
        self.meta(doc_id)
        with self._db() as db:
            for table, column in (("updates", "doc"), ("run_edits", "doc"), ("documents", "id")):
                db.execute(f"DELETE FROM {table} WHERE {column} = ?", (doc_id,))
        with self.lock:
            self.live.pop(doc_id, None)
        self._changed(doc_id, "deleted")

    def _changed(self, doc_id: str, what: str) -> None:
        for listener in list(self.listeners):
            try:
                listener(doc_id, what)
            except Exception:  # noqa: BLE001 (a listener's failure is its own)
                pass

    # ------------------------------------------------------------ the live document

    def open(self, doc_id: str) -> Live:
        """The loaded document, loading it (and merging its updates) the first time."""
        self.meta(doc_id)
        with self.lock:
            found = self.live.get(doc_id)
            if found is not None:
                return found
            with self._db() as db:
                rows = db.execute("SELECT seq, data FROM updates WHERE doc = ? ORDER BY seq", (doc_id,)).fetchall()
            doc = ydoc.new_doc()
            for r in rows:
                doc.apply_update(bytes(r["data"]))
            ydoc.ensure_layout(doc)
            if len(rows) > COMPACT_AFTER:
                whole = doc.get_update()
                with self._db() as db:
                    db.execute("DELETE FROM updates WHERE doc = ?", (doc_id,))
                    db.execute("INSERT INTO updates (doc, seq, data, by) VALUES (?, ?, ?, 'merged')",
                               (doc_id, rows[-1]["seq"], whole))
            live = self.live[doc_id] = Live(doc_id, doc)
            return live

    def _keep(self, live: Live, update: bytes, by: str) -> None:
        if not update or update == b"\x00\x00":  # nothing changed
            return
        size = len(live.doc.get_update())
        if size > MAX_DOC_BYTES:
            raise DocumentError(f"the document would be larger than {MAX_DOC_BYTES // (1024 * 1024)} MB", "too_large")
        with self._db() as db:
            seq = (db.execute("SELECT MAX(seq) FROM updates WHERE doc = ?", (live.id,)).fetchone()[0] or 0) + 1
            db.execute("INSERT INTO updates (doc, seq, data, by) VALUES (?, ?, ?, ?)", (live.id, seq, update, by))
            db.execute("UPDATE documents SET updated = ?, size = ? WHERE id = ?", (_now(), size, live.id))
        for sub in list(live.subscribers):
            try:
                sub(live.id, update, by)
            except Exception:  # noqa: BLE001
                pass

    def nodes(self, doc_id: str) -> list[dict]:
        live = self.open(doc_id)
        with live.lock:
            return ydoc.read_nodes(live.doc)

    def state(self, doc_id: str) -> bytes:
        live = self.open(doc_id)
        with live.lock:
            return live.doc.get_update()

    def apply_update(self, doc_id: str, update: bytes, by: str = "you") -> None:
        """An update from the editor (y-sync): applied, kept and sent to the other listeners."""
        live = self.open(doc_id)
        with live.lock:
            before = live.doc.get_state()
            live.doc.apply_update(update)
            self._keep(live, live.doc.get_update(before), check_by(by))
            self._repair_ids(live)

    def _repair_ids(self, live: Live) -> None:
        """Give each top-level block without an id of its own a new one (the tools name blocks by id). The editor
        does this too; this covers a block split or pasted before it did. Under live.lock."""
        seen: set[str] = set()
        fixes = []
        for _, x, attrs in ydoc.blocks(live.doc):
            bid = attrs.get("id")
            if isinstance(bid, str) and model.BLOCK_ID.fullmatch(bid) and bid not in seen:
                seen.add(bid)
            else:
                fixes.append(x)
        if not fixes:
            return
        before = live.doc.get_state()
        with live.doc.transaction(origin="you"):
            for x in fixes:
                new = model.new_id(seen)
                seen.add(new)
                x.attributes["id"] = new
        self._keep(live, live.doc.get_update(before), "you")

    def edit(self, doc_id: str, by: str, fn: Callable[[Doc], Any]) -> Any:
        """Run `fn(doc)` in one transaction: the change is kept and sent live. A run's changes to blocks are
        recorded for undo by the caller (record_run_edit), before it changes them."""
        by = check_by(by)
        live = self.open(doc_id)
        with live.lock:
            before = live.doc.get_state()
            with live.doc.transaction(origin=by):
                result = fn(live.doc)
            self._keep(live, live.doc.get_update(before), by)
            return result

    def subscribe(self, doc_id: str, fn: Subscriber) -> Callable[[], None]:
        live = self.open(doc_id)
        with live.lock:
            live.subscribers.append(fn)

        def unsubscribe() -> None:
            with live.lock:
                if fn in live.subscribers:
                    live.subscribers.remove(fn)
        return unsubscribe

    def set_presence(self, doc_id: str, run_id: str, block: str | None, label: str) -> None:
        """Where a task is writing (the editor shows it on that block); None when it stops."""
        live = self.open(doc_id)
        with live.lock:
            if block is None:
                live.presence.pop(run_id, None)
            else:
                live.presence[run_id] = {"block": block, "label": label[:120], "at": time.time()}
        self._changed(doc_id, "presence")

    @classmethod
    def stopped_writing(cls, run_id: str) -> None:
        """A run's task stopped (it ended, or waits): the editor stops showing it in the documents it was writing.
        Only stores and documents already open can show it, so nothing is opened here."""
        with cls._guard:
            stores = list(cls._by_path.values())
        for found in stores:
            with found.lock:
                lives = list(found.live.values())
            for live in lives:
                with live.lock:
                    was = live.presence.pop(run_id, None)
                if was is not None:
                    found._changed(live.id, "presence")

    # ------------------------------------------------------------ a run's edits, and undoing them

    def record_run_edit(self, doc_id: str, run_id: str, block: str, before: dict | None, after_block: str | None,
                        added: bool) -> None:
        """Before a run changes a block: what it was (None when the run adds it). Only the first time per run."""
        with self._db() as db:
            db.execute("INSERT OR IGNORE INTO run_edits (doc, run, block, before, added, position, at) "
                       "VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (doc_id, run_id, block, None if before is None else json.dumps(before), int(added),
                        after_block, _now()))

    def run_added(self, doc_id: str, run_id: str) -> set[str]:
        """The ids of the blocks a run added to a document (some may have gone since)."""
        with self._db() as db:
            rows = db.execute("SELECT block FROM run_edits WHERE doc = ? AND run = ? AND added = 1",
                              (doc_id, run_id)).fetchall()
        return {r["block"] for r in rows}

    def history(self, doc_id: str) -> list[dict]:
        """The runs that changed the document, newest first: how many blocks each changed or added."""
        self.meta(doc_id)
        with self._db() as db:
            rows = db.execute("SELECT run, COUNT(*) AS blocks, SUM(added) AS added, MIN(at) AS first, MAX(at) AS last "
                              "FROM run_edits WHERE doc = ? GROUP BY run ORDER BY last DESC", (doc_id,)).fetchall()
        return [{"run": r["run"], "blocks": r["blocks"], "added": r["added"] or 0, "first": r["first"],
                 "last": r["last"]} for r in rows]

    def undo_run(self, doc_id: str, run_id: str) -> dict:
        """Put back the blocks a run changed: blocks it added are removed, blocks it changed or deleted get back what
        they held before it. Changes made since to those blocks go with it. One edit, by the person."""
        if not RUN_ID.fullmatch(run_id or ""):
            raise DocumentError("not a run id")
        with self._db() as db:
            rows = db.execute("SELECT block, before, added, position FROM run_edits WHERE doc = ? AND run = ? "
                              "ORDER BY at", (doc_id, run_id)).fetchall()
        if not rows:
            raise DocumentError("that run did not change this document", "not_found")
        counts = {"removed": 0, "restored": 0, "reinserted": 0}

        def undo(doc: Doc) -> None:
            for r in rows:
                present = {a.get("id"): (pos, x) for pos, x, a in ydoc.blocks(doc)}
                bid = r["block"]
                if r["added"]:
                    if bid in present:
                        ydoc.delete_at(doc, present[bid][0])
                        counts["removed"] += 1
                    continue
                before = json.loads(r["before"]) if r["before"] else None
                if before is None:
                    continue
                if bid in present:
                    ydoc.replace_content(present[bid][1], before)
                    counts["restored"] += 1
                else:  # the run deleted it: back after the block it followed, or at the start
                    anchor = present.get(r["position"]) if r["position"] else None
                    ydoc.insert_nodes(doc, anchor[0] + 1 if anchor else 0, [before])
                    counts["reinserted"] += 1

        self.edit(doc_id, "you", undo)
        with self._db() as db:
            db.execute("DELETE FROM run_edits WHERE doc = ? AND run = ?", (doc_id, run_id))
        return counts
