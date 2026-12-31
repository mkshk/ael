"""Local filesystem capabilities.

The runtime has already checked the path arguments against the granted scopes.
These implementations additionally re-check every file they discover (so a
symbolic link inside a granted directory cannot lead outside it), refuse to
replace existing files unless asked, write atomically (temp file + rename) and
create missing parent directories of a granted target.
Writes are idempotent: writing identical content again succeeds with
`created: false`. Replacing a file keeps its permission bits; a new file gets
the usual ones (the process's umask applies).
"""
from __future__ import annotations

import difflib
import errno
import fnmatch
import hashlib
import json
import os
import re
import secrets
import shutil
import stat as _stat  # `stat` is filesystem.stat below
import subprocess
import sys
import zipfile
from datetime import datetime, timezone

from ...fslinks import is_link
from ...runtime.errors import CapabilityError


def _not_found(path: str, what: str = "file") -> CapabilityError:
    return CapabilityError(f"{what} not found: {path}", type="NotFound", retryable=False)


FOLDER_NAMES = 20  # the most of a folder's files named when it is read as a file


def _not_a_file(shown: str, real: str) -> CapabilityError:
    """The error for a path that is not a file to read: a folder says so, and names the files in it (M20: an agent
    told "file not found" for its notes folder listed the folder above, which it could not read, and told to list
    the folder, listed the one above again). Reading a path needs the same grant as listing it."""
    if not os.path.isdir(real):
        return _not_found(shown)
    try:
        names = sorted(n for n in os.listdir(real) if not n.startswith(".") and os.path.isfile(os.path.join(real, n)))
    except OSError:
        names = []
    files = ", ".join(os.path.join(shown, n) for n in names[:FOLDER_NAMES])
    more = f" and {len(names) - FOLDER_NAMES} more" if len(names) > FOLDER_NAMES else ""
    found = f"read its files one by one: {files}{more}" if names else "it has no files"
    return CapabilityError(f"{shown} is a folder, not a file: {found} (filesystem.list with path {shown} lists it)",
                           type="InvalidArgument", retryable=False)


def _file_record(shown: str, real: str) -> dict:
    st = os.stat(real)
    name = os.path.basename(shown.rstrip(os.sep)) or shown
    ext = name.rsplit(".", 1)[1].lower() if "." in name.lstrip(".") else ""
    return {
        "path": shown,
        "name": name,
        "extension": ext,
        "size": st.st_size,
        "modified": datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat(timespec="seconds"),
    }


def scan(args: dict, ctx) -> list[dict]:
    root_shown = args["path"]
    root = ctx.resolve(root_shown)
    if not os.path.isdir(root):
        raise _not_found(root_shown, "directory")
    pattern, recursive, limit = args.get("pattern", "*"), args.get("recursive", False), args.get("limit", 1000)
    found: list[dict] = []
    outside = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        if not recursive:
            dirnames.clear()
        for name in sorted(filenames):
            if not fnmatch.fnmatch(name, pattern):
                continue
            full = os.path.join(dirpath, name)
            if not ctx.allowed("filesystem.read", full):  # e.g. a symlink pointing outside the grant
                outside += 1
                continue
            if not os.path.isfile(full):
                continue
            shown = os.path.join(root_shown, os.path.relpath(full, root))
            found.append(_file_record(shown, full))
            if len(found) >= limit:
                ctx.log(f"stopped after {limit} files (the scan's limit)", limit=limit)
                return found
    if outside:
        ctx.log(f"skipped {outside} entr{'y' if outside == 1 else 'ies'} that resolve outside the granted paths",
                skipped=outside)
    return found


