"""The data root of `ael serve`: one folder per profile.

    <data-dir>/profiles/<name>/
        ael.toml          the profile's policy; created deny-all when missing. Relative paths in it are
                          relative to this folder, as for any policy file.
        runs.sqlite3      the run store (unless --store names another)
        work/             the working directory of runs that name none
        runs/<id>.json    how each run was launched (mode, mocks, who started it), so it can be resumed
        tools/            saved tools: <name>.ael and <name>.json (see ael.tools)
        packs/<id>/       installed packs, each exactly as its manifest lists it (see ael.packs)
        .ael/mcp/         synced MCP manifests (`ael mcp sync --policy <profile>/ael.toml`)

Folders are created owner-only. The desktop app passes the platform's data folder as --data-dir
(see docs/plan/DESKTOP_PLAN.md, section 5.3).
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path

from ..policy import POLICY_FILE, Policy

PROFILE_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
RUN_ID = re.compile(r"[0-9a-f]{12}")

POLICY_TEMPLATE = """\
# The policy for this AEL profile. It is written by you, never by a workflow.
# As it stands it grants nothing, so only workflows that need no permission can run.
# Relative paths are relative to this file's folder. See the engine's docs/SECURITY.md.
#
# [permissions]
# "filesystem.read"  = ["./work"]
# "filesystem.write" = ["./work/out"]
#
# [approvals]
# effects = ["irreversible", "external"]   # the default
"""


class ProfileError(Exception):
    pass


def write_private(path: Path, text: str) -> None:
    """Write a file atomically, owner-only (on POSIX), replacing any old one."""
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


@dataclass(frozen=True)
class Profile:
    name: str
    root: Path

    @classmethod
    def open(cls, data_dir: str | Path, name: str = "default") -> "Profile":
        if not PROFILE_NAME.fullmatch(name):
            raise ProfileError(f"invalid profile name {name!r}: use 1-64 letters, digits, '-' or '_'")
        root = Path(data_dir).expanduser().resolve() / "profiles" / name
        for folder in (root, root / "work", root / "runs", root / "tools"):
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        profile = cls(name, root)
        if not profile.policy_path.exists():
            write_private(profile.policy_path, POLICY_TEMPLATE)
        return profile

    @property
    def policy_path(self) -> Path:
        return self.root / POLICY_FILE

    @property
    def store_url(self) -> str:
        return "sqlite:///" + str(self.root / "runs.sqlite3")

    @property
    def workdir(self) -> Path:
        return self.root / "work"

    @property
    def tools_dir(self) -> Path:
        return self.root / "tools"

    @property
    def packs_dir(self) -> Path:
        return self.root / "packs"

    def policy(self) -> Policy:
        return Policy.load(self.policy_path)

    # ---------------------------------------------------------------- launch specs
    def spec_path(self, run_id: str) -> Path:
        if not RUN_ID.fullmatch(run_id):
            raise ProfileError(f"invalid run id {run_id!r}")
        return self.root / "runs" / f"{run_id}.json"

    def save_spec(self, run_id: str, spec: dict) -> None:
        write_private(self.spec_path(run_id), json.dumps(spec, ensure_ascii=False))

    def load_spec(self, run_id: str) -> dict | None:
        """How a run was launched, or None for a run this server did not start (e.g. `ael run --store`)."""
        try:
            return json.loads(self.spec_path(run_id).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, ProfileError):
            return None
