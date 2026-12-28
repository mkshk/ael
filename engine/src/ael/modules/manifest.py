"""Module manifests (`modules/<id>/module.json`, schema `ael-module/1`) and how well one fits this computer.

A module is an optional add-on that runs in its own process with its own Python environment: speech to text,
text to speech, image and video generation, OCR on Linux (desktop plan M8; docs/modules.md). Its manifest says:

- what it is: `id`, `version`, `name`, `summary`, the `capabilities` it provides and the `components` it is
  made of, each with its licence;
- how to install it: one `variant` per computer kind (a hash-locked list of Python wheels for that OS, CPU
  and accelerator), source `archives` and module `files`, and `models` the person picks, each a set of files
  pinned by URL, SHA-256 and size;
- how to run it: `runtime`, either `job` (one process per call, speaking JSON lines), `server` (a local
  HTTP server started on demand and stopped when idle) or `lsp` (a language server for the code tools,
  ael.code.lsp: `command`, with `{files}` the unpacked archives' folder and `{node}` the modules' Node.js, and
  the `languages` it serves). An `lsp` variant installs no Python: it names `archives` (npm packages) instead
  of a lock, and may give its own `command` (tsc.exe on Windows);
- which computers it fits: `fit`, rules tried in order against the machine profile (`ael doctor`); the first
  that matches picks the variant and says whether it runs well (`compatible`), slowly (`slow`) or not at all
  (`unsupported`, with the reason). Each model has rules of its own, checked against the chosen variant.

The desktop app installs modules (it holds the downloader); the engine reads manifests to say what fits
and runs installed modules. Nothing here downloads anything or starts a process.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SCHEMA = "ael-module/1"
TARGETS = ("linux-x64", "win-x64", "mac-x64", "mac-arm64")
ACCELERATORS = ("nvidia", "amd", "apple", "cpu")
STATES = ("compatible", "slow", "unsupported")
RUNTIME_KINDS = ("job", "server", "lsp")
LSP_LANGUAGES = ("typescript", "tsx", "javascript", "python")
WHEN_KEYS = {"target", "accelerator", "min_vram_gb", "min_memory_gb", "min_ram_gb", "min_cuda", "min_macos"}
GIB = 1024 ** 3

_ID = re.compile(r"^[a-z][a-z0-9-]{0,39}$")
_VERSION = re.compile(r"^\d+\.\d+\.\d+$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_CAPABILITY = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$")
# where module files may come from: pinned by SHA-256 either way, these keep a typo from fetching anything else
FILE_HOSTS = ("https://huggingface.co/", "https://github.com/", "https://registry.npmjs.org/")
INDEX_HOSTS = ("https://pypi.org/simple", "https://download.pytorch.org/whl/")


class ManifestError(Exception):
    def __init__(self, source: str, message: str):
        super().__init__(f"{source}: {message}")
        self.source, self.message = source, message


@dataclass(frozen=True)
class Pinned:
    """A file fetched at install time: from `url`, checked against `sha256` and `size`, put at `dest`."""
    url: str
    sha256: str
    size: int
    dest: str  # relative to the module's models folder (model files) or its version folder (archives)
    format: str = ""  # archives only: tar.gz (GNU tar on Linux reads no zip)
    strip: int = 0  # archives only: leading path parts to drop

    def to_dict(self) -> dict:
        out = {"url": self.url, "sha256": self.sha256, "size": self.size, "dest": self.dest}
        if self.format:
            out.update(format=self.format, strip=self.strip)
        return out


@dataclass(frozen=True)
class Rule:
    when: dict
    state: str
    variant: str | None = None
    reason: str = ""


@dataclass(frozen=True)
class Variant:
    id: str
    lock: str | None  # None for an lsp module: it installs no Python
    index: str
    extra_index: tuple[str, ...]
    accelerator: str
    download_bytes: int
    archives: tuple[Pinned, ...] = ()  # this variant's own archives (an lsp module's npm packages)
    command: tuple[str, ...] | None = None  # an lsp variant's own command line


@dataclass(frozen=True)
class Workflow:
    """A ComfyUI graph in API format (`file`, relative to the module), the inputs each parameter sets, and the
    parameters' defaults and limits."""
    file: str
    params: dict  # name -> [[node id, input name], ...]
    defaults: dict
    limits: dict  # name -> [min, max]


