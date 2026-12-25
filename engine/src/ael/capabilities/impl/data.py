"""Pure data capabilities: deterministic, no I/O, no permissions needed."""
from __future__ import annotations

import hashlib
import json

from ...runtime.errors import CapabilityError

ALGORITHMS = {"sha256", "sha1", "sha512", "md5", "blake2b"}


def hash(args: dict, ctx) -> list[str]:  # noqa: A001 - capability name
    algorithm = args.get("algorithm", "sha256")
    if algorithm not in ALGORITHMS:
        raise CapabilityError(f"unsupported hash algorithm {algorithm!r}; use one of {', '.join(sorted(ALGORITHMS))}",
                              type="InvalidArgument", retryable=False)
    return [hashlib.new(algorithm, str(v).encode("utf-8")).hexdigest() for v in args["values"]]


def parse_json(args: dict, ctx):
    try:
        return json.loads(args["text"])
    except json.JSONDecodeError as exc:
        raise CapabilityError(f"invalid JSON at line {exc.lineno}, column {exc.colno}: {exc.msg}",
                              type="InvalidJSON", retryable=False) from None


def to_json(args: dict, ctx) -> str:
    indent = args.get("indent", 2)
    return json.dumps(args["value"], indent=indent if indent and indent > 0 else None, ensure_ascii=False)


MAX_CSV_ROWS = 100_000


def parse_csv(args: dict, ctx) -> list[dict]:
    import csv
    import io

    delimiter = args.get("delimiter") or ","
    if delimiter in ("\\t", "tab"):
        delimiter = "\t"
    if len(delimiter) != 1 or delimiter in "\r\n\"":
        raise CapabilityError("delimiter must be one character, such as , ; or a tab", type="InvalidArgument",
                              retryable=False)
    limit = args.get("limit", 10000)
    if not isinstance(limit, int) or not 1 <= limit <= MAX_CSV_ROWS:
        raise CapabilityError(f"limit must be 1 to {MAX_CSV_ROWS}", type="InvalidArgument", retryable=False)
    text = args["text"].lstrip("\ufeff")
    try:
        reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter)
        header: list[str] | None = None
        rows: list[dict] = []
        for cells in reader:
            if not any(c.strip() for c in cells):
                continue
            if header is None:
                header = [c.strip() or f"column_{i + 1}" for i, c in enumerate(cells)]
                continue
            rows.append({name: (cells[i].strip() if i < len(cells) else "") for i, name in enumerate(header)})
            if len(rows) >= limit:
                break
    except csv.Error as exc:
        raise CapabilityError(f"invalid CSV: {exc}", type="InvalidCSV", retryable=False) from None
    return rows


def now(args: dict, ctx) -> dict:
    from datetime import datetime, timedelta

    current = datetime.now().astimezone()
    today = current.date()
    return {"now": current.isoformat(timespec="seconds"), "today": today.isoformat(),
            "yesterday": (today - timedelta(days=1)).isoformat(), "tomorrow": (today + timedelta(days=1)).isoformat(),
            "week_ago": (today - timedelta(days=7)).isoformat(), "weekday": current.strftime("%A"),
            "hour": current.hour, "timezone": current.tzname() or "local"}
