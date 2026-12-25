"""Saved tools: a workflow offered as a capability (`tool.<name>`), see ael/tools.py and docs/IR.md."""
from __future__ import annotations

import json

import pytest

from ael.capabilities import ManifestError, Registry
from ael.checker import check_source
from ael.ir import entry_workflows, lower, validate
from ael.permissions import PermissionSet
from ael.policy import Policy
from ael.runtime import Bindings, MockProvider, RunOptions, Runtime
from ael.tools import Tool, ToolError, ToolLibrary, build_tool, output_record

FIND = """\
schema Hit {
  path: Path
  size: Int = 0 "bytes"
}

workflow find_big {
  description: "Find large files in a folder"
  input {
    folder: Path
    pattern: String = "*" + ".txt"
    note: String?
  }
  permissions { filesystem.read: [input.folder] }
  step files {
    use filesystem.scan
    path: input.folder
    pattern: input.pattern
  }
  output {
    count = len(files)
    first = files[0].path
  }
}
"""

WRITE = """\
workflow keep {
  input { text: String, dest: Path }
  permissions { filesystem.write: [input.dest, "/o"] }
  step saved {
    use filesystem.write
    path: input.dest
    content: input.text
  }
  output { path = saved.path }
}
"""

FILE = {"path": "/docs/a.txt", "name": "a.txt", "extension": ".txt", "size": 1, "modified": "2026-01-01T00:00:00Z"}


def with_tools(*tools: tuple[str, str]) -> Registry:
    reg = Registry.default()
    for name, source in tools:
        tool = build_tool(name, source, reg)
        reg.add_tool(tool.manifest, tool.ir, f"tool:{name}")
    return reg


def codes(src: str, reg: Registry) -> list[str]:
    return [d.code for d in check_source(src, reg).diagnostics.errors]


def caller(body: str, perms: str = 'permissions { filesystem.read: ["/docs"] }', inputs: str = "") -> str:
    return f"workflow report {{ {inputs} {perms} {body} }}"


CALL = 'step big { use tool.find_big folder: "/docs" } output { n = big.count, first = big.first }'


def run(doc: dict, workflow: str, inputs: dict, mocks: dict, policy: Policy | None = None):
    b = Bindings()
    b.bind_contracts(doc["capabilities"])
    MockProvider(mocks).bind_into(b)
    policy = policy or Policy.permissive(Registry.default().scopes())
    return Runtime(doc, b, RunOptions(policy=policy)).run_sync(workflow, inputs)


# ------------------------------------------------------------------ the derived contract


def test_the_contract_is_derived_from_the_workflow():
    reg = Registry.default()
    tool = build_tool("find_big", FIND, reg)
    assert tool.ok and tool.ref == "tool.find_big@1.0.0" and tool.capability == "tool.find_big"
    (cap,) = tool.manifest["capabilities"]
    assert cap["input"] == {"folder": {"type": "Path"}, "pattern": {"type": "String", "default": "*.txt"},
                            "note": {"type": "String?"}}
    assert cap["output"] == output_record("find_big") == "ToolFindBigOutput"
    assert tool.manifest["types"] == {"Hit": {"path": "Path", "size": "Int"},
                                      "ToolFindBigOutput": {"count": "Int", "first": "Path"}}
    assert cap["effect"] == "read" and cap["idempotent"] is True
    assert cap["permissions"] == [{"scope": "filesystem.read", "target": "folder"}]
    assert cap["description"] == "Find large files in a folder" and cap["binding"] == {"tool": "find_big"}
    assert cap["ui"] == {"display_name": "Find big", "category": "tools", "icon": "wrench",
                         "summary": "Find large files in a folder"}
    assert "tool.find_big" not in reg.names()  # building changes nothing

    spec = reg.add_tool(tool.manifest, tool.ir, "tool:find_big")
    assert spec.is_tool and reg.tool_ir["tool.find_big"] is tool.ir
    roster = spec.roster_dict()
    assert roster["tool"] is True and roster["ui"]["category"] == "tools"
    assert roster["input"]["folder"]["required"] and not roster["input"]["pattern"]["required"]
    assert not roster["input"]["note"]["required"]
    assert "ui" not in spec.to_dict() and "tool" not in spec.to_dict()  # the IR pins the contract only


