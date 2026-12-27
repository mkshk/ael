"""Links in AEL's own folders: a symbolic link, or on Windows a junction.

AEL never follows a link it finds in a folder it walks, copies, archives or deletes (a profile, the tool
library, a pack, a backup). `Path.is_symlink()` and `os.path.islink()` are False for a Windows junction,
and `os.walk(followlinks=False)` goes into one, so these checks use the reparse tag as `shutil.rmtree`
does. Grants are a separate matter: permissions resolve paths with `os.path.realpath`, which follows both.
"""
from __future__ import annotations

import os
import stat
from pathlib import Path

# A junction's reparse tag (winnt.h); the stat module has it only on Windows.
IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003


def is_link(path: str | os.PathLike[str]) -> bool:
    """True for a symbolic link (to a file or folder) or a Windows junction, whether or not its target
    exists. False for anything else, and for a path that is not there."""
    try:
        st = os.lstat(path)
    except (OSError, ValueError):
        return False
    return stat.S_ISLNK(st.st_mode) or getattr(st, "st_reparse_tag", 0) == IO_REPARSE_TAG_MOUNT_POINT


def has_link(root: Path, path: Path) -> bool:
    """True if `root` or any folder or file from it down to `path` (inside `root`) is a link."""
    if is_link(root):
        return True
    current = root
    for part in path.relative_to(root).parts:
        current = current / part
        if is_link(current):
            return True
    return False
