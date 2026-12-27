"""Backups of a profile (ael.backup, `ael profile`): one archive whatever the run store, no secrets, and a
restore that checks every entry before it touches the profile."""
import hashlib
import io
import json
import os
import sqlite3
import sys
import uuid
import zipfile
from contextlib import closing

import pytest

from ael import cli
from ael.backup import (FORMAT, MANIFEST, BackupError, backup_name, check_name, create_backup, read_manifest,
                        restore_backup)
from ael.memory import SQLiteMemory, open_memory
from ael.store import open_store
from test_persistence import _fill, _snapshot

PG_DSN = os.environ.get("AEL_TEST_POSTGRES")
SECRET = "sk-canary-" + uuid.uuid4().hex


def make_profile(root, with_runs=True):
    """A profile with something in every place a backup must keep, and two things it must not."""
    root.mkdir(parents=True)
    (root / "ael.toml").write_text('[permissions]\n"time.now" = true\n', encoding="utf-8")
    (root / "tools").mkdir()
    (root / "tools" / "greet.ael").write_text("workflow greet() {}\n", encoding="utf-8")
    (root / "packs" / "lead-research").mkdir(parents=True)
    (root / "packs" / "lead-research" / "pack.toml").write_text('id = "lead-research"\n', encoding="utf-8")
    (root / "editor").mkdir()
    (root / "editor" / "draft-1.ael").write_text("// a draft\n", encoding="utf-8")
    (root / "assistant").mkdir()
    (root / "assistant" / "history.json").write_text('{"items": []}', encoding="utf-8")
    (root / "work").mkdir()
    (root / "work" / "report.md").write_bytes(b"# out\n" * 1000)
    (root / ".ael").mkdir()
    tables = sqlite3.connect(root / ".ael" / "tables.sqlite3")
    tables.execute("PRAGMA journal_mode=WAL")
    tables.execute("CREATE TABLE leads (name TEXT)")
    tables.executemany("INSERT INTO leads VALUES (?)", [("Ada",), ("Grace",)])
    tables.commit()  # left open: the backup must copy it consistently, WAL and all
    # what a backup leaves out
    (root / "integration-secrets.json").write_text(json.dumps({"key": SECRET}), encoding="utf-8")
    (root / "workspace").mkdir()
    (root / "workspace" / "secrets.json").write_text(json.dumps({"editor": SECRET}), encoding="utf-8")
    (root / "backups").mkdir()
    (root / "backups" / "older.aelbackup").write_bytes(b"not part of a backup")
    if hasattr(os, "symlink"):
        try:
            (root / "link-to-home").symlink_to(os.path.expanduser("~"))
        except OSError:
            pass
    ids = ()
    if with_runs:
        store = open_store(f"sqlite:///{root / 'runs.sqlite3'}")
        ids = _fill(store)
        store.close()
    memory = SQLiteMemory(str(root / "memory.sqlite3"))
    memory.upsert("notes", "embed-a", [{"id": "a", "text": "alpha", "source": "a.md", "metadata": {"n": 1}},
                                       {"id": "b", "text": "beta"}], [[1.0, 0.0], [0.6, 0.8]])
    memory.close()
    return ids, tables


def sqlite_url(root):
    return f"sqlite:///{root / 'runs.sqlite3'}"


def tree(root):
    """Every regular file under root, with its bytes, except the SQLite files compared on their own."""
    out = {}
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if ".sqlite3" in name or os.path.islink(full) or rel.startswith("backups/"):
                continue
            with open(full, "rb") as f:
                out[rel] = f.read()
    return out


def test_a_backup_holds_the_profile_its_runs_and_memory_and_no_secrets(tmp_path):
    root = tmp_path / "data" / "profiles" / "p1"
    _ids, tables = make_profile(root)
    out = tmp_path / "b.aelbackup"
    manifest = create_backup(root, sqlite_url(root), out, profile="p1")
    tables.close()
    assert manifest["format"] == FORMAT and manifest["store"] == "sqlite" and manifest["profile"] == "p1"
    assert manifest["counts"]["runs"]["runs"] == 2 and manifest["counts"]["memory"] == {"collections": 1, "items": 2}
    with zipfile.ZipFile(out) as zf:
        names = set(zf.namelist())
        blob = b"".join(zf.read(n) for n in names)
    assert {"profile/ael.toml", "profile/tools/greet.ael", "profile/editor/draft-1.ael", "profile/work/report.md",
            "profile/.ael/tables.sqlite3", "store/runs.sqlite3", "store/memory.sqlite3", MANIFEST} <= names
    assert not any("secrets" in n or n.startswith("profile/backups") or "link-to-home" in n for n in names)
    assert not any(n.endswith(("-wal", "-shm")) for n in names)
    assert SECRET.encode() not in blob
    assert any("named like a secret store" in s for s in manifest["skipped"])
    assert oct(out.stat().st_mode & 0o777) == "0o600" or os.name == "nt"