def test_effects_targets_versions_and_ui():
    tool = build_tool("keep", WRITE, Registry.default(), version="2.1.0",
                      ui={"display_name": "Keep a note", "icon": "notebook-pen", "category": "files"})
    (cap,) = tool.manifest["capabilities"]
    assert cap["version"] == "2.1.0" and cap["effect"] == "write" and cap["idempotent"] is False
    assert cap["permissions"] == [{"scope": "filesystem.write"}]  # two values: no single input holds the resource
    assert cap["ui"]["display_name"] == "Keep a note" and cap["ui"]["category"] == "files"
    assert cap["description"] == "the saved tool keep" and "summary" not in cap["ui"]

    none = build_tool("nothing", 'workflow n { permissions: read_only output { a = 1 } }', Registry.default())
    assert none.manifest["capabilities"][0]["permissions"] == []
    # scopes come from what the steps need: read_only declares none, unused grants are left out
    reader = ('workflow r { input { p: Path } permissions: read_only '
              'step s { use filesystem.read path: input.p } output { c = s.content } }')
    tool = build_tool("reader", reader, Registry.default())
    assert tool.manifest["capabilities"][0]["permissions"] == [{"scope": "filesystem.read"}]
    unused = reader.replace("permissions: read_only",
                            'permissions { web.fetch: ["https://example.org/*"] filesystem.read: [input.p] }')
    tool = build_tool("reader", unused, Registry.default())
    assert tool.manifest["capabilities"][0]["permissions"] == [{"scope": "filesystem.read", "target": "p"}]
    empty = build_tool("quiet", 'workflow q { input { x: Int } }', Registry.default())
    assert empty.manifest["capabilities"][0]["output"] == "Any" and empty.manifest["types"] == {}


@pytest.mark.parametrize("name, kw, message", [
    ("Bad", {}, "invalid tool name"),
    ("a-b", {}, "invalid tool name"),
    ("x" * 65, {}, "invalid tool name"),
    ("ok", {"version": "1.0"}, "invalid tool version"),
    ("ok", {"ui": {"category": "nope"}}, "ui.category"),
    ("ok", {"ui": {"colour": "red"}}, "unknown ui keys"),
])
def test_bad_names_versions_and_ui(name, kw, message):
    with pytest.raises(ToolError, match=message):
        build_tool(name, FIND, Registry.default(), **kw)


def test_tool_rules():
    reg = Registry.default()
    with pytest.raises(ToolError) as err:
        build_tool("broken", "workflow w { output { o = nope } }", reg)
    assert err.value.diagnostics[0]["code"] == "E0205"
    with pytest.raises(ToolError) as err:
        build_tool("two", "workflow a { output { x = 1 } } workflow b { output { y = 2 } }", reg)
    assert err.value.diagnostics[0]["code"] == "E0313" and "exactly one workflow" in err.value.diagnostics[0]["message"]
    with pytest.raises(ToolError) as err:
        build_tool("agents", 'agent a { model: local.x objective: "o" } workflow w { output { x = 1 } }', reg)
    assert err.value.diagnostics[0]["code"] == "E0313"

    reg = with_tools(("find_big", FIND))
    nested = 'workflow w { permissions { filesystem.read: ["/d"] } step s { use tool.find_big folder: "/d" } }'
    with pytest.raises(ToolError) as err:
        build_tool("outer", nested, reg)
    assert err.value.diagnostics[0]["code"] == "E0312" and "tool.find_big" in err.value.diagnostics[0]["message"]


def test_the_tool_namespace_is_reserved():
    reg = Registry.default()
    manifest = {"manifest_version": 1, "capabilities": [{"name": "tool.sneaky", "version": "1.0.0"}]}
    with pytest.raises(ManifestError, match="reserved for saved tools"):
        reg.add_manifest(manifest, "test")
    manifest["capabilities"][0]["name"] = "files.sneaky"
    with pytest.raises(ManifestError, match="must be named tool"):
        reg.add_tool(manifest, {}, "test")
    assert "files.sneaky" not in reg.names()


# ------------------------------------------------------------------ callers


def test_callers_type_check_against_the_contract():
    reg = with_tools(("find_big", FIND))
    assert codes(caller(CALL), reg) == []
    assert codes(caller('step big { use tool.find_big@1 folder: "/docs" } output { n = big.count }'), reg) == []
    assert codes(caller('step big { use tool.find_big@2 folder: "/docs" } output { n = big.count }'), reg) == ["E0309"]
    assert codes(caller('step big { use tool.find_big } output { n = big.count }'), reg) == ["E0213"]
    assert codes(caller('step big { use tool.find_big folder: 3 } output { n = big.count }'), reg) == ["E0214"]
    assert codes(caller('step big { use tool.find_big folder: "/d" } output { n = big.nope }'), reg) == ["E0207"]
    assert codes(caller('step big { use tool.find_bog folder: "/d" } output { n = big.count }'), reg) == ["E0301"]


