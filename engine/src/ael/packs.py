"""Packs: workflows, prompts, fixtures and a README, with a permission *request* (decision 0015; docs/PACKS.md).

A pack is a zip (`.aelpack`) or a folder holding `manifest.json`, the files it lists, and optionally
`manifest.json.minisig`, a minisign signature of the manifest's bytes. The manifest pins every other file by
SHA-256, so the signature (which the desktop app checks; the engine has no Ed25519) covers the whole pack.

Nothing in a pack is a grant. Installing copies its files into the profile (`packs/<id>/`); the person grants
what it asks for in the policy's `[packs.<id>]`, and only that pack's workflows get it (ael.policy.PackGrant).
Before a real run the engine checks the manifest's hash against the grant and each file against the manifest,
so a changed pack runs nothing for real until it is granted again.

Reading is defensive: text files only, no links, no absolute or `..` names, at most 200 files, 5 MB each and
20 MB in all (counted as the files are read, not from the zip's own claims). Standard library only.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import secrets
import shutil
import stat
import unicodedata
import zipfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from .documents.grants import SCOPES as DOCUMENT_SCOPES
from .fslinks import is_link

PACK_VERSION = 1
MANIFEST = "manifest.json"
SIGNATURE = "manifest.json.minisig"
EXTENSION = ".aelpack"
ALLOWED = (".ael", ".md", ".txt", ".json", ".csv", ".html", ".css")
MAX_FILES = 200
MAX_FILE = 5 * 1024 * 1024
MAX_TOTAL = 20 * 1024 * 1024
MAX_MANIFEST = 512 * 1024
MAX_SIGNATURE = 4096
ID = re.compile(r"[a-z][a-z0-9_]{0,63}")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)")
SHA256 = re.compile(r"[0-9a-f]{64}")
WORKFLOW_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}")
NAME_PART = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}")
CRON = re.compile(r"\S+( \S+){4}")
TOP_KEYS = ("pack_version", "id", "name", "version", "summary", "publisher", "licence", "homepage", "readme",
            "workflows", "permissions", "setup", "tests", "automations", "files")  # in the order `lock` writes them
CHOOSE = ("folder", "file")
SETUP_KINDS = ("model_role", "account", "key", "linkedin", "app")


class PackError(Exception):
    """The pack cannot be read, or is not a valid pack. `problems` lists every reason found."""

    def __init__(self, message: str, problems: list[str] | None = None):
        super().__init__(message)
        self.message = message
        self.problems = problems or [message]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------- reading


@dataclass
class Pack:
    manifest: dict
    manifest_bytes: bytes
    files: dict[str, bytes]  # every file but the manifest and the signature, by its name in the pack
    signature: str | None = None
    origin: str = ""
    extra: list[str] = field(default_factory=list)  # files the manifest does not list (an error at check)

    @property
    def sha256(self) -> str:
        return sha256(self.manifest_bytes)

    @property
    def id(self) -> str:
        return str(self.manifest.get("id", ""))

    @property
    def version(self) -> str:
        return str(self.manifest.get("version", ""))

    def text(self, name: str) -> str:
        return self.files[name].decode("utf-8")


def check_name(name: str) -> str:
    """A file name inside a pack: relative, `/`-separated, no `..`, an allowed text extension."""
    if not isinstance(name, str) or not name or len(name) > 300 or "\\" in name or name.startswith("/"):
        raise PackError(f"bad file name in the pack: {name!r}")
    if unicodedata.normalize("NFC", name) != name:
        raise PackError(f"file name {name!r} is not in NFC form")
    parts = PurePosixPath(name).parts
    if not parts or any(not NAME_PART.fullmatch(p) or p in (".", "..") for p in parts) or len(parts) > 6:
        raise PackError(f"bad file name in the pack: {name!r} (letters, digits, . _ - and folders only)")
    if name not in (MANIFEST, SIGNATURE) and not name.lower().endswith(ALLOWED):
        raise PackError(f"{name}: a pack holds text files only ({', '.join(ALLOWED)})")
    return name


def _load_manifest(data: bytes) -> dict:
    if len(data) > MAX_MANIFEST:
        raise PackError("manifest.json is too large")
    try:
        manifest = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise PackError(f"manifest.json is not valid JSON: {exc}") from None
    if not isinstance(manifest, dict):
        raise PackError("manifest.json must be an object")
    return manifest


def _decode_text(name: str, data: bytes) -> None:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise PackError(f"{name} is not UTF-8 text") from None
    if "\x00" in text:
        raise PackError(f"{name} is not a text file")


def _collect(entries) -> Pack:
    """`entries`: (name, reader) pairs, where reader(limit) returns at most limit + 1 bytes."""
    files: dict[str, bytes] = {}
    manifest_bytes = None
    signature = None
    seen: set[str] = set()
    total = 0
    for name, read in entries:
        check_name(name)
        folded = name.casefold()
        if folded in seen:
            raise PackError(f"{name} is in the pack twice (names are compared without case)")
        seen.add(folded)
        if len(seen) > MAX_FILES + 2:
            raise PackError(f"a pack holds at most {MAX_FILES} files")
        limit = MAX_MANIFEST if name == MANIFEST else MAX_SIGNATURE if name == SIGNATURE else MAX_FILE
        data = read(limit)
        if len(data) > limit:
            raise PackError(f"{name} is larger than {limit // 1024} KB" if limit < 1024 * 1024 else
                            f"{name} is larger than {limit // (1024 * 1024)} MB")
        total += len(data)
        if total > MAX_TOTAL:
            raise PackError(f"a pack is at most {MAX_TOTAL // (1024 * 1024)} MB")
        _decode_text(name, data)
        if name == MANIFEST:
            manifest_bytes = data
        elif name == SIGNATURE:
            signature = data.decode("utf-8")
        else:
            files[name] = data
    if manifest_bytes is None:
        raise PackError("the pack has no manifest.json")
    manifest = _load_manifest(manifest_bytes)
    listed = manifest.get("files") if isinstance(manifest.get("files"), dict) else {}
    extra = sorted(n for n in files if n not in listed)
    return Pack(manifest, manifest_bytes, files, signature, extra=extra)


def read_zip(data: bytes, origin: str = "") -> Pack:
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise PackError("not a pack: the file is not a zip archive") from None
    infos = archive.infolist()
    if len(infos) > MAX_FILES + 2 + 50:  # folder entries are allowed but counted
        raise PackError(f"a pack holds at most {MAX_FILES} files")

    def entries():
        for info in infos:
            # The name as stored: zipfile cuts `filename` at a NUL byte and, on Windows, turns `\` into `/`,
            # so the same archive would read differently on each OS.
            name = info.orig_filename
            if name.endswith("/") and not info.file_size:
                continue
            mode = (info.external_attr >> 16) & 0xFFFF
            if stat.S_ISLNK(mode):
                raise PackError(f"{name!r} is a link; a pack holds plain files only")
            if info.flag_bits & 0x1:
                raise PackError(f"{name!r} is encrypted")

            def read(limit: int, info=info) -> bytes:
                with archive.open(info) as fh:
                    return fh.read(limit + 1)

            yield name, read

    try:
        pack = _collect(entries())
    except (zipfile.BadZipFile, zipfile.LargeZipFile, NotImplementedError, OSError, EOFError) as exc:
        raise PackError(f"the pack's zip is damaged: {exc}") from None
    pack.origin = origin
    return pack


def read_folder(folder: str | Path) -> Pack:
    root = Path(folder)
    if not root.is_dir():
        raise PackError(f"{folder} is not a folder")

    def entries():
        count = 0
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
            for d in dirnames:
                if is_link(Path(dirpath) / d):
                    raise PackError(f"{d} is a link; a pack holds plain files only")
            for filename in sorted(filenames):
                if filename.startswith(".") and filename != ".gitkeep":
                    continue
                path = Path(dirpath) / filename
                if is_link(path) or not path.is_file():
                    raise PackError(f"{path.relative_to(root).as_posix()} is a link or not a plain file")
                count += 1
                if count > MAX_FILES + 2:
                    raise PackError(f"a pack holds at most {MAX_FILES} files")
                name = path.relative_to(root).as_posix()

                def read(limit: int, path=path) -> bytes:
                    with open(path, "rb") as fh:
                        return fh.read(limit + 1)

                yield name, read

    pack = _collect(entries())
    pack.origin = str(root)
    return pack


def read_pack(path: str | Path) -> Pack:
    """A pack from a `.aelpack` file or a folder."""
    path = Path(path)
    if path.is_dir():
        return read_folder(path)
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise PackError(f"cannot read {path}: {exc.strerror}") from None
    if size > MAX_TOTAL + 1024 * 1024:
        raise PackError(f"a pack is at most {MAX_TOTAL // (1024 * 1024)} MB")
    with open(path, "rb") as fh:
        return read_zip(fh.read(), str(path))


# ---------------------------------------------------------------- the manifest


def _str(m: dict, key: str, limit: int, problems: list[str], required: bool = True) -> str:
    value = m.get(key)
    if value is None and not required:
        return ""
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        problems.append(f"manifest: {key} must be text of 1 to {limit} characters")
        return ""
    return value.strip()


def validate_manifest(pack: Pack) -> list[str]:
    """Structural problems of the manifest and the files (hashes included). Empty when it is well formed."""
    m = pack.manifest
    problems: list[str] = []
    unknown = set(m) - set(TOP_KEYS)
    if unknown:
        problems.append(f"manifest: unknown keys {', '.join(sorted(unknown))}")
    if m.get("pack_version") != PACK_VERSION:
        problems.append(f"manifest: pack_version must be {PACK_VERSION}")
    if not isinstance(m.get("id"), str) or not ID.fullmatch(m["id"]):
        problems.append("manifest: id must be 1-64 lower-case letters, digits or _, starting with a letter")
    if not isinstance(m.get("version"), str) or not VERSION.fullmatch(m["version"]):
        problems.append("manifest: version must be MAJOR.MINOR.PATCH, such as 1.0.0")
    _str(m, "name", 60, problems)
    _str(m, "summary", 200, problems)
    _str(m, "publisher", 100, problems)
    _str(m, "licence", 60, problems)
    homepage = m.get("homepage")
    if homepage is not None and (not isinstance(homepage, str) or not homepage.startswith("https://")
                                 or len(homepage) > 300):
        problems.append("manifest: homepage must be an https URL")

    listed = m.get("files")
    if not isinstance(listed, dict) or not listed:
        problems.append("manifest: files must map each file of the pack to its sha256 and bytes "
                        "(`ael pack lock` writes it)")
        listed = {}
    for name, entry in listed.items():
        try:
            check_name(name)
        except PackError as exc:
            problems.append(f"manifest: {exc.message}")
            continue
        if name in (MANIFEST, SIGNATURE):
            problems.append(f"manifest: files cannot list {name}")
            continue
        if not isinstance(entry, dict) or set(entry) != {"sha256", "bytes"} or not isinstance(entry.get("sha256"), str) \
                or not SHA256.fullmatch(entry["sha256"]) or not isinstance(entry.get("bytes"), int):
            problems.append(f"manifest: files[{name!r}] must be {{\"sha256\": <hex>, \"bytes\": <size>}}")
            continue
        data = pack.files.get(name)
        if data is None:
            problems.append(f"{name} is listed in the manifest but missing from the pack")
        elif sha256(data) != entry["sha256"] or len(data) != entry["bytes"]:
            problems.append(f"{name} does not match its SHA-256 in the manifest: the pack was changed after it "
                            "was locked")
    for name in pack.extra:
        problems.append(f"{name} is in the pack but not listed in the manifest")

    readme = m.get("readme", "README.md")
    if not isinstance(readme, str) or readme not in listed or not readme.endswith(".md"):
        problems.append("manifest: the pack needs a README (readme, default README.md, listed in files)")

    def known(name: Any, what: str, ext: tuple[str, ...]) -> bool:
        if not isinstance(name, str) or name not in listed:
            problems.append(f"manifest: {what} {name!r} is not a file of the pack")
            return False
        if not name.endswith(ext):
            problems.append(f"manifest: {what} {name!r} must end with {' or '.join(ext)}")
            return False
        return True

    workflows = m.get("workflows")
    if not isinstance(workflows, list) or not workflows:
        problems.append("manifest: workflows must list the workflows the pack offers")
        workflows = []
    seen_wf = set()
    for n, w in enumerate(workflows):
        at = f"manifest: workflows[{n}]"
        if not isinstance(w, dict):
            problems.append(f"{at} must be an object")
            continue
        extra = set(w) - {"file", "workflow", "title", "summary", "inputs"}
        if extra:
            problems.append(f"{at}: unknown keys {', '.join(sorted(extra))}")
        known(w.get("file"), f"{at}.file", (".ael",))
        if not isinstance(w.get("workflow"), str) or not WORKFLOW_NAME.fullmatch(w["workflow"]):
            problems.append(f"{at}.workflow must name a workflow of the file")
        elif w["workflow"] in seen_wf:
            problems.append(f"{at}: workflow {w['workflow']} is listed twice")
        seen_wf.add(w.get("workflow"))
        if not isinstance(w.get("title"), str) or not 0 < len(w["title"].strip()) <= 80:
            problems.append(f"{at}.title must be text of 1 to 80 characters")
        if w.get("summary") is not None and (not isinstance(w["summary"], str) or len(w["summary"]) > 300):
            problems.append(f"{at}.summary must be text of at most 300 characters")
        inputs = w.get("inputs", {})
        if not isinstance(inputs, dict):
            problems.append(f"{at}.inputs must map input names to {{\"prompt\": file}}")
            continue
        for name, spec in inputs.items():
            if not isinstance(spec, dict) or set(spec) != {"prompt"}:
                problems.append(f"{at}.inputs.{name} must be {{\"prompt\": \"prompts/<file>.md\"}}")
            else:
                known(spec["prompt"], f"{at}.inputs.{name}.prompt", (".md", ".txt"))

    perms = m.get("permissions", [])
    if not isinstance(perms, list):
        problems.append("manifest: permissions must be a list of requests")
        perms = []
    seen_scope = set()
    for n, p in enumerate(perms):
        at = f"manifest: permissions[{n}]"
        if not isinstance(p, dict):
            problems.append(f"{at} must be an object")
            continue
        extra = set(p) - {"scope", "values", "choose", "ask", "why", "optional"}
        if extra:
            problems.append(f"{at}: unknown keys {', '.join(sorted(extra))}")
        scope = p.get("scope")
        if not isinstance(scope, str) or not re.fullmatch(r"[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*", scope):
            problems.append(f"{at}.scope must be a permission scope, such as web.fetch")
        elif scope in seen_scope:
            problems.append(f"{at}: {scope} is requested twice; give all its values in one request")
        seen_scope.add(scope)
        forms = [k for k in ("values", "choose", "ask") if k in p]
        if len(forms) != 1:
            problems.append(f"{at}: give exactly one of values, choose (folder or file) and ask (a label)")
        if "values" in p and (not isinstance(p["values"], list) or not p["values"] or not all(
                isinstance(v, str) and 0 < len(v) <= 500 for v in p["values"])):
            problems.append(f"{at}.values must be a list of resources, such as [\"*\"] or [\"leads\"]")
        if "choose" in p and p["choose"] not in CHOOSE:
            problems.append(f"{at}.choose must be folder or file")
        if "ask" in p and (not isinstance(p["ask"], str) or not 0 < len(p["ask"]) <= 100):
            problems.append(f"{at}.ask must be a short label for what the person types")
        if not isinstance(p.get("why"), str) or not 0 < len(p["why"].strip()) <= 300:
            problems.append(f"{at}.why must say, in at most 300 characters, why the pack needs it")
        if "optional" in p and not isinstance(p["optional"], bool):
            problems.append(f"{at}.optional must be true or false")

    for n, s in enumerate(m.get("setup", []) if isinstance(m.get("setup", []), list) else [None]):
        at = f"manifest: setup[{n}]"
        if not isinstance(s, dict) or s.get("kind") not in SETUP_KINDS or set(s) - {"kind", "name", "why"} \
                or not isinstance(s.get("why"), str) or (s.get("name") is not None and not isinstance(s["name"], str)):
            problems.append(f"{at} must be {{\"kind\": one of {', '.join(SETUP_KINDS)}, \"name\"?, \"why\"}}")

    tests = m.get("tests", [])
    if not isinstance(tests, list):
        problems.append("manifest: tests must be a list")
        tests = []
    for n, t in enumerate(tests):
        at = f"manifest: tests[{n}]"
        if not isinstance(t, dict):
            problems.append(f"{at} must be an object")
            continue
        extra = set(t) - {"name", "workflow", "inputs", "mocks", "expect"}
        if extra:
            problems.append(f"{at}: unknown keys {', '.join(sorted(extra))}")
        if not isinstance(t.get("name"), str) or not t["name"].strip():
            problems.append(f"{at}.name must say what it tests")
        if t.get("workflow") not in seen_wf:
            problems.append(f"{at}.workflow must be one of the pack's workflows")
        if not isinstance(t.get("inputs", {}), dict):
            problems.append(f"{at}.inputs must be an object")
        if known(t.get("mocks"), f"{at}.mocks", (".json",)):
            try:
                json.loads(pack.text(t["mocks"]))
            except (ValueError, KeyError):
                problems.append(f"{at}.mocks: {t['mocks']} is not valid JSON")
        expect = t.get("expect", {})
        if not isinstance(expect, dict) or set(expect) - {"status", "outputs"} or expect.get("status", "succeeded") \
                not in ("succeeded", "failed"):
            problems.append(f"{at}.expect must be {{\"status\"?: succeeded or failed, \"outputs\"?: {{...}}}}")

    autos = m.get("automations", [])
    if not isinstance(autos, list):
        problems.append("manifest: automations must be a list")
        autos = []
    for n, a in enumerate(autos):
        at = f"manifest: automations[{n}]"
        if not isinstance(a, dict) or set(a) - {"title", "workflow", "kind", "schedule", "input", "inputs", "pattern"}:
            problems.append(f"{at} must be {{title, workflow, kind, schedule?, input?, inputs?, pattern?}}")
            continue
        if a.get("workflow") not in seen_wf:
            problems.append(f"{at}.workflow must be one of the pack's workflows")
        if a.get("kind") not in ("schedule", "folder", "webhook", "mail"):
            problems.append(f"{at}.kind must be schedule, folder, webhook or mail")
        if a.get("kind") == "schedule" and not (isinstance(a.get("schedule"), str) and CRON.fullmatch(a["schedule"])):
            problems.append(f"{at}.schedule must be a cron line of five fields, such as 0 8 * * 1-5")
        if not isinstance(a.get("title"), str) or not a["title"].strip():
            problems.append(f"{at}.title must say what it does")
    return problems


def lock(folder: str | Path) -> dict:
    """Writes `files` (every file's SHA-256 and size) into a pack folder's manifest.json; returns the manifest."""
    root = Path(folder)
    path = root / MANIFEST
    try:
        manifest = _load_manifest(path.read_bytes())
    except OSError as exc:
        raise PackError(f"cannot read {path}: {exc.strerror}") from None
    manifest["files"] = {}
    pack = read_folder(root)
    manifest["files"] = {name: {"sha256": sha256(data), "bytes": len(data)} for name, data in sorted(pack.files.items())}
    ordered = {k: manifest[k] for k in sorted(manifest, key=lambda k: TOP_KEYS.index(k) if k in TOP_KEYS else 99)}
    path.write_text(json.dumps(ordered, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    return ordered


def build(folder: str | Path) -> bytes:
    """A `.aelpack` zip of a locked pack folder: sorted names, fixed times, deflated. Checks the hashes first."""
    pack = read_folder(folder)
    problems = validate_manifest(pack)
    if problems:
        raise PackError("the pack has problems", problems)
    buffer = io.BytesIO()
    names = [MANIFEST] + ([SIGNATURE] if pack.signature is not None else []) + sorted(pack.files)
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for name in names:
            data = pack.manifest_bytes if name == MANIFEST else (
                pack.signature.encode("utf-8") if name == SIGNATURE else pack.files[name])
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            z.writestr(info, data)
    return buffer.getvalue()


# ---------------------------------------------------------------- checking against this engine


def _subset(expected: Any, actual: Any) -> bool:
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(k in actual and _subset(v, actual[k]) for k, v in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and len(expected) == len(actual) and all(
            _subset(e, a) for e, a in zip(expected, actual))
    if isinstance(expected, float) or isinstance(actual, float):
        try:
            return abs(float(expected) - float(actual)) < 1e-9
        except (TypeError, ValueError):
            return False
    return expected == actual


def workflow_entries(pack: Pack) -> list[dict]:
    return [w for w in pack.manifest.get("workflows", []) if isinstance(w, dict)]


def entry(pack: Pack, workflow: str) -> dict | None:
    return next((w for w in workflow_entries(pack) if w.get("workflow") == workflow), None)


def prompt_inputs(pack: Pack, workflow: str) -> dict[str, str]:
    """The inputs a workflow gets from the pack's prompt files: name to text."""
    found = entry(pack, workflow) or {}
    out = {}
    for name, spec in (found.get("inputs") or {}).items():
        try:
            out[name] = pack.text(spec["prompt"]).strip()
        except (KeyError, TypeError, UnicodeDecodeError):
            pass
    return out


def check(pack: Pack, registry) -> dict:
    """The inspection report the app shows before an install: the manifest's facts, each workflow (its inputs,
    effect, scopes, plan), the permission request with the workflows that need each scope, problems (which
    block an install) and warnings."""
    from .checker import check_source
    from .ir import IRError, lower
    from .plan import render_plan

    problems = validate_manifest(pack)
    warnings: list[str] = []
    m = pack.manifest
    needed: dict[str, list[str]] = {}
    workflows = []
    compiled: dict[str, Any] = {}
    for w in workflow_entries(pack):
        file, name = w.get("file"), w.get("workflow")
        info: dict[str, Any] = {"file": file, "workflow": name, "title": w.get("title"), "summary": w.get("summary"),
                                "inputs": [], "effect": None, "scopes": [], "plan": None, "ok": False}
        workflows.append(info)
        if not isinstance(file, str) or file not in pack.files or not isinstance(name, str):
            continue
        if file not in compiled:
            compiled[file] = check_source(pack.text(file), registry)
        result = compiled[file]
        if not result.ok:
            for d in result.diagnostics.sorted():
                if d.severity.value == "error":
                    problems.append(f"{file}:{d.span.line}: {d.message} [{d.code}]")
            continue
        wf = result.workflows.get(name)
        if wf is None:
            problems.append(f"{file} has no workflow {name}")
            continue
        prompts = (w.get("inputs") or {})
        for pname in prompts:
            param = wf.inputs.get(pname)
            if param is None:
                problems.append(f"workflow {name} has no input {pname} for its prompt")
            elif param.type_text.rstrip("?") != "String":
                problems.append(f"workflow {name}: input {pname} takes a prompt, so it must be a String")
        texts = prompt_inputs(pack, name)
        for p in wf.inputs.values():
            info["inputs"].append({"name": p.name, "type": p.type_text, "required": p.required and p.name not in texts,
                                   "prompt": texts.get(p.name)})
        # document scopes are not granted to a pack: its runs ask for documents as any run does (decision 0025)
        scopes = sorted({r.scope for r in wf.requirements if r.scope and r.scope not in DOCUMENT_SCOPES})
        info.update(effect=wf.effect, scopes=scopes, ok=True)
        for scope in scopes:
            needed.setdefault(scope, []).append(name)
        try:
            doc = lower(result, pack.text(file), f"pack:{pack.id}/{file}")
            info["plan"] = render_plan(doc, name)
        except IRError as exc:
            problems.append(f"{file}: cannot be compiled: {exc}")
        for d in result.diagnostics.sorted():
            if d.severity.value != "error":
                warnings.append(f"{file}:{d.span.line}: {d.message} [{d.code}]")
    requested = []
    asked = set()
    for p in m.get("permissions", []) if isinstance(m.get("permissions"), list) else []:
        if not isinstance(p, dict) or not isinstance(p.get("scope"), str):
            continue
        scope = p["scope"]
        asked.add(scope)
        if scope not in needed:
            warnings.append(f"the pack asks for {scope}, which none of its workflows needs; it is left out")
            continue
        requested.append({"scope": scope, "values": p.get("values"), "choose": p.get("choose"), "ask": p.get("ask"),
                          "why": p.get("why"), "optional": bool(p.get("optional", False)), "needed_by": needed[scope]})
    for scope, names in sorted(needed.items()):
        if scope not in asked:
            problems.append(f"{', '.join(names)} needs {scope}, which the pack does not ask for")
    return {
        "id": pack.id, "name": m.get("name"), "version": pack.version, "summary": m.get("summary"),
        "publisher": m.get("publisher"), "licence": m.get("licence"), "homepage": m.get("homepage"),
        "sha256": pack.sha256, "manifest": pack.manifest_bytes.decode("utf-8"), "signature": pack.signature,
        "readme": pack.text(m["readme"] if isinstance(m.get("readme"), str) else "README.md")
        if (m.get("readme") or "README.md") in pack.files else "",
        "workflows": workflows, "permissions": requested,
        "setup": m.get("setup", []) if isinstance(m.get("setup"), list) else [],
        "automations": m.get("automations", []) if isinstance(m.get("automations"), list) else [],
        "tests": [t.get("name") for t in m.get("tests", []) if isinstance(t, dict)] if isinstance(m.get("tests"), list) else [],
        "files": len(pack.files), "bytes": sum(len(d) for d in pack.files.values()),
        "problems": problems, "warnings": warnings, "ok": not problems,
    }


# Pure capabilities a pack test runs for real unless the mocks answer them: deterministic, no I/O.
PURE = ("data.hash", "data.parse_json", "data.to_json", "data.parse_csv", "document.chunk", "vector.rank")


async def run_tests(pack: Pack, registry, only: str | None = None) -> list[dict]:
    """Runs the pack's tests as mock runs: every capability answers from the test's mocks (pure data ones may
    run for real), every scope is granted and every approval is given. Returns one result per test."""
    from .checker import check_source
    from .ir import lower
    from .policy import Policy
    from .runtime import Bindings, MockProvider, RunOptions, Runtime
    from .runtime.errors import AELRuntimeError

    results = []
    for t in pack.manifest.get("tests", []):
        if not isinstance(t, dict) or (only is not None and t.get("name") != only):
            continue
        name, workflow = t.get("name"), t.get("workflow")
        out: dict[str, Any] = {"name": name, "workflow": workflow, "ok": False, "status": None, "message": None}
        results.append(out)
        found = entry(pack, workflow)
        if found is None:
            out["message"] = f"no workflow {workflow}"
            continue
        result = check_source(pack.text(found["file"]), registry)
        if not result.ok:
            out["message"] = "the workflow has errors"
            continue
        doc = lower(result, pack.text(found["file"]), f"pack:{pack.id}/{found['file']}")
        try:
            mocks = json.loads(pack.text(t["mocks"]))
            bindings = Bindings()
            pure = {n: c for n, c in doc["capabilities"].items() if n.split("@")[0] in PURE}
            if pure:
                bindings.bind_contracts(pure)
            MockProvider(mocks).bind_into(bindings)
        except Exception as exc:  # a bad mock file is the test's failure, not the runner's
            out["message"] = f"bad mocks: {exc}"
            continue
        inputs = {**prompt_inputs(pack, workflow), **(t.get("inputs") or {})}
        # Every call answers from the mocks (or is pure), so approvals are granted: a test checks the workflow's
        # logic, and an approval it would wait for in a real run is part of that logic.
        options = RunOptions(policy=Policy.permissive({p["scope"] for c in doc["capabilities"].values()
                                                       for p in c.get("permissions", [])}),
                             workdir="/nonexistent", approver=lambda request: True)
        try:
            run = await Runtime(doc, bindings, options).run(workflow, inputs)
        except AELRuntimeError as exc:
            out["message"] = f"{type(exc).__name__}: {exc}"
            continue
        except Exception as exc:
            out["message"] = f"{type(exc).__name__}: {exc}"
            continue
        status = run.status if hasattr(run, "status") else run.get("status")
        outputs = run.outputs if hasattr(run, "outputs") else run.get("outputs")
        error = run.error if hasattr(run, "error") else run.get("error")
        out["status"], out["outputs"] = status, outputs
        expect = t.get("expect") or {}
        want = expect.get("status", "succeeded")
        if status != want:
            detail = (error or {}).get("message") if isinstance(error, dict) else error
            out["message"] = f"expected {want}, got {status}" + (f": {detail}" if detail else "")
            continue
        if "outputs" in expect and not _subset(expect["outputs"], outputs):
            out["message"] = "the outputs differ from expect.outputs"
            out["expected"] = expect["outputs"]
            continue
        out["ok"] = True
    return results


# ---------------------------------------------------------------- installed packs


class PackStore:
    """Installed packs in a profile: `<root>/<id>/` holds the pack's files exactly as listed."""

    def __init__(self, root: str | Path):
        self.root = Path(root)

    def folder(self, pack_id: str) -> Path:
        if not ID.fullmatch(pack_id or ""):
            raise PackError(f"invalid pack id {pack_id!r}")
        return self.root / pack_id

    def ids(self) -> list[str]:
        if not self.root.is_dir():
            return []
        return sorted(p.name for p in self.root.iterdir() if p.is_dir() and ID.fullmatch(p.name))

    def get(self, pack_id: str) -> Pack | None:
        folder = self.folder(pack_id)
        if not folder.is_dir():
            return None
        return read_folder(folder)

    def install(self, pack: Pack, expected_sha256: str) -> Path:
        """Copies a checked pack into the profile, replacing an older install of it. `expected_sha256` is the
        manifest the person saw; a different one is refused."""
        if pack.sha256 != expected_sha256:
            raise PackError("the pack changed since it was inspected: inspect it again")
        problems = validate_manifest(pack)
        if problems:
            raise PackError("the pack has problems", problems)
        target = self.folder(pack.id)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        staging = self.root / f".staging-{secrets.token_hex(6)}"
        try:
            staging.mkdir(mode=0o700)
            (staging / MANIFEST).write_bytes(pack.manifest_bytes)
            if pack.signature is not None:
                (staging / SIGNATURE).write_text(pack.signature, encoding="utf-8", newline="")
            for name, data in pack.files.items():
                path = staging / name
                path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                path.write_bytes(data)
            old = None
            if target.exists():
                old = self.root / f".old-{pack.id}-{secrets.token_hex(6)}"
                os.replace(target, old)
            os.replace(staging, target)
            if old is not None:
                shutil.rmtree(old, ignore_errors=True)
        finally:
            if staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
        return target

    def remove(self, pack_id: str) -> bool:
        folder = self.folder(pack_id)
        if not folder.is_dir():
            return False
        old = self.root / f".old-{pack_id}-{secrets.token_hex(6)}"
        os.replace(folder, old)
        shutil.rmtree(old, ignore_errors=True)
        return True

    def verified(self, pack_id: str, granted_sha256: str | None) -> Pack:
        """The installed pack, checked: its files match its manifest and, when given, its manifest matches the
        grant. Raises PackError saying what to do."""
        pack = self.get(pack_id)
        if pack is None:
            raise PackError(f"pack {pack_id} is not installed")
        problems = validate_manifest(pack)
        if problems:
            raise PackError(f"pack {pack_id}'s files were changed after it was installed: install it again",
                            problems)
        if granted_sha256 is not None and pack.sha256 != granted_sha256:
            raise PackError(f"pack {pack_id} changed since you granted it: grant it again on the Packs screen")
        return pack

    def pack_of(self, path: str | Path) -> tuple[str, str] | None:
        """(pack id, file name in the pack) when `path` is a file of an installed pack."""
        try:
            resolved = Path(path).resolve()
            rel = resolved.relative_to(self.root.resolve())
        except (OSError, ValueError):
            return None
        parts = rel.parts
        if len(parts) < 2 or not ID.fullmatch(parts[0]):
            return None
        return parts[0], PurePosixPath(*parts[1:]).as_posix()
