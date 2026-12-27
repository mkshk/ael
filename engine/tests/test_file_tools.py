"""The file tools added in M11 (filesystem.list ... filesystem.duplicates): what they do, what they refuse, and
that no walk follows a link out of the granted folder."""
import errno
import hashlib
import os
import stat
import sys
import time
import zipfile

import pytest

from ael.capabilities import Registry
from ael.capabilities.impl import filesystem as fs
from ael.checker import check_source
from ael.ir import lower
from ael.permissions import PermissionSet
from ael.policy import Policy
from ael.runtime import Bindings, RunOptions, Runtime
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

REG = Registry.default()
NEW = ["list", "tree", "find", "search_text", "read_lines", "append", "move", "mkdir", "delete_dir", "zip", "unzip",
       "hash", "diff", "replace_text", "disk_usage", "duplicates"]


def ctx_for(tmp_path, read=("",), write=("",), delete=("",), max_file_bytes=10_000_000):
    perms = PermissionSet.from_values({"filesystem.read": list(read), "filesystem.write": list(write),
                                       "filesystem.delete": list(delete)}, str(tmp_path))
    ctx = CallContext("run", "node", "cap", 1, permissions=perms, workdir=str(tmp_path),
                      limits={"max_file_bytes": max_file_bytes})
    ctx.logs = []
    ctx.emit = lambda event, data: ctx.logs.append(data)
    return ctx


def can_symlink(tmp_path) -> bool:
    try:
        os.symlink(tmp_path, tmp_path / "probe-link")
        os.unlink(tmp_path / "probe-link")
        return True
    except (OSError, NotImplementedError):
        return False


def raises(kind, fn, *args):
    with pytest.raises(CapabilityError) as exc:
        fn(*args)
    assert exc.value.type == kind, exc.value
    return exc.value


@pytest.fixture
def tree(tmp_path):
    """data/ with a few files and folders, and secret.txt beside it (outside the grant in most tests). Files are
    written with newline="" so they hold the same bytes on Windows."""
    root = tmp_path / "data"
    (root / "docs" / "2026").mkdir(parents=True)
    (root / "node_modules" / "pkg").mkdir(parents=True)
    (root / ".hidden").mkdir()
    (root / "a.txt").write_text("alpha\nbeta\nGamma\n", encoding="utf-8", newline="")
    (root / "docs" / "report.md").write_text("# Report\nquarterly review\n", encoding="utf-8", newline="")
    (root / "docs" / "2026" / "inv-1.pdf").write_bytes(b"%PDF" + b"x" * 100)
    (root / "docs" / "2026" / "inv-2.PDF").write_bytes(b"%PDF" + b"x" * 100)
    (root / "node_modules" / "pkg" / "index.js").write_text("quarterly", encoding="utf-8", newline="")
    (root / ".hidden" / "h.txt").write_text("quarterly", encoding="utf-8", newline="")
    (root / "bin.dat").write_bytes(b"quarterly\0\1\2")
    (tmp_path / "secret.txt").write_text("quarterly secret", encoding="utf-8", newline="")
    return root


def test_every_new_tool_has_a_contract_an_implementation_and_a_catalog():
    for name in NEW:
        spec = REG.resolve(f"filesystem.{name}")
        assert spec is not None, name
        assert spec.catalog and spec.catalog["domain"] == "files", name
        assert spec.ui and spec.ui["category"] == "files", name
    assert REG.resolve("filesystem.delete_dir").effect == "irreversible"
    move = {p.scope: p.target for p in REG.resolve("filesystem.move").permissions}
    assert move == {"filesystem.delete": "from", "filesystem.write": "to"}


def test_list_shows_files_folders_and_links_without_following_them(tmp_path, tree):
    ctx = ctx_for(tmp_path, read=["data"])
    entries = {e["name"]: e for e in fs.list_dir({"path": "data"}, ctx)}
    assert set(entries) == {"a.txt", "bin.dat", "docs", "node_modules"}  # hidden names left out
    assert entries["docs"]["kind"] == "folder" and entries["docs"]["size"] == 0
    assert entries["a.txt"]["kind"] == "file" and entries["a.txt"]["size"] == 17
    assert entries["a.txt"]["path"] == os.path.join("data", "a.txt")
    assert ".hidden" in {e["name"] for e in fs.list_dir({"path": "data", "hidden": True}, ctx)}
    assert len(fs.list_dir({"path": "data", "limit": 2}, ctx)) == 2
    raises("NotFound", fs.list_dir, {"path": "data/a.txt"}, ctx)
    if can_symlink(tmp_path):
        (tree / "out").symlink_to(tmp_path / "secret.txt")
        link = {e["name"]: e for e in fs.list_dir({"path": "data"}, ctx)}["out"]
        assert link["kind"] == "link" and link["size"] == 0