def test_callers_must_grant_every_scope_of_the_tool():
    reg = with_tools(("find_big", FIND), ("keep", WRITE))
    assert codes(caller(CALL, perms='permissions { filesystem.write: ["/o"] }'), reg) == ["E0304"]
    assert codes(caller(CALL, perms=""), reg) == ["E0305"]
    keep = 'step k { use tool.keep text: "hi" dest: "/o/x" } output { p = k.path }'
    assert codes(caller(keep, perms="permissions: read_only"), reg) == ["E0306"]
    assert codes(caller(keep, perms='permissions { filesystem.write: ["/o"] }'), reg) == []
    reader = ('workflow r { input { p: Path } permissions: read_only '
              'step s { use filesystem.read path: input.p } output { c = s.content } }')
    reg = with_tools(("reader", reader))
    read = 'step r { use tool.reader p: "/d/x" } output { c = r.c }'
    assert codes(caller(read, perms='permissions { web.fetch: ["https://example.org/*"] }'), reg) == ["E0304"]
    assert codes(caller(read, perms="permissions: read_only"), reg) == []


def test_tools_are_not_agent_tools_or_checks():
    reg = with_tools(("find_big", FIND))
    agent = 'agent a { model: local.x objective: "o" tools: [tool.find_big] } workflow w { output { x = 1 } }'
    assert codes(agent, reg) == ["E0312"]
    check = caller('step h { use data.hash values: ["a"] verify { check tool.find_big { folder: "/docs" } } } '
                   'output { o = h }')
    assert codes(check, reg) == ["E0312"]


def test_a_caller_cannot_reuse_a_tools_schema_name():
    reg = with_tools(("find_big", FIND))
    result = check_source("schema Hit { a: Int } workflow w { output { x = 1 } }", reg)
    (diag,) = result.diagnostics.errors
    assert diag.code == "E0202" and "tool.find_big" in diag.hint


def test_two_tools_cannot_declare_the_same_schema():
    reg = with_tools(("find_big", FIND))
    other = build_tool("other", "schema Hit { b: Int } workflow o { output { x = 1 } }", Registry.default())
    with pytest.raises(ManifestError, match="Hit"):
        reg.add_tool(other.manifest, other.ir, "tool:other")
    assert "tool.other" not in reg.names()


# ------------------------------------------------------------------ lowering and running


def test_lowering_embeds_the_tool():
    reg = with_tools(("find_big", FIND))
    src = caller(CALL)
    doc = lower(check_source(src, reg), src)
    assert validate(doc) == []
    assert list(doc["workflows"]) == ["report", "tool.find_big"] and entry_workflows(doc) == ["report"]
    node = doc["workflows"]["report"]["graph"]["nodes"][0]
    assert node["call"] == {"type": "workflow", "name": "tool.find_big"}
    assert node["requirements"] == [{"scope": "filesystem.read", "effect": "read", "target": "folder"}]
    embedded = doc["workflows"]["tool.find_big"]
    assert embedded["name"] == "tool.find_big" and embedded["tool"]["ref"] == "tool.find_big@1.0.0"
    assert embedded["tool"]["source_sha256"] == reg.tool_ir["tool.find_big"]["source"]["sha256"]
    assert "filesystem.scan@1.0.0" in doc["capabilities"] and "ToolFindBigOutput" in doc["types"]
    # the run is self-contained: the registry's copy is not shared
    embedded["graph"]["nodes"].clear()
    assert reg.tool_ir["tool.find_big"]["workflows"]["find_big"]["graph"]["nodes"]


def test_a_tool_runs_as_a_sub_workflow():
    reg = with_tools(("find_big", FIND))
    src = caller(CALL)
    doc = lower(check_source(src, reg), src)
    r = run(doc, "report", {}, {"filesystem.scan": {"result": [FILE]}})
    assert r.status == "succeeded" and r.outputs == {"n": 1, "first": "/docs/a.txt"}
    assert r.nodes["big"].state == "SUCCEEDED" and r.nodes["big/files"].state == "SUCCEEDED"
    json.dumps(doc)  # stays plain JSON


