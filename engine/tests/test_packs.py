"""Workflow packs (ael.packs, decision 0015): the format, checking, tests, the installed store, the policy's
per-pack grants, and the built-in packs in the repository's packs/ folder."""
from __future__ import annotations

import asyncio
import io
import json
import shutil
import stat
import zipfile
from pathlib import Path

import pytest

from ael.capabilities import Registry
from ael.packs import (MANIFEST, PackError, PackStore, build, check, lock, prompt_inputs, read_folder, read_pack,
                       read_zip, run_tests, sha256, validate_manifest)
from ael.policy import Policy, PolicyError

REG = Registry.default()
BUILT_IN = Path(__file__).resolve().parents[2] / "packs"
BUILT_IN_IDS = sorted(p.name for p in BUILT_IN.iterdir() if (p / MANIFEST).is_file()) if BUILT_IN.is_dir() else []

NOTES = """\
// A small pack for tests: it keeps notes in a local table.
workflow keep_note {
  input { path: Path  title: String }
  permissions {
    filesystem.read: [input.path]
    table.write: ["notes"]
  }
  step text { use filesystem.read  path: input.path }
  step kept {
    use table.upsert
    table: "notes"
    key: input.title
    row: { text: text.content }
  }
  output { key = kept.key }
}

workflow tag {
  input { title: String }
  permissions { table.write: ["notes"] }
  step kept {
    use table.upsert
    table: "notes"
    key: input.title
    row: { tagged: true }
  }
  output { key = kept.key }
}
"""


def manifest(**changes) -> dict:
    m = {
        "pack_version": 1, "id": "notes_pack", "name": "Notes", "version": "1.0.0",
        "summary": "Keep notes in a local table.", "publisher": "Tests", "licence": "MIT",
        "workflows": [
            {"file": "workflows/notes.ael", "workflow": "keep_note", "title": "Keep a note"},
            {"file": "workflows/notes.ael", "workflow": "tag", "title": "Tag a note",
             "inputs": {"title": {"prompt": "prompts/title.md"}}},
        ],
        "permissions": [
            {"scope": "table.write", "values": ["notes"], "why": "To keep the notes."},
            {"scope": "filesystem.read", "choose": "file", "why": "To read the note you pick.", "optional": True},
        ],
        "tests": [{"name": "tags", "workflow": "tag", "mocks": "tests/tag.json",
                   "expect": {"status": "succeeded", "outputs": {"key": "Hello"}}}],
        "automations": [{"title": "Tag every morning", "workflow": "tag", "kind": "schedule", "schedule": "0 8 * * *"}],
    }
    m.update(changes)
    return m


def make_pack(folder: Path, source: str = NOTES, locked: bool = True, **changes) -> Path:
    (folder / "workflows").mkdir(parents=True, exist_ok=True)
    (folder / "prompts").mkdir(exist_ok=True)
    (folder / "tests").mkdir(exist_ok=True)

    def put(name: str, text: str) -> None:  # the same bytes on every OS (write_text gives CRLF on Windows)
        (folder / name).write_bytes(text.encode("utf-8"))

    put("workflows/notes.ael", source)
    put("prompts/title.md", "Hello\n")
    put("tests/tag.json", json.dumps({"table.upsert": {"result": {
        "table": "notes", "key": "Hello", "created": True, "row": {"tagged": True}}}}))
    put("README.md", "# Notes\n\nKeeps notes.\n")
    put(MANIFEST, json.dumps(manifest(**changes)))
    if locked:
        lock(folder)
    return folder


def zip_of(entries: dict[str, bytes], **info) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        for name, data in entries.items():
            zi = zipfile.ZipInfo("x", (2026, 1, 1, 0, 0, 0))
            zi.filename = name  # as given: ZipInfo() would turn `\` into `/` on Windows and cut at a NUL
            zi.external_attr = info.get(name, {}).get("external_attr", 0o644 << 16)
            z.writestr(zi, data)
    data = bytearray(buffer.getvalue())
    for name, changes in info.items():
        if "flag_bits" in changes:  # zipfile resets the flags when writing, so set them in the central directory
            at = data.index(b"PK\x01\x02")
            while data[at + 46:at + 46 + len(name)] != name.encode():
                at = data.index(b"PK\x01\x02", at + 4)
            flags = int.from_bytes(data[at + 8:at + 10], "little") | changes["flag_bits"]
            data[at + 8:at + 10] = flags.to_bytes(2, "little")
    return bytes(data)