def test_tree_outlines_folders_to_a_depth_and_skips_what_it_should(tmp_path, tree):
    ctx = ctx_for(tmp_path, read=["data"])
    out = fs.tree({"path": "data", "depth": 1}, ctx)
    lines = out["text"].splitlines()
    assert lines[0] == "data/"
    assert "  docs/ ..." in lines and "  node_modules/ (skipped)" in lines and "  a.txt" in lines
    assert not any("report.md" in line for line in lines) and not out["truncated"]
    deep = fs.tree({"path": "data", "depth": 5}, ctx)["text"].splitlines()
    assert "    2026/" in deep and "      inv-1.pdf" in deep and not any(".hidden" in line for line in deep)
    small = fs.tree({"path": "data", "depth": 5, "limit": 3}, ctx)
    assert small["truncated"] and small["text"].endswith("(stopped at 3 lines)")
    if can_symlink(tmp_path):
        (tree / "elsewhere").symlink_to(tmp_path, target_is_directory=True)
        text = fs.tree({"path": "data", "depth": 5}, ctx)["text"]
        assert "elsewhere -> (a link, not followed)" in text and "secret.txt" not in text


def test_find_filters_by_name_extension_size_date_and_kind(tmp_path, tree):
    ctx = ctx_for(tmp_path, read=["data"])
    pdfs = [e["name"] for e in fs.find({"path": "data", "extensions": ["pdf"]}, ctx)]
    assert sorted(pdfs) == ["inv-1.pdf", "inv-2.PDF"]  # extensions ignore case
    assert [e["name"] for e in fs.find({"path": "data", "name": "REPORT*"}, ctx)] == ["report.md"]
    assert [e["name"] for e in fs.find({"path": "data", "name": "docs", "kind": "folder"}, ctx)] == ["docs"]
    assert {e["name"] for e in fs.find({"path": "data", "min_size": 100}, ctx)} == {"inv-1.pdf", "inv-2.PDF"}
    assert {e["name"] for e in fs.find({"path": "data", "max_size": 16}, ctx)} == {"bin.dat"}
    old = time.time() - 10 * 86400
    os.utime(tree / "a.txt", (old, old))
    recent = {e["name"] for e in fs.find({"path": "data", "modified_after": time.strftime("%Y-%m-%d",
                                                                                        time.localtime(old + 86400))}, ctx)}
    assert "a.txt" not in recent and "report.md" in recent
    assert "index.js" not in {e["name"] for e in fs.find({"path": "data"}, ctx)}  # node_modules is skipped
    assert "index.js" in {e["name"] for e in fs.find({"path": "data", "skip": []}, ctx)}
    assert len(fs.find({"path": "data", "limit": 1}, ctx)) == 1
    raises("InvalidArgument", fs.find, {"path": "data", "kind": "socket"}, ctx)
    raises("InvalidArgument", fs.find, {"path": "data", "modified_after": "last week"}, ctx)


def test_find_never_enters_a_link_or_returns_a_file_outside_the_grant(tmp_path, tree):
    if not can_symlink(tmp_path):
        pytest.skip("symbolic links need privileges here")
    (tree / "away").symlink_to(tmp_path, target_is_directory=True)
    (tree / "leak.txt").symlink_to(tmp_path / "secret.txt")
    ctx = ctx_for(tmp_path, read=["data"])
    names = {e["name"] for e in fs.find({"path": "data", "kind": "any"}, ctx)}
    assert "secret.txt" not in names and "leak.txt" not in names and "away" not in names
    found = fs.search_text({"path": "data", "query": "secret"}, ctx)
    assert found["matches"] == []
    assert fs.disk_usage({"path": "data"}, ctx)["bytes"] < 1000


