"""Which documents a run may read and change without asking (decision 0025, item 3).

A task writes freely in the documents it created and in those the person attached to the request; it asks before
it reads or changes any other one, and a delete always asks. The run's own documents are the store's own record
(`created_by` is "run:<id>"), written by the engine's implementations, never by what a model says: a run cannot
make a document its own by claiming it.

Standard library only: the engine checks grants without loading pycrdt.
"""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

READ, WRITE = "document.read", "document.write"
SCOPES = (READ, WRITE)
FILE = "documents.sqlite3"  # as ael.documents.store.FILE


def store_path(base: str | os.PathLike | None) -> Path | None:
    return None if base is None else (Path(base) / ".ael" / FILE)


def _rows(base, sql: str, params: tuple) -> list[sqlite3.Row]:
    path = store_path(base)
    if path is None or not path.is_file():
        return []
    try:
        db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=30)
    except sqlite3.Error:
        return []
    try:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchall()
    except sqlite3.Error:  # no table yet: no documents
        return []
    finally:
        db.close()


def created_by_run(base, run_id: str, doc_id: str) -> bool:
    """Whether the run created the document (with document.create or document.import)."""
    if not isinstance(doc_id, str) or not run_id:
        return False
    return bool(_rows(base, "SELECT 1 FROM documents WHERE id = ? AND created_by = ?", (doc_id, f"run:{run_id}")))


def of_run(base, run_id: str, granted=(), limit: int = 20) -> list[tuple[str, str, str]]:
    """The documents a run works in freely, as (id, title, why): the ones it created and the ones granted to it
    (`granted`: ids the person attached or approved). Newest first; an id that is no document is left out."""
    if not run_id:
        return []
    ids = _ids(granted)[:limit]
    marks = ", ".join("?" * len(ids))
    rows = _rows(base, "SELECT id, title, created_by FROM documents WHERE created_by = ?"
                 + (f" OR id IN ({marks})" if ids else "") + " ORDER BY updated DESC LIMIT ?",
                 (f"run:{run_id}", *ids, limit))
    return [(r["id"], r["title"], "made by this task" if r["created_by"] == f"run:{run_id}" else "attached")
            for r in rows]


def title(base, doc_id: str) -> str | None:
    rows = _rows(base, "SELECT title FROM documents WHERE id = ?", (str(doc_id),))
    return rows[0]["title"] if rows else None


def exists(base, doc_id: str) -> bool:
    return title(base, doc_id) is not None


def _ids(values) -> list[str]:
    from re import fullmatch

    return [v for v in (values or []) if isinstance(v, str) and fullmatch(r"d[0-9a-z]{10}", v)]


def reason(base, others: dict, forced: str | None = None) -> str:
    """Why the person is asked: the documents are not the run's own."""
    ids = list(dict.fromkeys(i for scope in SCOPES for i in others.get(scope, [])))
    names = ", ".join(f"“{title(base, i) or i}”" for i in ids[:3]) + (f" and {len(ids) - 3} more" if len(ids) > 3 else "")
    verb = "change" if others.get(WRITE) else "read"
    text = (f"This task did not create {names}, and you did not attach {'it' if len(ids) == 1 else 'them'}: it asks "
            f"before it {verb}s {'it' if len(ids) == 1 else 'them'}. If you approve, it may go on "
            f"{'changing' if verb == 'change' else 'reading'} {'it' if len(ids) == 1 else 'them'} in this task.")
    return f"{forced} {text}" if forced else text


def with_grants(preview: dict | None, others: dict, base, capability: str) -> dict:
    """The approval's preview with what approving grants (`grants`), set by the engine: a resumed run reads it
    back (approved_grants). A tool without a preview of its own (a read) gets a short one."""
    out = dict(preview) if isinstance(preview, dict) else {}
    if out.get("kind") != "document":
        ids = [i for scope in SCOPES for i in others.get(scope, [])]
        first = ids[0] if ids else None
        out = {"kind": "document", "document": first, "title": title(base, first) if first else None,
               "action": capability.split(".", 1)[-1], **({"before": preview} if preview is not None else {})}
    out["grants"] = {scope: _ids(others.get(scope)) for scope in SCOPES if others.get(scope)}
    if WRITE in out["grants"]:  # changing a document means reading it too
        out["grants"][READ] = list(dict.fromkeys(out["grants"].get(READ, []) + out["grants"][WRITE]))
    return out


def approved_grants(preview, capability: str | None):
    """What an approved request about documents granted the run (with_grants), or nothing. Only a document tool's
    request counts: a preview another tool made cannot grant documents."""
    from ..permissions import PermissionSet

    if not str(capability or "").startswith("document.") or not isinstance(preview, dict) \
            or preview.get("kind") != "document" or not isinstance(preview.get("grants"), dict):
        return PermissionSet()
    return PermissionSet({scope: _ids(v) for scope, v in preview["grants"].items() if scope in SCOPES and _ids(v)})
