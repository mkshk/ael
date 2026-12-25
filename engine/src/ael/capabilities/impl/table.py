"""Local tables (`table.*`): rows of JSON in one SQLite file next to the policy, `.ael/tables.sqlite3`.

The packs keep their CRM here (decision 0015, item 10). A row is a JSON object under a key; the store adds the
times it was created and last updated (UTC, ISO 8601). Table names are scoped like memory collections:
`table.read = ["leads", "crm_*"]`.

`ael.tables.Tables` is the store; the desktop app reads and edits it through `/v1/tables` (ael serve).
"""
from __future__ import annotations

from ...runtime.errors import CapabilityError
from ...tables import TableError, Tables


def _tables(ctx) -> Tables:
    base = getattr(ctx.policy, "base", None) if ctx.policy is not None else None
    if not base:
        raise CapabilityError("local tables need a policy file: they are kept next to it", type="NoTables",
                              retryable=False)
    return Tables.at(base)


def _call(fn):
    try:
        return fn()
    except TableError as exc:
        raise CapabilityError(str(exc), type="TableError", retryable=False) from None


def upsert(args: dict, ctx) -> dict:
    tables = _tables(ctx)
    return _call(lambda: tables.upsert(args["table"], args["key"], args["row"], args.get("merge", True)))


def get(args: dict, ctx) -> dict | None:
    tables = _tables(ctx)
    return _call(lambda: tables.get(args["table"], args["key"]))


def query(args: dict, ctx) -> list[dict]:
    tables = _tables(ctx)
    return _call(lambda: tables.query(args["table"], where=args.get("where"), exclude=args.get("exclude"),
                                      at_least=args.get("at_least"), order_by=args.get("order_by"),
                                      descending=args.get("descending", True), limit=args.get("limit", 100)))


def delete(args: dict, ctx) -> bool:
    tables = _tables(ctx)
    return _call(lambda: tables.delete(args["table"], args["key"]))
