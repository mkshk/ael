"""The coding agent's view of the folder the person opened in the Workspace.

Paths are relative to the run's working folder (the opened folder). The runtime
has checked the path argument against the granted scopes before the call (with
symbolic links resolved); these functions check every further file they find
the same way, so a link inside the folder cannot lead outside it.

What comes back is sized for a model's context: a few thousand characters per
call, with a way to ask for the next part.

- `workspace.edit` replaces exact text (each `old` must occur exactly once) or
  writes a whole file. It never changes anything inside `.git`. Before the
  approval, `edit_preview` computes the diff the person approves.
- `workspace.search` uses ripgrep: `AEL_RG` (the copy the desktop app ships with
  its editor), else `rg` on PATH. Without ripgrep it searches for plain text only.
"""
from __future__ import annotations

import difflib
import fnmatch
import json
import os
import re
import shutil
import subprocess
import tempfile
from urllib.parse import urlsplit

from ...runtime.errors import CapabilityError

SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache",
             ".next", ".turbo", ".cache", ".tox"}
READ_CHARS = 3000  # per workspace.read call
LINE_CHARS = 300  # a search result line is cut here
MAX_FILE = 4 * 1024 * 1024  # larger files are not read or edited
DIFF_PREVIEW = 400_000  # characters of diff in an approval request


def _bad(message: str, kind: str = "InvalidArgument") -> CapabilityError:
    return CapabilityError(message, type=kind, retryable=False)


def _shown(ctx, real: str) -> str:
    """A path as the agent sees it: relative to the working folder, with forward slashes."""
    root = os.path.realpath(ctx.workdir)
    rel = os.path.relpath(real, root)
    return "." if rel == "." else rel.replace(os.sep, "/")


def _real(ctx, path: str) -> str:
    return os.path.realpath(ctx.resolve(path))


def _text(real: str, shown: str) -> str:
    size = os.path.getsize(real)
    if size > MAX_FILE:
        raise _bad(f"{shown} is {size} bytes, more than {MAX_FILE}", "TooLarge")
    with open(real, "rb") as fh:
        data = fh.read()
    if b"\0" in data[:8192]:
        raise _bad(f"{shown} is not a text file", "NotText")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise _bad(f"{shown} is not UTF-8 text", "NotText") from None


# ---- list -----------------------------------------------------------------------------------

def list_(args: dict, ctx) -> list[dict]:
    root = _real(ctx, args.get("path") or ".")
    if not os.path.isdir(root):
        raise _bad(f"{args.get('path')} is not a folder", "NotFound")
    recursive, limit = bool(args.get("recursive")), max(1, min(int(args.get("limit") or 200), 2000))
    out: list[dict] = []
    skipped = 0

    def add(full: str, is_dir: bool) -> bool:
        nonlocal skipped
        if not ctx.allowed("workspace.read", full):  # a link that leads outside the folder
            skipped += 1
            return True
        out.append({"path": _shown(ctx, full), "kind": "dir" if is_dir else "file",
                    "size": 0 if is_dir else os.path.getsize(full)})
        return len(out) < limit

    if recursive:
        walk = os.walk(root, followlinks=False)
    else:
        names = sorted(os.listdir(root))
        walk = iter([(root, [n for n in names if os.path.isdir(os.path.join(root, n))],
                      [n for n in names if not os.path.isdir(os.path.join(root, n))])])
    for dirpath, dirnames, filenames in walk:
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name, is_dir in [(d, True) for d in dirnames] + [(f, False) for f in sorted(filenames)]:
            if not add(os.path.join(dirpath, name), is_dir):
                ctx.log(f"stopped after {limit} entries (the limit)", limit=limit)
                return out
    if skipped:
        ctx.log(f"skipped {skipped} entries that lead outside the folder", skipped=skipped)
    return out


# ---- read -----------------------------------------------------------------------------------

