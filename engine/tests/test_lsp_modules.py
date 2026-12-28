"""Language servers as modules (decision 0023, item 3): the `lsp` runtime kind, its manifests and install plans,
the Node.js the app installs for modules, and an installed server answering the code tools."""
from __future__ import annotations

import copy
import json
import os
import sys
from pathlib import Path

import pytest

from ael import modules
from ael.code import lsp
from ael.modules.manifest import ManifestError, load, parse

TESTS = Path(__file__).parent
REPO = TESTS.parent.parent
ARCHIVE = {"url": "https://registry.npmjs.org/x/-/x-1.0.0.tgz", "sha256": "a" * 64, "size": 10, "dest": "files",
           "format": "tar.gz", "strip": 1}
BASE = {"schema": "ael-module/1", "id": "x-lsp", "version": "1.0.0", "name": "X", "summary": "X",
        "capabilities": ["code.definition"],
        "runtime": {"kind": "lsp", "languages": ["python"], "command": ["{files}/bin/x", "--stdio"]},
        "variants": {"linux-x64": {"archives": [ARCHIVE]}},
        "fit": [{"when": {"target": ["linux-x64"]}, "variant": "linux-x64", "state": "compatible"}]}


def report(system="linux", arch="x64"):
    return {"os": {"system": system, "arch": arch, "version": "15.2" if system == "darwin" else "6.6"}, "gpus": [],
            "apple": {"chip": "Apple M3", "unified_memory_bytes": 16 * 1024 ** 3} if arch == "arm64" else None,
            "memory": {"total_bytes": 16 * 1024 ** 3}, "disk": {"free_bytes": 10 ** 12}}


def with_(**changes):
    raw = copy.deepcopy(BASE)
    for key, value in changes.items():
        target, _, leaf = key.rpartition("__")
        node = raw
        for part in target.split("__") if target else []:
            node = node[part]
        if value is None:
            node.pop(leaf)
        else:
            node[leaf] = value
    return raw


def test_the_shipped_language_servers():
    ts = load(REPO / "modules" / "typescript-lsp" / "module.json")
    assert ts.runtime["kind"] == "lsp" and set(ts.variants) == {"linux-x64", "win-x64", "mac-x64", "mac-arm64"}
    assert all(v.lock is None and len(v.archives) == 1 for v in ts.variants.values())
    assert ts.variants["win-x64"].command[0] == "{files}/lib/tsc.exe" and ts.variants["linux-x64"].command is None
    assert all(a.url.startswith("https://registry.npmjs.org/@typescript/") for v in ts.variants.values()
               for a in v.archives)
    py = load(REPO / "modules" / "python-lsp" / "module.json")
    assert py.runtime["command"][0] == "{node}" and py.archives[0].url.endswith("/pyright-1.1.414.tgz")
    assert modules.needs_node(py, "linux-x64") and not modules.needs_node(ts, "linux-x64")


@pytest.mark.parametrize("change, message", [
    ({"variants__linux-x64__lock": "locks/x.txt"}, "no lock"),
    ({"variants__linux-x64__archives": []}, "installs archives"),
    ({"runtime__command": ["/bin/sh", "-c", "id"]}, "starts with"),
    ({"runtime__command": ["{files}/../../bin/sh"]}, "starts with"),
    ({"runtime__command": ["{files}/bin/x", "{node}"]}, "plain argument"),
    ({"runtime__command": ["{files}/bin/x", "{files}/../y"]}, "plain argument"),
    ({"runtime__languages": ["cobol"]}, "languages"),
    ({"runtime__entry": "runner.py"}, "takes languages and command"),
    ({"variants__linux-x64__archives": [{**ARCHIVE, "url": "https://evil.example/x.tgz"}]}, "url must be"),
    ({"variants__linux-x64__archives": [{**ARCHIVE, "dest": "../x"}]}, "dest must be"),
])
def test_a_bad_language_server_manifest_is_refused(change, message):
    with pytest.raises(ManifestError, match=message):
        parse(with_(**change), "t")


def test_only_language_servers_take_archives_per_variant():
    raw = with_(runtime={"kind": "job", "entry": "runner.py"})
    raw["variants"]["linux-x64"]["lock"] = "locks/x.txt"
    raw["variants"]["linux-x64"]["accelerator"] = "cpu"
    with pytest.raises(ManifestError, match="only an lsp module"):
        parse(raw, "t")


@pytest.fixture
def shipped(tmp_path):
    saved, machine = dict(modules._config), modules._machine
    modules.configure(data_dir=str(tmp_path / "data"), catalog_dir=str(REPO / "modules"))
    yield tmp_path / "data" / "modules"
    modules._config.clear()
    modules._config.update(saved)
    modules._machine = machine


