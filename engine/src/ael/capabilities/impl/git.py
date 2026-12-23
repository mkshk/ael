"""git for the coding agent: status, diff and commit, in the opened folder.

A repository's own config (`.git/config`) can make git run programs: an
fsmonitor hook, hooks, diff drivers, clean and smudge filters, a signing
program. A folder from an untrusted archive could carry one, and `git status`
would run it without anyone approving it. So every git call here:

- sets `core.fsmonitor=false`, an empty `core.hooksPath`, no commit signing,
  `--no-ext-diff` and `--no-textconv`, and ignores submodules;
- refuses a repository whose own config defines a filter, includes another
  file or moves the work tree elsewhere (git has no switch for those), and a
  `.git` file that points at a git folder outside the opened folder (other than
  a submodule's, inside the parent repository's `.git`). Use the terminal for
  such a repository.

The person's own git config (global and system) is theirs, and applies.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile

from ... import terminal
from ...runtime.errors import CapabilityError

OUTPUT = 3500
REFUSED = (re.compile(r"^filter\..+\.(clean|smudge|process)$"), re.compile(r"^include\.path$"),
           re.compile(r"^includeif\..+\.path$"), re.compile(r"^core\.worktree$"))


def _fail(message: str, kind: str = "GitFailed") -> CapabilityError:
    return CapabilityError(message, type=kind, retryable=False)


def _git() -> str:
    found = shutil.which("git")
    if found is None:
        raise _fail("git is not installed on this computer", "GitUnavailable")
    return found


def _within(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def _git_dir(start: str, workdir: str) -> str | None:
    """The repository's git folder for `start`, found without running git."""
    here = start if os.path.isdir(start) else os.path.dirname(start)
    while True:
        dot = os.path.join(here, ".git")
        if os.path.isdir(dot):
            return dot
        if os.path.isfile(dot):
            with open(dot, encoding="utf-8", errors="replace") as fh:
                line = fh.read(4096).strip()
            if not line.startswith("gitdir:"):
                return None
            target = os.path.realpath(os.path.join(here, line[len("gitdir:"):].strip()))
            parents = [p for p in _ancestors(workdir) if os.path.isdir(os.path.join(p, ".git"))]
            if not (_within(target, workdir) or any(_within(target, os.path.join(p, ".git")) for p in parents)):
                raise _fail("this folder's .git points at a git folder elsewhere on this computer; the agent "
                            "does not run git here (use the terminal)", "GitRefused")
            return target
        parent = os.path.dirname(here)
        if parent == here:
            return None
        here = parent


def _ancestors(path: str) -> list[str]:
    out = []
    while True:
        out.append(path)
        parent = os.path.dirname(path)
        if parent == path:
            return out
        path = parent


def _config_files(git_dir: str) -> list[str]:
    files = [os.path.join(git_dir, "config"), os.path.join(git_dir, "config.worktree")]
    common = os.path.join(git_dir, "commondir")
    if os.path.isfile(common):
        with open(common, encoding="utf-8", errors="replace") as fh:
            base = os.path.normpath(os.path.join(git_dir, fh.read().strip()))
        files += [os.path.join(base, "config"), os.path.join(base, "config.worktree")]
    return [f for f in files if os.path.isfile(f)]


def vet(git: str, git_dir: str) -> None:
    """Refuses a repository whose own config would run programs that no flag can turn off."""
    for path in _config_files(git_dir):
        # Reading a config file with --file runs nothing and does not follow includes.
        proc = subprocess.run([git, "config", "--file", path, "--list", "--name-only", "--null"],
                              capture_output=True, timeout=30, env=_env(), stdin=subprocess.DEVNULL)
        if proc.returncode != 0:
            raise _fail(f"git could not read {path}: {proc.stderr.decode('utf-8', 'replace').strip()[:300]}")
        for name in proc.stdout.decode("utf-8", "replace").split("\0"):
            if name and any(r.match(name.lower()) for r in REFUSED):
                raise _fail(f"this repository's own config sets {name}, which makes git run programs or read "
                            "other files; the agent does not run git here (use the terminal)", "GitRefused")


