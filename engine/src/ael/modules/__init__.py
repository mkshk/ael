"""Optional modules: speech, voice, images and video, OCR on Linux (desktop plan M8; docs/modules.md).

- `manifest`: the manifest format and how well a module fits this computer;
- this file: where the catalogue and the installed modules are, and the view the app's Modules screen shows;
- `jobs`: running a `job` module (one process per call);
- `servers`: running a `server` module (started on demand, stopped when idle);
- `comfy`: image and video generation through ComfyUI;
- `gpu`: one large model at a time on the GPU.

Where things are:
- the catalogue: `AEL_MODULES_DIR` (the desktop app sets it to the manifests it ships), else the repository's
  `modules/` in a development checkout;
- installed modules: `<data>/modules/<id>/`, with `installed.json` (written by the app when an install is
  complete), the version folder `<version>/` (the manifest, the module's own files, its Python environment
  `venv/` and source archives under `app/`) and the models folder `models/`, kept across versions.
  `<data>` is the data root: `ael serve --data-dir`, or `AEL_DATA_DIR`.
"""
from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .manifest import Fit, Machine, Manifest, ManifestError, fit_model, fit_module, load

INSTALL_SCHEMA = "ael-module-install/1"
MACHINE_TTL_S = 600.0

_lock = threading.Lock()
_config: dict[str, str | None] = {"data_dir": None, "catalog_dir": None}
_machine: tuple[float, dict] | None = None


def configure(data_dir: str | None = None, catalog_dir: str | None = None) -> None:
    """`ael serve` names its data root here; tests point both at temporary folders."""
    with _lock:
        if data_dir is not None:
            _config["data_dir"] = data_dir
        if catalog_dir is not None:
            _config["catalog_dir"] = catalog_dir


def data_dir() -> Path | None:
    value = _config["data_dir"] or os.environ.get("AEL_DATA_DIR")
    return Path(value).expanduser().resolve() if value else None


def modules_dir() -> Path | None:
    root = data_dir()
    return root / "modules" if root else None


def catalog_dir() -> Path | None:
    value = _config["catalog_dir"] or os.environ.get("AEL_MODULES_DIR")
    if value:
        return Path(value).expanduser().resolve()
    checkout = Path(__file__).resolve().parents[4] / "modules"  # engine/src/ael/modules -> the repository
    return checkout if (checkout / "README.md").is_file() else None


def catalog() -> tuple[dict[str, Manifest], list[str]]:
    """The manifests in the catalogue, and the errors of any that could not be read."""
    root = catalog_dir()
    found: dict[str, Manifest] = {}
    errors: list[str] = []
    if root is None or not root.is_dir():
        return found, errors
    for path in sorted(root.glob("*/module.json")):
        try:
            manifest = load(path)
        except ManifestError as exc:
            errors.append(str(exc))
            continue
        if manifest.id != path.parent.name:
            errors.append(f"{path}: the folder is named {path.parent.name!r} but the id is {manifest.id!r}")
            continue
        found[manifest.id] = manifest
    return found, errors


@dataclass
class Installed:
    """A module the app has installed in full."""
    id: str
    version: str
    variant: str
    models: tuple[str, ...]
    home: Path  # <data>/modules/<id>/<version>
    models_dir: Path  # <data>/modules/<id>/models
    python: Path  # the module's own interpreter
    manifest: Manifest
    installed_at: str

    @property
    def accelerator(self) -> str:
        variant = self.manifest.variants.get(self.variant)
        return variant.accelerator if variant else "cpu"

    def to_dict(self) -> dict:
        return {"id": self.id, "version": self.version, "variant": self.variant, "models": list(self.models),
                "accelerator": self.accelerator, "installed_at": self.installed_at}