def read(args: dict, ctx) -> dict:
    shown_arg = args["path"]
    real = _real(ctx, shown_arg)
    if not os.path.isfile(real):
        raise _bad(f"{shown_arg} is not a file", "NotFound")
    lines = _text(real, shown_arg).splitlines(keepends=True)
    start = max(1, int(args.get("start_line") or 1))
    wanted = max(1, min(int(args.get("max_lines") or 200), 2000))
    if start > max(len(lines), 1):
        raise _bad(f"{shown_arg} has {len(lines)} lines; start_line {start} is past the end")
    taken: list[str] = []
    size = 0
    for line in lines[start - 1:start - 1 + wanted]:
        if taken and size + len(line) > READ_CHARS:
            break
        taken.append(line[:READ_CHARS] if not taken else line)
        size += len(taken[-1])
    end = start + len(taken) - 1
    out = {"path": _shown(ctx, real), "content": "".join(taken), "start_line": start, "end_line": end,
           "total_lines": len(lines)}
    out["next_line"] = end + 1 if end < len(lines) else None
    return out


# ---- search ---------------------------------------------------------------------------------

def _ripgrep() -> str | None:
    configured = os.environ.get("AEL_RG")
    if configured and os.path.isfile(configured):
        return configured
    return shutil.which("rg")


def search(args: dict, ctx) -> dict:
    query = args["query"]
    if not isinstance(query, str) or not query:
        raise _bad("query must not be empty")
    root = _real(ctx, args.get("path") or ".")
    if not os.path.exists(root):
        raise _bad(f"{args.get('path')} does not exist", "NotFound")
    limit = max(1, min(int(args.get("limit") or 50), 500))
    regex, glob = bool(args.get("regex")), args.get("glob")
    rg = _ripgrep()
    if rg is not None:
        matches, more = _search_rg(rg, query, root, regex, glob, limit, ctx)
    elif regex:
        raise _bad("a regular-expression search needs ripgrep, which is not available; search for plain text",
                   "Unavailable")
    else:
        matches, more = _search_plain(query, root, glob, limit, ctx)
    return {"matches": matches, "truncated": more}


def _search_rg(rg: str, query: str, root: str, regex: bool, glob, limit: int, ctx) -> tuple[list[dict], bool]:
    argv = [rg, "--json", "--no-config", "--hidden", "--max-columns", str(LINE_CHARS), "--max-filesize", str(MAX_FILE)]
    for skipped in sorted(SKIP_DIRS):
        argv += ["--glob", f"!{skipped}/"]
    if not regex:
        argv.append("--fixed-strings")
    if glob:
        argv += ["--glob", str(glob)]
    argv += ["--regexp", query, "--", root]
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                            env={k: v for k, v in os.environ.items() if not k.startswith("RIPGREP")})
    matches: list[dict] = []
    more = False
    try:
        assert proc.stdout is not None
        for raw in proc.stdout:
            try:
                item = json.loads(raw)
            except ValueError:
                continue
            if item.get("type") != "match":
                continue
            data = item["data"]
            path = data.get("path", {}).get("text")
            if not path or not ctx.allowed("workspace.read", path):
                continue
            if len(matches) >= limit:
                more = True
                break
            text = (data.get("lines", {}).get("text") or "").rstrip("\r\n")
            matches.append({"path": _shown(ctx, path), "line": data.get("line_number") or 0,
                            "text": text[:LINE_CHARS]})
    finally:
        if proc.poll() is None:
            proc.kill()
        _, err = proc.communicate()
    if proc.returncode == 2 and not matches:
        raise _bad(f"the search failed: {err.decode('utf-8', 'replace').strip()[:500]}")
    return matches, more


def _search_plain(query: str, root: str, glob, limit: int, ctx) -> tuple[list[dict], bool]:
    files = [root] if os.path.isfile(root) else []
    if not files:
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            files.extend(os.path.join(dirpath, f) for f in sorted(filenames))
    matches: list[dict] = []
    for full in files:
        rel = os.path.relpath(full, root)
        if glob and not (fnmatch.fnmatch(rel, glob) or fnmatch.fnmatch(os.path.basename(full), glob)):
            continue
        if os.path.islink(full) and not ctx.allowed("workspace.read", full):
            continue
        try:
            text = _text(full, rel)
        except (CapabilityError, OSError):
            continue
        for n, line in enumerate(text.splitlines(), start=1):
            if query in line:
                if len(matches) >= limit:
                    return matches, True
                matches.append({"path": _shown(ctx, full), "line": n, "text": line[:LINE_CHARS]})
    return matches, False


# ---- edit -----------------------------------------------------------------------------------