def test_the_caller_narrows_the_tool():
    reg = with_tools(("find_big", FIND))
    mocks = {"filesystem.scan": {"result": [FILE]}}
    # the caller grants only /docs/sub; the tool asks for its input folder, /docs: the scan is refused
    src = caller(CALL, perms='permissions { filesystem.read: ["/docs/sub"] }')
    r = run(lower(check_source(src, reg), src), "report", {}, mocks)
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"
    # the policy grants /docs only; the caller passes /etc through: nothing overlaps
    src = caller('step big { use tool.find_big folder: input.dir } output { n = big.count }',
                 perms="permissions { filesystem.read: [input.dir] }", inputs="input { dir: Path }")
    policy = Policy.permissive(reg.scopes())
    # built as a policy file is, with paths normalised (on Windows "/docs" is a path on the current drive)
    policy.permissions = PermissionSet.from_values({"filesystem.read": ["/docs"]}, RunOptions().workdir)
    doc = lower(check_source(src, reg), src)
    assert run(doc, "report", {"dir": "/docs"}, mocks, policy).status == "succeeded"
    r = run(doc, "report", {"dir": "/etc"}, mocks, policy)
    assert r.status == "failed" and r.error["type"] == "PermissionDenied"


def test_deterministic_agents_resolve_in_their_own_workflow():
    # regression: two workflows with same-named local agents delegating to different workflows
    src = """
      workflow one { input { p: Path } permissions: read_only step s { use filesystem.read path: input.p }
        output { tag = "one" } }
      workflow two { input { p: Path } permissions: read_only step s { use filesystem.read path: input.p }
        output { tag = "two" } }
      workflow a { permissions: read_only agent helper { workflow: one }
        step h { use agent.helper p: "/d/x" } output { tag = h.tag } }
      workflow b { permissions: read_only agent helper { workflow: two }
        step h { use agent.helper p: "/d/x" } output { tag = h.tag } }
    """
    result = check_source(src, Registry.default())
    assert result.ok, [d.message for d in result.diagnostics.errors]
    doc = lower(result, src)
    mocks = {"filesystem.read": {"result": {"path": "/d/x", "content": "c", "size": 1}}}
    assert run(doc, "a", {}, mocks).outputs == {"tag": "one"}
    assert run(doc, "b", {}, mocks).outputs == {"tag": "two"}


# ------------------------------------------------------------------ the library


def base() -> Registry:
    return Registry.default()


def test_library_save_load_and_delete(tmp_path):
    lib = ToolLibrary(tmp_path / "tools")
    assert lib.names() == [] and lib.load_into(base()) == {}
    tool, created = lib.save("find_big", FIND, base, ui={"icon": "search"})
    assert created and tool.ok and tool.updated
    assert (tmp_path / "tools" / "find_big.ael").read_text(encoding="utf-8") == FIND
    meta = json.loads((tmp_path / "tools" / "find_big.json").read_text(encoding="utf-8"))
    assert meta["version"] == "1.0.0" and meta["ui"] == {"icon": "search"} and meta["updated"] == tool.updated
    tool, created = lib.save("find_big", FIND.replace("Find large", "Find big"), base, version="1.1.0")
    assert not created and tool.version == "1.1.0"
    lib.save("keep", WRITE, base)
    assert lib.names() == ["find_big", "keep"] and len(lib.files()) == 4

    reg = base()
    tools = lib.load_into(reg)
    assert set(tools) == {"find_big", "keep"} and all(t.ok for t in tools.values())
    assert reg.resolve("tool.find_big").version == "1.1.0" and reg.resolve("tool.keep") is not None
    assert tools["find_big"].ui["icon"] == "wrench"  # the second save gave no ui
    assert lib.read("find_big")[0].startswith("schema Hit")

    assert lib.delete("keep") and not lib.delete("keep")
    assert lib.names() == ["find_big"] and lib.read("keep") is None
    with pytest.raises(ToolError):
        lib.delete("../x")


def test_the_library_refuses_broken_and_conflicting_tools(tmp_path):
    lib = ToolLibrary(tmp_path)
    with pytest.raises(ToolError) as err:
        lib.save("broken", "workflow w { output { o = nope } }", base)
    assert err.value.diagnostics and lib.names() == []  # nothing written
    lib.save("find_big", FIND, base)
    with pytest.raises(ToolError) as err:  # compiled next to the other tools, so the checker reports it
        lib.save("other", "schema Hit { b: Int } workflow o { output { x = 1 } }", base)
    assert err.value.diagnostics[0]["code"] == "E0202" and "tool.find_big" in err.value.diagnostics[0]["hint"]
    assert lib.names() == ["find_big"]
    lib.save("find_big", FIND, base)  # replacing a tool does not conflict with its old self


def test_a_tool_that_no_longer_compiles_is_listed_with_its_problems(tmp_path):
    lib = ToolLibrary(tmp_path)
    lib.save("find_big", FIND, base)
    (tmp_path / "find_big.ael").write_text(FIND.replace("filesystem.scan", "filesystem.scna"), encoding="utf-8")
    (tmp_path / "Not-A-Tool.ael").write_text("junk", encoding="utf-8")
    reg = base()
    tools = lib.load_into(reg)
    assert list(tools) == ["find_big"]
    tool: Tool = tools["find_big"]
    assert not tool.ok and tool.problems[0]["code"] == "E0301" and tool.updated
    assert "tool.find_big" not in reg.names()