def read(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if not os.path.isfile(path):
        raise _not_a_file(shown, path)
    limit = min(args.get("max_bytes", 10 * 1024 * 1024), ctx.limits.get("max_file_bytes", 10 * 1024 * 1024))
    size = os.path.getsize(path)
    if size > limit:
        raise CapabilityError(f"{shown} is {size} bytes, over the limit of {limit}", type="TooLarge",
                              retryable=False)
    try:
        with open(path, encoding=args.get("encoding", "utf-8")) as fh:
            content = fh.read()
    except UnicodeDecodeError as exc:
        raise CapabilityError(f"{shown} is not valid {args.get('encoding', 'utf-8')} text ({exc.reason})",
                              type="Encoding", retryable=False) from None
    except LookupError:
        raise CapabilityError(f"unknown encoding {args.get('encoding')!r}", type="InvalidArgument",
                              retryable=False) from None
    return {"path": shown, "content": content, "size": size}


def exists(args: dict, ctx) -> bool:
    return os.path.exists(ctx.resolve(args["path"]))


def stat(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if not os.path.exists(path):
        raise _not_found(shown)
    return _file_record(shown, path)


def _prepare_parent(path: str, shown: str, ctx) -> None:
    """Create missing parent directories. The target itself has passed the permission check, and
    granting a file implies the directories on the way to it."""
    parent = os.path.dirname(path)
    if os.path.isdir(parent):
        return
    if os.path.exists(parent):
        raise CapabilityError(f"cannot create {shown}: {os.path.dirname(shown) or parent} is not a directory",
                              type="InvalidArgument", retryable=False)
    os.makedirs(parent, exist_ok=True)
    ctx.log(f"created directory {os.path.dirname(shown) or parent}")


def _same_content(path: str, data: bytes) -> bool:
    if os.path.getsize(path) != len(data):
        return False
    with open(path, "rb") as fh:
        return fh.read() == data


def _temp_beside(path: str) -> tuple[int, str]:
    """A new temporary file in the folder of `path`, open for writing, with the mode a new file gets (0o666 less
    the umask; tempfile.mkstemp would give 0o600)."""
    folder = os.path.dirname(path)
    for _ in range(100):
        tmp = os.path.join(folder, f".ael-{secrets.token_hex(6)}.tmp")
        try:
            return os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o666), tmp
        except FileExistsError:
            continue
    raise CapabilityError(f"cannot make a temporary file in {folder}", type="IOError", retryable=True)


def _atomic_write(path: str, data: bytes) -> None:
    fd, tmp = _temp_beside(path)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        if os.path.isfile(path):
            shutil.copymode(path, tmp)  # replacing a script keeps it runnable
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def write(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    data = args["content"].encode("utf-8")
    if os.path.isdir(path):
        raise CapabilityError(f"{shown} is a directory", type="InvalidArgument", retryable=False)
    if os.path.exists(path):
        if _same_content(path, data):
            return {"path": shown, "bytes": len(data), "created": False}
        if not args.get("overwrite", False):
            raise CapabilityError(f"{shown} already exists with different content; pass overwrite: true to replace it",
                                  type="Exists", retryable=False)
    _prepare_parent(path, shown, ctx)
    existed = os.path.exists(path)
    _atomic_write(path, data)
    return {"path": shown, "bytes": len(data), "created": not existed}


def copy(args: dict, ctx) -> dict:
    src_shown, dst_shown = args["from"], args["to"]
    src, dst = ctx.resolve(src_shown), ctx.resolve(dst_shown)
    if not os.path.isfile(src):
        raise _not_found(src_shown)
    if os.path.isdir(dst):
        raise CapabilityError(f"{dst_shown} is a directory; give the full target file name", type="InvalidArgument",
                              retryable=False)
    with open(src, "rb") as fh:
        data = fh.read()
    if os.path.exists(dst):
        if _same_content(dst, data):
            return {"path": dst_shown, "bytes": len(data), "created": False}
        if not args.get("overwrite", False):
            raise CapabilityError(f"{dst_shown} already exists with different content; pass overwrite: true",
                                  type="Exists", retryable=False)
    _prepare_parent(dst, dst_shown, ctx)
    existed = os.path.exists(dst)
    _atomic_write(dst, data)
    shutil.copystat(src, dst)
    return {"path": dst_shown, "bytes": len(data), "created": not existed}


def delete(args: dict, ctx) -> bool:
    shown = args["path"]
    path = ctx.resolve(shown)
    if not os.path.lexists(path):
        return False  # already gone: deleting is idempotent
    if os.path.isdir(path) and not os.path.islink(path):
        raise CapabilityError(f"{shown} is a directory; filesystem.delete removes files only", type="InvalidArgument",
                              retryable=False)
    os.unlink(path)
    return True


# ---------------------------------------------------------------- the wider family (M11)
#
# Walks never enter a link (a symbolic link, or on Windows a junction, which os.walk would enter): a link is
# listed as a link, and nothing below it is read. Every file a walk finds is checked against the grant again.

SKIP_DEFAULT = ["node_modules", "__pycache__", "venv"]
HASHES = ("sha256", "sha1", "md5", "sha512")
MAX_TEXT_FILE = 2 * 1024 * 1024  # search_text reads text files up to this size unless told otherwise
MAX_LINE = 2000  # longer lines are cut before a pattern is matched against them
REGEX_SECONDS = 20  # a regular expression search stops after this long (see _regex_search)
# An archive holds at most this many entries and unpacks to at most this many bytes, whatever its headers claim:
# the bytes are counted as they are written (a zip bomb stops there).
MAX_ARCHIVE_FILES = 50_000
MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
CHUNK = 1024 * 1024
WINDOWS_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec="seconds")


def _name(shown: str) -> str:
    return os.path.basename(shown.rstrip("/\\")) or shown


def _entry(shown: str, real: str) -> dict:
    if is_link(real):
        return {"path": shown, "name": _name(shown), "kind": "link", "size": 0, "modified": _iso(os.lstat(real).st_mtime)}
    st = os.stat(real)
    folder = _stat.S_ISDIR(st.st_mode)
    return {"path": shown, "name": _name(shown), "kind": "folder" if folder else "file",
            "size": 0 if folder else st.st_size, "modified": _iso(st.st_mtime)}


def _folder(shown: str, ctx) -> str:
    real = ctx.resolve(shown)
    if not os.path.isdir(real):
        raise _not_found(shown, "folder")
    return real


def _invalid(message: str) -> CapabilityError:
    return CapabilityError(message, type="InvalidArgument", retryable=False)


def _walk(root: str, root_shown: str, ctx, *, hidden: bool, skip: list[str]):
    """(folder, its shown path, its sorted entry names) for `root` and every folder below it, depth first.
    Links are not entered; nor are folders named in `skip`, nor hidden ones unless `hidden`."""
    stack = [(root, root_shown)]
    while stack:
        here, shown = stack.pop()
        try:
            names = sorted(os.listdir(here))
        except OSError as exc:
            ctx.log(f"cannot read {shown}: {exc.strerror}")
            continue
        if not hidden:
            names = [n for n in names if not n.startswith(".")]
        yield here, shown, names
        for name in reversed(names):
            full = os.path.join(here, name)
            if name not in skip and not is_link(full) and os.path.isdir(full):
                stack.append((full, os.path.join(shown, name)))


def _files(root: str, root_shown: str, ctx, *, hidden: bool, skip: list[str], scope: str = "filesystem.read"):
    """(real path, shown path) of every regular file below `root` that the grant covers; links are skipped."""
    outside = 0
    for here, shown, names in _walk(root, root_shown, ctx, hidden=hidden, skip=skip):
        for name in names:
            full = os.path.join(here, name)
            if is_link(full) or not os.path.isfile(full):
                continue
            if not ctx.allowed(scope, full):
                outside += 1
                continue
            yield full, os.path.join(shown, name)
    if outside:
        ctx.log(f"skipped {outside} file{'' if outside == 1 else 's'} outside the granted paths", skipped=outside)


def list_dir(args: dict, ctx) -> list[dict]:
    shown = args["path"]
    root = _folder(shown, ctx)
    hidden, limit = args.get("hidden", False), args.get("limit", 500)
    out = []
    for name in sorted(os.listdir(root)):
        if not hidden and name.startswith("."):
            continue
        if len(out) >= limit:
            ctx.log(f"stopped after {limit} entries (the limit)", limit=limit)
            break
        out.append(_entry(os.path.join(shown, name), os.path.join(root, name)))
    return out


def tree(args: dict, ctx) -> dict:
    shown = args["path"]
    root = _folder(shown, ctx)
    depth, limit = max(1, args.get("depth", 3)), max(1, args.get("limit", 500))
    hidden, skip = args.get("hidden", False), args.get("skip", SKIP_DEFAULT)
    lines = [_name(shown) + "/"]
    counts = {"files": 0, "folders": 0}

    def render(folder: str, level: int) -> bool:
        """False once the outline is full."""
        try:
            names = sorted(os.listdir(folder))
        except OSError:
            return True
        for name in names:
            if not hidden and name.startswith("."):
                continue
            if len(lines) > limit:
                return False
            full, indent = os.path.join(folder, name), "  " * level
            if is_link(full):
                lines.append(f"{indent}{name} -> (a link, not followed)")
            elif os.path.isdir(full):
                counts["folders"] += 1
                if name in skip:
                    lines.append(f"{indent}{name}/ (skipped)")
                elif level >= depth:
                    lines.append(f"{indent}{name}/ ...")
                else:
                    lines.append(f"{indent}{name}/")
                    if not render(full, level + 1):
                        return False
            else:
                counts["files"] += 1
                lines.append(f"{indent}{name}")
        return True

    complete = render(root, 1)
    if not complete:
        lines.append(f"... (stopped at {limit} lines)")
    return {"path": shown, "text": "\n".join(lines), **counts, "truncated": not complete}


def _when(text: str | None, name: str) -> float | None:
    if text is None:
        return None
    try:
        value = datetime.fromisoformat(text)
    except ValueError:
        raise _invalid(f"{name} must be a date or a time such as 2026-12-01 or 2026-12-01T09:00, got {text!r}") from None
    return value.timestamp()  # a time without a zone is the computer's local time


def find(args: dict, ctx) -> list[dict]:
    shown = args["path"]
    root = _folder(shown, ctx)
    pattern, kind, limit = args.get("name", "*").lower(), args.get("kind", "file"), args.get("limit", 1000)
    if kind not in ("file", "folder", "any"):
        raise _invalid("kind must be file, folder or any")
    exts = {e.lower().lstrip(".") for e in (args.get("extensions") or [])}
    low, high = args.get("min_size"), args.get("max_size")
    after = _when(args.get("modified_after"), "modified_after")
    before = _when(args.get("modified_before"), "modified_before")
    out = []
    for here, here_shown, names in _walk(root, shown, ctx, hidden=args.get("hidden", False),
                                         skip=args.get("skip", SKIP_DEFAULT)):
        for name in names:
            full = os.path.join(here, name)
            if is_link(full):
                continue
            folder = os.path.isdir(full)
            if (kind == "file" and folder) or (kind == "folder" and not folder):
                continue
            if not fnmatch.fnmatchcase(name.lower(), pattern):
                continue
            if exts and (folder or "." not in name or name.rsplit(".", 1)[1].lower() not in exts):
                continue
            if not ctx.allowed("filesystem.read", full):
                continue
            st = os.stat(full)
            if not folder and ((low is not None and st.st_size < low) or (high is not None and st.st_size > high)):
                continue
            if (after is not None and st.st_mtime < after) or (before is not None and st.st_mtime > before):
                continue
            out.append(_entry(os.path.join(here_shown, name), full))
            if len(out) >= limit:
                ctx.log(f"stopped after {limit} matches (the limit)", limit=limit)
                return out
    return out


def _binary(path: str) -> bool:
    with open(path, "rb") as fh:
        return b"\0" in fh.read(8192)


def _search_files(files: list[tuple[str, str]], rx: re.Pattern, limit: int) -> tuple[list[dict], int]:
    """The matching lines of `files` (real path, shown path), at most `limit`, and how many files were read."""
    matches: list[dict] = []
    searched = 0
    for real, shown in files:
        try:
            fh = open(real, encoding="utf-8", errors="replace")
        except OSError:
            continue
        searched += 1
        with fh:
            for number, line in enumerate(fh, 1):
                line = line.rstrip("\r\n")[:MAX_LINE]
                if rx.search(line):
                    matches.append({"path": shown, "line": number, "text": line[:300]})
                    if len(matches) >= limit:
                        return matches, searched
    return matches, searched


def _regex_job() -> None:
    """The child process of _regex_search: a job on stdin, the result on stdout."""
    job = json.loads(sys.stdin.read())
    matches, searched = _search_files([tuple(f) for f in job["files"]], re.compile(job["pattern"], job["flags"]),
                                      job["limit"])
    sys.stdout.write(json.dumps({"matches": matches, "searched": searched}))


def _regex_search(files: list[tuple[str, str]], pattern: str, flags: int, limit: int) -> tuple[list[dict], int]:
    """A regular expression from a run (an agent's, say) can backtrack for hours on one line, and Python's `re`
    cannot be stopped from inside: the search runs in a child process of the same Python, killed after
    REGEX_SECONDS. The child reads only the files the grant allowed, which this process listed."""
    job = json.dumps({"files": files, "pattern": pattern, "flags": flags, "limit": limit})
    code = "from ael.capabilities.impl.filesystem import _regex_job; _regex_job()"
    try:
        done = subprocess.run([sys.executable, "-I", "-c", code], input=job, capture_output=True, text=True,
                              encoding="utf-8", timeout=REGEX_SECONDS)
    except subprocess.TimeoutExpired:
        raise CapabilityError(f"the regular expression ran for more than {REGEX_SECONDS} seconds and was stopped; "
                              "simplify it (nested repeats such as (a+)+ backtrack badly) or search for plain text",
                              type="Timeout", retryable=False) from None
    if done.returncode != 0:
        raise CapabilityError("the regular expression search failed: " + (done.stderr.strip().splitlines() or ["?"])[-1],
                              type="IOError", retryable=False)
    result = json.loads(done.stdout)
    return result["matches"], result["searched"]


def search_text(args: dict, ctx) -> dict:
    shown = args["path"]
    root = ctx.resolve(shown)
    query, regex = args["query"], args.get("regex", False)
    if not 1 <= len(query) <= 500:
        raise _invalid("query must be 1 to 500 characters")
    flags = 0 if args.get("case_sensitive", False) else re.IGNORECASE
    try:
        rx = re.compile(query if regex else re.escape(query), flags)
    except re.error as exc:
        raise _invalid(f"not a valid regular expression: {exc}") from None
    limit, glob = max(1, args.get("limit", 200)), args.get("glob", "*").lower()
    max_bytes = min(args.get("max_file_bytes", MAX_TEXT_FILE), ctx.limits.get("max_file_bytes", 10 * 1024 * 1024))
    if os.path.isfile(root):
        found = iter([(root, shown)])
    elif os.path.isdir(root):
        found = _files(root, shown, ctx, hidden=args.get("hidden", False), skip=args.get("skip", SKIP_DEFAULT))
    else:
        raise _not_found(shown, "file or folder")
    files, skipped = [], 0
    for real, file_shown in found:
        if not fnmatch.fnmatchcase(os.path.basename(real).lower(), glob):
            continue
        if os.path.getsize(real) > max_bytes or _binary(real):
            skipped += 1
            continue
        files.append((real, file_shown))
    if regex:
        matches, searched = _regex_search(files, query, flags, limit)
    else:
        matches, searched = _search_files(files, rx, limit)
    return {"matches": matches, "files_searched": searched, "skipped": skipped, "truncated": len(matches) >= limit}


def read_lines(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if not os.path.isfile(path):
        raise _not_a_file(shown, path)
    start, count = max(1, args.get("start", 1)), max(1, min(args.get("count", 200), 2000))
    encoding = args.get("encoding", "utf-8")
    lines, more = [], False
    try:
        with open(path, encoding=encoding) as fh:
            for number, line in enumerate(fh, 1):
                if number < start:
                    continue
                if len(lines) >= count:
                    more = True
                    break
                lines.append(line.rstrip("\r\n"))
    except UnicodeDecodeError as exc:
        raise CapabilityError(f"{shown} is not valid {encoding} text ({exc.reason})", type="Encoding",
                              retryable=False) from None
    except LookupError:
        raise _invalid(f"unknown encoding {encoding!r}") from None
    end = start + len(lines) - 1
    return {"path": shown, "start": start, "end": end, "lines": lines, "next": end + 1 if more else None}


def append(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if os.path.isdir(path):
        raise _invalid(f"{shown} is a folder")
    existed = os.path.exists(path)
    if not existed:
        if not args.get("create", True):
            raise _not_found(shown)
        _prepare_parent(path, shown, ctx)
    data = args["content"].encode("utf-8")
    with open(path, "ab") as fh:
        fh.write(data)
    return {"path": shown, "bytes": len(data), "created": not existed}


def move(args: dict, ctx) -> dict:
    src_shown, dst_shown = args["from"], args["to"]
    src, dst = ctx.resolve(src_shown), ctx.resolve(dst_shown)
    if not os.path.lexists(src):
        raise _not_found(src_shown, "file or folder")
    if os.path.lexists(dst):
        raise CapabilityError(f"{dst_shown} already exists; filesystem.move never replaces anything", type="Exists",
                              retryable=False)
    folder = os.path.isdir(src) and not is_link(src)
    if folder and (os.path.realpath(dst) + os.sep).startswith(os.path.realpath(src) + os.sep):
        raise _invalid(f"cannot move {src_shown} into itself")
    _prepare_parent(dst, dst_shown, ctx)
    try:
        os.rename(src, dst)
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise CapabilityError(f"cannot move {src_shown}: {exc.strerror}", type="IOError", retryable=False) from None
        if folder or is_link(src):
            raise _invalid(f"{dst_shown} is on another drive: copy the files there, then delete them here") from None
        fd, tmp = _temp_beside(dst)
        os.close(fd)
        try:
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise
        os.unlink(src)
    return {"from": src_shown, "to": dst_shown}


def mkdir(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if os.path.isdir(path):
        return {"path": shown, "created": False}
    if os.path.lexists(path):
        raise CapabilityError(f"{shown} exists and is not a folder", type="Exists", retryable=False)
    os.makedirs(path, exist_ok=True)
    return {"path": shown, "created": True}


def _unlink(path: str) -> None:
    """Remove a file, or a link itself and never what it points to (on Windows a junction, or a link to a folder,
    is removed with rmdir), clearing the read-only flag Windows puts on some files."""
    try:
        os.unlink(path)
    except IsADirectoryError:
        os.rmdir(path)
    except PermissionError:
        if is_link(path) and os.path.isdir(path):
            os.rmdir(path)
            return
        if os.name != "nt":
            raise
        os.chmod(path, _stat.S_IWRITE)
        os.unlink(path)


def _too_wide(path: str) -> bool:
    """A filesystem root, the home folder or a folder that holds it: never deleted, whatever is granted."""
    real = os.path.realpath(path)
    home = os.path.realpath(os.path.expanduser("~"))
    return os.path.dirname(real) == real or home == real or home.startswith(real.rstrip(os.sep) + os.sep)


def delete_dir(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    counts = {"files": 0, "folders": 0, "links": 0}
    if not os.path.lexists(path):
        return {"path": shown, "deleted": False, **counts}  # already gone: deleting is idempotent
    if is_link(path):
        _unlink(path)
        return {"path": shown, "deleted": True, **counts, "links": 1}
    if not os.path.isdir(path):
        raise _invalid(f"{shown} is a file; use filesystem.delete")
    if _too_wide(path):
        raise CapabilityError(f"AEL never deletes {shown}: it is a drive, your home folder or a folder that holds it",
                              type="PermissionDenied", retryable=False)
    if not args.get("recursive", False):
        try:
            os.rmdir(path)
        except OSError:
            raise CapabilityError(f"{shown} is not empty; pass recursive: true to delete it and everything in it",
                                  type="NotEmpty", retryable=False) from None
        return {"path": shown, "deleted": True, **counts, "folders": 1}

    def remove(folder: str) -> None:
        for name in os.listdir(folder):
            full = os.path.join(folder, name)
            if is_link(full):
                _unlink(full)
                counts["links"] += 1
            elif os.path.isdir(full):
                remove(full)
            else:
                _unlink(full)
                counts["files"] += 1
        os.rmdir(folder)
        counts["folders"] += 1

    try:
        remove(path)
    except OSError as exc:
        done = f"{counts['files']} file(s) and {counts['folders']} folder(s) were deleted before it stopped"
        raise CapabilityError(f"cannot delete everything in {shown} ({exc.strerror}: {exc.filename}); {done}",
                              type="IOError", retryable=False) from None
    return {"path": shown, "deleted": True, **counts}


def zip_files(args: dict, ctx) -> dict:
    dst_shown = args["to"]
    dst = ctx.resolve(dst_shown)
    if os.path.isdir(dst):
        raise _invalid(f"{dst_shown} is a folder; give the archive's file name")
    if os.path.exists(dst) and not args.get("overwrite", False):
        raise CapabilityError(f"{dst_shown} already exists; pass overwrite: true to replace it", type="Exists",
                              retryable=False)
    own = os.path.realpath(dst)
    members: list[tuple[str, str]] = []  # (real path, name in the archive)
    for item in args["paths"]:
        real = ctx.resolve(item)
        if is_link(real):
            raise _invalid(f"{item} is a link; AEL does not archive links")
        if not os.path.exists(real):
            raise _not_found(item, "file or folder")
        base = _name(real)
        if os.path.isfile(real):
            members.append((real, base))
            continue
        for full, inner in _files(real, base, ctx, hidden=True, skip=[]):
            if os.path.realpath(full) != own:
                members.append((full, inner.replace(os.sep, "/")))
    seen: set[str] = set()
    for _, name in members:
        if name.casefold() in seen:
            raise _invalid(f"two files would be stored as {name}; zip folders with different names")
        seen.add(name.casefold())
    if len(members) > MAX_ARCHIVE_FILES:
        raise CapabilityError(f"{len(members)} files is more than {MAX_ARCHIVE_FILES}", type="TooLarge", retryable=False)
    total = sum(os.path.getsize(p) for p, _ in members)
    if total > MAX_ARCHIVE_BYTES:
        raise CapabilityError(f"{total} bytes is more than {MAX_ARCHIVE_BYTES}", type="TooLarge", retryable=False)
    _prepare_parent(dst, dst_shown, ctx)
    fd, tmp = _temp_beside(dst)
    os.close(fd)
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, allowZip64=True, strict_timestamps=False) as zf:
            for real, name in members:
                zf.write(real, name)
        os.replace(tmp, dst)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return {"path": dst_shown, "files": len(members), "bytes": os.path.getsize(dst)}


def _member_parts(name: str) -> list[str] | None:
    """The parts of a member name that is safe to write below the target folder, or None: absolute names, drive
    letters, '..', characters Windows refuses and (on Windows) device names such as CON are not."""
    clean = name.replace("\\", "/")
    if clean.startswith("/") or any(c in clean for c in '<>:"|?*') or any(ord(c) < 32 for c in clean):
        return None
    parts = [p for p in clean.split("/") if p not in ("", ".")]
    if not parts or ".." in parts:
        return None
    if os.name == "nt" and any(p.split(".")[0].lower() in WINDOWS_RESERVED or p != p.rstrip(". ") for p in parts):
        return None
    return parts


def unzip(args: dict, ctx) -> dict:
    src_shown, dst_shown = args["path"], args["to"]
    src, dst = ctx.resolve(src_shown), ctx.resolve(dst_shown)
    if not os.path.isfile(src):
        raise _not_found(src_shown)
    if os.path.exists(dst) and not os.path.isdir(dst):
        raise _invalid(f"{dst_shown} is a file; give a folder")
    try:
        zf = zipfile.ZipFile(src)
    except (zipfile.BadZipFile, OSError) as exc:
        raise _invalid(f"{src_shown} is not a zip archive ({exc})") from None
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ARCHIVE_FILES:
            raise CapabilityError(f"the archive holds {len(infos)} entries, more than {MAX_ARCHIVE_FILES}",
                                  type="TooLarge", retryable=False)
        declared = sum(i.file_size for i in infos)
        if declared > MAX_ARCHIVE_BYTES:
            raise CapabilityError(f"the archive unpacks to {declared} bytes, more than {MAX_ARCHIVE_BYTES}",
                                  type="TooLarge", retryable=False)
        plan, skipped, names = [], [], set()
        for info in infos:
            parts = _member_parts(info.filename)
            if parts is None:
                skipped.append(f"{info.filename} (a name that would land outside the folder or that this system refuses)")
                continue
            if _stat.S_ISLNK(info.external_attr >> 16):
                skipped.append(f"{info.filename} (a link)")
                continue
            key = "/".join(parts).casefold()
            if key in names and not info.is_dir():
                skipped.append(f"{info.filename} (a second entry with the same name)")
                continue
            names.add(key)
            target = os.path.join(dst, *parts)
            below = dst
            if any(is_link(below := os.path.join(below, p)) for p in parts):
                skipped.append(f"{info.filename} (it would be written through a link)")
                continue
            if not ctx.allowed("filesystem.write", target):
                skipped.append(f"{info.filename} (outside the granted folder)")
                continue
            plan.append((info, target))
        if not args.get("overwrite", False):
            taken = [t for i, t in plan if not i.is_dir() and os.path.exists(t)]
            if taken:
                raise CapabilityError(f"{len(taken)} file(s) exist already, such as {taken[0]}; pass overwrite: true",
                                      type="Exists", retryable=False)
        files = written = 0
        for info, target in plan:
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            fd, tmp = _temp_beside(target)
            size = 0
            try:
                with zf.open(info) as source, os.fdopen(fd, "wb") as out:
                    while chunk := source.read(CHUNK):
                        size += len(chunk)
                        if size > info.file_size or written + size > MAX_ARCHIVE_BYTES:
                            raise CapabilityError(f"{info.filename} is larger than the archive says", type="TooLarge",
                                                  retryable=False)
                        out.write(chunk)
                os.replace(tmp, target)
            except (RuntimeError, NotImplementedError, zipfile.BadZipFile) as exc:
                os.unlink(tmp)
                raise CapabilityError(f"cannot unpack {info.filename}: {exc} ({files} file(s) were written before)",
                                      type="InvalidArgument", retryable=False) from None
            except BaseException:
                if os.path.exists(tmp):
                    os.unlink(tmp)
                raise
            files += 1
            written += size
    if skipped:
        ctx.log(f"skipped {len(skipped)} entr{'y' if len(skipped) == 1 else 'ies'}", skipped=skipped[:20])
    return {"to": dst_shown, "files": files, "bytes": written, "skipped": skipped[:100]}


def _digest(path: str, algorithm: str = "sha256", first: int | None = None) -> str:
    digest = hashlib.new(algorithm, usedforsecurity=False)
    with open(path, "rb") as fh:
        if first is not None:
            digest.update(fh.read(first))
        else:
            while chunk := fh.read(CHUNK):
                digest.update(chunk)
    return digest.hexdigest()


def file_hash(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    algorithm = args.get("algorithm", "sha256")
    if algorithm not in HASHES:
        raise _invalid(f"algorithm must be one of {', '.join(HASHES)}")
    if not os.path.isfile(path):
        raise _not_found(shown)
    return {"path": shown, "algorithm": algorithm, "hash": _digest(path, algorithm), "size": os.path.getsize(path)}


def _text_lines(shown: str, ctx) -> list[str]:
    path = ctx.resolve(shown)
    if not os.path.isfile(path):
        raise _not_found(shown)
    limit = ctx.limits.get("max_file_bytes", 10 * 1024 * 1024)
    if os.path.getsize(path) > limit:
        raise CapabilityError(f"{shown} is larger than {limit} bytes", type="TooLarge", retryable=False)
    with open(path, encoding="utf-8", errors="replace") as fh:
        return fh.read().splitlines(keepends=True)


def diff(args: dict, ctx) -> dict:
    a, b = args["from"], args["to"]
    lines = list(difflib.unified_diff(_text_lines(a, ctx), _text_lines(b, ctx), fromfile=a, tofile=b,
                                      n=max(0, args.get("context", 3))))
    added = sum(1 for line in lines if line.startswith("+") and not line.startswith("+++"))
    removed = sum(1 for line in lines if line.startswith("-") and not line.startswith("---"))
    text = "".join(line if line.endswith("\n") else line + "\n" for line in lines)
    cut = len(text) > 200_000
    return {"diff": text[:200_000] + ("... (cut at 200000 characters)\n" if cut else ""), "changed": bool(lines),
            "added": added, "removed": removed, "truncated": cut}


def replace_text(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    old, new, expected = args["old"], args["new"], args.get("count")
    if not old:
        raise _invalid("old must not be empty")
    if not os.path.isfile(path):
        raise _not_found(shown)
    limit = ctx.limits.get("max_file_bytes", 10 * 1024 * 1024)
    if os.path.getsize(path) > limit:
        raise CapabilityError(f"{shown} is larger than {limit} bytes", type="TooLarge", retryable=False)
    try:
        with open(path, encoding="utf-8", newline="") as fh:  # newline="": keep the file's own line endings
            text = fh.read()
    except UnicodeDecodeError as exc:
        raise CapabilityError(f"{shown} is not valid UTF-8 text ({exc.reason})", type="Encoding",
                              retryable=False) from None
    found = text.count(old)
    if expected is not None and found != expected:
        raise CapabilityError(f"{shown} holds the text {found} time(s), not {expected}; nothing was changed",
                              type="Mismatch", retryable=False)
    if found:
        _atomic_write(path, text.replace(old, new).encode("utf-8"))
    return {"path": shown, "replacements": found}


def disk_usage(args: dict, ctx) -> dict:
    shown = args["path"]
    root = _folder(shown, ctx)
    limit = max(1, args.get("limit", 100_000))
    size = files = folders = 0
    for here, _, names in _walk(root, shown, ctx, hidden=True, skip=[]):
        folders += 1
        for name in names:
            full = os.path.join(here, name)
            if is_link(full) or not os.path.isfile(full):
                continue
            files += 1
            size += os.path.getsize(full)
            if files >= limit:
                return {"path": shown, "bytes": size, "files": files, "folders": folders - 1, "truncated": True}
    return {"path": shown, "bytes": size, "files": files, "folders": folders - 1, "truncated": False}


def duplicates(args: dict, ctx) -> list[dict]:
    shown = args["path"]
    root = _folder(shown, ctx)
    min_size, limit = max(1, args.get("min_size", 1)), max(1, args.get("limit", 10_000))
    by_size: dict[int, list[tuple[str, str]]] = {}
    seen = 0
    for real, file_shown in _files(root, shown, ctx, hidden=args.get("hidden", False),
                                   skip=args.get("skip", SKIP_DEFAULT)):
        if seen >= limit:
            ctx.log(f"looked at the first {limit} files (the limit)", limit=limit)
            break
        seen += 1
        size = os.path.getsize(real)
        if size >= min_size:
            by_size.setdefault(size, []).append((real, file_shown))
    groups = []
    for size, same_size in by_size.items():
        if len(same_size) < 2:
            continue
        by_start: dict[str, list[tuple[str, str]]] = {}
        for real, file_shown in same_size:  # the first 64 KiB first, so most files are read only that far
            by_start.setdefault(_digest(real, first=65536), []).append((real, file_shown))
        for candidates in by_start.values():
            if len(candidates) < 2:
                continue
            by_hash: dict[str, list[str]] = {}
            for real, file_shown in candidates:
                by_hash.setdefault(_digest(real), []).append(file_shown)
            groups += [{"hash": h, "size": size, "paths": sorted(p)} for h, p in by_hash.items() if len(p) > 1]
    return sorted(groups, key=lambda g: (-g["size"] * (len(g["paths"]) - 1), g["paths"][0]))
