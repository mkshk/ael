"""Saved tools: a workflow offered as a capability, `tool.<name>`.

A tool is an AEL file with exactly one workflow. Saving it compiles it and derives a capability
contract from it:

* inputs: the workflow's `input` block (types as written, defaults when they are constants);
* output: a record `Tool<Name>Output` holding the workflow's outputs;
* effect: the strongest effect of its steps; idempotent only when that effect is `read`;
* permissions: the scopes its steps need, as for `use workflow.x`. A caller must grant every one
  of them (permissions only shrink), and at run time the tool gets the caller's grants narrowed
  by its own `permissions` block, exactly as a sub-workflow does.

The contract goes into the registry next to the built-in ones, so `use tool.<name>` type-checks like
any capability. Lowering embeds the tool's compiled workflow in the caller's IR (see docs/IR.md,
"Workflows as capabilities"): a stored run never depends on the library, and a later edit of the
tool cannot change it.

Version 1 rules, enforced here: one workflow and no module-level agents; a tool cannot use another
tool; the schemas a tool declares become registry types, so their names must be unique across the
built-in manifests and every saved tool.

`ToolLibrary` keeps tools as files in a folder (`<name>.ael` plus `<name>.json` with the version,
ui metadata and the time it was saved), and the versions a save replaced in `history/<name>/` (the last
20). Saving without a version bumps it from what changed (decision 0015, item 12): major when callers would
notice (an input removed or retyped, a new required input, an output field removed or retyped, a stronger
effect, a new scope), minor when it only adds, patch when only the source changed. Standard library only.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from . import ast as A
from . import types as ty
from .capabilities.contract import (MANIFEST_VERSION, TOOL_PREFIX, VERSION_RE, ManifestError, _type, _ui,
                                    parse_manifest)
from .capabilities.registry import Registry
from .checker import check_source
from .fslinks import has_link, is_link
from .ir import IRError, lower, validate
from .runtime.errors import EvaluationError
from .runtime.evaluator import Evaluator

TOOL_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")
DEFAULT_VERSION = "1.0.0"
DEFAULT_ICON = "wrench"
KEEP_VERSIONS = 20
EFFECT_ORDER = ("read", "write", "external", "irreversible")


class ToolError(Exception):
    """The tool cannot be saved or loaded. `diagnostics` holds compiler diagnostics (as dicts) when any."""

    def __init__(self, message: str, diagnostics: list[dict] | None = None):
        super().__init__(message)
        self.message = message
        self.diagnostics = diagnostics or []


@dataclass
class Tool:
    name: str
    version: str
    source: str
    ui: dict
    manifest: dict | None = None  # the derived manifest: one `tool.<name>` contract and its types
    ir: dict | None = None  # the tool's own compiled IR
    problems: list[dict] = field(default_factory=list)  # why it is not available, when it is not
    updated: str | None = None
    warnings: list[dict] = field(default_factory=list)

    @property
    def capability(self) -> str:
        return TOOL_PREFIX + self.name

    @property
    def ref(self) -> str:
        return f"{self.capability}@{self.version}"

    @property
    def ok(self) -> bool:
        return self.manifest is not None and not self.problems


def camel(name: str) -> str:
    return "".join(part[:1].upper() + part[1:] for part in name.split("_") if part)


def output_record(name: str) -> str:
    return f"Tool{camel(name)}Output"


def _problem(code: str, message: str, hint: str | None = None) -> dict:
    return {"code": code, "severity": "error", "message": message, "line": 0, "col": 0, "hint": hint}


def _type_text(t: ty.Type, records: dict[str, ty.Record]) -> str:
    """`t` in AEL type syntax when that reads back as the same type; otherwise Any (anonymous records)."""
    text = str(t)
    try:
        if _type(text, records, "tool", "type") == t:
            return text
    except ManifestError:
        pass
    return "Any?" if t.optional else "Any"


def _check_name(name: Any) -> str:
    if not isinstance(name, str) or not TOOL_NAME.fullmatch(name):
        raise ToolError(f"invalid tool name {name!r}: use 1-64 lower-case letters, digits or '_', "
                        "starting with a letter")
    return name


def _check_ui(name: str, ui: Any, description: str) -> dict:
    defaults = {"display_name": name.replace("_", " ").capitalize()[:60], "category": "tools",
                "icon": DEFAULT_ICON}
    if description:
        defaults["summary"] = description if len(description) <= 160 else description[:159] + "…"
    try:
        given = _ui(ui, f"tool:{name}", "ui") or {}
    except ManifestError as exc:
        raise ToolError(exc.message) from None
    return {**defaults, **given}


def build_tool(name: str, source: str, registry: Registry, version: str = DEFAULT_VERSION,
               ui: dict | None = None) -> Tool:
    """Compile a tool against `registry` and derive its contract. Raises ToolError. The registry is not
    changed; `Registry.add_tool(tool.manifest, tool.ir, ...)` makes the tool available."""
    _check_name(name)
    if not isinstance(version, str) or not VERSION_RE.fullmatch(version):
        raise ToolError(f"invalid tool version {version!r}: use MAJOR.MINOR.PATCH, e.g. 1.0.0")
    result = check_source(source, registry)
    if not result.ok:
        ordered = sorted(result.diagnostics.sorted(), key=lambda d: d.severity.value != "error")  # errors first
        raise ToolError("the tool has errors", [d.to_dict() for d in ordered])
    module = result.module
    if len(module.workflows) != 1:
        raise ToolError("the tool has errors", [_problem(
            "E0313", f"a tool holds exactly one workflow; this file has {len(module.workflows)}",
            "save each workflow as its own tool, or call the others from it as steps of one workflow")])
    if module.agents:
        raise ToolError("the tool has errors", [_problem(
            "E0313", "a tool cannot declare module-level agents",
            "declare the agent inside the workflow (`workflow ... { agent name { ... } }`)")])
    nested = sorted({info.spec.name for info in result.steps.values() if info.spec is not None and info.spec.is_tool})
    if nested:
        raise ToolError("the tool has errors", [_problem(
            "E0312", f"a tool cannot use another saved tool ({', '.join(nested)})",
            "use the capabilities that tool uses instead")])
    try:
        ir = lower(result, source, f"tool:{name}")
    except IRError as exc:
        raise ToolError(f"the tool cannot be compiled: {exc}") from None
    problems = validate(ir)
    if problems:
        raise ToolError(f"the tool's IR is invalid: {problems[0]}")

    (wf,) = module.workflows
    info = result.workflows[wf.name]
    records = {**registry.records, **result.schemas}

    types: dict[str, dict[str, str]] = {}
    for decl in module.schemas:  # declaration order is dependency order (schemas are defined before use)
        rec = result.schemas[decl.name]
        types[decl.name] = {f: _type_text(t, records) for f, t in rec.fields}

    evaluator = Evaluator(ir.get("types", {}))
    ir_inputs = ir["workflows"][wf.name]["inputs"]
    inputs: dict[str, dict] = {}
    for p in info.inputs.values():
        entry: dict[str, Any] = {"type": p.type_text}
        default = ir_inputs.get(p.name, {}).get("default")
        if default is not None:
            try:
                entry["default"] = evaluator.eval(default, {})
            except EvaluationError as exc:
                raise ToolError(f"the default of input '{p.name}' is not a constant: {exc}") from None
        inputs[p.name] = entry

    out_fields = {k: _type_text(t, records) for k, t in info.output_type.fields}
    output = "Any"
    if out_fields:
        output = output_record(name)
        if output in records:
            raise ToolError("the tool has errors", [_problem(
                "E0202", f"type '{output}' is already defined; a tool's output record is named {output}",
                "rename the schema")])
        types[output] = out_fields

    # The scopes its steps need, as for `use workflow.x` (under `permissions: read_only` they are not declared).
    # A scope whose declared values are exactly [input.x] names that input as its target, as a capability would.
    needed = {req.scope for req in info.requirements if req.scope}
    declared = {e.key: e for e in (wf.permissions.entries if wf.permissions is not None else [])}
    permissions: list[dict] = []
    for scope in [k for k in declared if k in needed] + sorted(needed - set(declared)):
        perm: dict[str, Any] = {"scope": scope}
        value = declared[scope].value if scope in declared else None
        items = value.items if isinstance(value, A.ListExpr) else []
        if len(items) == 1 and isinstance(items[0], A.Attr) and isinstance(items[0].obj, A.Name) \
                and items[0].obj.id == "input" and items[0].name in info.inputs:
            perm["target"] = items[0].name
        permissions.append(perm)

    description = (wf.description or "").strip()
    capability = {
        "name": TOOL_PREFIX + name,
        "version": version,
        "description": description or f"the saved tool {name}",
        "input": inputs,
        "output": output,
        "effect": info.effect,
        "idempotent": info.effect == "read",
        "permissions": permissions,
        "binding": {"tool": name},
        "ui": _check_ui(name, ui, description),
    }
    manifest = {"manifest_version": MANIFEST_VERSION, "description": f"saved tool {name}",
                "types": types, "capabilities": [capability]}
    try:
        parse_manifest(manifest, f"tool:{name}", registry.records, allow_tools=True)
    except ManifestError as exc:
        raise ToolError(f"the tool's contract is invalid: {exc.message}") from None
    warnings = [d.to_dict() for d in result.diagnostics.sorted() if d.severity.value != "error"]
    return Tool(name, version, source, capability["ui"], manifest, ir, warnings=warnings)


def _optional(entry: dict) -> bool:
    return "default" in entry or str(entry.get("type", "")).endswith("?")


def change_of(old: dict, new: dict) -> str:
    """How much a tool's contract changed between two saves: "major", "minor", "patch" (only the source) or
    "same" (no change at all, source included, which the caller decides)."""
    major = minor = False
    old_in, new_in = old.get("input", {}), new.get("input", {})
    for name, entry in old_in.items():
        if name not in new_in or new_in[name].get("type") != entry.get("type"):
            major = True
        elif _optional(entry) and not _optional(new_in[name]):  # callers that left it out now fail
            major = True
        elif not _optional(entry) and _optional(new_in[name]):
            minor = True
    for name, entry in new_in.items():
        if name not in old_in:
            if _optional(entry):
                minor = True
            else:
                major = True
    old_types, new_types = old.get("_types", {}), new.get("_types", {})
    old_out = old_types.get(old.get("output"), None) if old.get("output") != "Any" else None
    new_out = new_types.get(new.get("output"), None) if new.get("output") != "Any" else None
    if (old_out is None) != (new_out is None):
        major = True
    elif old_out is not None and new_out is not None:
        for field_name, t in old_out.items():
            if new_out.get(field_name) != t:
                major = True
        if set(new_out) - set(old_out):
            minor = True
    old_effect, new_effect = EFFECT_ORDER.index(old["effect"]), EFFECT_ORDER.index(new["effect"])
    if new_effect > old_effect:
        major = True
    elif new_effect < old_effect:
        minor = True
    old_scopes = {p["scope"] for p in old.get("permissions", [])}
    new_scopes = {p["scope"] for p in new.get("permissions", [])}
    if new_scopes - old_scopes:
        major = True
    elif old_scopes - new_scopes:
        minor = True
    return "major" if major else "minor" if minor else "patch"


def bump(version: str, change: str) -> str:
    major, minor, patch = (int(p) for p in version.split("."))
    if change == "major":
        return f"{major + 1}.0.0"
    if change == "minor":
        return f"{major}.{minor + 1}.0"
    return f"{major}.{minor}.{patch + 1}"


def _version_key(version: str) -> tuple[int, int, int]:
    try:
        a, b, c = (int(p) for p in version.split("."))
        return a, b, c
    except ValueError:
        return 0, 0, 0


def _contract(tool: Tool) -> dict:
    (cap,) = tool.manifest["capabilities"]
    return {**cap, "_types": tool.manifest.get("types", {})}


def _write_atomic(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_text(path: Path) -> str:
    """A regular file's text. FileNotFoundError for a symlink, a FIFO or anything else that is not a regular
    file: no link in the library is read through (tests/test_path_safety.py)."""
    if is_link(path):
        raise FileNotFoundError(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        raise
    except OSError:
        raise FileNotFoundError(path) from None  # ELOOP: it became a link after the check
    with os.fdopen(fd, "rb") as fh:
        if not stat.S_ISREG(os.fstat(fh.fileno()).st_mode):
            raise FileNotFoundError(path)
        return fh.read().decode("utf-8")


class ToolLibrary:
    """Saved tools in a folder: `<name>.ael` (the source) and `<name>.json` (version, ui, updated).

    No symlink in the folder is followed: a tool file, the history folder or a kept version that is a link
    reads as missing, is never written through and never deleted through (SECURITY.md, "A local
    unprivileged attacker")."""

    def __init__(self, root: str | Path):
        self.root = Path(root)

    def _plain(self, path: Path) -> bool:
        """True if neither the folder itself nor any part of `path` below it is a link (a symlink, or on
        Windows a junction)."""
        return not has_link(self.root, path)

    def names(self) -> list[str]:
        if not self.root.is_dir() or is_link(self.root):
            return []
        return sorted(p.stem for p in self.root.glob("*.ael") if TOOL_NAME.fullmatch(p.stem) and not is_link(p))

    def files(self) -> list[Path]:
        """The files a registry built from this library depends on (for caching)."""
        return [self.root / f"{n}{ext}" for n in self.names() for ext in (".ael", ".json")]

    def read(self, name: str) -> tuple[str, dict] | None:
        _check_name(name)
        path = self.root / f"{name}.ael"
        if not self._plain(path):
            return None
        try:
            source = _read_text(path)
        except FileNotFoundError:
            return None
        try:
            meta = json.loads(_read_text(self.root / f"{name}.json"))
        except (OSError, ValueError):
            meta = {}
        return source, meta if isinstance(meta, dict) else {}

    def load_into(self, registry: Registry, skip: str | None = None) -> dict[str, Tool]:
        """Compile every saved tool, in name order, and add those that compile to `registry`. A tool that
        does not compile (or no longer fits the registry) is returned with its problems and left out."""
        tools: dict[str, Tool] = {}
        for name in self.names():
            if name == skip:
                continue
            found = self.read(name)
            if found is None:
                continue
            source, meta = found
            version = meta.get("version") if isinstance(meta.get("version"), str) else DEFAULT_VERSION
            ui = meta.get("ui") if isinstance(meta.get("ui"), dict) else None
            try:
                tool = build_tool(name, source, registry, version, ui)
                registry.add_tool(tool.manifest, tool.ir, f"tool:{name}")
            except (ToolError, ManifestError) as exc:
                diagnostics = getattr(exc, "diagnostics", None) or [_problem("E0313", getattr(exc, "message", str(exc)))]
                tool = Tool(name, version if VERSION_RE.fullmatch(version) else DEFAULT_VERSION, source,
                            ui or {}, problems=diagnostics)
            tool.updated = meta.get("updated") if isinstance(meta.get("updated"), str) else None
            tools[name] = tool
        return tools

    def next_version(self, name: str, source: str, base: Callable[[], Registry], ui: dict | None = None) -> dict:
        """What saving `source` as `name` would do, without saving: {version, previous, change}. Raises
        ToolError when it does not compile."""
        _check_name(name)
        registry = base()
        self.load_into(registry, skip=name)
        return self._plan(name, source, registry, None, ui)[1]

    def _plan(self, name: str, source: str, registry: Registry, version: str | None, ui: dict | None):
        old = self.read(name)
        tool = build_tool(name, source, registry, version or DEFAULT_VERSION, ui)
        if old is None:
            return tool, {"version": tool.version, "previous": None, "change": "new"}
        old_source, meta = old
        previous = meta.get("version") if isinstance(meta.get("version"), str) and VERSION_RE.fullmatch(
            meta["version"]) else DEFAULT_VERSION
        if version is not None:
            return tool, {"version": version, "previous": previous, "change": "given"}
        try:
            before = build_tool(name, old_source, registry, previous, meta.get("ui") if isinstance(meta.get("ui"), dict)
                                else None)
            change = "same" if old_source == source else change_of(_contract(before), _contract(tool))
        except ToolError:
            change = "major"  # the old one no longer compiles: callers cannot rely on it
        if change == "same":
            next_version = previous
        else:
            next_version = bump(previous, change)
        if next_version != tool.version:
            tool = build_tool(name, source, registry, next_version, ui)
        return tool, {"version": next_version, "previous": previous, "change": change}

    def save(self, name: str, source: str, base: Callable[[], Registry], version: str | None = None,
             ui: dict | None = None) -> tuple[Tool, bool]:
        """Compile and save a tool, replacing any tool of that name; the one it replaces goes to the history.
        Without `version`, the version is bumped from what changed. `base` makes a fresh registry without
        tools; the new tool must fit next to every other saved tool. Returns the tool and whether it is new.
        Nothing is written when the tool has errors (ToolError)."""
        _check_name(name)
        old = self.read(name)
        registry = base()
        self.load_into(registry, skip=name)
        tool, plan = self._plan(name, source, registry, version, ui)
        try:
            registry.add_tool(tool.manifest, tool.ir, f"tool:{name}")
        except ManifestError as exc:
            raise ToolError(f"the tool does not fit next to the other saved tools: {exc.message}") from None
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if is_link(self.root):
            raise ToolError("the tools folder is a symbolic link; AEL does not write through it")
        if old is not None and plan["change"] != "same":
            self._keep(name, plan["previous"])
        tool.updated = datetime.now(timezone.utc).isoformat(timespec="seconds")
        meta = {"version": tool.version, "ui": ui or {}, "updated": tool.updated}
        _write_atomic(self.root / f"{name}.ael", source)
        _write_atomic(self.root / f"{name}.json", json.dumps(meta, indent=2) + "\n")
        return tool, old is None

    # ---------------------------------------------------------------- history
    def _history(self, name: str) -> Path:
        return self.root / "history" / name

    def _keep(self, name: str, version: str) -> None:
        folder = self._history(name)
        if not self._plain(folder):
            return  # a linked history folder is never written into
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        for ext in (".ael", ".json"):
            src = self.root / f"{name}{ext}"
            if src.is_file() and not is_link(src) and not is_link(folder / f"{version}{ext}"):
                shutil.copyfile(src, folder / f"{version}{ext}")
        kept = sorted({p.stem for p in folder.glob("*.ael")}, key=_version_key)
        for stale in kept[:-KEEP_VERSIONS]:
            for ext in (".ael", ".json"):
                try:
                    (folder / f"{stale}{ext}").unlink()
                except FileNotFoundError:
                    pass

    def versions(self, name: str) -> list[dict]:
        """The versions kept, newest first: {version, updated, current}."""
        _check_name(name)
        out = []
        found = self.read(name)
        if found is not None:
            meta = found[1]
            out.append({"version": meta.get("version", DEFAULT_VERSION), "updated": meta.get("updated"),
                        "current": True})
        folder = self._history(name)
        if folder.is_dir() and self._plain(folder):
            for path in folder.glob("*.ael"):
                if not VERSION_RE.fullmatch(path.stem) or is_link(path):
                    continue
                try:
                    meta = json.loads(_read_text(folder / f"{path.stem}.json"))
                except (OSError, ValueError):
                    meta = {}
                out.append({"version": path.stem, "updated": meta.get("updated") if isinstance(meta, dict) else None,
                            "current": False})
        current = [v for v in out if v["current"]]
        older = sorted((v for v in out if not v["current"]), key=lambda v: _version_key(v["version"]), reverse=True)
        return current + older

    def old_version(self, name: str, version: str) -> tuple[str, dict] | None:
        """A kept version's source and metadata."""
        _check_name(name)
        if not isinstance(version, str) or not VERSION_RE.fullmatch(version):
            return None
        folder = self._history(name)
        if not self._plain(folder / f"{version}.ael"):
            return None
        try:
            source = _read_text(folder / f"{version}.ael")
        except FileNotFoundError:
            return None
        try:
            meta = json.loads(_read_text(folder / f"{version}.json"))
        except (OSError, ValueError):
            meta = {}
        return source, meta if isinstance(meta, dict) else {}

    def delete(self, name: str) -> bool:
        _check_name(name)
        existed = False
        for ext in (".ael", ".json"):
            try:
                (self.root / f"{name}{ext}").unlink()
                existed = existed or ext == ".ael"
            except FileNotFoundError:
                pass
        if self._plain(self._history(name)):
            shutil.rmtree(self._history(name), ignore_errors=True)
        return existed