def python_in(venv: Path) -> Path:
    return venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def read_installed(module_id: str, root: Path | None = None) -> Installed | None:
    """The installed module `module_id`, or None when it is not (fully) installed."""
    root = root or modules_dir()
    if root is None:
        return None
    base = root / module_id
    try:
        record = json.loads((base / "installed.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict) or record.get("schema") != INSTALL_SCHEMA or record.get("id") != module_id:
        return None
    version = record.get("version")
    if not isinstance(version, str) or "/" in version or "\\" in version or version.startswith("."):
        return None
    home = base / version
    try:
        manifest = load(home / "module.json", installed=True)
    except ManifestError:
        return None
    variant = record.get("variant")
    models = record.get("models") or []
    if manifest.id != module_id or manifest.version != version or variant not in manifest.variants:
        return None
    if not isinstance(models, list) or not all(isinstance(m, str) and manifest.model(m) for m in models):
        return None
    python = python_in(home / "venv")
    if manifest.runtime.get("kind") != "lsp" and not python.is_file():  # a language server has no Python
        return None
    return Installed(module_id, version, variant, tuple(models), home, base / "models", python, manifest,
                     str(record.get("installed_at") or ""))


RUNTIME_MARKER = ".ael-runtime.json"  # the app's, in each runtime it unpacks into <data>/modules/.runtime/


def modules_node(root: Path | None = None) -> Path | None:
    """The Node.js the app installed for modules (<data>/modules/.runtime/node-<version>/), for language servers
    that need one; AEL_MODULES_NODE overrides it. None when there is none."""
    override = os.environ.get("AEL_MODULES_NODE")
    if override:
        return Path(override) if Path(override).is_file() else None
    root = root or modules_dir()
    if root is None or not (root / ".runtime").is_dir():
        return None
    found = []
    for d in (root / ".runtime").iterdir():
        try:
            marker = json.loads((d / RUNTIME_MARKER).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(marker, dict) or marker.get("id") != "node":
            continue
        binary = d / ("node.exe" if os.name == "nt" else "bin/node")
        if binary.is_file():
            found.append((_semver(str(marker.get("version") or "")), binary))
    return max(found)[1] if found else None


def _semver(text: str) -> tuple[int, ...]:
    return tuple(int(p) for p in text.split(".") if p.isdigit())


def needs_node(manifest: Manifest, variant_id: str | None) -> bool:
    if manifest.runtime.get("kind") != "lsp":
        return False
    variant = manifest.variants.get(variant_id) if variant_id else None
    command = (variant.command if variant and variant.command else None) or manifest.runtime.get("command") or []
    return "{node}" in command


def installed() -> dict[str, Installed]:
    root = modules_dir()
    if root is None or not root.is_dir():
        return {}
    out = {}
    for base in sorted(root.iterdir()):
        if base.is_dir() and not base.name.startswith("."):
            found = read_installed(base.name, root)
            if found is not None:
                out[found.id] = found
    return out


def provider(capability: str, model: str | None = None) -> tuple[Installed, Any] | None:
    """The installed module and model that provide `capability` (a named `model` if given, else the default
    or first installed model for it)."""
    for module in installed().values():
        candidates = [module.manifest.model(m) for m in module.models]
        candidates = [m for m in candidates if m is not None and capability in m.capabilities]
        if not module.manifest.models and capability in module.manifest.capabilities and model is None:
            return module, None
        if model is not None:
            chosen = next((m for m in candidates if m.id == model), None)
        else:
            chosen = next((m for m in candidates if m.default), candidates[0] if candidates else None)
        if chosen is not None:
            return module, chosen
    return None


# ------------------------------------------------------------ the machine profile, probed once in a while
def machine_report(refresh: bool = False) -> dict:
    """The `ael doctor` report, cached for ten minutes: the probe runs nvidia-smi and the like."""
    global _machine
    with _lock:
        if not refresh and _machine is not None and time.monotonic() - _machine[0] < MACHINE_TTL_S:
            return _machine[1]
    from ..doctor import probe

    report = probe(data_dir=str(data_dir()) if data_dir() else None)
    with _lock:
        _machine = (time.monotonic(), report)
    return report


def set_machine_report(report: dict | None) -> None:
    """Tests (and `ael serve`, once it has probed) hand in a report."""
    global _machine
    with _lock:
        _machine = (time.monotonic(), report) if report is not None else None


def capability_status(capability: str, report: dict | None = None) -> str | None:
    """None when an installed module provides `capability`; else what to do (or why it cannot run here),
    prefixed with `unsupported:` when no module that provides it fits this computer."""
    if provider(capability) is not None:
        return None
    manifests, _ = catalog()
    offering = [m for m in manifests.values() if capability in m.capabilities]
    if not offering:
        return f"needs a module that provides {capability}"
    machine = Machine.from_report(report if report is not None else machine_report())
    hints: list[str] = []
    reasons: list[str] = []
    for manifest in offering:
        module_fit = fit_module(manifest, machine)
        models = manifest.models_for(capability) or [None]
        for model in models:
            fit = fit_model(manifest, model, machine, module_fit) if model is not None else module_fit
            label = manifest.name + (f" ({model.name})" if model is not None else "")
            if fit.state == "unsupported":
                reasons.extend(fit.reasons)
            elif model is None or not model.verified or fit.state == "compatible" or not hints:
                hints.append(label)
    if hints:
        return f"install {hints[0]} in Modules"
    return "unsupported: " + (reasons[0] if reasons else f"no module for {capability} runs on this computer")


class PlanRefused(Exception):
    """Why a module cannot be installed as asked: `code` is no_module, bad_request, unsupported or licence."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def plan(module_id: str, models: list[str], accepted: list[str] = (), report: dict | None = None) -> dict:
    """Exactly what the app downloads and copies to install `module_id` with `models` on this computer: the
    variant the fit rules pick, the module's own files, the lock and its indexes, the source archives, and each
    model's files and custom nodes, every one pinned by SHA-256. Refused when the module or a model does not
    run here, or when a model's licence must be accepted (`accepted` lists the model ids the person accepted)."""
    manifests, _ = catalog()
    manifest = manifests.get(module_id)
    if manifest is None:
        raise PlanRefused("no_module", f"there is no module {module_id!r} in AEL's catalogue")
    machine = Machine.from_report(report if report is not None else machine_report())
    module_fit = fit_module(manifest, machine)
    if module_fit.state == "unsupported" or module_fit.variant is None:
        raise PlanRefused("unsupported", f"{manifest.name} does not run on this computer: "
                                         + "; ".join(module_fit.reasons or ["no variant fits"]))
    variant = manifest.variants[module_fit.variant]
    chosen = []
    for model_id in dict.fromkeys(models):
        model = manifest.model(model_id)
        if model is None:
            raise PlanRefused("bad_request", f"{manifest.name} has no model {model_id!r}")
        fit = fit_model(manifest, model, machine, module_fit)
        if fit.state == "unsupported":
            raise PlanRefused("unsupported", f"{model.name} does not run on this computer: "
                                             + "; ".join(fit.reasons))
        if model.accept_licence and model_id not in accepted:
            raise PlanRefused("licence", f"accept the licence of {model.name} ({model.licence['name']}) first")
        chosen.append(model)
    if manifest.models and not chosen:
        raise PlanRefused("bad_request", f"choose at least one model for {manifest.name}")
    workflows = sorted({w.file for m in manifest.models for w in m.workflows.values()})
    have = read_installed(module_id)
    # files of installed models left out of `models`, which no chosen model uses: the app deletes them
    kept_files = {f.dest for m in chosen for f in m.files}
    kept_nodes = {c.dest for m in chosen for c in m.custom_nodes}
    dropped = [manifest.model(m) for m in (have.models if have else ()) if m not in {c.id for c in chosen}]
    remove_files = sorted({f.dest for m in dropped if m for f in m.files} - kept_files)
    remove_nodes = sorted({c.dest for m in dropped if m for c in m.custom_nodes} - kept_nodes)
    model_bytes = sum(m.download_bytes for m in chosen)
    archives = [*manifest.archives, *variant.archives]
    archive_bytes = sum(a.size for a in archives)
    return {
        "id": manifest.id, "version": manifest.version, "name": manifest.name,
        "variant": variant.id, "accelerator": variant.accelerator,
        "source": str(manifest.root) if manifest.root else None,
        "files": ["module.json", *manifest.files, *workflows, *([variant.lock] if variant.lock else [])],
        # an lsp module installs no Python packages: no lock, its archives only
        "lock": {"file": variant.lock, "index": variant.index, "extra_index": list(variant.extra_index),
                 "download_bytes": variant.download_bytes,
                 "packages": _lock_packages(manifest.root / variant.lock) if manifest.root else 0}
        if variant.lock else None,
        "archives": [a.to_dict() for a in archives],
        # runtimes the app installs for modules besides Python and uv (a language server's Node.js)
        "runtimes": ["node"] if needs_node(manifest, variant.id) else [],
        "models": [{"id": m.id, "name": m.name, "files": [f.to_dict() for f in m.files],
                    "custom_nodes": [c.to_dict() for c in m.custom_nodes]} for m in chosen],
        "download_bytes": (variant.download_bytes if variant.lock else 0) + archive_bytes + model_bytes,
        "remove": {"models": remove_files, "home": remove_nodes},
        "installed": have.to_dict() if have else None,
        # the installed environment is this version's, for this variant: adding models needs no new packages
        "same_environment": bool(have and have.version == manifest.version and have.variant == variant.id),
    }


def _lock_packages(path: Path) -> int:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return 0
    return sum(1 for line in text.splitlines() if line[:1].isalnum() and "==" in line)


def view(report: dict | None = None) -> dict:
    """What the Modules screen shows: each module in the catalogue, how well it and each of its models fit
    this computer (and with which variant), its download size, and what is installed."""
    report = report if report is not None else machine_report()
    machine = Machine.from_report(report)
    manifests, errors = catalog()
    done = installed()
    items = []
    for manifest in manifests.values():
        module_fit = fit_module(manifest, machine)
        variant = manifest.variants.get(module_fit.variant) if module_fit.variant else None
        have = done.get(manifest.id)
        models = []
        for model in manifest.models:
            mfit = fit_model(manifest, model, machine, module_fit)
            models.append({
                "id": model.id, "name": model.name, "summary": model.summary, "capabilities": list(model.capabilities),
                "default": model.default, "verified": model.verified, "licence": model.licence,
                "accept_licence": model.accept_licence, "download_bytes": model.download_bytes,
                "fit": mfit.to_dict(), "installed": bool(have and model.id in have.models)})
        items.append({
            "id": manifest.id, "version": manifest.version, "name": manifest.name, "summary": manifest.summary,
            "description": manifest.description, "capabilities": list(manifest.capabilities),
            "components": list(manifest.components), "fit": module_fit.to_dict(),
            "runtime": manifest.runtime["kind"],
            "accelerator": variant.accelerator if variant else None,
            "download_bytes": ((variant.download_bytes if variant.lock else 0) + sum(a.size for a in variant.archives)
                               if variant else 0) + sum(a.size for a in manifest.archives),
            "runtimes": ["node"] if needs_node(manifest, variant.id if variant else None) else [],
            **({"languages": list(manifest.runtime.get("languages") or [])} if manifest.runtime["kind"] == "lsp"
               else {}),
            "models": models, "installed": have.to_dict() if have else None,
            "update": bool(have and have.version != manifest.version)})
    for module_id, have in done.items():
        if module_id not in manifests:  # installed from a catalogue this app no longer ships
            items.append({"id": module_id, "version": have.version, "name": have.manifest.name,
                          "summary": have.manifest.summary, "description": have.manifest.description,
                          "capabilities": list(have.manifest.capabilities), "components": [],
                          "fit": Fit("unsupported", None, ["no longer in AEL's catalogue: remove it"]).to_dict(),
                          "runtime": have.manifest.runtime["kind"], "accelerator": have.accelerator,
                          "download_bytes": 0, "runtimes": [], "models": [], "installed": have.to_dict(),
                          "update": False})
    return {
        "machine": {"target": machine.target, "accelerator": machine.accelerator, "gpu": machine.gpu_name,
                    "vram_gb": round(machine.vram_gb, 1), "memory_gb": round(machine.memory_gb, 1),
                    "ram_gb": round(machine.ram_gb, 1), "free_disk_bytes": machine.free_disk_bytes},
        "modules": items, "errors": errors,
        "modules_dir": str(modules_dir()) if modules_dir() else None,
    }