def test_search_text_finds_lines_and_skips_binary_and_large_files(tmp_path, tree):
    ctx = ctx_for(tmp_path, read=["data"])
    out = fs.search_text({"path": "data", "query": "QUARTERLY"}, ctx)
    assert out["matches"] == [{"path": os.path.join("data", "docs", "report.md"), "line": 2, "text": "quarterly review"}]
    assert out["skipped"] == 1 and out["files_searched"] == 4 and not out["truncated"]  # bin.dat is binary
    assert fs.search_text({"path": "data", "query": "QUARTERLY", "case_sensitive": True}, ctx)["matches"] == []
    assert fs.search_text({"path": "data", "query": "quarterly", "hidden": True, "skip": []}, ctx)["files_searched"] == 6
    assert fs.search_text({"path": "data/a.txt", "query": "a"}, ctx)["files_searched"] == 1
    assert fs.search_text({"path": "data", "query": "a", "glob": "*.md"}, ctx)["files_searched"] == 1
    capped = fs.search_text({"path": "data/a.txt", "query": "a", "limit": 2}, ctx)
    assert len(capped["matches"]) == 2 and capped["truncated"]
    assert fs.search_text({"path": "data", "query": "a", "max_file_bytes": 5}, ctx)["files_searched"] == 0
    raises("InvalidArgument", fs.search_text, {"path": "data", "query": ""}, ctx)
    raises("NotFound", fs.search_text, {"path": "nope", "query": "x"}, ctx)


def test_a_regular_expression_runs_in_a_child_process_that_is_stopped_in_time(tmp_path, tree, monkeypatch):
    ctx = ctx_for(tmp_path, read=["data"])
    out = fs.search_text({"path": "data", "query": r"^(alpha|gamma)$", "regex": True}, ctx)
    assert [(m["line"], m["text"]) for m in out["matches"]] == [(1, "alpha"), (3, "Gamma")]
    raises("InvalidArgument", fs.search_text, {"path": "data", "query": "(", "regex": True}, ctx)
    (tree / "evil.txt").write_text("a" * 40 + "!\n", encoding="utf-8", newline="")
    monkeypatch.setattr(fs, "REGEX_SECONDS", 2)
    started = time.monotonic()
    error = raises("Timeout", fs.search_text, {"path": "data/evil.txt", "query": "^(a+)+$", "regex": True}, ctx)
    assert time.monotonic() - started < 30 and "(a+)+" in str(error)


def test_read_lines_pages_through_a_file(tmp_path):
    (tmp_path / "log.txt").write_text("".join(f"line {i}\r\n" for i in range(1, 11)), encoding="utf-8", newline="")
    ctx = ctx_for(tmp_path)
    first = fs.read_lines({"path": "log.txt", "count": 4}, ctx)
    assert first == {"path": "log.txt", "start": 1, "end": 4, "lines": ["line 1", "line 2", "line 3", "line 4"],
                     "next": 5}
    last = fs.read_lines({"path": "log.txt", "start": 9, "count": 4}, ctx)
    assert last["lines"] == ["line 9", "line 10"] and last["next"] is None and last["end"] == 10
    past = fs.read_lines({"path": "log.txt", "start": 50}, ctx)
    assert past["lines"] == [] and past["end"] == 49 and past["next"] is None
    (tmp_path / "bad.txt").write_bytes(b"\xff\xfe")
    raises("Encoding", fs.read_lines, {"path": "bad.txt"}, ctx)
    raises("NotFound", fs.read_lines, {"path": "none.txt"}, ctx)


def test_append_adds_to_the_end_and_creates_when_allowed(tmp_path):
    ctx = ctx_for(tmp_path)
    assert fs.append({"path": "j/log.md", "content": "one\n"}, ctx) == {"path": "j/log.md", "bytes": 4, "created": True}
    assert fs.append({"path": "j/log.md", "content": "two\n"}, ctx)["created"] is False
    assert (tmp_path / "j" / "log.md").read_text(encoding="utf-8") == "one\ntwo\n"
    raises("NotFound", fs.append, {"path": "other.md", "content": "x", "create": False}, ctx)
    raises("InvalidArgument", fs.append, {"path": "j", "content": "x"}, ctx)


