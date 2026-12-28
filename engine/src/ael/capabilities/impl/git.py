"""git for the coding agent: status, diff and commit, in the opened folder.

A repository's own config (`.git/config`) can make git run programs: an
fsmonitor hook, hooks, diff drivers, clean and smudge filters, a signing
program. A folder from an untrusted archive could carry one, and `git status`
would run it without anyone approving it. So every git call here:

- sets `core.fsmonitor=false`, an empty `core.hooksPath`, no commit signing,
  `--no-ext-diff` and `--no-textconv`, and ignores submodules;
- refuses a repository whose own config defines a filter or a merge driver,
  includes another file or moves the work tree elsewhere (git has no switch for
  those), and a `.git` file that points at a git folder outside the opened
  folder (other than a submodule's, inside the parent repository's `.git`). Use
  the terminal for such a repository;
- for what talks to a remote (`git.push`, `git.pull`), refuses as well a
  repository whose own config names a program for that: `core.sshCommand`,
  `core.gitProxy`, `core.askPass`, a credential helper, `remote.*.uploadpack`
  or `receivepack`. Only https, ssh and git remotes are used (`protocol.allow`).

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
           re.compile(r"^includeif\..+\.path$"), re.compile(r"^core\.worktree$"),
           re.compile(r"^merge\..+\.driver$"))
REFUSED_NETWORK = (re.compile(r"^core\.(sshcommand|gitproxy|askpass)$"), re.compile(r"^credential\.(.+\.)?helper$"),
                   re.compile(r"^remote\..+\.(uploadpack|receivepack)$"))
NETWORK = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always",
           "-c", "protocol.git.allow=always", "-c", "submodule.recurse=false"]
REV = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_./~^@{}+-]{0,199}$")
NAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_./+-]{0,199}$")
LOG_LIMIT = 200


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


def vet(git: str, git_dir: str, network: bool = False) -> None:
    """Refuses a repository whose own config would run programs that no flag can turn off (and, for `network`,
    programs that talking to a remote would run)."""
    refused = REFUSED + (REFUSED_NETWORK if network else ())
    for path in _config_files(git_dir):
        # Reading a config file with --file runs nothing and does not follow includes.
        proc = subprocess.run([git, "config", "--file", path, "--list", "--name-only", "--null"],
                              capture_output=True, timeout=30, env=_env(), stdin=subprocess.DEVNULL)
        if proc.returncode != 0:
            raise _fail(f"git could not read {path}: {proc.stderr.decode('utf-8', 'replace').strip()[:300]}")
        for name in proc.stdout.decode("utf-8", "replace").split("\0"):
            if name and any(r.match(name.lower()) for r in refused):
                raise _fail(f"this repository's own config sets {name}, which makes git run programs or read "
                            "other files; the agent does not run git here (use the terminal)", "GitRefused")


def _env() -> dict[str, str]:
    env = terminal.command_env(os.environ)
    env.update({"GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0"})
    return env


def _run(git: str, cwd: str, args: list[str], timeout: int = 120, network: bool = False) -> str:
    with tempfile.TemporaryDirectory(prefix="ael-nohooks-") as hooks:
        argv = [git, "--no-pager", "-c", "core.fsmonitor=false", "-c", f"core.hooksPath={hooks}",
                "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-c", "push.gpgSign=false",
                "-c", "log.showSignature=false", "-c", "core.quotePath=false",
                *(NETWORK if network else []), *args]
        try:
            proc = subprocess.run(argv, cwd=cwd, capture_output=True, timeout=timeout, env=_env(),
                                  stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise _fail(f"git {args[0]} took longer than {timeout} s") from None
    if proc.returncode != 0:
        raise _fail(f"git {args[0]} failed: {proc.stderr.decode('utf-8', 'replace').strip()[-1000:]}")
    return proc.stdout.decode("utf-8", "replace")


def _repo(args: dict, ctx, network: bool = False) -> tuple[str, str, str, str]:
    """(git, the folder to run in, the pathspec, the repository's top folder), after vetting the repository."""
    target = os.path.realpath(ctx.resolve(args.get("path") or "."))
    if not os.path.exists(target):
        raise _fail(f"{args.get('path')} does not exist", "NotFound")
    git = _git()
    git_dir = _git_dir(target, os.path.realpath(ctx.workdir))
    if git_dir is None:
        raise _fail(f"{args.get('path') or '.'} is not in a git repository", "NotARepository")
    vet(git, git_dir, network)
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


# ---- history ------------------------------------------------------------------------------

def _rev(value, what: str = "rev") -> str:
    text = str(value or "HEAD")
    if not REV.match(text) or ".." in text:
        raise _fail(f"{what} {text!r} is not a commit, branch or tag name", "InvalidArgument")
    return text


def _name(value, what: str) -> str:
    text = str(value or "")
    if not NAME.match(text) or ".." in text or text.endswith((".lock", "/", ".")) or "//" in text:
        raise _fail(f"{what} {text!r} is not a valid name", "InvalidArgument")
    return text


def log(args: dict, ctx) -> list[dict]:
    git, cwd, spec, _ = _repo(args, ctx)
    limit = max(1, min(int(args.get("limit") or 20), LOG_LIMIT))
    try:
        out = _run(git, cwd, ["log", "--no-color", f"-n{limit}", "--format=%H%x1f%an%x1f%aI%x1f%s%x1e", "--", spec])
    except CapabilityError as exc:
        if "does not have any commits" in exc.message:
            return []
        raise
    entries = []
    for record in out.split("\x1e"):
        parts = record.strip("\n").split("\x1f")
        if len(parts) == 4:
            entries.append({"commit": parts[0], "author": parts[1], "date": parts[2], "message": parts[3][:300]})
    return entries


def show(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx)
    rev = _rev(args.get("rev"))
    text = _run(git, cwd, ["show", "--no-ext-diff", "--no-textconv", "--no-color", "--stat", "--patch",
                           "--format=commit %H%nAuthor: %an%nDate:   %aI%n%n%B", rev, "--"])
    cut = len(text) > OUTPUT * 2
    if cut:
        text = text[:OUTPUT * 2] + f"\n[... {len(text) - OUTPUT * 2} more characters ...]"
    return {"rev": rev, "text": text, "truncated": cut}


def blame(args: dict, ctx) -> list[dict]:
    git, cwd, spec, _ = _repo(args, ctx)
    target = os.path.realpath(ctx.resolve(args["path"]))
    if not os.path.isfile(target):
        raise _fail(f"{args['path']} is not a file", "NotFound")
    start = max(1, int(args.get("start_line") or 1))
    end = max(start, int(args.get("end_line") or start + 99))
    end = min(end, start + 499)
    out = _run(git, cwd, ["blame", "--no-textconv", "--porcelain", f"-L{start},{end}", "--", spec])
    lines, info, current = [], {}, None
    for raw in out.splitlines():
        if raw.startswith("\t"):
            if current:
                c = info.get(current["commit"], {})
                lines.append({"line": current["line"], "commit": current["commit"][:12], "author": c.get("author", ""),
                              "date": c.get("date", ""), "summary": c.get("summary", "")[:120], "text": raw[1:][:300]})
            continue
        parts = raw.split(" ")
        if len(parts) >= 3 and len(parts[0]) == 40 and all(ch in "0123456789abcdef" for ch in parts[0]):
            current = {"commit": parts[0], "line": int(parts[2])}
            info.setdefault(parts[0], {})
        elif current and raw.startswith("author "):
            info[current["commit"]]["author"] = raw[7:]
        elif current and raw.startswith("author-time "):
            import datetime

            info[current["commit"]]["date"] = datetime.datetime.fromtimestamp(
                int(raw[12:]), datetime.timezone.utc).strftime("%Y-%m-%d")
        elif current and raw.startswith("summary "):
            info[current["commit"]]["summary"] = raw[8:]
    return lines


# ---- branches -----------------------------------------------------------------------------

def branches(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx)
    out = _run(git, cwd, ["branch", "--list", "--no-color",
                          "--format=%(HEAD)%09%(refname:short)%09%(objectname:short)%09%(upstream:short)"])
    items, current = [], ""
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) < 4:
            continue
        if parts[0] == "*":
            current = parts[1]
        items.append({"name": parts[1], "current": parts[0] == "*", "commit": parts[2], "upstream": parts[3]})
    if not current:
        current = _run(git, cwd, ["symbolic-ref", "--short", "-q", "HEAD"]).strip() if items == [] else current
    return {"current": current, "branches": items}