# ---------------------------------------------------------------- the built-in packs

def test_there_are_six_built_in_packs():
    assert BUILT_IN_IDS == ["automation_starters", "email_automation", "lead_magnets", "lead_research",
                            "linkedin_assistant", "sales_outreach"]


@pytest.mark.parametrize("pack_id", BUILT_IN_IDS)
def test_each_built_in_pack_is_locked_checks_and_passes_its_tests(pack_id):
    pack = read_folder(BUILT_IN / pack_id)
    assert validate_manifest(pack) == []
    report = check(pack, REG)
    assert report["ok"], report["problems"]
    assert report["warnings"] == [], report["warnings"]
    assert report["readme"].startswith("# ")
    assert all(w["ok"] and w["plan"] for w in report["workflows"])
    assert {p["scope"] for p in report["permissions"]} == {s for w in report["workflows"] for s in w["scopes"]}
    results = asyncio.run(run_tests(pack, REG))
    assert results and all(r["ok"] for r in results), [r for r in results if not r["ok"]]
    # building is deterministic, and the zip reads back as the same pack
    data = build(BUILT_IN / pack_id)
    assert data == build(BUILT_IN / pack_id)
    assert read_zip(data).sha256 == pack.sha256


def test_no_built_in_pack_reads_or_automates_linkedin():
    for pack_id in BUILT_IN_IDS:
        pack = read_folder(BUILT_IN / pack_id)
        for name, data in pack.files.items():
            if name.endswith(".ael"):
                code = "\n".join(line.split("//")[0] for line in data.decode("utf-8").splitlines())
                assert "linkedin.com" not in code.lower(), name
        for p in pack.manifest["permissions"]:
            assert not p["scope"].startswith(("browser.", "computer.")), (pack_id, p["scope"])
            assert not any("linkedin.com" in str(v).lower() for v in p.get("values") or []), (pack_id, p)
    linkedin = check(read_folder(BUILT_IN / "linkedin_assistant"), REG)
    publish = next(w for w in linkedin["workflows"] if w["workflow"] == "publish_post")
    assert publish["effect"] == "external" and "linkedin.post" in publish["scopes"]


def test_the_outreach_pack_sends_marketing_mail_only_and_documents_the_rules():
    pack = read_folder(BUILT_IN / "sales_outreach")
    source = pack.text("workflows/outreach.ael")
    assert "marketing: true" in source and source.count("use mail.send") == 1
    readme = pack.text("README.md")
    for words in ("CAN-SPAM", "PECR", "GDPR", "suppression list", "not legal advice", "10 business days"):
        assert words in readme, words


# ---------------------------------------------------------------- the format

def test_a_folder_pack_reads_locks_and_builds(tmp_path):
    folder = make_pack(tmp_path / "p")
    pack = read_folder(folder)
    assert pack.id == "notes_pack" and pack.version == "1.0.0" and pack.signature is None
    assert sorted(pack.files) == ["README.md", "prompts/title.md", "tests/tag.json", "workflows/notes.ael"]
    assert pack.sha256 == sha256((folder / MANIFEST).read_bytes())
    assert list(pack.manifest)[-1] == "files" and list(pack.manifest)[0] == "pack_version"
    before = (folder / MANIFEST).read_bytes()
    lock(folder)
    assert (folder / MANIFEST).read_bytes() == before  # locking again changes nothing
    data = build(folder)
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert z.namelist()[0] == MANIFEST and all(i.date_time == (1980, 1, 1, 0, 0, 0) for i in z.infolist())
    zipped = tmp_path / "notes.aelpack"
    zipped.write_bytes(data)
    assert read_pack(zipped).sha256 == pack.sha256 and read_pack(folder).sha256 == pack.sha256
    assert prompt_inputs(pack, "tag") == {"title": "Hello"} and prompt_inputs(pack, "keep_note") == {}


