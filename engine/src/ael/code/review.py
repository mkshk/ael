"""D9 for projects a task creates (decision 0023, item 1): what the person has reviewed, and what changed since.

A task that creates a project (`code.new_project`, approved once) may write in it without a click: each command
that would run those writes (tests, installs, a dev server) waits for the person's approval instead, and the
approval shows every change since the last command they approved. So no code runs that nobody reviewed.

This module keeps, per run, the projects it created and a copy of each as last reviewed, in
`<base>/.ael/code/reviewed/<run id>/`, outside every folder the run may write:

- `projects.json`: the projects' folders, written by the engine when `code.new_project` succeeds;
- `<key>/files/...`: the copy, taken when the project is created (AEL's template files) and again after each
  command the person approved (or an allow rule ran) has finished, since what an approved command makes is the
  output of reviewed code;
- `<key>/state.json`: each file's size and SHA-256 in the copy.

Writes go in without a click only outside `SKIP_DIRS` (dependencies, build output, `.git`): those folders are
not copied, so a change in them could not be shown, and writes there are approved one by one. While a process
the task started runs in the project (a dev server may load what is written), writes are approved one by one
too. A project larger than MAX_BYTES or MAX_FILES cannot be copied whole: its writes are approved one by one.
"""
from __future__ import annotations

import difflib
import hashlib
import json
import os
import shutil
import threading
from pathlib import Path

from .index import SKIP_DIRS

MAX_FILES = 5000
MAX_BYTES = 50 * 1024 * 1024
MAX_DIFF_FILE = 512 * 1024  # bytes: a larger text file is listed as changed, without its diff
MAX_DIFF = 400_000  # characters of diff in one approval request
_lock = threading.Lock()


class TooLarge(Exception):
    pass


def _key(root: str) -> str:
    return hashlib.sha256(root.encode("utf-8")).hexdigest()[:16]


