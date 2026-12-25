"""Local calendars, contacts and Markdown notes: files in folders the person named in a `local` account.

Paths are confined to the account's folder (symbolic links included), as the filesystem scopes are. Notes are
`.md` and `.markdown` files; a note's title is its first heading, else its file name.
"""
from __future__ import annotations

import os
import re
from datetime import datetime, timezone
from pathlib import Path

from ..runtime.errors import CapabilityError, PermissionDenied
from .accounts import Account

MAX_FILE = 8 * 1024 * 1024
MAX_FILES = 5000
NOTE_SUFFIXES = (".md", ".markdown")
SKIP = {".git", ".obsidian", ".trash", "node_modules", ".ael"}


def root(account: Account, service: str) -> Path:
    path = account.get(service)
    if not path:
        raise CapabilityError(f"account {account.name} has no {service} path", type="InputError", retryable=False)
    return Path(path)


def files(base: Path, suffixes: tuple[str, ...]) -> list[Path]:
    """The files with these suffixes: the path itself when it is a file, else the folder's, recursively."""
    if base.is_file():
        return [base] if base.suffix.lower() in suffixes else []
    if not base.is_dir():
        raise CapabilityError(f"{base} does not exist", type="InputError", retryable=False)
    out: list[Path] = []
    real = os.path.realpath(base)
    for folder, dirs, names in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d not in SKIP and not d.startswith("."))
        for name in sorted(names):
            p = Path(folder) / name
            if p.suffix.lower() in suffixes and _inside(p, real):
                out.append(p)
                if len(out) >= MAX_FILES:
                    return out
    return out


def _inside(path: Path, real_root: str) -> bool:
    real = os.path.realpath(path)
    return real == real_root or real.startswith(real_root.rstrip(os.sep) + os.sep)


def read(path: Path) -> str:
    try:
        if path.stat().st_size > MAX_FILE:
            raise CapabilityError(f"{path.name} is over {MAX_FILE // 1024 // 1024} MB", type="InputError",
                                  retryable=False)
        return path.read_text("utf-8", errors="replace")
    except OSError as exc:
        raise CapabilityError(f"cannot read {path.name}: {exc.strerror or exc}", type="InputError",
                              retryable=False) from None


def note_path(account: Account, relative: str, must_exist: bool) -> Path:
    """A note's path, inside the account's notes folder; `relative` is as notes.search returns it."""
    base = root(account, "notes")
    rel = str(relative).strip().replace("\\", "/").lstrip("/")
    if not rel or ".." in Path(rel).parts or len(rel) > 500:
        raise CapabilityError(f"{str(relative)[:80]!r} is not a note path inside the notes folder",
                              type="InputError", retryable=False)
    path = base / rel
    if path.suffix.lower() not in NOTE_SUFFIXES:
        path = path.with_name(path.name + ".md")
    if not _inside(path.parent if not path.exists() else path, os.path.realpath(base)):
        raise PermissionDenied(f"{rel} is outside the notes folder of account {account.name}")
    if must_exist and not path.is_file():
        raise CapabilityError(f"no note {rel}", type="InputError", retryable=False)
    return path


def title_of(text: str, path: Path) -> str:
    for line in text.splitlines()[:50]:
        m = re.match(r"^#{1,6}\s+(.+?)\s*#*\s*$", line)
        if m:
            return m.group(1)[:200]
    return path.stem[:200]


def note_record(base: Path, path: Path, text: str | None = None) -> dict:
    text = read(path) if text is None else text
    st = path.stat()
    return {"path": path.relative_to(base).as_posix(), "title": title_of(text, path),
            "modified": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat(timespec="seconds"),
            "bytes": st.st_size}


def search_notes(account: Account, query: str, limit: int) -> list[dict]:
    base = root(account, "notes")
    words = [w for w in query.lower().split() if w]
    hits = []
    for path in files(base, NOTE_SUFFIXES):
        text = read(path)
        low = text.lower()
        title = title_of(text, path)
        if words and not all(w in low or w in path.name.lower() for w in words):
            continue
        score = sum(low.count(w) for w in words) + sum(5 for w in words if w in title.lower())
        at = min((low.find(w) for w in words if w in low), default=0)
        snippet = " ".join(text[max(0, at - 80):at + 160].split())
        hits.append((score, path.stat().st_mtime, {**note_record(base, path, text), "snippet": snippet[:240]}))
    hits.sort(key=lambda h: (-h[0], -h[1]))
    return [h[2] for h in hits[:limit]]


def write_note(account: Account, relative: str, text: str, mode: str) -> dict:
    base = root(account, "notes")
    path = note_path(account, relative, must_exist=mode == "append")
    if mode == "create" and path.exists():
        raise CapabilityError(f"a note {path.relative_to(base).as_posix()} exists: use mode \"append\" or "
                              "\"replace\"", type="InputError", retryable=False)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not _inside(path.parent, os.path.realpath(base)):
        raise PermissionDenied(f"{relative} is outside the notes folder of account {account.name}")
    if mode == "append":
        old = read(path)
        joined = old + ("" if old.endswith("\n") or not old else "\n") + text
    else:
        joined = text
    tmp = path.with_name(f".{path.name}.ael-tmp")
    tmp.write_text(joined if joined.endswith("\n") else joined + "\n", "utf-8")
    os.replace(tmp, path)
    return note_record(base, path)


def add_event(account: Account, uid: str, ics: str) -> str:
    """Saves a new event: a file `<uid>.ics` in a calendar folder, or one more VEVENT in a calendar file."""
    base = root(account, "calendar")
    if base.is_dir():
        path = base / (re.sub(r"[^A-Za-z0-9._-]", "_", uid)[:120] + ".ics")
        if not _inside(path.parent, os.path.realpath(base)):
            raise PermissionDenied(f"the calendar folder of account {account.name} is not where it was")
        joined = ics
    elif base.is_file() or base.suffix.lower() == ".ics":
        path = base
        old = read(base) if base.is_file() else ""
        if "END:VCALENDAR" in old:
            event = ics[ics.index("BEGIN:VEVENT"):ics.index("END:VEVENT") + len("END:VEVENT")] + "\r\n"
            at = old.rindex("END:VCALENDAR")
            joined = old[:at] + event + old[at:]
        else:
            joined = ics
    else:
        raise CapabilityError(f"{base} does not exist", type="InputError", retryable=False)
    tmp = path.with_name(f".{path.name}.ael-tmp")
    with open(tmp, "w", encoding="utf-8", newline="") as fh:
        fh.write(joined)
    os.replace(tmp, path)
    return path.name