def test_restore_brings_back_the_profile_as_it_was(tmp_path):
    root = tmp_path / "data" / "profiles" / "p1"
    ids, tables = make_profile(root)
    out = tmp_path / "b.aelbackup"
    create_backup(root, sqlite_url(root), out)
    tables.close()
    before_files = tree(root)
    store = open_store(sqlite_url(root))
    before_runs = _snapshot(store, *ids)
    store.close()
    # the profile changes after the backup: a new tool, a lost memory, an emptied table
    (root / "tools" / "new.ael").write_text("workflow fresh() {}\n", encoding="utf-8")
    memory = SQLiteMemory(str(root / "memory.sqlite3"))
    memory.drop("notes")
    memory.close()
    # closed at once: since Python 3.11 a connection sits in a reference cycle with its statement cache, so
    # one left to the garbage collector stays open, and Windows will not rename a folder with an open file
    with closing(sqlite3.connect(root / ".ael" / "tables.sqlite3")) as conn:
        conn.execute("DELETE FROM leads")
        conn.commit()
    # a secret changed since the backup: the restore keeps this computer's, as it is now
    (root / "workspace" / "secrets.json").write_text('{"editor": "now"}', encoding="utf-8")

    result = restore_backup(out, root, sqlite_url(root))
    assert result["manifest"]["counts"]["runs"]["runs"] == 2
    after = tree(root)
    assert "tools/new.ael" not in after
    for name, data in before_files.items():
        if "secrets" not in name:
            assert after[name] == data, name
    store = open_store(sqlite_url(root))
    assert _snapshot(store, *ids) == before_runs
    store.close()
    memory = SQLiteMemory(str(root / "memory.sqlite3"))
    assert [r[:4] for r in memory.rows("notes")] == [("a", "alpha", "a.md", {"n": 1}), ("b", "beta", None, None)]
    assert memory.rows("notes")[1][4] == pytest.approx([0.6, 0.8])
    memory.close()
    with closing(sqlite3.connect(root / ".ael" / "tables.sqlite3")) as conn:
        rows = conn.execute("SELECT name FROM leads ORDER BY name").fetchall()
    assert rows == [("Ada",), ("Grace",)]
    # secrets are never in the archive, and a restore leaves them as they were
    assert (root / "workspace" / "secrets.json").read_text(encoding="utf-8") == '{"editor": "now"}'
    assert json.loads((root / "integration-secrets.json").read_text(encoding="utf-8")) == {"key": SECRET}
    # the profile's own backups stay; nothing is left beside the profile
    assert (root / "backups" / "older.aelbackup").read_bytes() == b"not part of a backup"
    assert sorted(p.name for p in root.parent.iterdir()) == ["p1"]


def test_a_profile_with_no_runs_is_backed_up_without_creating_a_store(tmp_path):
    root = tmp_path / "profiles" / "fresh"
    _ids, tables = make_profile(root, with_runs=False)
    tables.close()
    manifest = create_backup(root, sqlite_url(root), tmp_path / "b.aelbackup")
    assert manifest["counts"]["runs"] == {"runs": 0, "nodes": 0, "events": 0, "approvals": 0, "questions": 0, "messages": 0}
    assert not (root / "runs.sqlite3").exists()


def test_restore_onto_a_new_computer_creates_the_profile(tmp_path):
    root = tmp_path / "old" / "profiles" / "p1"
    _ids, tables = make_profile(root)
    out = tmp_path / "b.aelbackup"
    create_backup(root, sqlite_url(root), out)
    tables.close()
    new_root = tmp_path / "new" / "profiles" / "p1"
    restore_backup(out, new_root, sqlite_url(new_root))
    assert (new_root / "tools" / "greet.ael").exists()
    assert len(open_store(sqlite_url(new_root)).list_runs()) == 2