def test_move_renames_never_replaces_and_refuses_to_move_into_itself(tmp_path, tree, monkeypatch):
    ctx = ctx_for(tmp_path)
    assert fs.move({"from": "data/a.txt", "to": "data/new/b.txt"}, ctx) == {"from": "data/a.txt", "to": "data/new/b.txt"}
    assert not (tree / "a.txt").exists() and (tree / "new" / "b.txt").read_text(encoding="utf-8").startswith("alpha")
    raises("Exists", fs.move, {"from": "data/new/b.txt", "to": "data/docs/report.md"}, ctx)
    raises("NotFound", fs.move, {"from": "data/a.txt", "to": "data/c.txt"}, ctx)
    raises("InvalidArgument", fs.move, {"from": "data/docs", "to": "data/docs/2026/inside"}, ctx)
    fs.move({"from": "data/docs", "to": "archive/docs"}, ctx)
    assert (tmp_path / "archive" / "docs" / "2026" / "inv-1.pdf").exists()

    real_rename = os.rename

    def other_drive(src, dst):
        raise OSError(errno.EXDEV, "Invalid cross-device link")

    monkeypatch.setattr(fs.os, "rename", other_drive)
    fs.move({"from": "data/new/b.txt", "to": "far/b.txt"}, ctx)  # a file is copied, then the original removed
    assert (tmp_path / "far" / "b.txt").exists() and not (tree / "new" / "b.txt").exists()
    raises("InvalidArgument", fs.move, {"from": "archive", "to": "far/archive"}, ctx)
    monkeypatch.setattr(fs.os, "rename", real_rename)
    assert not [p for p in (tmp_path / "far").iterdir() if p.name.startswith(".ael-")]


def test_mkdir_is_idempotent(tmp_path):
    ctx = ctx_for(tmp_path)
    assert fs.mkdir({"path": "a/b/c"}, ctx) == {"path": "a/b/c", "created": True}
    assert fs.mkdir({"path": "a/b/c"}, ctx)["created"] is False
    (tmp_path / "f").write_text("x", encoding="utf-8", newline="")
    raises("Exists", fs.mkdir, {"path": "f"}, ctx)


def test_delete_dir_empty_recursive_and_idempotent(tmp_path, tree):
    ctx = ctx_for(tmp_path)
    (tree / "empty").mkdir()
    assert fs.delete_dir({"path": "data/empty"}, ctx)["deleted"] is True
    raises("NotEmpty", fs.delete_dir, {"path": "data/docs"}, ctx)
    raises("InvalidArgument", fs.delete_dir, {"path": "data/a.txt"}, ctx)
    out = fs.delete_dir({"path": "data/docs", "recursive": True}, ctx)
    assert out == {"path": "data/docs", "deleted": True, "files": 3, "folders": 2, "links": 0}
    assert not (tree / "docs").exists()
    assert fs.delete_dir({"path": "data/docs", "recursive": True}, ctx)["deleted"] is False
    if sys.platform == "win32":
        (tree / "ro").mkdir()
        (tree / "ro" / "f.txt").write_text("x", encoding="utf-8", newline="")
        os.chmod(tree / "ro" / "f.txt", stat.S_IREAD)
        assert fs.delete_dir({"path": "data/ro", "recursive": True}, ctx)["files"] == 1


def test_delete_dir_removes_links_and_never_what_they_point_to(tmp_path, tree):
    if not can_symlink(tmp_path):
        pytest.skip("symbolic links need privileges here")
    keep = tmp_path / "keep"
    (keep / "inner").mkdir(parents=True)
    (keep / "inner" / "precious.txt").write_text("keep me", encoding="utf-8", newline="")
    (tree / "docs" / "to-keep").symlink_to(keep, target_is_directory=True)
    (tree / "docs" / "file-link").symlink_to(keep / "inner" / "precious.txt")
    ctx = ctx_for(tmp_path)
    out = fs.delete_dir({"path": "data/docs", "recursive": True}, ctx)
    assert out["links"] == 2 and out["files"] == 3
    assert (keep / "inner" / "precious.txt").read_text(encoding="utf-8") == "keep me"
    (tree / "dirlink").symlink_to(keep, target_is_directory=True)
    assert fs.delete_dir({"path": "data/dirlink", "recursive": True}, ctx)["links"] == 1
    assert (keep / "inner" / "precious.txt").exists() and not os.path.lexists(tree / "dirlink")