@dataclass(frozen=True)
class Model:
    id: str
    name: str
    summary: str
    capabilities: tuple[str, ...]
    default: bool
    verified: bool
    licence: dict
    accept_licence: bool
    fit: tuple[Rule, ...]
    files: tuple[Pinned, ...]
    custom_nodes: tuple[Pinned, ...]
    workflows: dict  # capability -> Workflow
    options: dict  # model-specific settings the module's runner reads

    @property
    def download_bytes(self) -> int:
        return sum(f.size for f in self.files) + sum(a.size for a in self.custom_nodes)


@dataclass(frozen=True)
class Manifest:
    id: str
    version: str
    name: str
    summary: str
    description: str
    capabilities: tuple[str, ...]
    components: tuple[dict, ...]
    runtime: dict
    files: tuple[str, ...]
    archives: tuple[Pinned, ...]
    variants: dict  # id -> Variant
    fit: tuple[Rule, ...]
    models: tuple[Model, ...]
    root: Path | None = None  # the folder the manifest was read from
    raw: dict = field(default_factory=dict, compare=False, repr=False)

    def model(self, model_id: str) -> Model | None:
        return next((m for m in self.models if m.id == model_id), None)

    def models_for(self, capability: str) -> list[Model]:
        return [m for m in self.models if capability in m.capabilities]


def _expect(ok: Any, source: str, message: str) -> None:
    if not ok:
        raise ManifestError(source, message)


def _str(raw: dict, key: str, source: str, required: bool = True, limit: int = 2000) -> str:
    value = raw.get(key, None if required else "")
    _expect(isinstance(value, str) and (value or not required) and len(value) <= limit, source,
            f"{key} must be a{'' if required else 'n optional'} string of at most {limit} characters")
    return value


def _pinned(raw: Any, source: str, where: str, archive: bool = False) -> Pinned:
    _expect(isinstance(raw, dict), source, f"{where} must be an object")
    url, sha, size, dest = raw.get("url"), raw.get("sha256"), raw.get("size"), raw.get("dest")
    _expect(isinstance(url, str) and url.startswith(FILE_HOSTS), source,
            f"{where}.url must be an https URL on {' or '.join(FILE_HOSTS)}")
    _expect(isinstance(sha, str) and _SHA256.match(sha), source, f"{where}.sha256 must be 64 lowercase hex digits")
    _expect(isinstance(size, int) and not isinstance(size, bool) and size > 0, source,
            f"{where}.size must be a positive number of bytes")
    _expect(_safe_rel(dest), source, f"{where}.dest must be a relative path inside the module")
    fmt, strip = "", 0
    if archive:
        fmt, strip = raw.get("format"), raw.get("strip", 0)
        _expect(fmt == "tar.gz", source, f"{where}.format must be tar.gz")
        _expect(isinstance(strip, int) and 0 <= strip <= 3, source, f"{where}.strip must be 0 to 3")
    return Pinned(url, sha, size, dest, fmt, strip)


def _command(raw: Any, source: str, where: str) -> tuple[str, ...]:
    """A language server's command line: `{files}/<path>` or `{node}` first, then plain arguments."""
    _expect(isinstance(raw, list) and raw and len(raw) <= 20 and all(isinstance(a, str) and 0 < len(a) <= 300
                                                                       for a in raw), source,
            f"{where} must list the command's parts")
    first = raw[0]
    _expect(first == "{node}" or (first.startswith("{files}/") and _safe_rel(first[len("{files}/"):])), source,
            f"{where} starts with {{node}} or {{files}}/<a path inside the module>")
    for i, part in enumerate(raw[1:], start=1):
        rest = part[len("{files}/"):] if part.startswith("{files}/") else part
        _expect("{" not in rest and "}" not in rest and (rest == part or _safe_rel(rest)), source,
                f"{where}[{i}] is a plain argument or {{files}}/<a path inside the module>")
    return tuple(raw)