def test_a_changed_file_is_caught(tmp_path):
    folder = make_pack(tmp_path / "p")
    (folder / "workflows" / "notes.ael").write_text(NOTES.replace("tagged: true", "tagged: false"), encoding="utf-8")
    problems = validate_manifest(read_folder(folder))
    assert any("does not match its SHA-256" in p for p in problems)
    (folder / "extra.md").write_text("x", encoding="utf-8")
    (folder / "prompts" / "title.md").unlink()
    problems = validate_manifest(read_folder(folder))
    assert any("extra.md is in the pack but not listed" in p for p in problems)
    assert any("prompts/title.md is listed in the manifest but missing" in p for p in problems)
    with pytest.raises(PackError):
        build(folder)


@pytest.mark.parametrize("entries, info, message", [
    ({"manifest.json": b"{}", "../evil.ael": b"x"}, {}, "bad file name"),
    ({"manifest.json": b"{}", "/abs.ael": b"x"}, {}, "bad file name"),
    ({"manifest.json": b"{}", "a\\b.ael": b"x"}, {}, "bad file name"),
    ({"manifest.json": b"{}", "a.md\x00.sh": b"x"}, {}, "bad file name"),
    ({"manifest.json": b"{}", "run.sh": b"x"}, {}, "text files only"),
    ({"manifest.json": b"{}", "a.md": b"\xff\xfe"}, {}, "UTF-8"),
    ({"manifest.json": b"{}", "a.md": b"x\x00y"}, {}, "not a text file"),
    ({"manifest.json": b"{}", "A.md": b"x", "a.md": b"y"}, {}, "twice"),
    ({"manifest.json": b"{}", "link.md": b"target"}, {"link.md": {"external_attr": (stat.S_IFLNK | 0o777) << 16}},
     "link"),
    ({"manifest.json": b"{}", "a.md": b"x"}, {"a.md": {"flag_bits": 0x1}}, "encrypted"),
    ({"a.md": b"x"}, {}, "manifest.json"),
    ({"manifest.json": b"[1]"}, {}, "manifest"),
])
def test_unsafe_zips_are_refused(entries, info, message):
    with pytest.raises(PackError, match=message):
        read_zip(zip_of(entries, **info))


def test_size_and_count_limits(tmp_path, monkeypatch):
    import ael.packs as packs_mod

    monkeypatch.setattr(packs_mod, "MAX_FILES", 3)
    with pytest.raises(PackError, match="files"):
        read_zip(zip_of({"manifest.json": b"{}", **{f"{n}.md": b"x" for n in range(5)}}))
    monkeypatch.setattr(packs_mod, "MAX_FILES", 200)
    monkeypatch.setattr(packs_mod, "MAX_FILE", 10)
    with pytest.raises(PackError, match="large|bytes"):
        read_zip(zip_of({"manifest.json": b"{}", "big.md": b"x" * 11}))
    with pytest.raises(PackError):
        read_pack(tmp_path / "missing.aelpack")
    assert not zipfile.is_zipfile(io.BytesIO(b"not a zip"))
    bad = tmp_path / "bad.aelpack"
    bad.write_bytes(b"not a zip")
    with pytest.raises(PackError):
        read_pack(bad)


@pytest.mark.parametrize("change, message", [
    ({"pack_version": 2}, "pack_version"),
    ({"id": "Bad-Id"}, "id must be"),
    ({"version": "1.0"}, "MAJOR.MINOR.PATCH"),
    ({"homepage": "http://example.org"}, "https URL"),
    ({"surprise": True}, "unknown keys surprise"),
    ({"workflows": []}, "workflows must list"),
    ({"permissions": [{"scope": "table.write", "why": "x"}]}, "exactly one of values, choose"),
    ({"permissions": [{"scope": "table.write", "values": ["notes"]}]}, "why must say"),
    ({"permissions": [{"scope": "filesystem.read", "choose": "disk", "why": "x"}]}, "choose must be folder or file"),
    ({"tests": [{"name": "t", "workflow": "nope", "mocks": "tests/tag.json"}]}, "one of the pack's workflows"),
    ({"automations": [{"title": "t", "workflow": "tag", "kind": "schedule", "schedule": "daily"}]}, "cron line"),
    ({"setup": [{"kind": "rocket", "why": "x"}]}, "setup[0]"),
])
def test_manifest_problems_are_named(tmp_path, change, message):
    folder = make_pack(tmp_path / "p", **change)
    problems = validate_manifest(read_folder(folder))
    assert any(message in p for p in problems), problems