@pytest.mark.parametrize("profile, variant, tgz", [
    (report(), "linux-x64", "typescript-linux-x64-7.1.2.tgz"),
    (report("windows"), "win-x64", "typescript-win32-x64-7.1.2.tgz"),
    (report("darwin", "arm64"), "mac-arm64", "typescript-darwin-arm64-7.1.2.tgz"),
    (report("darwin"), "mac-x64", "typescript-darwin-x64-7.1.2.tgz"),
])
def test_the_typescript_plan_downloads_its_computer_s_package_only(shipped, profile, variant, tgz):
    p = modules.plan("typescript-lsp", [], report=profile)
    assert p["variant"] == variant and p["lock"] is None and p["files"] == ["module.json"] and p["runtimes"] == []
    [archive] = p["archives"]
    assert archive["url"].endswith("/" + tgz) and archive["dest"] == "files" and archive["strip"] == 1
    assert p["download_bytes"] == archive["size"]


def test_the_python_plan_asks_for_node(shipped):
    p = modules.plan("python-lsp", [], report=report())
    assert p["runtimes"] == ["node"] and p["lock"] is None and len(p["archives"]) == 1
    view = {m["id"]: m for m in modules.view(report())["modules"]}
    assert view["python-lsp"]["runtimes"] == ["node"] and view["python-lsp"]["languages"] == ["python"]
    assert view["typescript-lsp"]["download_bytes"] == 11185715 and view["typescript-lsp"]["runtimes"] == []


def fake_install(root: Path, module_id: str, variant: str, binary: str | None = None) -> Path:
    home = root / module_id / "1.0.0"
    home.mkdir(parents=True)
    (home / "module.json").write_bytes((REPO / "modules" / module_id / "module.json").read_bytes())
    if binary:
        path = home / "files" / binary
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"#!/bin/sh\nexec \"{sys.executable}\" \"{TESTS / 'fake_lsp.py'}\"\n")
        path.chmod(0o755)
    (root / module_id / "installed.json").write_text(json.dumps({
        "schema": "ael-module-install/1", "id": module_id, "version": "1.0.0", "variant": variant, "models": [],
        "installed_at": "2026-12-28T10:00:00Z"}))
    return home


def node_for_modules(root: Path, version="24.24.0") -> Path:
    d = root / ".runtime" / f"node-{version}"
    binary = d / ("node.exe" if os.name == "nt" else "bin/node")
    binary.parent.mkdir(parents=True)
    binary.write_text("")
    (d / ".ael-runtime.json").write_text(json.dumps({"id": "node", "version": version, "sha256": "0" * 64}))
    return binary


def test_an_installed_language_server_needs_no_python_environment(shipped):
    fake_install(shipped, "typescript-lsp", "linux-x64", "lib/tsc")
    found = modules.read_installed("typescript-lsp")
    assert found is not None and found.manifest.runtime["kind"] == "lsp"
    assert lsp.lsp_command(found) == [str(found.home / "files" / "lib" / "tsc"), "--lsp", "--stdio"]


def test_a_language_server_whose_binary_is_missing_is_not_used(shipped):
    found_home = fake_install(shipped, "typescript-lsp", "linux-x64")
    assert lsp.lsp_command(modules.read_installed("typescript-lsp")) is None and found_home.is_dir()


def test_pyright_runs_on_the_node_installed_for_modules(shipped, monkeypatch):
    monkeypatch.delenv("AEL_MODULES_NODE", raising=False)
    home = fake_install(shipped, "python-lsp", "linux-x64", "langserver.index.js")
    inst = modules.read_installed("python-lsp")
    assert lsp.lsp_command(inst) is None  # no Node for modules yet
    node_for_modules(shipped, "22.1.0")
    newest = node_for_modules(shipped, "24.24.0")
    assert lsp.lsp_command(inst) == [str(newest), str(home / "files" / "langserver.index.js"), "--stdio"]


@pytest.mark.skipif(sys.platform == "win32", reason="the stand-in server is a shell script")
def test_an_installed_module_answers_the_code_tools(shipped, tmp_path, monkeypatch):
    from ael.capabilities.impl import coding
    from ael.permissions import PermissionSet
    from ael.policy import WORKSPACE_SCOPES, Policy
    from ael.runtime.bindings import CallContext

    monkeypatch.setattr(lsp, "_servers", {})
    monkeypatch.setattr(lsp, "_clients", {})
    fake_install(shipped, "typescript-lsp", "linux-x64", "lib/tsc")
    proj = tmp_path / "web"
    proj.mkdir()
    (proj / "app.ts").write_text("function add(a: number) { return a }\nconst x = add(1)\n")
    perms = PermissionSet.from_values({s: [str(proj)] for s in WORKSPACE_SCOPES}, str(proj))
    ctx = CallContext("run", "node", "cap", 1, permissions=perms, workdir=str(proj),
                      policy=Policy.from_dict({}, base=str(tmp_path / "base"), source="t"))
    try:
        got = coding.definition({"name": "add", "file": "app.ts", "line": 2}, ctx)
        assert got["source"] == "language server" and got["definitions"][0]["line"] == 1
        assert coding.index_status({}, ctx)["language_servers"] == ["typescript"]
        lsp.reset()
        assert lsp._servers == {} and lsp._clients == {}
    finally:
        lsp.stop_all()