def _safe_rel(path: Any) -> bool:
    if not isinstance(path, str) or not path or len(path) > 300 or "\\" in path or path.startswith("/"):
        return False
    parts = path.split("/")
    return all(p and p not in (".", "..") and ":" not in p for p in parts)


def _rules(raw: Any, source: str, where: str, variants: dict | None) -> tuple[Rule, ...]:
    _expect(isinstance(raw, list) and raw, source, f"{where} must be a non-empty list of rules")
    out = []
    for i, r in enumerate(raw):
        at = f"{where}[{i}]"
        _expect(isinstance(r, dict) and set(r) <= {"when", "state", "variant", "reason"}, source,
                f"{at} takes when, state, variant and reason")
        when = r.get("when", {})
        _expect(isinstance(when, dict) and set(when) <= WHEN_KEYS, source,
                f"{at}.when takes {', '.join(sorted(WHEN_KEYS))}")
        if "target" in when:
            _expect(isinstance(when["target"], list) and set(when["target"]) <= set(TARGETS), source,
                    f"{at}.when.target must list some of {', '.join(TARGETS)}")
        if "accelerator" in when:
            _expect(when["accelerator"] in ACCELERATORS, source,
                    f"{at}.when.accelerator must be one of {', '.join(ACCELERATORS)}")
        for key in ("min_vram_gb", "min_memory_gb", "min_ram_gb", "min_cuda", "min_macos"):
            if key in when:
                _expect(isinstance(when[key], (int, float)) and not isinstance(when[key], bool) and when[key] > 0,
                        source, f"{at}.when.{key} must be a positive number")
        state = r.get("state")
        _expect(state in STATES, source, f"{at}.state must be one of {', '.join(STATES)}")
        variant = r.get("variant")
        if variants is not None and state != "unsupported":
            _expect(isinstance(variant, str), source, f"{at} must name the variant it installs")
            targets = when.get("target") or list(TARGETS)
            for t in targets:
                name = variant.replace("{target}", t)
                _expect(name in variants, source, f"{at}: no variant {name!r} for target {t}")
        else:
            _expect(variant is None, source, f"{at}: only the module's own rules pick a variant")
        reason = r.get("reason", "")
        _expect(isinstance(reason, str) and len(reason) <= 300, source, f"{at}.reason must be a short string")
        _expect(state == "compatible" or reason, source, f"{at}: a {state} rule says why (reason)")
        out.append(Rule(when, state, variant, reason))
    return tuple(out)


def _workflow(raw: Any, source: str, where: str) -> Workflow:
    _expect(isinstance(raw, dict) and set(raw) <= {"file", "params", "defaults", "limits"}, source,
            f"{where} takes file, params, defaults and limits")
    _expect(_safe_rel(raw.get("file")) and raw["file"].endswith(".json"), source,
            f"{where}.file must be a relative .json path")
    params = raw.get("params", {})
    _expect(isinstance(params, dict) and all(
        isinstance(v, list) and v and all(isinstance(p, list) and len(p) == 2 and all(isinstance(x, str) for x in p)
                                          for p in v) for v in params.values()), source,
        f"{where}.params maps each parameter to [[node id, input], ...]")
    defaults, limits = raw.get("defaults", {}), raw.get("limits", {})
    _expect(isinstance(defaults, dict), source, f"{where}.defaults must be an object")
    _expect(isinstance(limits, dict) and all(isinstance(v, list) and len(v) == 2 for v in limits.values()), source,
            f"{where}.limits maps a parameter to [min, max]")
    return Workflow(raw["file"], params, defaults, limits)