def test_check_reports_scopes_needs_and_prompts(tmp_path):
    report = check(read_folder(make_pack(tmp_path / "p")), REG)
    assert report["ok"] and report["id"] == "notes_pack" and report["readme"].startswith("# Notes")
    keep, tag = report["workflows"]
    assert keep["scopes"] == ["filesystem.read", "table.write"] and keep["effect"] == "write"
    assert {i["name"]: (i["required"], i["prompt"]) for i in tag["inputs"]} == {"title": (False, "Hello")}
    assert {p["scope"]: p["needed_by"] for p in report["permissions"]} == {"table.write": ["keep_note", "tag"],
                                                                            "filesystem.read": ["keep_note"]}
    assert report["automations"][0]["workflow"] == "tag" and report["tests"] == ["tags"]


def test_check_catches_what_the_workflows_need_but_the_pack_does_not_ask(tmp_path):
    asks_too_little = [{"scope": "table.write", "values": ["notes"], "why": "x"}]
    report = check(read_folder(make_pack(tmp_path / "a", permissions=asks_too_little)), REG)
    assert not report["ok"] and any("needs filesystem.read, which the pack does not ask for" in p
                                    for p in report["problems"])
    asks_too_much = manifest()["permissions"] + [{"scope": "web.fetch", "values": ["*"], "why": "x"}]
    report = check(read_folder(make_pack(tmp_path / "b", permissions=asks_too_much)), REG)
    assert report["ok"] and "web.fetch" not in {p["scope"] for p in report["permissions"]}
    assert any("asks for web.fetch, which none of its workflows needs" in w for w in report["warnings"])
    broken = check(read_folder(make_pack(tmp_path / "c", source="workflow tag { output { o = nope } }")), REG)
    assert not broken["ok"] and any("workflows/notes.ael:" in p for p in broken["problems"])
    wrong_prompt = NOTES.replace("input { title: String }", "input { title: Int }").replace(
        "key: input.title\n    row: { tagged", 'key: "fixed"\n    row: { tagged')
    report = check(read_folder(make_pack(tmp_path / "d", source=wrong_prompt)), REG)
    assert any("must be a String" in p for p in report["problems"])


def test_pack_tests_report_each_failure(tmp_path):
    folder = make_pack(tmp_path / "p", tests=[
        {"name": "passes", "workflow": "tag", "mocks": "tests/tag.json", "expect": {"outputs": {"key": "Hello"}}},
        {"name": "wrong output", "workflow": "tag", "mocks": "tests/tag.json", "expect": {"outputs": {"key": "Other"}}},
        {"name": "wrong status", "workflow": "tag", "mocks": "tests/tag.json", "expect": {"status": "failed"}},
        {"name": "inputs win", "workflow": "tag", "inputs": {"title": "Mine"}, "mocks": "tests/tag.json"}])
    results = {r["name"]: r for r in asyncio.run(run_tests(read_folder(folder), REG))}
    assert results["passes"]["ok"] and results["inputs win"]["ok"]
    assert results["wrong output"]["message"] == "the outputs differ from expect.outputs"
    assert results["wrong status"]["message"].startswith("expected failed, got succeeded")
    only = asyncio.run(run_tests(read_folder(folder), REG, "passes"))
    assert [r["name"] for r in only] == ["passes"]


# ---------------------------------------------------------------- the installed store