@pytest.mark.skipif(sys.platform != "win32", reason="junctions are Windows's")
def test_delete_dir_removes_a_junction_and_not_its_target(tmp_path, tree):
    import _winapi

    keep = tmp_path / "keep"
    keep.mkdir()
    (keep / "precious.txt").write_text("keep me", encoding="utf-8", newline="")
    _winapi.CreateJunction(str(keep), str(tree / "docs" / "j"))
    out = fs.delete_dir({"path": "data/docs", "recursive": True}, ctx_for(tmp_path))
    assert out["links"] == 1 and (keep / "precious.txt").read_text(encoding="utf-8") == "keep me"


def test_delete_dir_never_deletes_home_or_a_folder_that_holds_it(tmp_path, monkeypatch):
    home = tmp_path / "users" / "me"
    home.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    ctx = ctx_for(tmp_path)
    for target in ("users/me", "users"):
        raises("PermissionDenied", fs.delete_dir, {"path": target, "recursive": True}, ctx)
    assert home.exists()
    assert fs._too_wide(os.path.abspath(os.sep))


def test_zip_and_unzip_round_trip(tmp_path, tree):
    ctx = ctx_for(tmp_path)
    out = fs.zip_files({"paths": ["data/docs", "data/a.txt"], "to": "out/pack.zip"}, ctx)
    assert out["files"] == 4 and out["path"] == "out/pack.zip"
    with zipfile.ZipFile(tmp_path / "out" / "pack.zip") as zf:
        assert sorted(zf.namelist()) == ["a.txt", "docs/2026/inv-1.pdf", "docs/2026/inv-2.PDF", "docs/report.md"]
    raises("Exists", fs.zip_files, {"paths": ["data/a.txt"], "to": "out/pack.zip"}, ctx)
    assert fs.zip_files({"paths": ["data/a.txt"], "to": "out/pack.zip", "overwrite": True}, ctx)["files"] == 1
    fs.zip_files({"paths": ["data/docs", "data/a.txt"], "to": "out/pack.zip", "overwrite": True}, ctx)
    got = fs.unzip({"path": "out/pack.zip", "to": "unpacked"}, ctx)
    assert got["files"] == 4 and got["skipped"] == []
    assert (tmp_path / "unpacked" / "docs" / "report.md").read_text(encoding="utf-8") == "# Report\nquarterly review\n"
    raises("Exists", fs.unzip, {"path": "out/pack.zip", "to": "unpacked"}, ctx)
    assert fs.unzip({"path": "out/pack.zip", "to": "unpacked", "overwrite": True}, ctx)["files"] == 4
    (tmp_path / "other").mkdir()
    (tmp_path / "other" / "a.txt").write_text("x", encoding="utf-8", newline="")
    raises("InvalidArgument", fs.zip_files, {"paths": ["data/a.txt", "other/a.txt"], "to": "two.zip"}, ctx)
    (tmp_path / "plain.txt").write_text("not a zip", encoding="utf-8", newline="")
    raises("InvalidArgument", fs.unzip, {"path": "plain.txt", "to": "x"}, ctx)


def test_an_archive_inside_the_folder_it_packs_is_left_out(tmp_path, tree):
    ctx = ctx_for(tmp_path)
    fs.zip_files({"paths": ["data"], "to": "data/self.zip"}, ctx)
    fs.zip_files({"paths": ["data"], "to": "data/self.zip", "overwrite": True}, ctx)
    with zipfile.ZipFile(tree / "self.zip") as zf:
        assert "data/self.zip" not in zf.namelist() and "data/.hidden/h.txt" in zf.namelist()


def test_unzip_skips_names_that_escape_links_and_files_outside_the_grant(tmp_path):
    bad = tmp_path / "bad.zip"
    with zipfile.ZipFile(bad, "w") as zf:
        zf.writestr("ok/fine.txt", "fine")
        for name in ("../escape.txt", "/abs.txt", "C:/drive.txt", "a/../../up.txt", "x\\..\\..\\back.txt",
                     "bad:name.txt"):
            zf.writestr(name, "evil")
        link = zipfile.ZipInfo("ok/link")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(link, "/etc/passwd")
        with pytest.warns(UserWarning, match="Duplicate name"):
            zf.writestr("ok/fine.txt", "second")  # the same name again
    ctx = ctx_for(tmp_path, write=["into"])
    out = fs.unzip({"path": "bad.zip", "to": "into"}, ctx)
    assert out["files"] == 1 and len(out["skipped"]) == 8
    assert (tmp_path / "into" / "ok" / "fine.txt").read_text(encoding="utf-8") == "fine"
    assert not (tmp_path / "into" / "ok" / "link").exists()
    for name in ("escape.txt", "abs.txt", "up.txt", "back.txt", "drive.txt"):
        assert not (tmp_path / name).exists() and not (tmp_path.parent / name).exists()
    assert sorted(p.name for p in (tmp_path / "into").rglob("*")) == ["fine.txt", "ok"]