# the parameters each capability's graph must take (ael.capabilities.impl.media sets them)
WORKFLOW_PARAMS = {
    "image.generate": ("prompt", "width", "height", "seed", "prefix"),
    "video.from_image": ("prompt", "width", "height", "seed", "length", "fps", "image", "prefix"),
    "video.from_text": ("prompt", "width", "height", "seed", "length", "fps", "prefix"),
}


def _check_graph(path: Path, workflow: Workflow, source: str, where: str) -> None:
    """The graph is ComfyUI's API format, and every input a parameter sets is one of its nodes' inputs."""
    _expect(path.is_file(), source, f"{where}: {workflow.file} is missing")
    try:
        graph = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ManifestError(source, f"{where}: {workflow.file} is not JSON ({exc})") from None
    _expect(isinstance(graph, dict) and graph and all(
        isinstance(n, dict) and isinstance(n.get("class_type"), str) and isinstance(n.get("inputs"), dict)
        for n in graph.values()), source, f"{where}: {workflow.file} is not a ComfyUI graph in API format")
    for name, targets in workflow.params.items():
        for node, input_name in targets:
            _expect(node in graph and input_name in graph[node]["inputs"], source,
                    f"{where}.params.{name}: {workflow.file} has no input {input_name!r} on node {node!r}")