def _inside_git(ctx, real: str) -> bool:
    rel = os.path.relpath(real, os.path.realpath(ctx.workdir))
    return ".git" in rel.split(os.sep)


def _planned(args: dict, ctx) -> tuple[str, str, str | None, str, int]:
    """(real path, shown path, old text or None for a new file, new text, replacements). Raises on a bad edit."""
    shown_arg = args["path"]
    real = _real(ctx, shown_arg)
    edits, content = args.get("edits"), args.get("content")
    if (edits is None or edits == []) == (content is None):
        raise _bad("give either edits (exact replacements) or content (the whole file), not both")
    if _inside_git(ctx, real):
        raise _bad("the agent does not change files inside .git", "PermissionDenied")
    if os.path.isdir(real):
        raise _bad(f"{shown_arg} is a folder")
    exists = os.path.isfile(real)
    old = _text(real, shown_arg) if exists else None
    if content is not None:
        return real, _shown(ctx, real), old, content, 0
    if old is None:
        raise _bad(f"{shown_arg} does not exist; to create it, give content", "NotFound")
    crlf = "\r\n" in old
    text = old
    for i, edit in enumerate(edits, start=1):
        before, after = edit.get("old"), edit.get("new")
        if not isinstance(before, str) or not before or not isinstance(after, str):
            raise _bad(f"edit {i}: old must be non-empty text and new must be text")
        if crlf and "\r" not in before:
            before, after = before.replace("\n", "\r\n"), after.replace("\n", "\r\n")
        count = text.count(before)
        if count == 0:
            raise _bad(f"edit {i}: the old text is not in {shown_arg}; read the file again and copy it exactly",
                       "NoMatch")
        if count > 1:
            raise _bad(f"edit {i}: the old text occurs {count} times in {shown_arg}; include more of the "
                       "surrounding lines so it occurs once", "Ambiguous")
        text = text.replace(before, after, 1)
    return real, _shown(ctx, real), old, text, len(edits)


def edit(args: dict, ctx) -> dict:
    real, shown, old, new, count = _planned(args, ctx)
    data = new.encode("utf-8")
    if old is not None and old == new:
        return {"path": shown, "created": False, "replacements": count, "bytes": len(data)}
    parent = os.path.dirname(real)
    if not os.path.isdir(parent):
        ctx.require("workspace.write", parent)
        os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=parent, prefix=".ael-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        if old is not None:
            shutil.copymode(real, tmp)
        os.replace(tmp, real)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return {"path": shown, "created": old is None, "replacements": count, "bytes": len(data)}


def edit_preview(args: dict, ctx) -> dict:
    """The change as a unified diff, for the approval request."""
    real, shown, old, new, _ = _planned(args, ctx)
    diff = "".join(difflib.unified_diff((old or "").splitlines(keepends=True), new.splitlines(keepends=True),
                                        fromfile="/dev/null" if old is None else f"a/{shown}", tofile=f"b/{shown}"))
    cut = len(diff) > DIFF_PREVIEW
    return {"kind": "diff", "path": shown, "created": old is None, "diff": diff[:DIFF_PREVIEW], "truncated": cut}


# ---- preview --------------------------------------------------------------------------------

def _local(host: str | None) -> bool:
    host = (host or "").lower().rstrip(".")
    return host == "localhost" or host.endswith(".localhost") or host == "::1" or \
        re.fullmatch(r"127(\.\d{1,3}){3}", host) is not None


def preview_open(args: dict, ctx) -> dict:
    """Asks the desktop app to show a page of a local dev server in a preview tab."""
    raw = str(args["url"]).strip()
    if re.fullmatch(r"\d{1,5}", raw):
        raw = f"http://localhost:{raw}/"
    elif "://" not in raw:
        raw = "http://" + raw
    try:
        parts = urlsplit(raw)
        parts.port  # noqa: B018 (raises on a bad port)
    except ValueError:
        raise _bad(f"{args['url']!r} is not an address") from None
    if parts.scheme not in ("http", "https") or "@" in parts.netloc or not _local(parts.hostname):
        raise _bad("previews show pages of this computer only: localhost, 127.0.0.1 or [::1]")
    ctx.log("preview requested", url=raw)
    return {"url": raw}