def _within(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def walk(root: str) -> dict[str, tuple[int, str]]:
    """The project's files outside SKIP_DIRS: {relative path: (size, sha256)}; links as ("link", target)."""
    out: dict[str, tuple[int, str]] = {}
    total = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if os.path.islink(full):
                out[rel] = (-1, "link:" + os.readlink(full))
                continue
            try:
                size = os.path.getsize(full)
                h = hashlib.sha256()
                with open(full, "rb") as fh:
                    for block in iter(lambda: fh.read(1 << 20), b""):
                        h.update(block)
            except OSError:
                continue
            total += size
            out[rel] = (size, h.hexdigest())
            if len(out) > MAX_FILES or total > MAX_BYTES:
                raise TooLarge(f"more than {MAX_FILES} files or {MAX_BYTES // (1024 * 1024)} MB outside "
                               "dependency and build folders")
    return out


class Reviewed:
    """The projects one run created, and the copy of each as last reviewed."""

    def __init__(self, base: str | Path, run_id: str):
        self.dir = Path(base) / ".ael" / "code" / "reviewed" / run_id
        self._projects: list[str] | None = None

    # ------------------------------------------------------------------ the projects

    def projects(self) -> list[str]:
        if self._projects is None:
            try:
                data = json.loads((self.dir / "projects.json").read_text(encoding="utf-8"))
                self._projects = [p for p in data.get("projects", []) if isinstance(p, str)]
            except (OSError, ValueError):
                self._projects = []
        return list(self._projects)

    def add(self, root: str) -> None:
        """Records a project the run just created, and copies it as reviewed (AEL's template files)."""
        root = os.path.realpath(root)
        with _lock:
            projects = self.projects()
            if root not in projects:
                projects.append(root)
            self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = self.dir / "projects.json.tmp"
            tmp.write_text(json.dumps({"projects": projects}, indent=1), encoding="utf-8")
            os.replace(tmp, self.dir / "projects.json")
            self._projects = projects
        self.accept(root)

    def project_of(self, path: str) -> str | None:
        """The run's new project that holds `path` (resolved), if any."""
        real = os.path.realpath(path)
        for root in self.projects():
            if _within(real, root):
                return root
        return None

    def free(self, path: str) -> str | None:
        """The project in which a write to `path` goes in without a click, or None: the path is inside one of
        the run's new projects, outside its dependency, build and git folders, and the project's copy is whole."""
        root = self.project_of(path)
        if root is None:
            return None
        rel = os.path.relpath(os.path.realpath(path), root)
        if rel != "." and any(part in SKIP_DIRS for part in rel.split(os.sep)):
            return None
        if not (self._copy(root) / "state.json").is_file():
            return None  # too large to copy: approved one by one
        return root

    # ------------------------------------------------------------------ the copy

    def _copy(self, root: str) -> Path:
        return self.dir / _key(root)

    def _state(self, root: str) -> dict[str, list]:
        try:
            return json.loads((self._copy(root) / "state.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def accept(self, root: str) -> bool:
        """The project as it is now becomes the reviewed copy. False when it is too large to copy (its
        writes are then approved one by one)."""
        root = os.path.realpath(root)
        copy = self._copy(root)
        with _lock:
            try:
                now = walk(root)
            except TooLarge:
                shutil.rmtree(copy, ignore_errors=True)
                return False
            fresh = copy.with_name(copy.name + ".new")
            shutil.rmtree(fresh, ignore_errors=True)
            (fresh / "files").mkdir(parents=True, mode=0o700)
            for rel, (size, digest) in now.items():
                if size < 0:
                    continue
                dst = fresh / "files" / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.copyfile(os.path.join(root, *rel.split("/")), dst)
                except OSError:
                    continue
            (fresh / "state.json").write_text(json.dumps({k: list(v) for k, v in now.items()}), encoding="utf-8")
            shutil.rmtree(copy, ignore_errors=True)
            os.replace(fresh, copy)
        return True

    def accept_files(self, root: str, rels: list[str]) -> None:
        """Files the person approved one by one: the copy takes their new content."""
        root = os.path.realpath(root)
        copy = self._copy(root)
        with _lock:
            state = self._state(root)
            if not state:
                return
            for rel in rels:
                full = os.path.join(root, *rel.split("/"))
                dst = copy / "files" / rel
                if os.path.isfile(full) and not os.path.islink(full):
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(full, dst)
                    data = dst.read_bytes()
                    state[rel] = [len(data), hashlib.sha256(data).hexdigest()]
                else:
                    state.pop(rel, None)
                    if dst.is_file():
                        dst.unlink()
            (copy / "state.json").write_text(json.dumps(state), encoding="utf-8")

    def changes(self, root: str) -> dict:
        """Every change since the reviewed copy, for the approval of a command: `{project, files: [{path, status,
        diff?, binary?, size?}], diff, truncated, complete}`. `complete` is False when the project could not be
        listed whole (then its writes were approved one by one, and the list may miss some)."""
        root = os.path.realpath(root)
        before = self._state(root)
        try:
            now = walk(root)
            complete = True
        except TooLarge:
            now, complete = {}, False
        files: list[dict] = []
        diffs: list[str] = []
        used = 0
        cut = False
        for rel in sorted(set(before) | set(now)):
            old, new = before.get(rel), now.get(rel)
            if old is not None and new is not None and list(new) == list(old):
                continue
            status = "added" if old is None else "deleted" if new is None else "modified"
            entry: dict = {"path": rel, "status": status}
            text = self._diff(root, rel, old, new, entry)
            if text:
                if used + len(text) > MAX_DIFF:
                    cut = True
                    entry["diff_cut"] = True
                else:
                    diffs.append(text)
                    used += len(text)
            files.append(entry)
        return {"project": root, "files": files, "diff": "".join(diffs), "truncated": cut, "complete": complete}

    def _diff(self, root: str, rel: str, old, new, entry: dict) -> str:
        if (old and old[0] < 0) or (new and new[0] < 0):
            entry["link"] = True
            return f"--- a/{rel}\n+++ b/{rel}\n@@ link @@\n-{(old or ['', ''])[1]}\n+{(new or ['', ''])[1]}\n"
        a = self._copy(root) / "files" / rel if old is not None else None
        b = os.path.join(root, *rel.split("/")) if new is not None else None
        size = max(old[0] if old else 0, new[0] if new else 0)
        entry["size"] = new[0] if new else 0
        if size > MAX_DIFF_FILE:
            entry["too_large"] = True
            return f"--- a/{rel}\n+++ b/{rel}\n@@ {size} bytes: too large to show; open the file to review it @@\n"
        try:
            ta = Path(a).read_bytes() if a is not None else b""
            tb = Path(b).read_bytes() if b is not None else b""
        except OSError:
            return ""
        if b"\0" in ta[:8192] or b"\0" in tb[:8192]:
            entry["binary"] = True
            return f"--- a/{rel}\n+++ b/{rel}\n@@ binary file, {len(tb)} bytes @@\n"
        sa = ta.decode("utf-8", "replace").splitlines(keepends=True)
        sb = tb.decode("utf-8", "replace").splitlines(keepends=True)
        out = "".join(difflib.unified_diff(sa, sb, fromfile="/dev/null" if a is None else f"a/{rel}",
                                           tofile="/dev/null" if b is None else f"b/{rel}"))
        return out if out.endswith("\n") or not out else out + "\n\\ No newline at end of file\n"