def test_install_verify_replace_and_remove(tmp_path):
    store = PackStore(tmp_path / "packs")
    assert store.ids() == []
    pack = read_folder(make_pack(tmp_path / "p"))
    with pytest.raises(PackError, match="changed since it was inspected"):
        store.install(pack, "0" * 64)
    target = store.install(pack, pack.sha256)
    assert target == tmp_path / "packs" / "notes_pack" and store.ids() == ["notes_pack"]
    assert store.verified("notes_pack", pack.sha256).sha256 == pack.sha256
    with pytest.raises(PackError, match="changed since you granted it"):
        store.verified("notes_pack", "1" * 64)
    (target / "workflows" / "notes.ael").write_text("changed", encoding="utf-8")
    with pytest.raises(PackError, match="changed after it was installed"):
        store.verified("notes_pack", None)
    newer = read_folder(make_pack(tmp_path / "p2", version="1.1.0"))
    store.install(newer, newer.sha256)  # replaces the changed install
    assert store.verified("notes_pack", newer.sha256).version == "1.1.0"
    assert store.pack_of(target / "workflows" / "notes.ael") == ("notes_pack", "workflows/notes.ael")
    assert store.pack_of(tmp_path / "p" / "workflows" / "notes.ael") is None
    assert store.pack_of(tmp_path / "packs" / "notes.ael") is None
    assert not [p for p in (tmp_path / "packs").iterdir() if p.name.startswith(".")]  # no staging left over
    assert store.remove("notes_pack") and not store.remove("notes_pack") and store.ids() == []
    with pytest.raises(PackError):
        store.verified("notes_pack", None)
    with pytest.raises(PackError):
        store.folder("../x")


def test_a_pack_with_problems_is_not_installed(tmp_path):
    folder = make_pack(tmp_path / "p")
    (folder / "README.md").write_text("changed", encoding="utf-8")
    pack = read_folder(folder)
    with pytest.raises(PackError, match="problems"):
        PackStore(tmp_path / "packs").install(pack, pack.sha256)
    assert not (tmp_path / "packs" / "notes_pack").exists()


# ---------------------------------------------------------------- the policy's grants

def test_a_pack_runs_with_its_own_grants_only(tmp_path):
    pol = Policy.from_dict({
        "permissions": {"filesystem.read": ["/"], "web.fetch": ["*"]},
        "approvals": {"effects": ["external"], "capabilities": ["table.upsert"]},
        "workspace": {"folders": [str(tmp_path)]},
        "packs": {"notes_pack": {"version": "1.0.0", "sha256": "a" * 64,
                                 "permissions": {"table.write": ["notes"], "filesystem.read": ["./inbox"]}}},
    }, base=str(tmp_path))
    grant = pol.packs["notes_pack"]
    assert grant.written == {"table.write": ["notes"], "filesystem.read": ["./inbox"]}
    narrowed = pol.for_pack("notes_pack")
    assert narrowed.permissions.to_dict() == {"filesystem.read": [str(tmp_path / "inbox")], "table.write": ["notes"]}
    assert not narrowed.permissions.has("web.fetch") and narrowed.workspace_folders == []
    assert narrowed.approval_capabilities == pol.approval_capabilities  # approvals stay the person's
    assert narrowed.needs_approval("table.upsert", "write")
    assert "notes_pack" in pol.describe()
    with pytest.raises(PolicyError, match="not granted"):
        pol.for_pack("other_pack")


@pytest.mark.parametrize("table, message", [
    ({"Bad": {"version": "1.0.0", "sha256": "a" * 64}}, "pack id"),
    ({"p": {"version": "1", "sha256": "a" * 64}}, "version"),
    ({"p": {"version": "1.0.0", "sha256": "xyz"}}, "sha256"),
    ({"p": {"version": "1.0.0", "sha256": "a" * 64, "permissions": {"table.write": "notes"}}}, "list of strings"),
    ({"p": {"version": "1.0.0", "sha256": "a" * 64, "grants": {}}}, "unknown keys"),
    ({"p": "yes"}, "must be a table"),
])
def test_bad_pack_grants_are_refused(tmp_path, table, message):
    with pytest.raises(PolicyError, match=message):
        Policy.from_dict({"packs": table}, base=str(tmp_path))


def test_built_in_packs_copy_cleanly(tmp_path):
    for pack_id in BUILT_IN_IDS:
        shutil.copytree(BUILT_IN / pack_id, tmp_path / pack_id)
        assert validate_manifest(read_folder(tmp_path / pack_id)) == []