# ------------------------------------------------------------------------------------- unsafe archives
def forge(path, entries, manifest=None, symlink=None):
    """A zip with these entries (name -> bytes) and a manifest that lists them truthfully unless given."""
    files = [{"path": n, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for n, d in entries.items()
             if n != MANIFEST]
    manifest = manifest or {"format": FORMAT, "files": files, "counts": {}}
    with zipfile.ZipFile(path, "w") as zf:
        for name, data in entries.items():
            if name == symlink:
                info = zipfile.ZipInfo(name)
                info.external_attr = 0o120777 << 16
                zf.writestr(info, data)
            else:
                zf.writestr(name, data)
        zf.writestr(MANIFEST, json.dumps(manifest))
    return path


BASE = {"profile/ael.toml": b"[permissions]\n", "store/runs.sqlite3": b"", "store/memory.sqlite3": b""}


@pytest.mark.parametrize("name", [
    "profile/../../escape.txt", "/etc/passwd", "profile/a\\..\\b", "profile/C:evil", "C:/x", "profile/./x",
    "profile//x", "profile/x/..", "profile/con", "profile/NUL.txt", "profile/trailing.", "profile/a\x01b",
    "other/thing", "",
])
def test_unsafe_names_are_refused(name):
    with pytest.raises(BackupError) as caught:
        check_name(name)
    assert caught.value.type == "UnsafeEntry"


@pytest.mark.parametrize("case", ["traversal", "symlink", "unlisted", "size", "hash", "format", "duplicate"])
def test_a_forged_archive_is_refused_and_the_profile_is_untouched(tmp_path, case):
    root = tmp_path / "profiles" / "p1"
    root.mkdir(parents=True)
    (root / "ael.toml").write_text("# mine\n", encoding="utf-8")
    entries = dict(BASE)
    manifest = None
    archive = tmp_path / "forged.aelbackup"
    if case == "traversal":
        entries["profile/../../../outside.txt"] = b"x"
    elif case == "symlink":
        entries["profile/home"] = b"/home"
    elif case == "unlisted":
        files = [{"path": n, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for n, d in entries.items()]
        entries["profile/extra.txt"] = b"x"
        manifest = {"format": FORMAT, "files": files}
    elif case == "size":
        files = [{"path": n, "size": len(d) + 1, "sha256": hashlib.sha256(d).hexdigest()} for n, d in entries.items()]
        manifest = {"format": FORMAT, "files": files}
    elif case == "hash":
        files = [{"path": n, "size": len(d), "sha256": "0" * 64} for n, d in entries.items()]
        manifest = {"format": FORMAT, "files": files}
    elif case == "format":
        manifest = {"format": "ael-backup/99", "files": []}
    if case == "duplicate":
        forge(archive, entries)
        with zipfile.ZipFile(archive, "a") as zf, pytest.warns(UserWarning):
            zf.writestr("profile/ael.toml", b"again")
    else:
        forge(archive, entries, manifest, symlink="profile/home" if case == "symlink" else None)
    with pytest.raises(BackupError):
        restore_backup(archive, root, sqlite_url(root))
    assert (root / "ael.toml").read_text(encoding="utf-8") == "# mine\n"
    assert sorted(p.name for p in root.parent.iterdir()) == ["p1"]
    assert not (tmp_path / "outside.txt").exists()


def test_a_damaged_member_stops_the_restore_before_the_swap(tmp_path):
    root = tmp_path / "profiles" / "p1"
    _ids, tables = make_profile(root)
    out = tmp_path / "b.aelbackup"
    create_backup(root, sqlite_url(root), out)
    tables.close()
    # flip one byte of work/report.md inside the archive, keeping its size
    with zipfile.ZipFile(out) as zf:
        members = {n: zf.read(n) for n in zf.namelist()}
    data = bytearray(members["profile/work/report.md"])
    data[0] ^= 1
    members["profile/work/report.md"] = bytes(data)
    with zipfile.ZipFile(out, "w") as zf:
        for name, blob in members.items():
            zf.writestr(name, blob)
    (root / "tools" / "kept.ael").write_text("x", encoding="utf-8")
    with pytest.raises(BackupError) as caught:
        restore_backup(out, root, sqlite_url(root))
    assert caught.value.type == "Corrupt"
    assert (root / "tools" / "kept.ael").exists()
    assert sorted(p.name for p in root.parent.iterdir()) == ["p1"]


def test_not_a_backup():
    with pytest.raises(BackupError) as caught:
        read_manifest(io.BytesIO(b"PK not really"))
    assert caught.value.type == "NotABackup"


def test_backup_names_sort_by_time():
    import datetime as dt

    a = backup_name(dt.datetime(2026, 12, 26, 7, 30, tzinfo=dt.timezone.utc), "daily")
    b = backup_name(dt.datetime(2026, 12, 27, 7, 30, tzinfo=dt.timezone.utc), "before-restore")
    assert a == "AEL-2026-12-26-073000-daily.aelbackup" and a < b
    with pytest.raises(BackupError):
        backup_name(kind="../x")


# ------------------------------------------------------------------------------------- the command line
def run_cli(argv, stdin=b"", monkeypatch=None, capsys=None):
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(stdin)))
    code = cli.main(argv)
    out, err = capsys.readouterr()
    return code, out, err


