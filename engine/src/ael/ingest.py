"""Watched folders that keep a memory collection up to date: `[[memory.watch]]` in the policy.

    [[memory.watch]]                  # written by the desktop app when the person adds a folder
    folder     = "~/Notes"
    collection = "notes"
    pattern    = "*"                  # file names to index (fnmatch); only supported formats are read
    recursive  = true

`ael serve` polls each watched folder with the PR 11 watcher (ael.watch). A file is indexed once it has
settled: its text is extracted (document.extract_text), chunked (document.chunk) and embedded into the
collection with the file's path as the items' source, replacing that file's earlier chunks. A file that
is deleted from the folder has its items deleted. A folder that is missing (an unplugged drive) deletes
nothing; it is reported until it is back.

The policy is the person's own file, so a watch is their decision: it reads only its folder (no symlinks,
no hidden files) and writes only its collection. It grants nothing to workflows: they still need their own
memory.read grant to search the collection. Progress is kept per watch in `memory/watch/` of the profile,
and forgotten when the watch leaves the policy. A watch whose collection was deleted indexes its folder
again. A watch that starts with no progress removes the items of files in its folder that no longer exist.
"""
from __future__ import annotations

import hashlib
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .watch import Watcher

WATCH_KEYS = {"folder", "collection", "pattern", "recursive"}
MAX_WATCHES = 32
INTERVAL_S = 5.0
SETTLE_S = 2.0
CHUNK_CHARS, CHUNK_OVERLAP = 1500, 200
# errors that are about the machine, not the file: the file is tried again later
TRANSIENT = {"ModelUnavailable", "MemoryUnavailable", "ModelError", "Timeout"}
FILES_PER_TICK = 50  # a big folder is indexed over several polls, so status and shutdown stay responsive


@dataclass(frozen=True)
class MemoryWatch:
    folder: str  # absolute, as resolved from the policy
    collection: str
    pattern: str = "*"
    recursive: bool = True
    written: str = ""  # the folder as the policy file writes it

    @property
    def key(self) -> str:
        raw = "\0".join([self.folder, self.collection, self.pattern, str(self.recursive)])
        return hashlib.sha256(raw.encode()).hexdigest()[:16]

    def to_dict(self) -> dict:
        return {"folder": self.folder, "written": self.written, "collection": self.collection,
                "pattern": self.pattern, "recursive": self.recursive, "key": self.key}


@dataclass
class MemoryConfig:
    watches: list[MemoryWatch] = field(default_factory=list)

    @classmethod
    def from_dict(cls, data: Any, where: str, base: str) -> "MemoryConfig":
        from .memory import MemoryError_, check_collection

        if not isinstance(data, dict):
            raise ValueError(f"{where}: [memory] must be a table")
        unknown = set(data) - {"watch"}
        if unknown:
            raise ValueError(f"{where}: unknown [memory] keys {', '.join(sorted(unknown))}")
        raw = data.get("watch", [])
        if not isinstance(raw, list) or not all(isinstance(w, dict) for w in raw):
            raise ValueError(f"{where}: memory.watch must be an array of tables ([[memory.watch]])")
        if len(raw) > MAX_WATCHES:
            raise ValueError(f"{where}: at most {MAX_WATCHES} [[memory.watch]] folders")
        watches, seen = [], set()
        for i, w in enumerate(raw, 1):
            at = f"{where}: [[memory.watch]] {i}"
            unknown = set(w) - WATCH_KEYS
            if unknown:
                raise ValueError(f"{at}: unknown keys {', '.join(sorted(unknown))}")
            folder, collection = w.get("folder"), w.get("collection")
            if not isinstance(folder, str) or not folder.strip():
                raise ValueError(f"{at}: needs folder = \"...\"")
            if not isinstance(collection, str):
                raise ValueError(f"{at}: needs collection = \"...\"")
            try:
                check_collection(collection)
            except MemoryError_ as exc:
                raise ValueError(f"{at}: {exc}") from None
            pattern = w.get("pattern", "*")
            recursive = w.get("recursive", True)
            if not isinstance(pattern, str) or not pattern or "/" in pattern or "\\" in pattern:
                raise ValueError(f"{at}: pattern must be a file name pattern such as \"*.md\"")
            if not isinstance(recursive, bool):
                raise ValueError(f"{at}: recursive must be true or false")
            path = os.path.expanduser(folder)
            path = os.path.realpath(path if os.path.isabs(path) else os.path.join(base, path))
            watch = MemoryWatch(path, collection, pattern, recursive, folder)
            if watch.key in seen:
                raise ValueError(f"{at}: {folder} is already watched into {collection}")
            seen.add(watch.key)
            watches.append(watch)
        return cls(watches)