def checkout(args: dict, ctx) -> dict:
    git, cwd, _, top = _repo(args, ctx)
    branch = _name(args.get("branch"), "branch")
    if args.get("create"):
        start = [_rev(args["from"], "from")] if args.get("from") else []
        _run(git, cwd, ["switch", "--no-guess", "-c", branch, *start])
    else:
        _run(git, cwd, ["switch", "--no-guess", branch])
    return {"branch": branch, "created": bool(args.get("create")),
            "commit": _run(git, cwd, ["rev-parse", "HEAD"]).strip() if _has_commits(git, cwd) else ""}


def _has_commits(git: str, cwd: str) -> bool:
    try:
        _run(git, cwd, ["rev-parse", "--verify", "-q", "HEAD"])
        return True
    except CapabilityError:
        return False


def stash(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx)
    action = args.get("action") or "list"
    if action == "push":
        message = str(args.get("message") or "stashed by AEL")[:200]
        out = _run(git, cwd, ["stash", "push", "--include-untracked", "-m", message])
    elif action == "pop":
        out = _run(git, cwd, ["stash", "pop"])
    elif action == "list":
        out = _run(git, cwd, ["stash", "list", "--no-color"])
    else:
        raise _fail("action is push, pop or list", "InvalidArgument")
    return {"action": action, "output": out.strip()[:OUTPUT]}