def parse(raw: Any, source: str, root: Path | None = None, installed: bool = False) -> Manifest:
    """The manifest `raw`. With `root`, the files it names must be there; an `installed` copy (in
    <data>/modules/<id>/<version>/) holds only the lock of the variant that was installed."""
    _expect(isinstance(raw, dict), source, "a module manifest is a JSON object")
    _expect(raw.get("schema") == SCHEMA, source, f"schema must be {SCHEMA!r}")
    mid = raw.get("id")
    _expect(isinstance(mid, str) and _ID.match(mid), source, "id must be lowercase letters, digits and dashes")
    version = raw.get("version")
    _expect(isinstance(version, str) and _VERSION.match(version), source, "version must be MAJOR.MINOR.PATCH")
    caps = raw.get("capabilities")
    _expect(isinstance(caps, list) and caps and all(isinstance(c, str) and _CAPABILITY.match(c) for c in caps),
            source, "capabilities must list capability names")
    components = raw.get("components", [])
    _expect(isinstance(components, list) and all(
        isinstance(c, dict) and isinstance(c.get("name"), str) and isinstance(c.get("licence"), str)
        and isinstance(c.get("url"), str) and c["url"].startswith("https://") for c in components), source,
        "components must list {name, version?, licence, url} objects")
    runtime = raw.get("runtime")
    _expect(isinstance(runtime, dict) and runtime.get("kind") in RUNTIME_KINDS, source,
            f"runtime.kind must be one of {', '.join(RUNTIME_KINDS)}")
    lsp = runtime["kind"] == "lsp"
    if runtime["kind"] == "job":
        _expect(_safe_rel(runtime.get("entry")) and runtime["entry"].endswith(".py"), source,
                "a job runtime names its entry script (runtime.entry)")
    elif lsp:
        langs = runtime.get("languages")
        _expect(isinstance(langs, list) and langs and set(langs) <= set(LSP_LANGUAGES), source,
                f"an lsp runtime lists the languages it serves (runtime.languages: some of {', '.join(LSP_LANGUAGES)})")
        _command(runtime.get("command"), source, "runtime.command")
        _expect(set(runtime) <= {"kind", "languages", "command"}, source, "an lsp runtime takes languages and command")
    else:
        _expect(isinstance(runtime.get("args"), list) and all(isinstance(a, str) for a in runtime["args"]), source,
                "a server runtime gives its command-line args (runtime.args)")
        _expect(_safe_rel(runtime.get("entry")) and runtime["entry"].endswith(".py"), source,
                "a server runtime names its entry script (runtime.entry)")
        _expect(isinstance(runtime.get("health"), str) and runtime["health"].startswith("/"), source,
                "a server runtime names its health check path (runtime.health)")
        for key, low, high in (("ready_timeout_s", 5, 900), ("idle_stop_s", 30, 86400)):
            v = runtime.get(key)
            _expect(isinstance(v, int) and low <= v <= high, source, f"runtime.{key} must be {low} to {high}")
    files = raw.get("files", [])
    _expect(isinstance(files, list) and all(_safe_rel(f) for f in files), source,
            "files must list relative paths inside the module folder")
    if root is not None:
        for f in files:
            _expect((root / f).is_file(), source, f"files: {f} is missing")
    archives = tuple(_pinned(a, source, f"archives[{i}]", archive=True) for i, a in enumerate(raw.get("archives", [])))
    variants_raw = raw.get("variants")
    _expect(isinstance(variants_raw, dict) and variants_raw, source, "variants must be a non-empty object")
    variants: dict[str, Variant] = {}
    for vid, v in variants_raw.items():
        at = f"variants.{vid}"
        _expect(_ID.match(vid) and isinstance(v, dict), source, f"{at} must be an object with a lowercase id")
        if lsp:
            _expect("lock" not in v and "index" not in v and "extra_index" not in v, source,
                    f"{at}: an lsp module installs no Python packages (no lock)")
            v_archives = tuple(_pinned(a, source, f"{at}.archives[{i}]", archive=True)
                               for i, a in enumerate(v.get("archives", [])))
            _expect(v_archives or archives, source, f"{at}: an lsp module installs archives")
            command = _command(v["command"], source, f"{at}.command") if "command" in v else None
            accel = v.get("accelerator", "cpu")
            _expect(accel in ACCELERATORS, source, f"{at}.accelerator must be one of {', '.join(ACCELERATORS)}")
            size = v.get("download_bytes", sum(a.size for a in v_archives))
            _expect(isinstance(size, int) and size >= 0, source, f"{at}.download_bytes must be a number of bytes")
            variants[vid] = Variant(vid, None, "", (), accel, size, v_archives, command)
            continue
        _expect("archives" not in v and "command" not in v, source,
                f"{at}: only an lsp module's variants take archives and command")
        _expect(_safe_rel(v.get("lock")) and v["lock"].endswith(".txt"), source, f"{at}.lock must be a .txt path")
        index = v.get("index", "https://pypi.org/simple")
        extra = v.get("extra_index", [])
        _expect(isinstance(index, str) and index.startswith(INDEX_HOSTS), source,
                f"{at}.index must be PyPI or the PyTorch index")
        _expect(isinstance(extra, list) and all(isinstance(e, str) and e.startswith(INDEX_HOSTS) for e in extra),
                source, f"{at}.extra_index must list PyPI or PyTorch indexes")
        accel = v.get("accelerator")
        _expect(accel in ACCELERATORS, source, f"{at}.accelerator must be one of {', '.join(ACCELERATORS)}")
        size = v.get("download_bytes", 0)
        _expect(isinstance(size, int) and size >= 0, source, f"{at}.download_bytes must be a number of bytes")
        if root is not None and not installed:
            _expect((root / v["lock"]).is_file(), source, f"{at}: the lock file {v['lock']} is missing")
        variants[vid] = Variant(vid, v["lock"], index, tuple(extra), accel, size)
    fit = _rules(raw.get("fit"), source, "fit", variants)
    models_raw = raw.get("models", [])
    _expect(isinstance(models_raw, list), source, "models must be a list")
    models = []
    seen: set[str] = set()
    for i, m in enumerate(models_raw):
        at = f"models[{i}]"
        _expect(isinstance(m, dict), source, f"{at} must be an object")
        model_id = m.get("id")
        _expect(isinstance(model_id, str) and _ID.match(model_id) and model_id not in seen, source,
                f"{at}.id must be a unique lowercase id")
        seen.add(model_id)
        mcaps = m.get("capabilities", caps)
        _expect(isinstance(mcaps, list) and mcaps and set(mcaps) <= set(caps), source,
                f"{at}.capabilities must be some of the module's capabilities")
        licence = m.get("licence")
        _expect(isinstance(licence, dict) and isinstance(licence.get("name"), str)
                and isinstance(licence.get("url"), str) and licence["url"].startswith("https://"), source,
                f"{at}.licence must be {{name, url}}")
        model_files = tuple(_pinned(f, source, f"{at}.files[{j}]") for j, f in enumerate(m.get("files", [])))
        dests = [f.dest for f in model_files]
        _expect(len(dests) == len(set(dests)), source, f"{at}: two files share a dest")
        nodes = tuple(_pinned(f, source, f"{at}.custom_nodes[{j}]", archive=True)
                      for j, f in enumerate(m.get("custom_nodes", [])))
        workflows_raw = m.get("workflows", {})
        _expect(isinstance(workflows_raw, dict) and set(workflows_raw) <= set(mcaps), source,
                f"{at}.workflows maps some of the model's capabilities to graphs")
        workflows = {cap: _workflow(w, source, f"{at}.workflows.{cap}") for cap, w in workflows_raw.items()}
        for cap, w in workflows.items():
            needed = set(WORKFLOW_PARAMS.get(cap, ()))
            _expect(needed <= set(w.params), source,
                    f"{at}.workflows.{cap}.params must set {', '.join(sorted(needed - set(w.params)))}")
            if root is not None:
                _check_graph(root / w.file, w, source, f"{at}.workflows.{cap}")
        options = m.get("options", {})
        _expect(isinstance(options, dict), source, f"{at}.options must be an object")
        models.append(Model(model_id, _str(m, "name", source, limit=80), _str(m, "summary", source, limit=400),
                            tuple(mcaps), m.get("default") is True, m.get("verified", True) is True, licence,
                            m.get("accept_licence") is True, _rules(m.get("fit", [{"state": "compatible"}]), source,
                                                                    f"{at}.fit", None),
                            model_files, nodes, workflows, options))
    for cap in caps:
        if models:
            _expect(any(cap in m.capabilities for m in models), source, f"no model provides {cap}")
    return Manifest(mid, version, _str(raw, "name", source, limit=60), _str(raw, "summary", source, limit=300),
                    _str(raw, "description", source, required=False), tuple(caps), tuple(components), runtime,
                    tuple(files), archives, variants, fit, tuple(models), root, raw)


