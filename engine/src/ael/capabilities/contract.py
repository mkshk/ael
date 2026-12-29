"""Capability contracts and manifest files.

A capability is described by data, never by code in the compiler: name,
semantic version, typed inputs and output (in AEL type syntax), effect class,
idempotency, the permission scopes it needs, a default timeout and the
resources it occupies. Manifests are JSON; see docs/CAPABILITIES.md.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import types as ty
from ..diagnostics import CompileError
from ..lexer import T, tokenize
from ..parser import parse_type

MANIFEST_VERSION = 1
NAME_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
VERSION_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
SCOPE_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
TOOL_PREFIX = "tool."  # reserved for saved user tools (ael.tools); manifests cannot define these names

# Roster categories (the `ui.category` of a capability). See docs/CAPABILITIES.md.
CATEGORIES = {
    "files": "files and folders",
    "documents": "document text and formats",
    "data": "parsing, hashing and structured extraction",
    "models": "local language and embedding models",
    "memory": "search and recall over your own data",
    "web": "web pages and search",
    "browser": "a headless browser",
    "code": "running code in a sandbox",
    "computer": "using the desktop (computer use)",
    "personal": "mail, calendars, contacts and notes",
    "http": "HTTP requests and webhooks",
    "mcp": "tools from MCP servers",
    "media": "images, audio and video",
    "tables": "local tables, such as a CRM",
    "social": "posting to your own social profiles",
    "tools": "your saved tools",
    "person": "asking you: questions, files, folders, permissions and keys",
    "connectors": "online services you connect: stores, payments, hosting, accounting and more",
}
UI_KEYS = {"display_name": 60, "category": 0, "icon": 40, "summary": 160}

# Search metadata (the `catalog` of a capability), for the tool registry (ael.toolindex, docs/TOOLS.md).
# A domain is finer than a roster category: the agent and the planner search by it. The later ones are for
# connectors (plan: docs/plan/AGENT_PLAN.md, section 6).
DOMAINS = {
    "files": "files and folders on this computer",
    "documents": "document text, formats and exports",
    "data": "parsing, converting, hashing and extracting data",
    "llm": "language models: generating, classifying, embedding text",
    "memory": "the memory index: remembering and recalling by meaning",
    "web": "web pages, web search and news feeds",
    "browser": "a browser that renders and uses web pages",
    "code": "source code in the workspace",
    "git": "git repositories",
    "terminal": "commands, dev servers and previews",
    "computer": "using the desktop: screen, mouse and keyboard",
    "mail": "email",
    "calendar": "calendars and events",
    "contacts": "address books",
    "notes": "Markdown notes",
    "notify": "notifications to the person",
    "time": "the date and time",
    "http": "HTTP APIs and webhooks",
    "media": "images, audio and video",
    "tables": "local tables, such as a CRM",
    "social": "posting to the person's own social profiles",
    "mcp": "tools of MCP servers",
    "tools": "the person's saved tools",
    "person": "asking the person: questions, choices, files, folders, permissions and keys",
    "hosting": "web hosting and deployments",
    "commerce": "online stores",
    "payments": "payments and payouts",
    "accounting": "bookkeeping and financial reports",
    "storage": "cloud file storage",
    "knowledge": "wikis and knowledge bases",
    "projects": "projects, issues and tasks",
    "chat": "team chat",
    "crm": "customer relationships",
    "marketing": "email marketing and sending",
    "databases": "databases and back ends",
    "analytics": "web analytics",
    "design": "design files",
}
# What a tool does to its objects. `transform` computes new data from what it is given, with no effect.
VERBS = ("create", "read", "update", "delete", "search", "run", "send", "transform")
CATALOG_KEYS = {"domain", "verb", "objects", "tags", "phrases", "use_when", "avoid_when", "examples"}
CATALOG_WORD = re.compile(r"^[a-z0-9][a-z0-9 +#.-]{0,29}$")  # an object or tag: lower-case, short
HARDWARE_KEYS = {"gpu", "min_vram_gb", "min_ram_gb", "os", "display"}
OPERATING_SYSTEMS = ("linux", "macos", "windows")


class ManifestError(Exception):
    def __init__(self, source: str, message: str):
        super().__init__(f"{source}: {message}")
        self.source = source
        self.message = message


@dataclass(frozen=True)
class Param:
    name: str
    type: ty.Type
    type_text: str
    required: bool
    default: Any = None
    description: str = ""


@dataclass(frozen=True)
class PermissionReq:
    """The capability needs `scope`; `target` names the input holding the resource (e.g. a path)."""

    scope: str
    target: str | None = None


@dataclass
class CapabilitySpec:
    name: str
    version: str
    description: str
    inputs: dict[str, Param]
    output: ty.Type
    output_text: str
    effect: str = "read"
    idempotent: bool = True
    # False: the run record does not keep its results (a provider's terms forbid storing them); the
    # engine holds them only while the run executes, and a resumed run calls it again
    keep_result: bool = True
    permissions: list[PermissionReq] = field(default_factory=list)
    timeout_ms: int | None = None
    resources: list[str] = field(default_factory=list)
    output_from_arg: str | None = None  # output type is the schema passed in this argument
    implementation: str | None = None  # "module:function"; bound by the runtime
    binding: dict | None = None  # data for the implementation (e.g. the MCP server and tool); in ctx.contract
    source: str = ""
    ui: dict | None = None  # roster metadata: display_name, category, icon, summary (not part of the IR)
    requirements: dict | None = None  # what must be installed or present: modules, hardware (not part of the IR)
    catalog: dict | None = None  # search metadata: domain, verb, objects, tags, phrases, examples (not part of the IR)

    @property
    def is_tool(self) -> bool:
        """A saved user tool (a workflow offered as a capability); see ael.tools."""
        return self.name.startswith(TOOL_PREFIX)

    @property
    def major(self) -> int:
        return int(self.version.split(".")[0])

    @property
    def ref(self) -> str:
        return f"{self.name}@{self.version}"

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "version": self.version,
            "description": self.description,
            "input": {
                p.name: {"type": p.type_text, "required": p.required,
                         **({"default": p.default} if not p.required and p.default is not None else {}),
                         **({"description": p.description} if p.description else {})}
                for p in self.inputs.values()
            },
            "output": {"from_arg": self.output_from_arg} if self.output_from_arg else self.output_text,
            "effect": self.effect,
            "idempotent": self.idempotent,
            **({"keep_result": False} if not self.keep_result else {}),
            "permissions": [{"scope": p.scope, **({"target": p.target} if p.target else {})} for p in self.permissions],
            "timeout": f"{self.timeout_ms}ms" if self.timeout_ms is not None else None,
            "resources": self.resources,
            "implementation": self.implementation,
            **({"binding": self.binding} if self.binding else {}),
        }

    def roster_dict(self) -> dict:
        """The contract plus roster metadata, for listings (`ael capabilities --json`, `GET /v1/capabilities`).
        The IR pins `to_dict()` only: display metadata never changes what a workflow compiles to."""
        return {**self.to_dict(), **({"ui": self.ui} if self.ui else {}),
                **({"requirements": self.requirements} if self.requirements else {}),
                **({"catalog": self.catalog} if self.catalog else {}),
                **({"tool": True} if self.is_tool else {})}


def _type(text: Any, records: dict[str, ty.Record], source: str, where: str) -> ty.Type:
    if not isinstance(text, str):
        raise ManifestError(source, f"{where}: type must be a string in AEL syntax, e.g. \"List<File>\"")
    try:
        texpr = parse_type(text)
    except CompileError as exc:
        raise ManifestError(source, f"{where}: bad type {text!r}: {exc.diagnostic.message}") from None
    problems: list = []
    t = ty.resolve(texpr, records, problems)
    if problems:
        raise ManifestError(source, f"{where}: {problems[0][0]}")
    return t


def _duration_ms(text: Any, source: str, where: str) -> int:
    try:
        toks = tokenize(str(text))
    except CompileError:
        toks = []
    if len(toks) != 2 or toks[0].kind is not T.DURATION:
        raise ManifestError(source, f"{where}: expected a duration such as \"30s\", got {text!r}")
    return int(toks[0].value)  # type: ignore[arg-type]


def _expect(cond: bool, source: str, message: str) -> None:
    if not cond:
        raise ManifestError(source, message)


def parse_manifest(data: Any, source: str, records: dict[str, ty.Record],
                   allow_tools: bool = False) -> tuple[dict[str, ty.Record], list[CapabilitySpec]]:
    """Validate one manifest document. Returns the record types it adds and its capabilities.
    `allow_tools` is for the manifests ael.tools derives from saved tools: only they may use `tool.*` names."""
    _expect(isinstance(data, dict), source, "a manifest must be a JSON object")
    _expect(data.get("manifest_version") == MANIFEST_VERSION, source,
            f"manifest_version must be {MANIFEST_VERSION}")
    unknown = set(data) - {"manifest_version", "description", "types", "capabilities"}
    _expect(not unknown, source, f"unknown top-level keys: {', '.join(sorted(unknown))}")

    added: dict[str, ty.Record] = {}
    scope = dict(records)
    for tname, fields in (data.get("types") or {}).items():
        _expect(re.fullmatch(r"[A-Z][A-Za-z0-9]*", tname) is not None, source,
                f"type name {tname!r} must be CamelCase")
        _expect(tname not in scope and tname not in ty.PRIMITIVES and tname not in ty.GENERIC_ARITY, source,
                f"type {tname!r} is defined twice")
        _expect(isinstance(fields, dict) and fields, source, f"type {tname!r} must map field names to types")
        rec = ty.Record(tname, tuple((f, _type(t, scope, source, f"type {tname}.{f}")) for f, t in fields.items()))
        added[tname] = scope[tname] = rec

    specs: list[CapabilitySpec] = []
    caps = data.get("capabilities") or []
    _expect(isinstance(caps, list), source, "capabilities must be a list")
    for raw in caps:
        specs.append(_capability(raw, source, scope, allow_tools))
    return added, specs


ALLOWED_CAP_KEYS = {"name", "version", "description", "input", "output", "effect", "idempotent", "keep_result",
                    "permissions", "timeout", "resources", "implementation", "binding", "ui", "requirements",
                    "catalog"}


def _ui(raw: Any, source: str, where: str) -> dict | None:
    if raw is None:
        return None
    _expect(isinstance(raw, dict), source, f"{where}: ui must be an object")
    unknown = set(raw) - set(UI_KEYS)
    _expect(not unknown, source, f"{where}: unknown ui keys {', '.join(sorted(unknown))}")
    for key, limit in UI_KEYS.items():
        if key in raw:
            value = raw[key]
            _expect(isinstance(value, str) and value.strip(), source, f"{where}: ui.{key} must be a non-empty string")
            if limit:
                _expect(len(value) <= limit, source, f"{where}: ui.{key} is longer than {limit} characters")
    if "category" in raw:
        _expect(raw["category"] in CATEGORIES, source,
                f"{where}: ui.category must be one of {', '.join(CATEGORIES)}")
    if "icon" in raw:
        _expect(SLUG_RE.match(raw["icon"]) is not None, source,
                f"{where}: ui.icon must be a lower-case name with dashes, e.g. folder-search")
    return dict(raw)


def _requirements(raw: Any, source: str, where: str) -> dict | None:
    if raw is None:
        return None
    _expect(isinstance(raw, dict), source, f"{where}: requirements must be an object")
    unknown = set(raw) - {"modules", "hardware", "connector"}
    _expect(not unknown, source, f"{where}: unknown requirements keys {', '.join(sorted(unknown))}")
    # a connector's tools need an account of that service (ael.connectors): ready once one is connected
    _expect(raw.get("connector") is None or (isinstance(raw["connector"], str)
                                             and re.fullmatch(r"[a-z][a-z0-9_]{1,30}", raw["connector"])), source,
            f"{where}: requirements.connector must name a connector's service, e.g. \"stripe\"")
    modules = raw.get("modules", [])
    # a plain name is something the engine checks itself (readiness.MODULES); a capability name is one an
    # installable module provides (ael.modules: ready once a module that provides it is installed)
    _expect(isinstance(modules, list)
            and all(isinstance(m, str) and (SLUG_RE.match(m) or NAME_RE.match(m)) for m in modules), source,
            f"{where}: requirements.modules must be a list of lower-case names, e.g. [\"docker\"], or of "
            "capability names that an installable module provides, e.g. [\"media.transcribe\"]")
    hw = raw.get("hardware", {})
    _expect(isinstance(hw, dict), source, f"{where}: requirements.hardware must be an object")
    unknown = set(hw) - HARDWARE_KEYS
    _expect(not unknown, source, f"{where}: unknown requirements.hardware keys {', '.join(sorted(unknown))}")
    for key in ("gpu", "display"):
        _expect(isinstance(hw.get(key, False), bool), source,
                f"{where}: requirements.hardware.{key} must be true or false")
    for key in ("min_vram_gb", "min_ram_gb"):
        value = hw.get(key, 0)
        _expect(isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0, source,
                f"{where}: requirements.hardware.{key} must be a number of gigabytes")
    systems = hw.get("os", list(OPERATING_SYSTEMS))
    _expect(isinstance(systems, list) and systems and all(s in OPERATING_SYSTEMS for s in systems), source,
            f"{where}: requirements.hardware.os must list some of {', '.join(OPERATING_SYSTEMS)}")
    return dict(raw)


def _value_problem(value: Any, t: ty.Type, where: str) -> str | None:
    """None if a JSON value fits type `t`, else what is wrong (for a catalog example's arguments)."""
    if isinstance(t, ty.Opt):
        return None if value is None else _value_problem(value, t.inner, where)
    if value is None:
        return f"{where} is null"
    if isinstance(t, ty.ListT):
        if not isinstance(value, list):
            return f"{where} should be a list"
        return next((p for i, v in enumerate(value) if (p := _value_problem(v, t.elem, f"{where}[{i}]"))), None)
    if isinstance(t, ty.MapT):
        if not isinstance(value, dict):
            return f"{where} should be a map"
        return next((p for k, v in value.items() if (p := _value_problem(v, t.value, f"{where}[{k!r}]"))), None)
    if isinstance(t, ty.Record):
        if not isinstance(value, dict):
            return f"{where} should be a record"
        names = dict(t.fields)
        unknown = sorted(set(value) - set(names))
        if unknown:
            return f"{where} has no field {', '.join(unknown)}"
        for fname, ftype in t.fields:
            if fname not in value:
                if not ftype.optional:
                    return f"{where} is missing {fname}"
                continue
            problem = _value_problem(value[fname], ftype, f"{where}.{fname}")
            if problem:
                return problem
        return None
    fits = {
        "String": lambda v: isinstance(v, str), "Path": lambda v: isinstance(v, str),
        "Int": lambda v: isinstance(v, int) and not isinstance(v, bool),
        "Duration": lambda v: isinstance(v, int) and not isinstance(v, bool),
        "Float": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
        "Bool": lambda v: isinstance(v, bool), "Schema": lambda v: isinstance(v, dict),
    }.get(str(t), lambda v: True)
    return None if fits(value) else f"{where} should be {t}"


def _words(raw: Any, source: str, where: str, key: str, most: int) -> list[str]:
    _expect(isinstance(raw, list) and len(raw) <= most and all(isinstance(w, str) and CATALOG_WORD.match(w) for w in raw),
            source, f"{where}: catalog.{key} must be a list of at most {most} lower-case words or short phrases "
            "(letters, digits, spaces, dashes; up to 30 characters each)")
    _expect(len(set(raw)) == len(raw), source, f"{where}: catalog.{key} lists a word twice")
    return list(raw)


def _catalog(raw: Any, source: str, where: str, inputs: dict[str, Param]) -> dict | None:
    """Search metadata: never part of the IR, so it can be improved without changing what workflows compile to."""
    if raw is None:
        return None
    _expect(isinstance(raw, dict), source, f"{where}: catalog must be an object")
    unknown = set(raw) - CATALOG_KEYS
    _expect(not unknown, source, f"{where}: unknown catalog keys {', '.join(sorted(unknown))}")
    _expect(raw.get("domain") in DOMAINS, source, f"{where}: catalog.domain must be one of {', '.join(DOMAINS)}")
    _expect(raw.get("verb") in VERBS, source, f"{where}: catalog.verb must be one of {', '.join(VERBS)}")
    out: dict[str, Any] = {"domain": raw["domain"], "verb": raw["verb"]}
    out["objects"] = _words(raw.get("objects", []), source, where, "objects", 6)
    out["tags"] = _words(raw.get("tags", []), source, where, "tags", 12)
    phrases = raw.get("phrases", [])
    _expect(isinstance(phrases, list) and 1 <= len(phrases) <= 8
            and all(isinstance(p, str) and 3 <= len(p.strip()) <= 120 for p in phrases), source,
            f"{where}: catalog.phrases must list 1 to 8 ways a person might ask for this (3 to 120 characters each)")
    out["phrases"] = [p.strip() for p in phrases]
    for key in ("use_when", "avoid_when"):
        if key in raw:
            value = raw[key]
            _expect(isinstance(value, str) and 3 <= len(value.strip()) <= 200, source,
                    f"{where}: catalog.{key} must be a sentence of up to 200 characters")
            out[key] = value.strip()
    examples = raw.get("examples", [])
    _expect(isinstance(examples, list) and len(examples) <= 3, source, f"{where}: catalog.examples holds at most 3 calls")
    checked = []
    for i, ex in enumerate(examples):
        at = f"{where}: catalog.examples[{i}]"
        _expect(isinstance(ex, dict) and isinstance(ex.get("args"), dict) and set(ex) <= {"args", "note"}, source,
                f"{at} must be {{\"args\": {{...}}, \"note\": \"...\"}}")
        args = ex["args"]
        unknown_args = sorted(set(args) - set(inputs))
        _expect(not unknown_args, source, f"{at}: no input named {', '.join(unknown_args)}")
        missing = [p.name for p in inputs.values() if p.required and p.name not in args]
        _expect(not missing, source, f"{at}: the required input {', '.join(missing)} is missing")
        for pname, value in args.items():
            problem = _value_problem(value, inputs[pname].type, pname)
            _expect(problem is None, source, f"{at}: {problem}")
        note = ex.get("note")
        _expect(note is None or (isinstance(note, str) and 3 <= len(note) <= 120), source,
                f"{at}: a note is up to 120 characters")
        checked.append({"args": args, **({"note": note} if note else {})})
    out["examples"] = checked
    return out


def _capability(raw: Any, source: str, records: dict[str, ty.Record], allow_tools: bool = False) -> CapabilitySpec:
    _expect(isinstance(raw, dict), source, "each capability must be an object")
    name = raw.get("name")
    _expect(isinstance(name, str) and NAME_RE.match(name) is not None, source,
            f"capability name {name!r} must be dotted lower_case, e.g. filesystem.read")
    _expect(allow_tools == name.startswith(TOOL_PREFIX), source,
            f"capability name {name!r}: the {TOOL_PREFIX}* names are reserved for saved tools" if not allow_tools
            else f"capability name {name!r}: a saved tool's contract must be named {TOOL_PREFIX}<name>")
    where = f"capability {name}"
    unknown = set(raw) - ALLOWED_CAP_KEYS
    _expect(not unknown, source, f"{where}: unknown keys {', '.join(sorted(unknown))}")
    version = raw.get("version")
    _expect(isinstance(version, str) and VERSION_RE.match(version) is not None, source,
            f"{where}: version must be MAJOR.MINOR.PATCH")
    effect = raw.get("effect", "read")
    _expect(effect in ty.EFFECTS, source, f"{where}: effect must be one of {', '.join(ty.EFFECTS)}")
    idempotent = raw.get("idempotent", effect == "read")
    _expect(isinstance(idempotent, bool), source, f"{where}: idempotent must be true or false")
    keep_result = raw.get("keep_result", True)
    _expect(isinstance(keep_result, bool), source, f"{where}: keep_result must be true or false")
    _expect(keep_result or (effect == "read" and idempotent), source,
            f"{where}: keep_result = false is only for read, idempotent capabilities (a resumed run calls them again)")

    inputs: dict[str, Param] = {}
    for pname, pdef in (raw.get("input") or {}).items():
        _expect(re.fullmatch(r"[a-z_][a-z0-9_]*", pname) is not None, source, f"{where}: bad input name {pname!r}")
        if isinstance(pdef, str):
            pdef = {"type": pdef}
        _expect(isinstance(pdef, dict) and "type" in pdef, source, f"{where}.{pname}: needs a type")
        ptype = _type(pdef["type"], records, source, f"{where}.{pname}")
        has_default = "default" in pdef
        optional = ptype.optional or pdef["type"].rstrip().endswith("?")  # `Any?` is Any, but still optional
        inputs[pname] = Param(pname, ptype, pdef["type"], required=not (has_default or optional),
                              default=pdef.get("default"), description=pdef.get("description", ""))

    out = raw.get("output", "Any")
    output_from_arg = None
    if isinstance(out, dict):
        output_from_arg = out.get("from_arg")
        _expect(output_from_arg in inputs and inputs[output_from_arg].type == ty.SCHEMA, source,
                f"{where}: output.from_arg must name an input of type Schema")
        output, output_text = ty.ANY, f"<schema from {output_from_arg}>"
    else:
        output, output_text = _type(out, records, source, f"{where} output"), out

    perms: list[PermissionReq] = []
    for p in raw.get("permissions") or []:
        _expect(isinstance(p, dict) and isinstance(p.get("scope"), str) and SCOPE_RE.match(p["scope"]) is not None,
                source, f"{where}: each permission needs a dotted scope, e.g. {{\"scope\": \"filesystem.read\"}}")
        target = p.get("target")
        _expect(target is None or target in inputs, source, f"{where}: permission target {target!r} is not an input")
        perms.append(PermissionReq(p["scope"], target))
    # Safety invariant: anything with side effects must be gated by a permission scope.
    _expect(effect == "read" or perms, source, f"{where}: a capability with effect '{effect}' must declare permissions")

    binding = raw.get("binding")
    _expect(binding is None or isinstance(binding, dict), source, f"{where}: binding must be an object")
    timeout = raw.get("timeout")
    resources = raw.get("resources") or []
    _expect(isinstance(resources, list) and all(isinstance(r, str) for r in resources), source,
            f"{where}: resources must be a list of names")
    return CapabilitySpec(
        name=name, version=version, description=raw.get("description", ""), inputs=inputs,
        output=output, output_text=output_text, effect=effect, idempotent=idempotent, keep_result=keep_result,
        permissions=perms,
        timeout_ms=_duration_ms(timeout, source, f"{where}.timeout") if timeout is not None else None,
        resources=resources, output_from_arg=output_from_arg, implementation=raw.get("implementation"),
        binding=binding, source=source, ui=_ui(raw.get("ui"), source, where),
        requirements=_requirements(raw.get("requirements"), source, where),
        catalog=_catalog(raw.get("catalog"), source, where, inputs),
    )


def load_manifest_file(path: Path, records: dict[str, ty.Record]):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ManifestError(str(path), f"cannot read: {exc.strerror}") from None
    except json.JSONDecodeError as exc:
        raise ManifestError(str(path), f"invalid JSON at line {exc.lineno}: {exc.msg}") from None
    return parse_manifest(data, str(path), records)