def init(args: dict, ctx) -> dict:
    target = os.path.realpath(ctx.resolve(args.get("path") or "."))
    if not os.path.isdir(target):
        raise _fail(f"{args.get('path')} is not a folder", "NotFound")
    git = _git()
    if _git_dir(target, os.path.realpath(ctx.workdir)) is not None and os.path.exists(os.path.join(target, ".git")):
        raise _fail(f"{args.get('path') or '.'} is a git repository already", "AlreadyExists")
    branch = _name(args.get("branch") or "main", "branch")
    _run(git, target, ["init", "--quiet", f"--initial-branch={branch}"])
    return {"path": _shown(ctx, target), "branch": branch}


# ---- remotes ------------------------------------------------------------------------------

URL = re.compile(r"^(https://|ssh://|git@)[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+$")


def clone(args: dict, ctx) -> dict:
    url = str(args.get("url") or "")
    if not URL.match(url) or " " in url:
        raise _fail("url must be an https:// (or ssh) address of a repository", "InvalidArgument")
    if "linkedin.com" in url.lower():
        raise _fail("AEL does not automate anything on LinkedIn", "Refused")
    parent = os.path.realpath(ctx.resolve(args.get("path") or "."))
    if not os.path.isdir(parent):
        raise _fail(f"{args.get('path')} is not a folder", "NotFound")
    name = args.get("name") or re.sub(r"\.git$", "", url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1])
    name = _name(name, "name")
    if "/" in name:
        raise _fail("name must be a folder name, without /", "InvalidArgument")
    dest = os.path.join(parent, name)
    if os.path.lexists(dest):
        raise _fail(f"{name} already exists in {args.get('path') or '.'}", "AlreadyExists")
    ctx.require("workspace.write", dest)
    git = _git()
    argv = ["clone", "--quiet", "--no-recurse-submodules", "--origin", "origin"]
    if args.get("depth"):
        argv.append(f"--depth={max(1, min(int(args['depth']), 100000))}")
    if args.get("branch"):
        argv += ["--branch", _name(args["branch"], "branch")]
    _run(git, parent, argv + ["--", url, name], timeout=900, network=True)
    head = _run(git, dest, ["rev-parse", "HEAD"]).strip() if _has_commits(git, dest) else ""
    return {"path": _shown(ctx, dest), "url": url, "commit": head}


def push(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx, network=True)
    remote = _name(args.get("remote") or "origin", "remote")
    branch = _name(args.get("branch"), "branch") if args.get("branch") else \
        _run(git, cwd, ["symbolic-ref", "--short", "HEAD"]).strip()
    out = _run(git, cwd, ["push", "--porcelain", "--no-verify", remote, f"{branch}:{branch}"], timeout=600, network=True)
    return {"remote": remote, "branch": branch, "output": out.strip()[:OUTPUT]}


def push_preview(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx, network=True)
    remote = _name(args.get("remote") or "origin", "remote")
    branch = _name(args.get("branch"), "branch") if args.get("branch") else \
        _run(git, cwd, ["symbolic-ref", "--short", "HEAD"]).strip()
    url = _run(git, cwd, ["remote", "get-url", "--push", remote]).strip()
    try:
        commits = _run(git, cwd, ["log", "--no-color", "--format=%h %s", f"{remote}/{branch}..{branch}", "--"])
    except CapabilityError:
        commits = _run(git, cwd, ["log", "--no-color", "-n20", "--format=%h %s", branch, "--"])
    return {"kind": "push", "remote": remote, "url": url, "branch": branch,
            "commits": [c for c in commits.splitlines() if c][:50]}


def pull(args: dict, ctx) -> dict:
    git, cwd, _, _ = _repo(args, ctx, network=True)
    remote = _name(args.get("remote") or "origin", "remote")
    argv = ["pull", "--ff-only", "--no-rebase", "--no-recurse-submodules", remote]
    if args.get("branch"):
        argv.append(_name(args["branch"], "branch"))
    out = _run(git, cwd, argv, timeout=600, network=True)
    return {"remote": remote, "output": out.strip()[:OUTPUT],
            "commit": _run(git, cwd, ["rev-parse", "HEAD"]).strip() if _has_commits(git, cwd) else ""}