def load(path: str | Path, installed: bool = False) -> Manifest:
    path = Path(path)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ManifestError(str(path), f"cannot read the manifest: {exc}") from None
    return parse(raw, str(path), path.parent, installed)


# ------------------------------------------------------------ fit against the machine profile
@dataclass
class Machine:
    """What the fit rules look at, from an `ael doctor` report."""
    target: str | None
    accelerator: str  # the best one here: nvidia, amd, apple or cpu
    vram_gb: float  # the largest usable discrete GPU's memory (NVIDIA or AMD)
    memory_gb: float  # Apple Silicon's unified memory
    ram_gb: float
    free_disk_bytes: int | None
    gpu_name: str = ""
    cuda: float = 0.0  # the newest CUDA the NVIDIA driver supports (nvidia-smi), 0 when unknown
    macos: float = 0.0  # the macOS version, 0 elsewhere

    @classmethod
    def from_report(cls, report: dict) -> "Machine":
        os_info = report.get("os") or {}
        system, arch = os_info.get("system"), os_info.get("arch")
        prefix = {"linux": "linux", "windows": "win", "darwin": "mac", "macos": "mac"}.get(system or "")
        target = f"{prefix}-{arch}" if prefix and arch in ("x64", "arm64") else None
        target = target if target in TARGETS else None
        gpus = [g for g in report.get("gpus") or [] if g.get("usable")]
        apple = report.get("apple") or None
        ram = ((report.get("memory") or {}).get("total_bytes") or 0) / GIB
        free = (report.get("disk") or {}).get("free_bytes")
        macos = _version(os_info.get("version")) if prefix == "mac" else 0.0
        best = {}
        for vendor in ("nvidia", "amd"):
            cards = [g for g in gpus if g.get("vendor") == vendor and g.get("vram_bytes")]
            if cards:
                best[vendor] = max(cards, key=lambda g: g["vram_bytes"])
        if "nvidia" in best:
            card = best["nvidia"]
            return cls(target, "nvidia", card["vram_bytes"] / GIB, 0, ram, free, card.get("name") or "",
                       _version(card.get("cuda")), macos)
        if apple and apple.get("unified_memory_bytes"):
            return cls(target, "apple", 0, apple["unified_memory_bytes"] / GIB, ram, free, apple.get("chip") or "",
                       0.0, macos)
        if "amd" in best:
            card = best["amd"]
            return cls(target, "amd", card["vram_bytes"] / GIB, 0, ram, free, card.get("name") or "", 0.0, macos)
        return cls(target, "cpu", 0, 0, ram, free, "", 0.0, macos)