def test_unzip_does_not_write_through_a_link_in_the_target(tmp_path):
    if not can_symlink(tmp_path):
        pytest.skip("symbolic links need privileges here")
    (tmp_path / "into").mkdir()
    (tmp_path / "elsewhere").mkdir()
    (tmp_path / "into" / "sub").symlink_to(tmp_path / "elsewhere", target_is_directory=True)
    with zipfile.ZipFile(tmp_path / "a.zip", "w") as zf:
        zf.writestr("sub/planted.txt", "x")
    out = fs.unzip({"path": "a.zip", "to": "into"}, ctx_for(tmp_path))
    assert out["files"] == 0 and "through a link" in out["skipped"][0]
    assert not (tmp_path / "elsewhere" / "planted.txt").exists()


def test_unzip_refuses_archives_over_the_limits(tmp_path, monkeypatch):
    with zipfile.ZipFile(tmp_path / "big.zip", "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("zeros.bin", b"\0" * 200_000)
        zf.writestr("b.txt", "b")
    ctx = ctx_for(tmp_path)
    monkeypatch.setattr(fs, "MAX_ARCHIVE_BYTES", 100_000)
    raises("TooLarge", fs.unzip, {"path": "big.zip", "to": "x"}, ctx)
    monkeypatch.setattr(fs, "MAX_ARCHIVE_BYTES", 10_000_000)
    monkeypatch.setattr(fs, "MAX_ARCHIVE_FILES", 1)
    raises("TooLarge", fs.unzip, {"path": "big.zip", "to": "x"}, ctx)
    (tmp_path / "two").mkdir()
    (tmp_path / "two" / "a").write_text("a", encoding="utf-8", newline="")
    (tmp_path / "two" / "b").write_text("b", encoding="utf-8", newline="")
    raises("TooLarge", fs.zip_files, {"paths": ["two"], "to": "y.zip"}, ctx)
    assert not (tmp_path / "x").exists() and not (tmp_path / "y.zip").exists()


def test_hash_diff_replace_text(tmp_path):
    ctx = ctx_for(tmp_path)
    (tmp_path / "f.bin").write_bytes(b"hello")
    assert fs.file_hash({"path": "f.bin"}, ctx)["hash"] == hashlib.sha256(b"hello").hexdigest()
    assert fs.file_hash({"path": "f.bin", "algorithm": "md5"}, ctx)["hash"] == hashlib.md5(b"hello").hexdigest()
    raises("InvalidArgument", fs.file_hash, {"path": "f.bin", "algorithm": "crc"}, ctx)
    (tmp_path / "v1.md").write_text("one\ntwo\nthree\n", encoding="utf-8", newline="")
    (tmp_path / "v2.md").write_text("one\n2\nthree\nfour", encoding="utf-8", newline="")
    d = fs.diff({"from": "v1.md", "to": "v2.md"}, ctx)
    assert d["changed"] and d["added"] == 2 and d["removed"] == 1 and "--- v1.md" in d["diff"]
    assert fs.diff({"from": "v1.md", "to": "v1.md"}, ctx) == {"diff": "", "changed": False, "added": 0, "removed": 0,
                                                             "truncated": False}
    (tmp_path / "page.html").write_bytes(b"<p>2025</p>\r\n<p>(c) 2025</p>\r\n")
    raises("Mismatch", fs.replace_text, {"path": "page.html", "old": "2025", "new": "2026", "count": 1}, ctx)
    assert (tmp_path / "page.html").read_bytes() == b"<p>2025</p>\r\n<p>(c) 2025</p>\r\n"
    assert fs.replace_text({"path": "page.html", "old": "2025", "new": "2026", "count": 2}, ctx)["replacements"] == 2
    assert (tmp_path / "page.html").read_bytes() == b"<p>2026</p>\r\n<p>(c) 2026</p>\r\n"  # CRLF kept
    assert fs.replace_text({"path": "page.html", "old": "absent", "new": "x"}, ctx)["replacements"] == 0
    raises("InvalidArgument", fs.replace_text, {"path": "page.html", "old": "", "new": "x"}, ctx)


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permission bits")
def test_replacing_text_keeps_a_script_runnable_and_new_files_get_the_usual_mode(tmp_path):
    ctx = ctx_for(tmp_path)
    script = tmp_path / "run.sh"
    script.write_text("echo old\n", encoding="utf-8", newline="")
    script.chmod(0o755)
    fs.replace_text({"path": "run.sh", "old": "old", "new": "new"}, ctx)
    assert stat.S_IMODE(script.stat().st_mode) == 0o755
    fs.write({"path": "new.txt", "content": "x"}, ctx)
    umask = os.umask(0)
    os.umask(umask)
    assert stat.S_IMODE((tmp_path / "new.txt").stat().st_mode) == 0o666 & ~umask


def test_disk_usage_and_duplicates(tmp_path, tree):
    ctx = ctx_for(tmp_path)
    du = fs.disk_usage({"path": "data"}, ctx)
    sizes = sum(p.stat().st_size for p in tree.rglob("*") if p.is_file())
    assert du["bytes"] == sizes and du["files"] == 7 and du["folders"] == 5 and not du["truncated"]
    assert fs.disk_usage({"path": "data", "limit": 2}, ctx)["truncated"]
    (tree / "copy-of-a.txt").write_bytes((tree / "a.txt").read_bytes())
    groups = fs.duplicates({"path": "data"}, ctx)
    assert [g["paths"] for g in groups] == [
        [os.path.join("data", "docs", "2026", "inv-1.pdf"), os.path.join("data", "docs", "2026", "inv-2.PDF")],
        [os.path.join("data", "a.txt"), os.path.join("data", "copy-of-a.txt")]]
    assert groups[0]["hash"] == hashlib.sha256((tree / "docs" / "2026" / "inv-1.pdf").read_bytes()).hexdigest()
    assert len(fs.duplicates({"path": "data", "min_size": 50}, ctx)) == 1


# ------------------------------------------------------------------ through the runtime


def run(src, tmp_path, policy):
    result = check_source(src, REG)
    assert result.ok, [(d.code, d.message) for d in result.diagnostics.errors]
    doc = lower(result, src)
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    return Runtime(doc, b, RunOptions(policy=policy, workdir=str(tmp_path))).run_sync(next(iter(doc["workflows"])), {})


def test_zip_checks_every_path_it_is_given_against_the_grant(tmp_path, tree):
    pol = Policy.from_dict({"permissions": {"filesystem.read": ["data"], "filesystem.write": ["out"]}}, str(tmp_path))
    ok = """workflow w { permissions { filesystem.read: ["data"], filesystem.write: ["out"] }
      step z { use filesystem.zip paths: ["data/a.txt", "data/docs"], to: "out/a.zip" } output { n = z.files } }"""
    assert run(ok, tmp_path, pol).outputs == {"n": 4}
    bad = ok.replace('"data/docs"', '"secret.txt"').replace('filesystem.read: ["data"]', 'filesystem.read: ["data", "secret.txt"]')
    r = run(bad, tmp_path, pol)
    assert r.error["type"] == "PermissionDenied" and "secret.txt" in r.error["message"]


def test_move_needs_delete_on_the_source(tmp_path, tree):
    pol = Policy.from_dict({"permissions": {"filesystem.write": ["data", "out"]}}, str(tmp_path))
    src = """workflow w { permissions { filesystem.write: ["data", "out"] }
      step m { use filesystem.move from: "data/a.txt", to: "out/a.txt" } output { t = m.to } }"""
    result = check_source(src, REG)
    assert [d.code for d in result.diagnostics.errors] == ["E0304"]
    assert "filesystem.delete" in result.diagnostics.errors[0].message
    granted = src.replace('filesystem.write: ["data", "out"] }', 'filesystem.write: ["out"], filesystem.delete: ["data"] }')
    pol = Policy.from_dict({"permissions": {"filesystem.write": ["out"], "filesystem.delete": ["data"]}}, str(tmp_path))
    r = run(granted, tmp_path, pol)
    assert r.ok and r.outputs == {"t": "out/a.txt"}  # a move is a write: it can be moved back, so no approval
    assert not (tree / "a.txt").exists() and (tmp_path / "out" / "a.txt").exists()
