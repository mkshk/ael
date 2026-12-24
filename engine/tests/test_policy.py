import os

import pytest

from ael.permissions import PermissionSet, normalize, within
from ael.policy import Policy, PolicyError


def test_load_policy_relative_to_its_file(tmp_path):
    (tmp_path / "ael.toml").write_text("""
[permissions]
"filesystem.read" = ["data", "~/docs"]
"mail.send" = ["me@example.com"]
[approvals]
effects = ["irreversible"]
capabilities = ["filesystem.write"]
[limits]
max_workers = 2
timeout = "10m"
[resources]
gpu = 2
""")
    p = Policy.find(tmp_path)
    assert p.permissions.grants["filesystem.read"] == sorted([os.path.realpath(tmp_path / "data"),
                                                              os.path.realpath(os.path.expanduser("~/docs"))])
    assert p.permissions.grants["mail.send"] == ["me@example.com"]
    assert p.needs_approval("filesystem.delete", "irreversible") and p.needs_approval("filesystem.write", "write")
    assert not p.needs_approval("filesystem.copy", "write")
    assert (p.max_workers, p.timeout_ms, p.resources["gpu"]) == (2, 600_000, 2)


def test_find_does_not_search_parents(tmp_path):
    (tmp_path / "ael.toml").write_text('[permissions]\n"filesystem.read" = ["/"]\n')
    child = tmp_path / "child"
    child.mkdir()
    assert Policy.find(child).permissions.grants == {}
    assert Policy.find(child).source is None


@pytest.mark.parametrize("text,message", [
    ("[nope]\n", "unknown sections"),
    ('[permissions]\n"filesystem.read" = "data"\n', "list of strings"),
    ('[approvals]\neffects = ["sometimes"]\n', "approvals.effects"),
    ("[limits]\nmax_workers = 0\n", "positive"),
    ('[limits]\ntimeout = "soon"\n', "duration"),
    ("[limits]\nspeed = 1\n", "unknown [limits]"),
    ("[[[", "invalid TOML"),
])
def test_policy_errors(tmp_path, text, message):
    f = tmp_path / "p.toml"
    f.write_text(text)
    with pytest.raises(PolicyError) as exc:
        Policy.load(f)
    assert message in str(exc.value)


def test_default_policy_denies_everything():
    p = Policy.deny_all()
    assert not p.permissions.has("filesystem.read")
    assert p.needs_approval("filesystem.delete", "irreversible")


def test_within_and_normalize(tmp_path):
    # within() compares normalised absolute paths (on Windows: drive letter and backslashes)
    p = os.path.abspath
    assert within(p("/a/b"), p("/a")) and within(p("/a"), p("/a")) and not within(p("/ab"), p("/a"))
    assert within(p("/x"), os.sep) and within(p("/x"), p("/"))
    assert normalize("x/../y", "/base") == os.path.realpath("/base/y")


def test_permission_set_allows_and_resolves_symlinks(tmp_path):
    granted = tmp_path / "granted"
    granted.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_text("s")
    (granted / "link").symlink_to(secret)
    ps = PermissionSet.from_values({"filesystem.read": ["granted"], "x.y": ["a"]}, str(tmp_path))
    base = str(tmp_path)
    assert ps.allows("filesystem.read", "granted/file.txt", base)
    assert not ps.allows("filesystem.read", "granted/../secret.txt", base)
    assert not ps.allows("filesystem.read", "granted/link", base)  # the symlink leads outside
    assert ps.allows("x.y", "a", base) and not ps.allows("x.y", "b", base)
    assert not ps.allows("filesystem.write", "granted/f", base)
    assert ps.allows("filesystem.read", None, base)


def test_intersection_only_narrows():
    p = os.path.abspath  # grants hold normalised absolute paths
    a = PermissionSet({"filesystem.read": [p("/data")], "filesystem.write": [p("/out")], "x.y": ["*"]})
    b = PermissionSet({"filesystem.read": [p("/data/docs"), p("/etc")], "filesystem.write": [p("/")], "x.y": ["k"]})
    both = a.intersect(b)
    assert both.grants == {"filesystem.read": [p("/data/docs")], "filesystem.write": [p("/out")], "x.y": ["k"]}
    assert a.intersect(PermissionSet()).grants == {}


def test_memory_grants_take_name_prefixes():
    base = os.getcwd()
    ps = PermissionSet({"memory.read": ["agent.*", "notes"], "x.y": ["a*"]})
    assert ps.allows("memory.read", "agent.helper", base) and ps.allows("memory.read", "notes", base)
    assert not ps.allows("memory.read", "notes2", base) and not ps.allows("memory.read", "agentx", base)
    assert not ps.allows("x.y", "ab", base)  # other scopes: plain strings only
    # narrowing keeps the narrower entry, whichever side it comes from
    policy = PermissionSet({"memory.read": ["agent.*", "notes"], "memory.write": ["agent.helper"]})
    wf = PermissionSet({"memory.read": ["agent.helper", "agent.other*", "work*"], "memory.write": ["agent.*"]})
    both = policy.intersect(wf)
    assert both.grants == {"memory.read": ["agent.helper", "agent.other*"], "memory.write": ["agent.helper"]}
    assert both.allows("memory.read", "agent.other.x", base) and not both.allows("memory.read", "agent.zed", base)
    assert not both.allows("memory.read", "work", base) and not both.allows("memory.write", "agent.other", base)
