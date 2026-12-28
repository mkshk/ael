"""The git tools added in M14 (log, show, blame, branches, checkout, stash, init, clone, push, pull) and what they
refuse: names that would be options, addresses other than https and ssh, other transports, repository config that
would run programs when talking to a remote, and anything on LinkedIn."""
import shutil
import subprocess

import pytest

from ael.capabilities.impl import git as git_impl
from ael.permissions import PermissionSet
from ael.policy import WORKSPACE_SCOPES
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed here")


def git(cwd, *args):
    return subprocess.run(["git", "-c", "init.defaultBranch=main", *args], cwd=cwd, check=True,
                          capture_output=True, text=True).stdout


def ctx_for(root):
    perms = PermissionSet.from_values({s: [str(root)] for s in WORKSPACE_SCOPES}, str(root))
    return CallContext("run", "node", "cap", 1, permissions=perms, workdir=str(root))


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.name", "Ada")
    git(root, "config", "user.email", "ada@localhost")
    (root / "app.py").write_text("one\ntwo\n")
    git(root, "add", "app.py")
    git(root, "commit", "-qm", "First")
    (root / "app.py").write_text("one\ntwo\nthree\n")
    git(root, "commit", "-qam", "Add three")
    return root


def test_log_show_and_blame(repo):
    ctx = ctx_for(repo)
    entries = git_impl.log({}, ctx)
    assert [e["message"] for e in entries] == ["Add three", "First"] and entries[0]["author"] == "Ada"
    assert len(git_impl.log({"limit": 1}, ctx)) == 1
    shown = git_impl.show({"rev": entries[1]["commit"]}, ctx)
    assert "First" in shown["text"] and "+one" in shown["text"]
    assert "Add three" in git_impl.show({}, ctx)["text"]  # HEAD
    lines = git_impl.blame({"path": "app.py"}, ctx)
    assert [(b["line"], b["summary"], b["text"]) for b in lines] == [(1, "First", "one"), (2, "First", "two"),
                                                                     (3, "Add three", "three")]
    assert [b["line"] for b in git_impl.blame({"path": "app.py", "start_line": 2, "end_line": 2}, ctx)] == [2]


@pytest.mark.parametrize("rev", ["--output=/tmp/x", "-p", "a..b", "HEAD;id", "x y", ""])
def test_a_revision_that_is_not_a_name_is_refused(repo, rev):
    with pytest.raises(CapabilityError) as e:
        git_impl.show({"rev": rev or "-"}, ctx_for(repo))
    assert e.value.type == "InvalidArgument"


def test_branches_checkout_and_stash(repo):
    ctx = ctx_for(repo)
    assert git_impl.branches({}, ctx)["current"] == "main"
    made = git_impl.checkout({"branch": "feature/x", "create": True}, ctx)
    assert made["created"] and made["commit"]
    got = git_impl.branches({}, ctx)
    assert got["current"] == "feature/x" and {b["name"] for b in got["branches"]} == {"main", "feature/x"}
    (repo / "app.py").write_text("changed\n")
    (repo / "new.txt").write_text("untracked\n")
    git_impl.stash({"action": "push", "message": "wip"}, ctx)
    assert (repo / "app.py").read_text() == "one\ntwo\nthree\n" and not (repo / "new.txt").exists()
    assert "wip" in git_impl.stash({}, ctx)["output"]
    git_impl.stash({"action": "pop"}, ctx)
    assert (repo / "app.py").read_text() == "changed\n" and (repo / "new.txt").exists()
    with pytest.raises(CapabilityError, match="push, pop or list"):
        git_impl.stash({"action": "drop"}, ctx)
    with pytest.raises(CapabilityError):
        git_impl.checkout({"branch": "--orphan"}, ctx)
    with pytest.raises(CapabilityError, match="failed"):
        git_impl.checkout({"branch": "no-such-branch"}, ctx)  # --no-guess: no remote branch is made up


def test_init_makes_a_repository_once(tmp_path):
    folder = tmp_path / "new"
    folder.mkdir()
    ctx = ctx_for(folder)
    assert git_impl.init({}, ctx) == {"path": ".", "branch": "main"}
    assert (folder / ".git").is_dir() and git_impl.log({}, ctx) == []
    with pytest.raises(CapabilityError, match="already"):
        git_impl.init({}, ctx)


@pytest.mark.parametrize("url", ["/tmp/repo", "file:///tmp/repo", "http://example.com/r.git",
                                 "ext::sh -c id", "https://example.com/r.git --upload-pack=id",
                                 "-uhttps://example.com", "git://example.com/r.git"])
def test_clone_takes_only_https_and_ssh_addresses(tmp_path, url):
    with pytest.raises(CapabilityError) as e:
        git_impl.clone({"url": url}, ctx_for(tmp_path))
    assert e.value.type == "InvalidArgument"


def test_clone_refuses_linkedin(tmp_path):
    with pytest.raises(CapabilityError) as e:
        git_impl.clone({"url": "https://www.linkedin.com/x.git"}, ctx_for(tmp_path))
    assert e.value.type == "Refused"


@pytest.fixture
def remote(repo, tmp_path):
    bare = tmp_path / "remote.git"
    git(tmp_path, "init", "-q", "--bare", str(bare))
    git(repo, "remote", "add", "origin", str(bare))
    return bare


def test_push_and_pull_use_only_https_and_ssh_transports(repo, remote):
    ctx = ctx_for(repo)
    preview = git_impl.push_preview({}, ctx)
    assert preview["kind"] == "push" and preview["branch"] == "main" and preview["url"] == str(remote)
    assert [c.split(" ", 1)[1] for c in preview["commits"]] == ["Add three", "First"]
    for fn in (git_impl.push, git_impl.pull):
        with pytest.raises(CapabilityError) as e:
            fn({}, ctx)
        assert "not allowed" in e.value.message  # protocol.allow=never: the local transport is not one of them
    assert git(remote, "branch", "--list") == ""  # nothing was pushed


@pytest.mark.parametrize("setting", ["core.sshCommand", "core.gitProxy", "core.askPass", "credential.helper",
                                     "credential.https://example.com.helper", "remote.origin.uploadpack",
                                     "remote.origin.receivepack"])
def test_config_that_runs_programs_on_a_remote_stops_push_and_pull_only(repo, remote, setting):
    git(repo, "config", setting, "sh -c id")
    ctx = ctx_for(repo)
    for fn in (git_impl.push, git_impl.pull, git_impl.push_preview):
        with pytest.raises(CapabilityError) as e:
            fn({}, ctx)
        assert e.value.type == "GitRefused"
    assert git_impl.log({}, ctx)  # local reading still works


def test_a_merge_driver_in_the_config_is_refused_for_everything(repo):
    git(repo, "config", "merge.ours.driver", "sh -c id")
    with pytest.raises(CapabilityError) as e:
        git_impl.log({}, ctx_for(repo))
    assert e.value.type == "GitRefused"
