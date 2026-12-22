import json

import pytest

from ael.capabilities import ManifestError, Registry
from ael import types as ty


def cap(**over):
    base = {"name": "x.do", "version": "1.0.0", "input": {"p": "Path"}, "output": "String", "effect": "read"}
    base.update(over)
    return base


def load(*caps, types=None):
    reg = Registry()
    reg.add_manifest({"manifest_version": 1, "types": types or {}, "capabilities": list(caps)}, "test")
    return reg


def test_builtin_manifests_load_and_are_consistent():
    reg = Registry.default()
    assert {"filesystem.scan", "filesystem.write", "document.extract_text", "data.hash"} <= set(reg.names())
    for spec in reg.all():
        assert spec.effect == "read" or spec.permissions, spec.name  # effects are always gated
        for p in spec.permissions:
            assert p.target is None or p.target in spec.inputs
    assert "File" in reg.records and str(reg.resolve("filesystem.scan").output) == "List<File>"


def test_version_resolution():
    reg = load(cap(version="1.0.0"), cap(version="1.2.0"), cap(version="2.0.1"))
    assert reg.resolve("x.do").version == "2.0.1"
    assert reg.resolve("x.do", "1").version == "1.2.0"
    assert reg.resolve("x.do", "1.0").version == "1.0.0"
    assert reg.resolve("x.do", "3") is None and reg.resolve("y.do") is None


def test_param_requiredness():
    reg = load(cap(input={"a": "Int", "b": {"type": "Int", "default": 1}, "c": "String?"}))
    spec = reg.resolve("x.do")
    assert [(p.name, p.required) for p in spec.inputs.values()] == [("a", True), ("b", False), ("c", False)]


def test_record_types_and_references():
    reg = load(cap(output="List<Item>"), types={"Item": {"id": "Int", "tags": "List<String>"}})
    out = reg.resolve("x.do").output
    assert isinstance(out, ty.ListT) and out.elem.field("tags") == ty.ListT(ty.STRING)


@pytest.mark.parametrize("bad,message", [
    (cap(name="Bad"), "dotted lower_case"),
    (cap(version="1"), "MAJOR.MINOR.PATCH"),
    (cap(effect="dangerous"), "effect must be"),
    (cap(effect="write"), "must declare permissions"),
    (cap(output="List<Nope>"), "unknown type"),
    (cap(output="List<"), "bad type"),
    (cap(permissions=[{"scope": "fs.read", "target": "q"}]), "not an input"),
    (cap(permissions=[{"scope": "nodots"}]), "dotted scope"),
    (cap(timeout="soon"), "duration"),
    (cap(extra=1), "unknown keys"),
    (cap(output={"from_arg": "p"}), "Schema"),
])
def test_invalid_capabilities(bad, message):
    with pytest.raises(ManifestError) as exc:
        load(bad)
    assert message in str(exc.value)


def test_duplicate_version_rejected():
    with pytest.raises(ManifestError):
        load(cap(), cap())


def test_manifest_version_required():
    with pytest.raises(ManifestError):
        Registry().add_manifest({"capabilities": []}, "t")


def test_manifest_file_and_env(tmp_path, monkeypatch):
    f = tmp_path / "extra.json"
    f.write_text(json.dumps({"manifest_version": 1, "capabilities": [cap(name="extra.thing")]}))
    monkeypatch.setenv("AEL_MANIFEST_PATH", str(tmp_path))
    assert Registry.default().resolve("extra.thing") is not None
    (tmp_path / "broken.json").write_text("{nope")
    with pytest.raises(ManifestError) as exc:
        Registry.default()
    assert "invalid JSON" in str(exc.value)


def test_to_dict_round_trip_fields():
    d = Registry.default().resolve("filesystem.copy").to_dict()
    assert d["effect"] == "write" and d["timeout"] == "60000ms"
    assert d["permissions"] == [{"scope": "filesystem.read", "target": "from"},
                                {"scope": "filesystem.write", "target": "to"}]


def test_builtin_capabilities_have_roster_metadata():
    from ael.capabilities.contract import CATEGORIES

    for spec in Registry.default().all():
        assert spec.ui and spec.ui["category"] in CATEGORIES and spec.ui["display_name"], spec.name
        roster = spec.roster_dict()
        assert roster["ui"] == spec.ui and "ui" not in spec.to_dict() and "tool" not in roster
    reg = Registry.default()
    assert reg.resolve("code.python").requirements == {"modules": ["docker"]}
    assert reg.resolve("llm.generate").requirements == {"modules": ["models"]}
    assert reg.resolve("filesystem.read").requirements is None


def test_ui_and_requirements_blocks():
    ui = {"display_name": "Do it", "category": "files", "icon": "folder-search", "summary": "does it"}
    req = {"modules": ["docker"], "hardware": {"gpu": True, "min_vram_gb": 8, "min_ram_gb": 16.5,
                                               "os": ["linux", "windows"], "display": False}}
    spec = load(cap(ui=ui, requirements=req)).resolve("x.do")
    assert spec.ui == ui and spec.requirements == req
    assert spec.roster_dict()["ui"] == ui and spec.roster_dict()["requirements"] == req


@pytest.mark.parametrize("over, message", [
    ({"ui": "files"}, "ui must be an object"),
    ({"ui": {"category": "nope"}}, "ui.category must be one of"),
    ({"ui": {"icon": "Folder Search"}}, "ui.icon"),
    ({"ui": {"display_name": ""}}, "ui.display_name must be a non-empty string"),
    ({"ui": {"summary": "x" * 161}}, "longer than 160"),
    ({"ui": {"colour": "red"}}, "unknown ui keys"),
    ({"requirements": {"modules": ["Docker!"]}}, "requirements.modules"),
    ({"requirements": {"hardware": {"gpu": "yes"}}}, "hardware.gpu must be true or false"),
    ({"requirements": {"hardware": {"min_vram_gb": -1}}}, "min_vram_gb must be a number"),
    ({"requirements": {"hardware": {"min_ram_gb": True}}}, "min_ram_gb must be a number"),
    ({"requirements": {"hardware": {"os": ["beos"]}}}, "hardware.os must list"),
    ({"requirements": {"hardware": {"cpu": 4}}}, "unknown requirements.hardware keys"),
    ({"requirements": {"network": True}}, "unknown requirements keys"),
    ({"name": "tool.x"}, "reserved for saved tools"),
])
def test_invalid_ui_and_requirements(over, message):
    with pytest.raises(ManifestError, match=message):
        load(cap(**over))


def test_a_rejected_manifest_changes_nothing():
    reg = load(cap())
    with pytest.raises(ManifestError, match="defined twice"):
        reg.add_manifest({"manifest_version": 1, "types": {"Thing": {"a": "Int"}},
                          "capabilities": [cap(name="y.do"), cap(name="y.do")]}, "test2")
    assert "y.do" not in reg.names() and "Thing" not in reg.records
