"""Backups of a profile: one archive with everything the profile holds, whatever its run store.

An archive (`.aelbackup`, a zip file) holds:

    ael-backup.json          the manifest: format, when, AEL's version, the profile, the store it came
                             from, and every file with its size and SHA-256
    profile/...              the profile's files: its policy, saved tools, packs, the editor's documents,
                             the Assistant's history, automations, watched-folder progress, run launches,
                             the working folder of runs; SQLite files as consistent snapshots
    store/runs.sqlite3       every run, node, event and approval, from SQLite or PostgreSQL alike
    store/memory.sqlite3     the memory index (collections, items and their vectors), from either

Left out: the profile's `backups/` folder, symlinks (never followed), and any file named like one of the
app's secret stores. The app keeps API keys, passwords and sign-in tokens in its settings folder, outside
the profile, so a backup carries no secrets (decision 0018). Models are not in a profile either.

A restore checks the whole archive first: the manifest's format, every name (relative, no `..`, no
drive or device names), no symlinks, every size and SHA-256, and the free space. It unpacks into a new
folder next to the profile, fills the run store and the memory index from the snapshots (PostgreSQL
too: emptied first), then swaps the folders. The profile's own `backups/` folder moves across. The engine
must not be running on the profile: the desktop app stops it first. See docs/backups.md.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Any, Callable

from . import __version__
from .fslinks import is_link
from .memory import SQLiteMemory, copy_memory, memory_url, open_memory
from .store.sql import STORE_TABLES, SQLiteStore, clear_runs, copy_runs, open_store

FORMAT = "ael-backup/1"
SUFFIX = ".aelbackup"
MANIFEST = "ael-backup.json"
RUNS = "store/runs.sqlite3"
MEMORY = "store/memory.sqlite3"
IMPORTED_MARKER = "runs.sqlite3.copied"  # as ael.serve.server writes it
PROFILE_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")  # as ael.serve.profile has it (which needs the serve extra)

#: the profile's own SQLite files, which the archive holds as snapshots in store/
STORE_FILES = {"runs.sqlite3", "memory.sqlite3", IMPORTED_MARKER}
# Derived files, rebuilt from the rest when missing: the tool index (ael.toolindex)
DERIVED_FILES = {".ael/tools-index.sqlite3"}
#: never in an archive: the app's secret stores (they live in its settings folder; this is a second line)
SECRET_NAME = re.compile(r"^(secrets|auth|.*-secrets)\.json$", re.IGNORECASE)
SQLITE_SIDE_FILE = re.compile(r"\.sqlite3-(wal|shm|journal)$")
WINDOWS_DEVICE = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$", re.IGNORECASE)
MAX_MEMBERS = 1_000_000
MAX_MANIFEST_BYTES = 256 * 1024 * 1024
CHUNK = 1024 * 1024


class BackupError(Exception):
    def __init__(self, message: str, type: str = "BackupError"):
        super().__init__(message)
        self.type = type


def _now() -> _dt.datetime:
    return _dt.datetime.now(_dt.timezone.utc)


def backup_name(now: _dt.datetime | None = None, kind: str = "daily") -> str:
    """`AEL-2026-12-26-073000-daily.aelbackup`: sorts by time, and says why it was made."""
    if not re.fullmatch(r"[a-z-]{1,32}", kind):
        raise BackupError(f"invalid backup kind {kind!r}")
    when = (now or _now()).astimezone(_dt.timezone.utc)
    return f"AEL-{when:%Y-%m-%d-%H%M%S}-{kind}{SUFFIX}"


# ---------------------------------------------------------------------------------------------- writing
def _sqlite_snapshot(source: Path, target: Path) -> None:
    """A consistent copy of a SQLite file that may be open elsewhere (the backup API), as one file."""
    src = sqlite3.connect(str(source))
    try:
        dst = sqlite3.connect(str(target))
        try:
            src.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE")
        finally:
            dst.close()
    finally:
        src.close()


def _store_kind(store_url: str) -> str:
    return "postgres" if store_url.startswith(("postgresql://", "postgres://")) else "sqlite"


def _sqlite_path(url: str) -> Path:
    return Path(url[len("sqlite:///"):] if url.startswith("sqlite:///") else url)


def _counts(path: Path) -> dict[str, int]:
    conn = sqlite3.connect(str(path))
    try:
        return {t: conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in STORE_TABLES}
    finally:
        conn.close()


def _runs_snapshot(store_url: str, target: Path) -> dict[str, int]:
    if _store_kind(store_url) == "sqlite":
        path = _sqlite_path(store_url)
        if path.exists():
            _sqlite_snapshot(path, target)
        else:  # no run yet: an empty store, and none created in the profile
            SQLiteStore(str(target)).close()
        return _counts(target)
    source = open_store(store_url)
    snap = SQLiteStore(str(target))
    try:
        return copy_runs(source, snap)
    finally:
        source.close()
        snap.close()


def _memory_snapshot(store_url: str, target: Path) -> dict[str, int]:
    url = memory_url(store_url)
    if _store_kind(url) == "sqlite":
        path = _sqlite_path(url)
        if not path.exists():
            SQLiteMemory(str(target)).close()
            return {"collections": 0, "items": 0}
        _sqlite_snapshot(path, target)
        snap = SQLiteMemory(str(target))
        try:
            found = snap.collections()
            return {"collections": len(found), "items": sum(c["count"] for c in found)}
        finally:
            snap.close()
    source = open_memory(url)
    snap = SQLiteMemory(str(target))
    try:
        return copy_memory(source, snap)
    finally:
        source.close()
        snap.close()


def _secret_files(root: Path) -> list[Path]:
    """The profile's files named like a secret store (relative paths): regular files only, no links followed,
    and not in its top-level backups/ folder."""
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = Path(dirpath).relative_to(root)
        if rel_dir == Path("."):
            dirnames[:] = [d for d in dirnames if d != "backups"]
        dirnames[:] = [d for d in dirnames if not is_link(Path(dirpath) / d)]
        for name in filenames:
            full = Path(dirpath) / name
            if SECRET_NAME.match(name) and not is_link(full) and stat.S_ISREG(os.lstat(full).st_mode):
                found.append(rel_dir / name)
    return sorted(found)


def _profile_files(root: Path, skipped: list[str]) -> list[tuple[str, Path]]:
    """(name in the archive, path) of every regular file to keep, in a stable order."""
    found: list[tuple[str, Path]] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        here = Path(dirpath)
        rel_dir = here.relative_to(root)
        keep_dirs = []
        for d in sorted(dirnames):
            full = here / d
            rel = (rel_dir / d).as_posix()
            if is_link(full):
                skipped.append(f"{rel} (a link)")
            elif rel_dir == Path(".") and d == "backups":
                continue
            else:
                keep_dirs.append(d)
        dirnames[:] = keep_dirs
        for name in sorted(filenames):
            full = here / name
            rel = (rel_dir / name).as_posix()
            mode = full.lstat().st_mode
            if is_link(full):
                skipped.append(f"{rel} (a link)")
            elif not stat.S_ISREG(mode):
                skipped.append(f"{rel} (not a regular file)")
            elif rel_dir == Path(".") and (name in STORE_FILES or SQLITE_SIDE_FILE.search(name)):
                continue
            elif rel in DERIVED_FILES:
                continue
            elif SECRET_NAME.match(name):
                skipped.append(f"{rel} (named like a secret store)")
            elif SQLITE_SIDE_FILE.search(name):
                continue  # the .sqlite3 next to it goes in as a snapshot
            else:
                found.append((f"profile/{rel}", full))
    return found


def _add(zf: zipfile.ZipFile, name: str, path: Path, entries: list[dict]) -> None:
    # zip holds no time before 1980
    info = zipfile.ZipInfo(name, date_time=_dt.datetime.fromtimestamp(max(path.stat().st_mtime, 315619200)).timetuple()[:6])
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (stat.S_IFREG | 0o600) << 16
    digest = hashlib.sha256()
    size = 0
    with open(path, "rb") as src, zf.open(info, "w", force_zip64=True) as dst:
        while chunk := src.read(CHUNK):
            digest.update(chunk)
            size += len(chunk)
            dst.write(chunk)
    entries.append({"path": name, "size": size, "sha256": digest.hexdigest()})


def create_backup(profile_dir: str | Path, store_url: str, out: str | Path, *, profile: str | None = None,
                  now: _dt.datetime | None = None) -> dict:
    """Write the archive of a profile to `out` (through a temporary file next to it). Returns the manifest.
    Safe while the engine runs on the profile: SQLite files are copied with SQLite's backup API, and a run
    written during the copy is kept as it was at that moment."""
    root = Path(profile_dir)
    if not (root / "ael.toml").is_file():
        raise BackupError(f"{root} is not an AEL profile (it has no ael.toml)", "NotAProfile")
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    skipped: list[str] = []
    entries: list[dict] = []
    tmp = out.with_name(out.name + ".part")
    with tempfile.TemporaryDirectory(prefix="ael-backup-") as scratch:
        scratch_dir = Path(scratch)
        runs_file, memory_file = scratch_dir / "runs.sqlite3", scratch_dir / "memory.sqlite3"
        counts = {"runs": _runs_snapshot(store_url, runs_file), "memory": _memory_snapshot(store_url, memory_file)}
        files = _profile_files(root, skipped)
        try:
            fd = os.open(tmp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb") as raw, zipfile.ZipFile(raw, "w", allowZip64=True) as zf:
                _add(zf, RUNS, runs_file, entries)
                _add(zf, MEMORY, memory_file, entries)
                for name, path in files:
                    if path.suffix == ".sqlite3":
                        snap = scratch_dir / "snapshot.sqlite3"
                        _sqlite_snapshot(path, snap)
                        _add(zf, name, snap, entries)
                        snap.unlink()
                    else:
                        _add(zf, name, path, entries)
                manifest = {
                    "format": FORMAT,
                    "created": (now or _now()).astimezone(_dt.timezone.utc).isoformat(timespec="seconds"),
                    "ael_version": __version__,
                    "profile": profile or root.name,
                    "store": _store_kind(store_url),
                    "counts": counts,
                    "files": entries,
                    "skipped": skipped,
                }
                zf.writestr(MANIFEST, json.dumps(manifest, indent=1, sort_keys=True), compress_type=zipfile.ZIP_DEFLATED)
            os.replace(tmp, out)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    manifest["size"] = out.stat().st_size
    return manifest


# ---------------------------------------------------------------------------------------------- reading
def check_name(name: str) -> str:
    """The member's name if it is safe to unpack on any OS, else BackupError: relative, `/`-separated, no
    `..` or `.`, no drive letter, colon, backslash or control character, no Windows device name."""
    bad = BackupError(f"the archive holds an entry AEL will not unpack: {name[:200]!r}", "UnsafeEntry")
    if not name or len(name) > 1024 or "\\" in name or ":" in name or name.startswith("/"):
        raise bad
    if any(ord(c) < 32 or c == "\x7f" for c in name):
        raise bad
    for part in name.split("/"):
        if part in ("", ".", "..") or part.endswith((" ", ".")) or WINDOWS_DEVICE.match(part):
            raise bad
    if name != MANIFEST and not name.startswith(("profile/", "store/")):
        raise bad
    return name


def read_manifest(archive: str | Path) -> dict:
    """The archive's manifest, after checking that every entry is safe and listed, with the size the
    manifest gives. Hashes are checked while unpacking."""
    try:
        zf = zipfile.ZipFile(archive)
    except (zipfile.BadZipFile, OSError) as exc:
        raise BackupError(f"not an AEL backup: {exc}", "NotABackup") from None
    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_MEMBERS:
            raise BackupError("the archive has too many entries", "NotABackup")
        names = [i.filename for i in infos]
        if len(set(names)) != len(names):
            raise BackupError("the archive names an entry twice", "UnsafeEntry")
        if MANIFEST not in names:
            raise BackupError("not an AEL backup: it has no ael-backup.json", "NotABackup")
        for info in infos:
            check_name(info.filename)
            kind = (info.external_attr >> 16) & 0o170000
            if info.is_dir() or kind not in (0, stat.S_IFREG):
                raise BackupError(f"the archive holds a link or a folder entry: {info.filename[:200]!r}", "UnsafeEntry")
            if info.flag_bits & 0x1:
                raise BackupError("the archive is encrypted", "NotABackup")
        man_info = zf.getinfo(MANIFEST)
        if man_info.file_size > MAX_MANIFEST_BYTES:
            raise BackupError("the manifest is too large", "NotABackup")
        try:
            manifest = json.loads(zf.read(MANIFEST))
        except ValueError:
            raise BackupError("the manifest is not JSON", "NotABackup") from None
        if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
            found = manifest.get("format") if isinstance(manifest, dict) else None
            raise BackupError(f"not a backup this version of AEL reads (format {found!r}, expected {FORMAT})",
                              "UnsupportedFormat")
        files = manifest.get("files")
        if not isinstance(files, list) or not all(
                isinstance(f, dict) and isinstance(f.get("path"), str) and isinstance(f.get("size"), int)
                and f["size"] >= 0 and isinstance(f.get("sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", f["sha256"])
                for f in files):
            raise BackupError("the manifest's file list is malformed", "NotABackup")
        listed = {f["path"]: f for f in files}
        if len(listed) != len(files):
            raise BackupError("the manifest lists a file twice", "NotABackup")
        present = set(names) - {MANIFEST}
        if set(listed) != present:
            raise BackupError("the archive's entries and its manifest do not match", "NotABackup")
        for info in infos:
            if info.filename != MANIFEST and info.file_size != listed[info.filename]["size"]:
                raise BackupError(f"{info.filename[:200]} does not have the size the manifest gives", "NotABackup")
        for required in (RUNS, MEMORY):
            if required not in listed:
                raise BackupError(f"not an AEL backup: it has no {required}", "NotABackup")
        if not any(p == "profile/ael.toml" for p in listed):
            raise BackupError("not an AEL backup: it has no profile/ael.toml", "NotABackup")
        manifest["size"] = Path(archive).stat().st_size
        return manifest


def _unpack(zf: zipfile.ZipFile, entry: dict, target: Path) -> None:
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with zf.open(entry["path"]) as src, os.fdopen(fd, "wb") as dst:
        while chunk := src.read(CHUNK):
            size += len(chunk)
            if size > entry["size"]:
                raise BackupError(f"{entry['path'][:200]} is larger than the manifest says", "Corrupt")
            digest.update(chunk)
            dst.write(chunk)
    if size != entry["size"] or digest.hexdigest() != entry["sha256"]:
        raise BackupError(f"{entry['path'][:200]} does not match its SHA-256: the backup is damaged", "Corrupt")


def _move(src: Path, dst: Path, *, tries: int = 20) -> None:
    """os.replace, retried for a few seconds on Windows, where a folder cannot be renamed while any file in it
    is open, and a virus scanner or the search indexer opens new files for a moment."""
    for attempt in range(tries):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if os.name != "nt" or attempt == tries - 1:
                raise
            time.sleep(min(0.05 * 2 ** attempt, 0.5))


def restore_backup(archive: str | Path, profile_dir: str | Path, store_url: str, *,
                   now: _dt.datetime | None = None, progress: Callable[[str], None] = lambda _m: None) -> dict:
    """Replace the profile with the archive's. The engine must not be running on it. Returns
    {manifest, restored: counts}. On any failure before the swap, the profile is as it was."""
    root = Path(profile_dir)
    manifest = read_manifest(archive)
    total = sum(f["size"] for f in manifest["files"])
    root.parent.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(root.parent).free
    if total + 64 * 1024 * 1024 > free:
        raise BackupError(f"the backup needs {total // 2**20} MB and the disk has {free // 2**20} MB free", "NoSpace")
    stamp = f"{(now or _now()):%Y%m%d%H%M%S}"
    staging = root.parent / f".restoring-{root.name}-{stamp}"
    previous = root.parent / f".before-restore-{root.name}-{stamp}"
    if staging.exists() or previous.exists():
        raise BackupError("a restore of this profile is already under way", "Busy")
    staging.mkdir(mode=0o700)
    kind = _store_kind(store_url)
    try:
        progress("unpacking")
        with zipfile.ZipFile(archive) as zf:
            for entry in manifest["files"]:
                name = entry["path"]
                rel = name[len("profile/"):] if name.startswith("profile/") else ".ael-restore/" + name[len("store/"):]
                target = staging.joinpath(*rel.split("/"))
                if staging.resolve() not in target.resolve().parents:
                    raise BackupError(f"the archive holds an entry AEL will not unpack: {name[:200]!r}", "UnsafeEntry")
                _unpack(zf, entry, target)
        runs_snap = staging / ".ael-restore" / "runs.sqlite3"
        memory_snap = staging / ".ael-restore" / "memory.sqlite3"
        restored: dict[str, Any] = {}
        if kind == "postgres":
            progress("copying the runs into PostgreSQL")
            target_store, source = open_store(store_url), SQLiteStore(str(runs_snap))
            try:
                clear_runs(target_store)
                restored["runs"] = copy_runs(source, target_store)
            finally:
                source.close()
                target_store.close()
            progress("copying the memory index into PostgreSQL")
            target_mem, source_mem = open_memory(memory_url(store_url)), SQLiteMemory(str(memory_snap))
            try:
                restored["memory"] = copy_memory(source_mem, target_mem, replace=True)
            finally:
                source_mem.close()
                target_mem.close()
            # the snapshot stays as the profile's runs.sqlite3, marked as copied, so `ael serve` does not copy it again
            os.replace(runs_snap, staging / "runs.sqlite3")
            memory_snap.unlink()
            marker = staging / IMPORTED_MARKER
            fd = os.open(marker, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps({"copied": restored["runs"], "from": "a restored backup"}) + "\n")
        else:
            wanted = root / "runs.sqlite3"
            if _sqlite_path(store_url).resolve() != wanted.resolve():
                raise BackupError("a restore needs the profile's own runs.sqlite3 or PostgreSQL as the run store",
                                  "UnsupportedStore")
            os.replace(runs_snap, staging / "runs.sqlite3")
            os.replace(memory_snap, staging / "memory.sqlite3")
            restored = manifest.get("counts", {})
        (staging / ".ael-restore").rmdir()
        if root.exists():
            # secrets are never in an archive, and a restore leaves this computer's as they are: copied (not
            # moved, so a rollback keeps them) from the profile being replaced into the one coming in
            for rel in _secret_files(root):
                target = staging.joinpath(*rel.parts)
                if not target.exists():
                    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    shutil.copy2(root / rel, target)
        if (root / "backups").is_dir():
            _move(root / "backups", staging / "backups")
        progress("swapping the profile folders")
        if root.exists():
            _move(root, previous)
        try:
            _move(staging, root)
        except BaseException:
            if previous.exists():
                _move(previous, root)
            raise
    except BaseException:
        if (staging / "backups").is_dir() and not (root / "backups").exists() and root.exists():
            _move(staging / "backups", root / "backups")
        shutil.rmtree(staging, ignore_errors=True)
        raise
    shutil.rmtree(previous, ignore_errors=True)
    return {"manifest": manifest, "restored": restored}