def _version(value: Any) -> float:
    """"13.1" -> 13.1 and "14.5.1" -> 14.5: major and minor, for comparing against a rule."""
    match = re.match(r"^(\d+)(?:\.(\d+))?", str(value or ""))
    if not match:
        return 0.0
    return float(f"{match.group(1)}.{match.group(2) or 0}")


@dataclass
class Fit:
    state: str  # compatible | slow | unsupported
    variant: str | None
    reasons: list[str]

    def to_dict(self) -> dict:
        return {"state": self.state, "variant": self.variant, "reasons": self.reasons}


def _matches(when: dict, machine: Machine, accelerator: str) -> bool:
    if "target" in when and machine.target not in when["target"]:
        return False
    if "accelerator" in when and accelerator != when["accelerator"]:
        return False
    # half a GiB of slack, as the doctor's tiers allow: cards report a little under their marketing size
    if "min_vram_gb" in when and machine.vram_gb + 0.5 < when["min_vram_gb"]:
        return False
    if "min_memory_gb" in when and machine.memory_gb + 0.5 < when["min_memory_gb"]:
        return False
    if "min_ram_gb" in when and machine.ram_gb + 0.5 < when["min_ram_gb"]:
        return False
    if "min_cuda" in when and machine.cuda < when["min_cuda"]:
        return False
    if "min_macos" in when and machine.macos < when["min_macos"]:
        return False
    return True


def _first(rules: tuple[Rule, ...], machine: Machine, accelerator: str) -> Rule | None:
    return next((r for r in rules if _matches(r.when, machine, accelerator)), None)


def fit_module(manifest: Manifest, machine: Machine) -> Fit:
    if machine.target is None:
        return Fit("unsupported", None, ["AEL's modules run on Linux, Windows and macOS on x64 or Apple Silicon"])
    rule = _first(manifest.fit, machine, machine.accelerator)
    if rule is None:
        return Fit("unsupported", None, [f"{manifest.name} does not run on this computer"])
    variant = rule.variant.replace("{target}", machine.target) if rule.variant else None
    if rule.state == "unsupported":
        variant = None
    return Fit(rule.state, variant, [rule.reason] if rule.reason else [])


def fit_model(manifest: Manifest, model: Model, machine: Machine, module_fit: Fit) -> Fit:
    if module_fit.variant is None:
        return Fit("unsupported", None, list(module_fit.reasons))
    accelerator = manifest.variants[module_fit.variant].accelerator
    rule = _first(model.fit, machine, accelerator)
    if rule is None:
        return Fit("unsupported", None, [f"{model.name} does not run on this computer"])
    state = max(module_fit.state, rule.state, key=STATES.index)
    reasons = list(module_fit.reasons) if state == module_fit.state and state != "compatible" else []
    if rule.reason and rule.state != "compatible":
        reasons = [rule.reason] if rule.state == "unsupported" else reasons + [rule.reason]
    return Fit(state, module_fit.variant if state != "unsupported" else None, reasons)