def supported(name: str) -> bool:
    """A document format, or an image when this machine has OCR."""
    from . import ocr
    from .capabilities.impl.document import DOCUMENT_FORMATS, IMAGE_FORMATS

    ext = os.path.splitext(name)[1].lower().lstrip(".")
    return ext in DOCUMENT_FORMATS or (ext in IMAGE_FORMATS and ocr.engine() is not None)


class WatchState:
    """One watch: its watcher and what the last polls found."""

    def __init__(self, watch: MemoryWatch, state_dir: Path, clock: Callable[[], float]):
        self.watch = watch
        self.watcher = Watcher(Path(watch.folder), state_dir / f"{watch.key}.json", watch.pattern, watch.recursive,
                               settle_s=SETTLE_S, clock=clock) if os.path.isdir(watch.folder) else None
        self.state_dir, self.clock = state_dir, clock
        self.pruned = False  # whether prune() ran for a start with no progress
        self.error: str | None = None
        self.pending = 0
        self.last_scan_ms: int | None = None

    def counts(self) -> dict:
        files = self.watcher.state["files"].values() if self.watcher else []
        out = {"indexed": 0, "failed": 0, "skipped": 0}
        for f in files:
            out[f.get("status", "failed")] = out.get(f.get("status", "failed"), 0) + 1
        return out

    def status(self) -> dict:
        problems = []
        if self.watcher is not None:
            problems = [{"file": rel, "error": f.get("error")} for rel, f in sorted(self.watcher.state["files"].items())
                        if f.get("status") == "failed"][:20]
        return {**self.watch.to_dict(), "state": "error" if self.error else "watching", "error": self.error,
                "files": self.counts(), "pending": self.pending, "last_scan_ms": self.last_scan_ms,
                "problems": problems}