def _env() -> dict[str, str]:
    env = terminal.command_env(os.environ)
    env.update({"GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0"})
    return env


def _run(git: str, cwd: str, args: list[str], timeout: int = 120) -> str:
    with tempfile.TemporaryDirectory(prefix="ael-nohooks-") as hooks:
        argv = [git, "--no-pager", "-c", "core.fsmonitor=false", "-c", f"core.hooksPath={hooks}",
                "-c", "commit.gpgSign=false", "-c", "core.quotePath=false", *args]
        try:
            proc = subprocess.run(argv, cwd=cwd, capture_output=True, timeout=timeout, env=_env(),
                                  stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise _fail(f"git {args[0]} took longer than {timeout} s") from None
    if proc.returncode != 0:
        raise _fail(f"git {args[0]} failed: {proc.stderr.decode('utf-8', 'replace').strip()[-1000:]}")
    return proc.stdout.decode("utf-8", "replace")


def _repo(args: dict, ctx) -> tuple[str, str, str, str]:
    """(git, the folder to run in, the pathspec, the repository's top folder), after vetting the repository."""
    target = os.path.realpath(ctx.resolve(args.get("path") or "."))
    if not os.path.exists(target):
        raise _fail(f"{args.get('path')} does not exist", "NotFound")
    git = _git()
    git_dir = _git_dir(target, os.path.realpath(ctx.workdir))
    if git_dir is None:
        raise _fail(f"{args.get('path') or '.'} is not in a git repository", "NotARepository")
    vet(git, git_dir)
    cwd = target if os.path.isdir(target) else os.path.dirname(target)
    spec = "." if os.path.isdir(target) else os.path.basename(target)
    top = _run(git, cwd, ["rev-parse", "--show-toplevel"]).strip()
    return git, cwd, spec, os.path.realpath(top)


def _shown(ctx, real: str) -> str:
    rel = os.path.relpath(real, os.path.realpath(ctx.workdir))
    return rel.replace(os.sep, "/")


def status(args: dict, ctx) -> dict:
    git, cwd, spec, top = _repo(args, ctx)
    out = _run(git, cwd, ["status", "--porcelain=v1", "-z", "--branch", "--ignore-submodules=all",
                          "--untracked-files=normal", "--", spec])
    entries = out.split("\0")
    branch = ""
    changes = []
    i = 0
    while i < len(entries):
        item = entries[i]
        i += 1
        if not item:
            continue
        if item.startswith("## "):
            branch = item[3:].split("...")[0]
            continue
        code, path = item[:2], item[3:]
        if code[0] in "RC":  # a rename or copy: the next entry is the old path
            i += 1
        changes.append({"path": _shown(ctx, os.path.join(top, path)), "status": code.strip() or code})
    shown = changes[:200]
    return {"branch": branch, "changes": shown, "clean": not changes, "truncated": len(changes) > len(shown)}


def diff(args: dict, ctx) -> dict:
    git, cwd, spec, _ = _repo(args, ctx)
    argv = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"]
    if args.get("staged"):
        argv.append("--cached")
    text = _run(git, cwd, argv + ["--", spec])
    cut = len(text) > OUTPUT
    if cut:
        text = text[:OUTPUT] + f"\n[... {len(text) - OUTPUT} more characters: ask for one file's diff ...]"
    return {"diff": text, "truncated": cut}


def commit(args: dict, ctx) -> dict:
    message = args["message"]
    if not isinstance(message, str) or not message.strip():
        raise _fail("the commit message must not be empty", "InvalidArgument")
    git, cwd, spec, _ = _repo(args, ctx)
    _run(git, cwd, ["add", "--all", "--", spec])
    staged = _run(git, cwd, ["diff", "--cached", "--name-only", "--no-ext-diff", "-z"]).split("\0")
    staged = [s for s in staged if s]
    if not staged:
        raise _fail("there is nothing to commit", "NothingToCommit")
    _run(git, cwd, ["commit", "--quiet", "--no-verify", "-m", message])
    sha = _run(git, cwd, ["rev-parse", "HEAD"]).strip()
    return {"commit": sha, "message": message, "files": len(staged)}