def test_the_command_line_backs_up_inspects_and_restores(tmp_path, monkeypatch, capsys):
    data = tmp_path / "data"
    root = data / "profiles" / "p1"
    ids, tables = make_profile(root)
    tables.close()
    line = json.dumps({"store": sqlite_url(root)}).encode() + b"\n"
    code, out, err = run_cli(["profile", "backup", "--data-dir", str(data), "--profile", "p1", "--store-stdin",
                              "--kind", "daily"], line, monkeypatch, capsys)
    assert code == 0, err
    assert len(out.strip().splitlines()) == 1
    made = json.loads(out)
    assert made["file"].startswith(str(root / "backups" / "AEL-")) and made["file"].endswith("-daily.aelbackup")
    code, out, _ = run_cli(["profile", "inspect", made["file"]], b"", monkeypatch, capsys)
    # the app reads the last line of each command's output, so each answer is one line
    assert code == 0 and len(out.strip().splitlines()) == 1
    assert json.loads(out)["counts"]["runs"]["runs"] == 2 and "files" not in json.loads(out)
    (root / "tools" / "greet.ael").unlink()
    code, out, err = run_cli(["profile", "restore", "--data-dir", str(data), "--profile", "p1", "--store-stdin",
                              made["file"]], line, monkeypatch, capsys)
    assert code == 0, err
    assert (root / "tools" / "greet.ael").exists() and "ael: restore: swapping" in err
    assert (root / "backups").is_dir() and any(p.name.endswith("-daily.aelbackup") for p in (root / "backups").iterdir())
    code, _, err = run_cli(["profile", "restore", "--data-dir", str(data), "--profile", "../x", made["file"]],
                           b"", monkeypatch, capsys)
    assert code == 2 and "invalid profile name" in err
    code, _, err = run_cli(["profile", "inspect", str(tmp_path / "missing.aelbackup")], b"", monkeypatch, capsys)
    assert code == 1 and "not an AEL backup" in err


# ------------------------------------------------------------------------------------- PostgreSQL
@pytest.mark.skipif(not PG_DSN, reason="set AEL_TEST_POSTGRES to a throwaway database DSN with pgvector")
def test_postgres_profiles_back_up_and_restore_through_sqlite_snapshots(tmp_path):
    schema = "ael_backup_" + uuid.uuid4().hex[:8]
    url = f"{PG_DSN}#schema={schema}"
    root = tmp_path / "profiles" / "p1"
    _ids, tables = make_profile(root, with_runs=False)
    tables.close()
    store = open_store(url)
    memory = open_memory(url)
    try:
        ids = _fill(store)
        memory.upsert("pg", "embed-b", [{"id": "x", "text": "from postgres"}], [[0.0, 1.0]])
        before = _snapshot(store, *ids)
        out = tmp_path / "b.aelbackup"
        manifest = create_backup(root, url, out)
        assert manifest["store"] == "postgres" and manifest["counts"]["runs"]["runs"] == 2
        assert manifest["counts"]["memory"]["items"] == 1
        # changes after the backup disappear in the restore, in PostgreSQL itself
        memory.drop("pg")
        restored = restore_backup(out, root, url)
        assert restored["restored"]["runs"]["runs"] == 2
        assert _snapshot(store, *ids) == before
        assert [r[:2] for r in memory.rows("pg")] == [("x", "from postgres")]
        assert (root / "runs.sqlite3.copied").exists()  # `ael serve` will not copy the snapshot again
        # and the same archive restores into a profile on SQLite
        other = tmp_path / "other" / "profiles" / "p1"
        restore_backup(out, other, sqlite_url(other))
        lite = open_store(sqlite_url(other))
        assert _snapshot(lite, *ids) == before
        lite.close()
        assert [r[:2] for r in SQLiteMemory(str(other / "memory.sqlite3")).rows("pg")] == [("x", "from postgres")]
    finally:
        store._execute(f"DROP SCHEMA {schema} CASCADE")
        store.close()
        memory.close()


def test_a_folder_rename_is_retried_only_on_windows_while_a_file_is_held_open(monkeypatch, tmp_path):
    from ael import backup

    calls = []

    def flaky(src, dst):
        calls.append((src, dst))
        if len(calls) < 3:
            raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(backup.os, "replace", flaky)
    monkeypatch.setattr(backup.time, "sleep", lambda _s: None)
    monkeypatch.setattr(backup.os, "name", "posix")
    with pytest.raises(PermissionError):
        backup._move(tmp_path / "a", tmp_path / "b")
    assert len(calls) == 1
    calls.clear()
    monkeypatch.setattr(backup.os, "name", "nt")
    backup._move(tmp_path / "a", tmp_path / "b")
    assert len(calls) == 3
    calls.clear()
    with pytest.raises(PermissionError):
        backup._move(tmp_path / "a", tmp_path / "b", tries=2)
    assert len(calls) == 2