# ------------------------------------------------------------------ versions (decision 0015, item 12)

from ael.tools import KEEP_VERSIONS, bump, change_of  # noqa: E402


def contract(source: str, name: str = "find_big") -> dict:
    tool = build_tool(name, source, Registry.default())
    (cap,) = tool.manifest["capabilities"]
    return {**cap, "_types": tool.manifest.get("types", {})}


@pytest.mark.parametrize("edit, change", [
    (lambda s: s.replace("Find large", "Find big"), "patch"),                           # only the source
    (lambda s: s.replace("note: String?", "note: String?\n    extra: Int = 3"), "minor"),  # an optional input
    (lambda s: s.replace("note: String?", "note: String?\n    extra: Int"), "major"),   # a required input
    (lambda s: s.replace("pattern: String =", "pattern: Path ="), "major"),            # an input's type
    (lambda s: s.replace('pattern: String = "*" + ".txt"', "pattern: String"), "major"),  # an input now required
    (lambda s: s.replace("folder: Path", 'folder: Path = "."'), "minor"),              # an input now optional
    (lambda s: s.replace("    note: String?\n", ""), "major"),                         # an input removed
    (lambda s: s.replace("first = files[0].path", "first = files[0].path\n    total = 2"), "minor"),  # an output
    (lambda s: s.replace("    first = files[0].path\n", ""), "major"),                 # an output removed
])
def test_what_changed_picks_the_version_part(edit, change):
    assert change_of(contract(FIND), contract(edit(FIND))) == change


def test_more_effect_or_scopes_is_major_and_less_is_minor():
    reader = contract(FIND)
    writer = contract(WRITE, "keep")
    assert change_of({**reader, "input": writer["input"], "output": writer["output"], "_types": writer["_types"]},
                     writer) == "major"  # read -> write, and a new scope
    assert change_of(writer, {**writer, "effect": "read", "permissions": []}) == "minor"
    assert (bump("1.4.2", "major"), bump("1.4.2", "minor"), bump("1.4.2", "patch")) == ("2.0.0", "1.5.0", "1.4.3")


def test_saving_bumps_and_keeps_the_old_versions(tmp_path):
    lib = ToolLibrary(tmp_path)
    assert lib.next_version("find_big", FIND, base) == {"version": "1.0.0", "previous": None, "change": "new"}
    lib.save("find_big", FIND, base)
    assert lib.next_version("find_big", FIND, base)["change"] == "same"
    tool, _ = lib.save("find_big", FIND, base)  # the same again: no new version, nothing kept
    assert tool.version == "1.0.0" and lib.versions("find_big") == [
        {"version": "1.0.0", "updated": tool.updated, "current": True}]
    patched = FIND.replace("Find large", "Find big")
    assert lib.next_version("find_big", patched, base) == {"version": "1.0.1", "previous": "1.0.0", "change": "patch"}
    assert lib.save("find_big", patched, base)[0].version == "1.0.1"
    required = patched.replace("note: String?", "note: String?\n    extra: Int")
    assert lib.save("find_big", required, base)[0].version == "2.0.0"
    assert [v["version"] for v in lib.versions("find_big")] == ["2.0.0", "1.0.1", "1.0.0"]
    source, meta = lib.old_version("find_big", "1.0.0")
    assert source == FIND and meta["version"] == "1.0.0"
    assert lib.old_version("find_big", "9.9.9") is None and lib.old_version("find_big", "../x") is None
    assert lib.names() == ["find_big"]  # the history is not a tool
    assert lib.delete("find_big") and lib.versions("find_big") == [] and not (tmp_path / "history" / "find_big").exists()


def test_only_the_newest_versions_are_kept(tmp_path):
    lib = ToolLibrary(tmp_path)
    source = FIND
    for n in range(KEEP_VERSIONS + 3):
        source = source.replace("Find large files", f"Find large files ({n})").replace(f"({n - 1}) ", "")
        lib.save("find_big", source, base)
    versions = lib.versions("find_big")
    saves = KEEP_VERSIONS + 3  # 1.0.0 to 1.0.22: the current one, and the 20 before it
    assert len(versions) == KEEP_VERSIONS + 1 and versions[0] | {"updated": None} == {
        "version": f"1.0.{saves - 1}", "updated": None, "current": True}
    assert versions[-1]["version"] == f"1.0.{saves - 1 - KEEP_VERSIONS}"
