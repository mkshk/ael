"""Links in AEL's own folders (ael.fslinks): a symbolic link or a Windows junction is never followed by the
backup, the tool library or a pack read. `Path.is_symlink()` misses a junction; these checks do not."""
import os
import sys
from pathlib import Path

import pytest

from ael import fslinks
from ael.backup import _profile_files
from ael.packs import PackError, read_folder
from ael.tools import ToolLibrary

needs_symlinks = pytest.mark.skipif(sys.platform == "win32", reason="symbolic links need privileges on Windows")


def junction(link: Path, target: Path) -> None:
    import _winapi  # Windows only: CPython's own tests make junctions this way

    _winapi.CreateJunction(str(target), str(link))


@needs_symlinks
def test_a_symbolic_link_is_a_link_whatever_it_points_to(tmp_path):
    (tmp_path / "dir").mkdir()
    (tmp_path / "file").write_text("x", encoding="utf-8")
    for name, target in [("to-dir", "dir"), ("to-file", "file"), ("dangling", "missing")]:
        (tmp_path / name).symlink_to(tmp_path / target)
        assert fslinks.is_link(tmp_path / name)
    assert not fslinks.is_link(tmp_path / "dir")
    assert not fslinks.is_link(tmp_path / "file")
    assert not fslinks.is_link(tmp_path / "missing")
    assert not fslinks.is_link("bad\0path")


def test_a_junction_is_a_link_where_is_symlink_says_it_is_not(monkeypatch, tmp_path):
    # Windows's lstat of a junction: a folder, with the mount point reparse tag
    real = os.lstat

    class Junction:
        def __init__(self, st):
            self.st_mode = st.st_mode
            self.st_reparse_tag = fslinks.IO_REPARSE_TAG_MOUNT_POINT

    (tmp_path / "j").mkdir()
    monkeypatch.setattr(fslinks.os, "lstat", lambda p: Junction(real(p)) if Path(p).name == "j" else real(p))
    assert fslinks.is_link(tmp_path / "j")
    assert fslinks.has_link(tmp_path, tmp_path / "j" / "inside.ael")
    assert not fslinks.has_link(tmp_path, tmp_path / "other" / "inside.ael")


@pytest.mark.skipif(sys.platform != "win32", reason="junctions are Windows's")
def test_a_real_junction_is_not_followed_by_the_backup_the_library_or_a_pack(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "private.txt").write_text("not the profile's", encoding="utf-8")
    (outside / "x.ael").write_text("workflow x() {}\n", encoding="utf-8")
    profile = tmp_path / "profile"
    (profile / "tools").mkdir(parents=True)
    (profile / "notes.txt").write_text("the profile's", encoding="utf-8")
    junction(profile / "linked", outside)
    assert fslinks.is_link(profile / "linked")

    skipped: list[str] = []
    names = [name for name, _ in _profile_files(profile, skipped)]
    assert names == ["profile/notes.txt"]
    assert skipped == ["linked (a link)"]

    library = ToolLibrary(profile / "linked")
    assert library.names() == []
    assert library.read("x") is None

    pack = tmp_path / "pack"
    pack.mkdir()
    (pack / "manifest.json").write_text("{}", encoding="utf-8")
    junction(pack / "linked", outside)
    with pytest.raises(PackError, match="is a link"):
        read_folder(pack)