class Ingest:
    """Runs the policy's watches, in a thread of `ael serve`. `policy()` returns the current policy (it is read
    again on every poll, so a watch added or removed in the app takes effect without a restart)."""

    def __init__(self, memory, policy: Callable[[], Any], state_dir: Path, interval_s: float = INTERVAL_S,
                 clock: Callable[[], float] = time.time):
        self.memory = memory
        self.policy = policy
        self.state_dir = Path(state_dir)
        self.interval_s = interval_s
        self.clock = clock
        self.states: dict[str, WatchState] = {}
        self.policy_error: str | None = None
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.thread: threading.Thread | None = None

    # ------------------------------------------------------------ thread
    def start(self) -> None:
        if self.thread is None:
            self.thread = threading.Thread(target=self._loop, name="ael-memory-watch", daemon=True)
            self.thread.start()

    def stop(self) -> None:
        self.stopping.set()
        if self.thread is not None:
            self.thread.join(timeout=10)

    def _loop(self) -> None:
        while not self.stopping.is_set():
            try:
                self.tick()
            except Exception as exc:  # pragma: no cover - keep watching; the status says what went wrong
                self.policy_error = f"{type(exc).__name__}: {exc}"
            self.stopping.wait(self.interval_s)

    # ------------------------------------------------------------ one poll
    def status(self) -> dict:
        with self.lock:
            return {"watches": [s.status() for s in self.states.values()], "watch_error": self.policy_error}

    def tick(self) -> None:
        try:
            policy = self.policy()
        except Exception as exc:  # a broken policy file: keep the old state, report it
            self.policy_error = str(exc)
            return
        self.policy_error = None
        watches = policy.memory.watches if getattr(policy, "memory", None) is not None else []
        with self.lock:
            wanted = {w.key: w for w in watches}
            for key in list(self.states):
                if key not in wanted:
                    del self.states[key]
            self.forget_removed(set(wanted))
            for key, w in wanted.items():
                state = self.states.get(key)
                if state is None or (state.watcher is None and os.path.isdir(w.folder)):
                    self.states[key] = WatchState(w, self.state_dir, self.clock)
            states = list(self.states.values())
        for state in states:
            if self.stopping.is_set():
                return
            self.poll(state, policy)

    def forget_removed(self, wanted: set[str]) -> None:
        """Progress files of watches no longer in the policy: if the folder is watched again, it is read
        again (what is unchanged is not embedded again)."""
        try:
            found = list(self.state_dir.glob("*.json"))
        except OSError:
            return
        for path in found:
            if path.stem not in wanted:
                try:
                    path.unlink()
                except OSError:
                    pass

    def poll(self, state: WatchState, policy) -> None:
        w = state.watch
        state.last_scan_ms = int(self.clock() * 1000)
        if state.watcher is None or not os.path.isdir(w.folder):
            state.error = f"the folder {w.folder} is not there (a removed or unplugged drive?); nothing is deleted"
            return
        files = state.watcher.state["files"]
        try:
            if any(f.get("status") == "indexed" and f.get("chunks") for f in files.values()) \
                    and not self.memory.exists(w.collection):
                state.watcher.reset()  # the collection was deleted: index the folder again
            if not state.watcher.state["files"] and not state.pruned:
                self.prune(w)
                state.pruned = True
        except Exception as exc:  # the memory index is down: try again at the next poll
            state.error = f"cannot read the collection {w.collection}: {exc}"
            return
        try:
            ready = state.watcher.poll()
            gone = state.watcher.gone()
        except OSError as exc:
            state.error = f"cannot read {w.folder}: {exc.strerror or exc}"
            return
        state.error = None
        for rel in gone:  # deleted from the folder: its items go too
            try:
                self.memory.delete(w.collection, source=os.path.join(w.folder, rel))
            except Exception as exc:
                state.error = f"cannot delete the items of {rel}: {exc}"
                continue
            state.watcher.forget(rel)
        state.pending = max(0, len(ready) - FILES_PER_TICK)
        for path, fingerprint in ready[:FILES_PER_TICK]:
            if self.stopping.is_set():
                return
            if not supported(path.name):
                state.watcher.record(path, fingerprint, None, "skipped")
                continue
            status, extra = self.index_file(w, str(path), policy)
            if status == "waiting":  # no embed model, or the model server is down: every file would fail
                state.error = extra["error"]
                state.pending = len(ready)
                return
            state.watcher.record(path, fingerprint, None, status, **extra)

    def prune(self, w: MemoryWatch) -> None:
        """Starting with no progress (a new watch, or one watched again): items of files in the folder that no
        longer exist go, for instance a file deleted while the folder was not watched."""
        if not self.memory.exists(w.collection):
            return
        inside = w.folder.rstrip(os.sep) + os.sep
        for source in self.memory.sources(w.collection):
            if source and source.startswith(inside) and not os.path.lexists(source):
                self.memory.delete(w.collection, source=source)

    def index_file(self, w: MemoryWatch, path: str, policy) -> tuple[str, dict]:
        """(status, details) for one file: extract, chunk, embed and replace the file's items. "waiting" means
        nothing could be indexed now (no embed model, the model server or the memory index is down): the file
        is not recorded, so a later poll tries it again."""
        from .capabilities.impl.document import chunk, extract_text
        from .capabilities.impl.vector import index
        from .permissions import PermissionSet
        from .runtime.bindings import CallContext
        from .runtime.errors import AELRuntimeError

        perms = PermissionSet.from_values({"filesystem.read": [w.folder], "memory.write": [w.collection]}, w.folder)
        if not perms.allows("filesystem.read", path, w.folder) or os.path.islink(path):
            return "skipped", {"error": "outside the watched folder"}

        def ctx(capability: str) -> CallContext:
            return CallContext("memory-watch", w.key, capability, 1, permissions=perms, workdir=w.folder,
                               limits={"max_file_bytes": policy.max_file_bytes}, models=policy.models,
                               policy=policy, memory=self.memory)

        try:
            doc = extract_text({"path": path, "max_pages": 500}, ctx("document.extract_text@1.0.0"))
            parts = chunk({"text": doc["content"], "source": path, "max_chars": CHUNK_CHARS,
                           "overlap": CHUNK_OVERLAP}, None)
            result = index({"collection": w.collection, "items": parts, "replace_source": path, "role": "embed"},
                           ctx("vector.index@1.0.0"))
        except AELRuntimeError as exc:
            if exc.type in TRANSIENT or exc.retryable:
                return "waiting", {"error": f"{exc.type}: {exc.message}"}
            return "failed", {"error": f"{exc.type}: {exc.message}"}
        except Exception as exc:  # a bug, or an unexpected file: the next change tries again
            return "failed", {"error": f"{type(exc).__name__}: {exc}"}
        return "indexed", {"chunks": result["indexed"] + result["unchanged"], "error": None}

