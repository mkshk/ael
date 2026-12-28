"""D9 for projects a task creates, on the engine's side (decision 0023, item 1; ael.code.review keeps the copies).

The engine asks this, for each call of the coding tools:

- a **write** (`policy.CODE_WRITES`) whose every target lies in one of the run's new projects, outside its
  dependency, build and git folders, goes in without a click, unless a command of the run is executing or a
  process runs in or above that project (it might load what is written);
- a **command** (`policy.COMMAND_CAPABILITIES`), while any of the run's new projects holds changes nobody has
  reviewed, waits for the person whatever their allow rules say, and its approval shows those changes. A command
  can reach any file, so all the run's new projects count, wherever it runs. At execution, the projects must
  still be as approved (`check`): a write in between makes the approval stale, and the agent asks again;
- after a command ran, what it left is the new reviewed copy (`after`); after `code.new_project`, the project
  is recorded with AEL's template files as its first copy.
"""
from __future__ import annotations

import hashlib
import os

from ..policy import CODE_WRITES, COMMAND_CAPABILITIES
from ..runtime.errors import CapabilityError
from .review import Reviewed, TooLarge, walk

NEW_PROJECT = "code.new_project"


def _within(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


class CodeRule:
    def __init__(self, base: str | None, run_id: str, workdir: str):
        self.reviewed = Reviewed(base, run_id) if base else None
        self.workdir = workdir
        self.executing = 0  # commands of this run running now

    def _resolve(self, value) -> str | None:
        if not isinstance(value, str) or not value:
            return None
        path = os.path.expanduser(value)
        return os.path.realpath(path if os.path.isabs(path) else os.path.join(self.workdir, path))

    def _shown(self, real: str) -> str:
        rel = os.path.relpath(real, os.path.realpath(self.workdir))
        return real if rel.startswith("..") else rel.replace(os.sep, "/")

    def active(self) -> bool:
        return self.reviewed is not None and bool(self.reviewed.projects())

    def _running_in(self, root: str) -> bool:
        from .processes import PROCESSES

        return any(_within(p.cwd, root) or _within(root, p.cwd) for p in PROCESSES.live())

    def free(self, name: str, requirements: list[dict], args: dict) -> str | None:
        """The new project a write goes into without a click, or None."""
        if name not in CODE_WRITES or not self.active() or self.executing:
            return None
        targets = [self._resolve(args.get(req["target"])) for req in requirements
                   if req.get("scope") == "workspace.write" and req.get("target")]
        if name == "code.rename_symbol" and args.get("file"):
            targets.append(self._resolve(args["file"]))
        if not targets or any(t is None for t in targets):
            return None
        roots = {self.reviewed.free(t) for t in targets}
        if len(roots) != 1 or None in roots:
            return None
        root = roots.pop()
        return None if self._running_in(root) else root

    def changes(self) -> dict | None:
        """The unreviewed changes in all the run's new projects, for a command's approval; None without any."""
        if not self.active():
            return None
        files, diffs, cut, complete, projects = [], [], False, True, []
        for root in self.reviewed.projects():
            if not os.path.isdir(root):
                continue
            got = self.reviewed.changes(root)
            if not got["files"] and got["complete"]:
                continue
            shown = self._shown(root)
            projects.append(shown)
            # files under the project's own name when it is outside the run's folder: bakery/public/index.html
            label = os.path.basename(root) if os.path.isabs(shown) else shown
            prefix = "" if label == "." else label + "/"
            files += [{**f, "path": prefix + f["path"]} for f in got["files"]]
            diffs.append(got["diff"].replace("--- a/", f"--- a/{prefix}").replace("+++ b/", f"+++ b/{prefix}")
                         if prefix else got["diff"])
            cut = cut or got["truncated"]
            complete = complete and got["complete"]
        if not projects:
            return None
        return {"projects": projects, "files": files, "diff": "".join(diffs), "truncated": cut,
                "complete": complete, "digest": self.digest()}

    def digest(self) -> str:
        h = hashlib.sha256()
        for root in sorted(self.reviewed.projects() if self.reviewed else []):
            try:
                state = walk(root) if os.path.isdir(root) else {}
            except TooLarge:
                state = {"(too large)": (0, "")}
            for rel in sorted(state):
                h.update(f"{root}\0{rel}\0{state[rel][0]}\0{state[rel][1]}\n".encode("utf-8"))
        return h.hexdigest()

    def check(self, name: str, approved: dict | None) -> None:
        """Before a command runs: the projects are as the person approved them."""
        if name not in COMMAND_CAPABILITIES or not self.active() or not isinstance(approved, dict):
            return
        want = (approved.get("changes") or {}).get("digest") or approved.get("projects_digest")
        if want and want != self.digest():
            raise CapabilityError("files in the project changed after you approved this command, so it did not run; "
                                  "the agent will ask again with every change", type="ApprovalStale",
                                  retryable=False)

    def after(self, name: str, args: dict, result, free_root: str | None) -> None:
        """After a call succeeded."""
        if self.reviewed is None:
            return
        if name == NEW_PROJECT:
            parent = self._resolve(args.get("path") or ".")
            if parent and isinstance(args.get("name"), str):
                root = os.path.join(parent, args["name"])
                if os.path.isdir(root):
                    self.reviewed.add(root)
            return
        if not self.active():
            return
        if name in COMMAND_CAPABILITIES:
            for root in self.reviewed.projects():
                if os.path.isdir(root):
                    self.reviewed.accept(root)
            return
        if name in CODE_WRITES and free_root is None:  # approved one by one: those files are reviewed
            for key in ("path", "to"):
                target = self._resolve(args.get(key))
                root = self.reviewed.project_of(target) if target else None
                if root is not None:
                    self.reviewed.accept_files(root, [os.path.relpath(target, root).replace(os.sep, "/")])
