"""Path traversal and symlink escapes through `ael serve` (plan M10; SECURITY.md, "A local unprivileged
attacker" and "A malicious pack"): every route that takes a name, with names that try to leave the profile,
and symlinks inside the profile that point out of it.

A canary file sits next to the profile. Whatever the requests do, no answer may contain it, it may not
change, and no file may appear outside the profile. The capability-level checks (filesystem grants,
symlinks in granted folders) are in test_policy.py, test_real_capabilities.py and test_workspace.py; packs'
own archives in test_packs.py; backups in test_backup.py.
"""
from __future__ import annotations

import os
import urllib.parse

import pytest

pytest.importorskip("starlette")
from test_serve import serve  # noqa: E402,F401  (the fixture)

CANARY = "CANARY-OUTSIDE-THE-PROFILE"
NAMES = [
    "../canary.txt", "../../canary.txt", "..", ".", "./../canary.txt", "a/../../canary.txt", "..\\canary.txt",
    "/etc/passwd", "C:\\Windows\\win.ini", "\\\\server\\share", "evil", "evil.ael", "%2e%2e", "..%2fcanary.txt",
    "con", "nul.txt", "x\u0000y", "x\ny", " ", "~", "$HOME", "..;/canary.txt",
]


def quote(name: str, slash: bool = False) -> str:
    return urllib.parse.quote(name, safe="/" if slash else "")


def outside_files(root) -> set[str]:
    """Every path under the test's folder that is not inside the profile."""
    top = root.parent
    found = set()
    for dirpath, dirnames, filenames in os.walk(top, followlinks=False):
        if os.path.abspath(dirpath).startswith(os.path.abspath(root)):
            dirnames[:] = []
            continue
        for name in filenames + dirnames:
            full = os.path.join(dirpath, name)
            if not os.path.abspath(full).startswith(os.path.abspath(root) + os.sep) and os.path.abspath(full) != os.path.abspath(root):
                found.add(os.path.relpath(full, top))
    return found


def test_no_route_reads_or_writes_outside_the_profile(serve):  # noqa: F811
    client = serve()
    root = client.profile.root
    canary = root.parent / "canary.txt"
    canary.write_text(CANARY, encoding="utf-8")
    # symlinks inside the profile that point at the canary (a local attacker, or anything that planted them)
    links = []
    if hasattr(os, "symlink"):
        for place in (root / "tools" / "evil.ael", root / "tools" / "evil", root / "packs" / "evil",
                      root / ".ael" / "mcp" / "evil.json"):
            place.parent.mkdir(parents=True, exist_ok=True)
            try:
                place.symlink_to(canary)
                links.append(place)
            except OSError:
                pass
    before = outside_files(root)

    requests = []
    for name in NAMES:
        n, p = quote(name), quote(name, slash=True)
        requests += [
            ("GET", f"/v1/tools/{n}", None), ("GET", f"/v1/tools/{n}/versions", None),
            ("GET", f"/v1/tools/{n}/versions/{n}", None), ("POST", f"/v1/tools/{n}/restore", {"version": name}),
            ("DELETE", f"/v1/tools/{n}", None),
            ("POST", "/v1/tools", {"name": name, "source": "workflow pwned {\n  output { x = 1 }\n}\n"}),
            ("GET", f"/v1/capabilities/{n}", None), ("GET", f"/v1/runs/{n}", None),
            ("POST", f"/v1/runs/{n}/resume", {}), ("POST", f"/v1/runs/x/approvals/{p}", {"decision": "approve"}),
            ("GET", f"/v1/packs/{n}", None), ("GET", f"/v1/packs/{n}/files/{p}", None),
            ("GET", f"/v1/packs/lead-research/files/{p}", None), ("DELETE", f"/v1/packs/{n}", None),
            ("POST", "/v1/packs/inspect", {"path": str(canary)}),
            ("GET", f"/v1/memory/collections/{n}", None), ("DELETE", f"/v1/memory/collections/{n}", None),
            ("PUT", f"/v1/memory/collections/{n}/items/{n}", {"text": "x"}),
            ("GET", f"/v1/tables/{n}", None), ("DELETE", f"/v1/tables/{n}", None),
            ("PUT", f"/v1/tables/{n}/rows/{p}", {"row": {"a": 1}}), ("DELETE", f"/v1/tables/t/rows/{p}", None),
            ("POST", f"/v1/mcp/{n}/check", {}), ("POST", f"/v1/mcp/{n}/sync", {}),
            ("POST", f"/v1/triggers/{n}/run", {}), ("DELETE", f"/v1/mail/suppressed/{p}", None),
            ("POST", f"/v1/modules/{n}/plan", {}),
        ]
    for method, path, body in requests:
        status, _, answer = client.request(method, path, body)
        assert status != 500, (method, path, answer)
        assert CANARY not in str(answer), (method, path, answer)
        assert canary.read_text(encoding="utf-8") == CANARY, (method, path)
    # a link may be gone or replaced by a saved tool (a regular file); the canary above was never written through
    assert outside_files(root) == before
    # and the canary's folder holds nothing new
    assert sorted(p.name for p in root.parent.iterdir()) == sorted({root.name, "canary.txt"})


def test_saving_a_tool_over_a_symlink_never_writes_through_it(serve):  # noqa: F811
    if not hasattr(os, "symlink"):
        pytest.skip("no symlinks here")
    client = serve()
    root = client.profile.root
    canary = root.parent / "canary.txt"
    canary.write_text(CANARY, encoding="utf-8")
    (root / "tools").mkdir(exist_ok=True)
    link = root / "tools" / "greet.ael"
    try:
        link.symlink_to(canary)
    except OSError:
        pytest.skip("cannot make symlinks here")
    status, _, answer = client.post("/v1/tools", {"name": "greet", "source": "workflow greet {\n  output { x = 1 }\n}\n"})
    assert status != 500, answer
    assert canary.read_text(encoding="utf-8") == CANARY
    status, _, answer = client.request("DELETE", "/v1/tools/greet")
    assert status != 500, answer
    assert canary.exists() and canary.read_text(encoding="utf-8") == CANARY


def test_the_tool_library_never_follows_a_link(tmp_path):
    from ael.tools import ToolLibrary

    if not hasattr(os, "symlink"):
        pytest.skip("no symlinks here")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.txt").write_text(CANARY, encoding="utf-8")
    (outside / "1.0.0.ael").write_text(CANARY, encoding="utf-8")
    root = tmp_path / "tools"
    (root / "history").mkdir(parents=True)
    try:
        (root / "linked.ael").symlink_to(outside / "keep.txt")
        (root / "history" / "greet").symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("cannot make symlinks here")
    library = ToolLibrary(root)
    assert library.read("linked") is None and "linked" not in library.names()
    assert library.old_version("greet", "1.0.0") is None
    assert [v for v in library.versions("greet") if not v["current"]] == []
    library.delete("greet")  # would remove the linked history folder's contents if it followed the link
    assert (outside / "keep.txt").read_text(encoding="utf-8") == CANARY and (outside / "1.0.0.ael").exists()
    if hasattr(os, "mkfifo"):
        os.mkfifo(root / "fifo.ael")
        assert library.read("fifo") is None  # a FIFO is not a file: reading it would block
