"""Optional modules (desktop plan M8; docs/modules.md): manifests and fit, install plans, job and server modules,
the GPU arbiter, the media capabilities, `/v1/modules` and `ael modules`.

The modules here are fakes: a job runner (fake_module_runner.py) and a ComfyUI stand-in (fake_comfy.py), run
with this interpreter. The real modules run in CI's modules job and app/tests/integration/modules.test.ts.
"""
from __future__ import annotations

import asyncio
import http.server
import json
import os
import shutil
import struct
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from ael import modules, ocr
from ael.capabilities.impl import media
from ael.cli import main
from ael.modules import comfy, gpu, jobs
from ael.modules.manifest import GIB, Machine, ManifestError, fit_model, fit_module, load, parse
from ael.modules.servers import POOL
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

TESTS = Path(__file__).parent
REPO = TESTS.parent.parent
HF = "https://huggingface.co/org/repo/resolve/" + "0" * 40 + "/"
ALL = ["linux-x64", "win-x64", "mac-x64", "mac-arm64"]
LICENCE = {"name": "MIT", "url": "https://example.com/mit"}


# ------------------------------------------------------------------ machine profiles (ael doctor reports)


def report(system="linux", arch="x64", version="6.6", gpus=(), apple=None, ram_gb=16.0, free=10 ** 12) -> dict:
    return {"os": {"system": system, "arch": arch, "version": version}, "gpus": list(gpus), "apple": apple,
            "memory": {"total_bytes": int(ram_gb * GIB)}, "disk": {"free_bytes": free}}


def nvidia(vram_gb=8.0, cuda="13.1") -> dict:
    return {"vendor": "nvidia", "usable": True, "vram_bytes": int(vram_gb * GIB), "name": "NVIDIA GeForce RTX 3070",
            "cuda": cuda}


def mac(version="15.2", arch="arm64", memory_gb=16.0) -> dict:
    apple = {"chip": "Apple M3", "unified_memory_bytes": int(memory_gb * GIB)} if arch == "arm64" else None
    return report(system="darwin", arch=arch, version=version, apple=apple, ram_gb=memory_gb)


LINUX_3070 = report(gpus=[nvidia()])


# ------------------------------------------------------------------ the shipped catalogue


def shipped(module_id: str):
    return load(REPO / "modules" / module_id / "module.json")


def test_every_shipped_manifest_loads_with_its_files_and_graphs():
    found = sorted(p.parent.name for p in (REPO / "modules").glob("*/module.json"))
    assert found == ["comfyui", "ocr", "python-lsp", "speech", "typescript-lsp", "voice"]
    for module_id in found:
        manifest = shipped(module_id)
        assert manifest.id == module_id and manifest.variants and manifest.fit
        for model in manifest.models:
            for capability in model.capabilities:
                if capability in ("image.generate", "video.from_image", "video.from_text"):
                    assert capability in model.workflows, (module_id, model.id, capability)


@pytest.mark.parametrize("profile, module_id, state, variant, reason", [
    (LINUX_3070, "speech", "compatible", "linux-x64-nvidia", None),
    (report(gpus=[nvidia(cuda="11.8")]), "speech", "compatible", "linux-x64-cpu", None),
    (report(system="windows"), "speech", "compatible", "win-x64-cpu", None),
    (mac("15.2"), "speech", "compatible", "mac-arm64", None),
    (mac("13.6"), "speech", "unsupported", None, "needs macOS 14 or later"),
    (mac("14.4", arch="x64"), "speech", "slow", "mac-x64", "slowly"),
    (mac("13.6"), "voice", "unsupported", None, "needs macOS 14 or later"),
    (report(system="windows"), "voice", "compatible", "win-x64", None),
    (LINUX_3070, "ocr", "compatible", "linux-x64", None),
    (report(system="windows"), "ocr", "unsupported", None, "their own OCR"),
    (LINUX_3070, "comfyui", "compatible", "linux-x64-nvidia", None),
    (report(gpus=[nvidia(cuda="11.8")]), "comfyui", "unsupported", None, "driver is too old"),
    (report(), "comfyui", "slow", "linux-x64-cpu", "very slowly"),
    (mac("15.2"), "comfyui", "slow", "mac-arm64", None),
    (mac("14.4", arch="x64"), "comfyui", "unsupported", None, "Intel Macs"),
    (report(arch="arm64"), "voice", "unsupported", None, "x64 or Apple Silicon"),
])
def test_the_shipped_modules_fit_known_computers(profile, module_id, state, variant, reason):
    fit = fit_module(shipped(module_id), Machine.from_report(profile))
    assert (fit.state, fit.variant) == (state, variant)
    if reason:
        assert any(reason in r for r in fit.reasons), fit.reasons


def test_on_an_8_gb_gpu_the_large_video_models_are_listed_but_do_not_fit():
    manifest = shipped("comfyui")
    for profile, expected in ((LINUX_3070, {"z-image-turbo": "compatible", "wan22-5b": "compatible",
                                            "wan22-14b-gguf": "unsupported", "ltx-23": "unsupported"}),
                              (report(system="windows", gpus=[nvidia(24)], ram_gb=64),
                               {"z-image-turbo": "compatible", "wan22-5b": "compatible", "wan22-14b-gguf": "slow",
                                "ltx-23": "compatible"})):
        machine = Machine.from_report(profile)
        module_fit = fit_module(manifest, machine)
        assert {m.id: fit_model(manifest, m, machine, module_fit).state for m in manifest.models} == expected
    models = {m.id: m for m in manifest.models}
    assert models["z-image-turbo"].verified and models["wan22-5b"].verified
    assert not models["wan22-14b-gguf"].verified and not models["ltx-23"].verified
    assert models["ltx-23"].accept_licence and models["wan22-14b-gguf"].custom_nodes


def test_the_machine_profile_is_read_from_the_doctor_report():
    m = Machine.from_report(LINUX_3070)
    assert (m.target, m.accelerator, round(m.vram_gb), m.cuda, m.macos) == ("linux-x64", "nvidia", 8, 13.1, 0.0)
    m = Machine.from_report(mac("14.5.1"))
    assert (m.target, m.accelerator, round(m.memory_gb), m.macos, m.gpu_name) == ("mac-arm64", "apple", 16, 14.5,
                                                                                   "Apple M3")
    assert Machine.from_report(report(system="windows")).target == "win-x64"
    assert Machine.from_report(report(system="freebsd")).target is None
    unusable = dict(nvidia(), usable=False)
    assert Machine.from_report(report(gpus=[unusable])).accelerator == "cpu"
    amd = {"vendor": "amd", "usable": True, "vram_bytes": 16 * GIB, "name": "RX 7800"}
    assert Machine.from_report(report(gpus=[amd])).accelerator == "amd"
    assert Machine.from_report({}).target is None


# ------------------------------------------------------------------ a catalogue of fakes


def pin(dest: str, size: int = 100, sha: str = "a") -> dict:
    return {"url": HF + dest, "sha256": sha * 64, "size": size, "dest": dest}


IMAGE_GRAPH = {"1": {"class_type": "KSampler", "inputs": {"seed": 0, "steps": 4}},
               "2": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
               "3": {"class_type": "EmptyLatentImage", "inputs": {"width": 512, "height": 512}},
               "4": {"class_type": "SaveImage", "inputs": {"filename_prefix": "x"}}}
T2V_GRAPH = {"1": {"class_type": "KSampler", "inputs": {"seed": 0}},
             "2": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
             "3": {"class_type": "Wan22ImageToVideoLatent", "inputs": {"width": 832, "height": 480, "length": 33}},
             "4": {"class_type": "CreateVideo", "inputs": {"fps": 16}},
             "5": {"class_type": "SaveVideo", "inputs": {"filename_prefix": "x"}}}
I2V_GRAPH = {**T2V_GRAPH, "6": {"class_type": "LoadImage", "inputs": {"image": ""}}}
IMAGE_PARAMS = {"prompt": [["2", "text"]], "width": [["3", "width"]], "height": [["3", "height"]],
                "seed": [["1", "seed"]], "steps": [["1", "steps"]], "prefix": [["4", "filename_prefix"]]}
T2V_PARAMS = {"prompt": [["2", "text"]], "width": [["3", "width"]], "height": [["3", "height"]],
              "length": [["3", "length"]], "seed": [["1", "seed"]], "fps": [["4", "fps"]],
              "prefix": [["5", "filename_prefix"]]}
I2V_PARAMS = {**T2V_PARAMS, "image": [["6", "image"]]}
VIDEO = {"defaults": {"width": 832, "height": 480, "seconds": 2},
         "limits": {"width": [64, 1280], "height": [64, 1280], "seconds": [1, 5]}}


def talk_manifest() -> dict:
    return {
        "schema": "ael-module/1", "id": "talk", "version": "1.0.0", "name": "Talk", "summary": "Speech both ways",
        "capabilities": ["media.transcribe", "media.speak"],
        "components": [{"name": "faster-whisper", "licence": "MIT", "url": "https://github.com/SYSTRAN/faster-whisper"}],
        "runtime": {"kind": "job", "entry": "runner.py"},
        "files": ["runner.py"],
        "variants": {"any": {"lock": "locks/any.txt", "accelerator": "cpu", "download_bytes": 1000}},
        "fit": [{"when": {"target": ALL}, "state": "compatible", "variant": "any"}],
        "models": [
            {"id": "tiny", "name": "Tiny", "summary": "A small model", "default": True, "licence": LICENCE,
             "files": [pin("tiny/model.bin", 200)], "options": {"beam": 1}},
            {"id": "other", "name": "Other", "summary": "Another", "capabilities": ["media.transcribe"],
             "licence": LICENCE, "files": [pin("tiny/model.bin", 200), pin("other/extra.bin", 300)]},
            {"id": "huge", "name": "Huge", "summary": "A large model", "capabilities": ["media.transcribe"],
             "verified": False, "accept_licence": True, "licence": {"name": "Huge Licence", "url": "https://example.com/h"},
             "files": [pin("huge/model.bin", 5000)],
             "fit": [{"when": {"min_ram_gb": 64}, "state": "compatible"},
                     {"when": {"min_ram_gb": 12}, "state": "slow", "reason": "short of memory: slow"},
                     {"state": "unsupported", "reason": "needs 12 GB of memory"}]},
        ],
    }


def pics_manifest() -> dict:
    variants = {f"{t}-{kind}": {"lock": f"locks/{kind}.txt", "accelerator": "nvidia" if kind == "gpu" else "cpu",
                                "index": "https://download.pytorch.org/whl/cu132" if kind == "gpu" else
                                "https://pypi.org/simple", "download_bytes": 3000 if kind == "gpu" else 500}
                for t in ("linux-x64", "win-x64") for kind in ("gpu", "cpu")}
    return json.loads(json.dumps({  # a copy: tests change it
        "schema": "ael-module/1", "id": "pics", "version": "1.0.0", "name": "Pictures", "summary": "Images and video",
        "capabilities": ["image.generate", "video.from_image", "video.from_text"],
        "components": [{"name": "ComfyUI", "licence": "GPL-3.0", "url": "https://github.com/comfyanonymous/ComfyUI"}],
        "runtime": {"kind": "server", "entry": "fake_comfy.py", "args": ["--port", "{port}", "--work", "{work}"],
                    "health": "/api/system_stats", "ready_timeout_s": 30, "idle_stop_s": 600},
        "files": ["fake_comfy.py"],
        "archives": [{"url": "https://github.com/comfyanonymous/ComfyUI/archive/abc.tar.gz", "sha256": "b" * 64,
                      "size": 4000, "dest": "app/ComfyUI", "format": "tar.gz", "strip": 1}],
        "variants": variants,
        "fit": [{"when": {"target": ["linux-x64", "win-x64"], "accelerator": "nvidia", "min_vram_gb": 6,
                          "min_cuda": 12.8}, "state": "compatible", "variant": "{target}-gpu"},
                {"when": {"target": ["linux-x64", "win-x64"]}, "state": "slow", "variant": "{target}-cpu",
                 "reason": "runs on the processor: a picture takes minutes"},
                {"state": "unsupported", "reason": "needs Linux or Windows"}],
        "models": [{
            "id": "painter", "name": "Painter", "summary": "Pictures and clips", "default": True, "licence": LICENCE,
            "files": [pin("diffusion_models/painter.safetensors", 1000)],
            "custom_nodes": [{"url": "https://github.com/org/nodes/archive/abc.tar.gz", "sha256": "c" * 64, "size": 50,
                              "dest": "custom_nodes/Extra", "format": "tar.gz", "strip": 1}],
            "options": {"fps": 16, "frame_multiple": 4, "size_multiple": 16},
            "workflows": {
                "image.generate": {"file": "workflows/image.json", "params": IMAGE_PARAMS,
                                   "defaults": {"width": 512, "height": 512, "steps": 4},
                                   "limits": {"width": [64, 2048], "height": [64, 2048], "steps": [1, 50]}},
                "video.from_image": {"file": "workflows/i2v.json", "params": I2V_PARAMS, **VIDEO},
                "video.from_text": {"file": "workflows/t2v.json", "params": T2V_PARAMS, **VIDEO}}}],
    }))


def write_catalog(root: Path) -> None:
    talk = root / "talk"
    (talk / "locks").mkdir(parents=True)
    (talk / "module.json").write_text(json.dumps(talk_manifest()), encoding="utf-8")
    shutil.copyfile(TESTS / "fake_module_runner.py", talk / "runner.py")
    (talk / "locks" / "any.txt").write_text("numpy==2.3.0 \\\n    --hash=sha256:" + "d" * 64 + "\nav==15.0.0\n",
                                            encoding="utf-8")
    pics = root / "pics"
    (pics / "locks").mkdir(parents=True)
    (pics / "workflows").mkdir()
    (pics / "module.json").write_text(json.dumps(pics_manifest()), encoding="utf-8")
    shutil.copyfile(TESTS / "fake_comfy.py", pics / "fake_comfy.py")
    for kind in ("gpu", "cpu"):
        (pics / "locks" / f"{kind}.txt").write_text("torch==2.16.0\n", encoding="utf-8")
    for name, graph in (("image", IMAGE_GRAPH), ("i2v", I2V_GRAPH), ("t2v", T2V_GRAPH)):
        (pics / "workflows" / f"{name}.json").write_text(json.dumps(graph), encoding="utf-8")
    ocr_dir = root / "ocr"
    (ocr_dir / "locks").mkdir(parents=True)
    manifest = {"schema": "ael-module/1", "id": "ocr", "version": "1.0.0", "name": "Text in images",
                "summary": "OCR", "capabilities": ["document.extract_text"],
                "runtime": {"kind": "job", "entry": "runner.py"}, "files": ["runner.py"],
                "variants": {"linux-x64": {"lock": "locks/linux-x64.txt", "accelerator": "cpu"}},
                "fit": [{"when": {"target": ["linux-x64"]}, "state": "compatible", "variant": "linux-x64"},
                        {"state": "unsupported", "reason": "macOS and Windows read text with their own OCR"}]}
    (ocr_dir / "module.json").write_text(json.dumps(manifest), encoding="utf-8")
    shutil.copyfile(TESTS / "fake_module_runner.py", ocr_dir / "runner.py")
    (ocr_dir / "locks" / "linux-x64.txt").write_text("rapidocr==3.4.0\n", encoding="utf-8")


def install(env, module_id: str, variant: str, models: list[str], version: str = "1.0.0") -> Path:
    """What the app leaves after an install: the version folder, the models folder and installed.json, last."""
    base = env.data / "modules" / module_id
    home = base / version
    shutil.copytree(env.catalog / module_id, home)
    (base / "models").mkdir(parents=True, exist_ok=True)
    (base / "installed.json").write_text(json.dumps({
        "schema": "ael-module-install/1", "id": module_id, "version": version, "variant": variant, "models": models,
        "installed_at": "2026-12-25T10:00:00Z"}), encoding="utf-8")
    return home


@pytest.fixture
def env(tmp_path, monkeypatch):
    saved, machine = dict(modules._config), modules._machine
    catalog, data = tmp_path / "catalog", tmp_path / "data"
    write_catalog(catalog)
    modules.configure(data_dir=str(data), catalog_dir=str(catalog))
    modules.set_machine_report(LINUX_3070)
    # the fakes need no packages: this interpreter stands in for each module's own
    monkeypatch.setattr(modules, "python_in", lambda venv: Path(sys.executable))
    yield SimpleNamespace(catalog=catalog, data=data, tmp=tmp_path)
    POOL.stop_all()
    modules._config.clear()
    modules._config.update(saved)
    modules._machine = machine
    ocr._choose.cache_clear()


def ctx_for(tmp_path, capability="media.transcribe@1.0.0", models=None):
    events: list[tuple[str, dict]] = []
    c = CallContext("run", "make", capability, 1, emit=lambda e, d: events.append((e, d)), workdir=str(tmp_path),
                    models=models)
    return c, events


# ------------------------------------------------------------------ manifests


def test_a_manifest_is_checked_field_by_field(tmp_path):
    good = talk_manifest()
    assert parse(good, "m").models[2].download_bytes == 5000

    def broken(change) -> str:
        raw = json.loads(json.dumps(good))
        change(raw)
        with pytest.raises(ManifestError) as exc:
            parse(raw, "m")
        return exc.value.message

    assert "schema" in broken(lambda r: r.update(schema="ael-module/2"))
    assert "huggingface.co" in broken(lambda r: r["models"][0]["files"][0].update(url="https://example.com/x"))
    assert "sha256" in broken(lambda r: r["models"][0]["files"][0].update(sha256="A" * 64))
    assert "dest" in broken(lambda r: r["models"][0]["files"][0].update(dest="../escape.bin"))
    assert "dest" in broken(lambda r: r["models"][0]["files"][0].update(dest="/abs.bin"))
    assert "two files share a dest" in broken(lambda r: r["models"][1]["files"].append(pin("other/extra.bin")))
    assert "says why" in broken(lambda r: r["models"][2]["fit"][2].pop("reason"))
    assert "no variant" in broken(lambda r: r["fit"][0].update(variant="{target}-gpu"))
    assert "only the module's own rules" in broken(lambda r: r["models"][2]["fit"][0].update(variant="any"))
    assert "when takes" in broken(lambda r: r["fit"][0]["when"].update(min_gpus=2))
    assert "format must be tar.gz" in broken(lambda r: r.update(archives=[{**pin("app/x"), "format": "zip"}]))
    assert "PyPI or the PyTorch index" in broken(lambda r: r["variants"]["any"].update(index="https://evil.test/simple"))
    assert "some of the module's capabilities" in broken(lambda r: r["models"][0].update(capabilities=["llm.chat"]))
    assert "no model provides" in broken(lambda r: r["models"][0].update(capabilities=["media.transcribe"]))
    with pytest.raises(ManifestError, match="files: runner.py is missing"):
        parse(good, "m", root=tmp_path)
    (tmp_path / "runner.py").write_text("", encoding="utf-8")
    with pytest.raises(ManifestError, match="the lock file locks/any.txt is missing"):
        parse(good, "m", root=tmp_path)
    assert parse(good, "m", root=tmp_path, installed=True).root == tmp_path


def test_a_graph_must_have_every_input_its_parameters_set(tmp_path):
    write_catalog(tmp_path)
    assert load(tmp_path / "pics" / "module.json").model("painter").workflows["video.from_image"].params["image"]
    raw = pics_manifest()
    raw["models"][0]["workflows"]["image.generate"]["params"]["seed"] = [["9", "seed"]]
    with pytest.raises(ManifestError, match="has no input 'seed' on node '9'"):
        parse(raw, "m", root=tmp_path / "pics")
    raw = pics_manifest()
    del raw["models"][0]["workflows"]["video.from_image"]["params"]["image"]
    with pytest.raises(ManifestError, match="params must set image"):
        parse(raw, "m")
    (tmp_path / "pics" / "workflows" / "t2v.json").write_text('{"1": {"inputs": {}}}', encoding="utf-8")
    with pytest.raises(ManifestError, match="not a ComfyUI graph in API format"):
        load(tmp_path / "pics" / "module.json")


def test_an_installed_copy_needs_only_its_own_lock(env):
    home = install(env, "pics", "linux-x64-gpu", ["painter"])
    (home / "locks" / "cpu.txt").unlink()
    with pytest.raises(ManifestError):
        load(home / "module.json")
    found = modules.read_installed("pics")
    assert found is not None and found.accelerator == "nvidia" and found.models == ("painter",)


def test_fit_rules_take_the_first_match_and_models_only_narrow_it():
    manifest = parse(pics_manifest(), "m")
    machine = Machine.from_report(LINUX_3070)
    assert fit_module(manifest, machine).to_dict() == {"state": "compatible", "variant": "linux-x64-gpu", "reasons": []}
    old_driver = Machine.from_report(report(gpus=[nvidia(cuda="12.4")]))
    slow = fit_module(manifest, old_driver)
    assert (slow.state, slow.variant) == ("slow", "linux-x64-cpu") and "minutes" in slow.reasons[0]
    small_card = Machine.from_report(report(gpus=[nvidia(vram_gb=4)]))
    assert fit_module(manifest, small_card).variant == "linux-x64-cpu"
    # a card that reports a little under its size still counts (half a GiB of slack)
    assert fit_module(manifest, Machine.from_report(report(gpus=[nvidia(vram_gb=5.6)]))).variant == "linux-x64-gpu"
    assert fit_module(manifest, Machine.from_report(mac())).to_dict() == {
        "state": "unsupported", "variant": None, "reasons": ["needs Linux or Windows"]}

    talk = parse(talk_manifest(), "m")
    huge = talk.model("huge")
    for ram, state, reasons in ((128, "compatible", []), (16, "slow", ["short of memory: slow"]),
                                (8, "unsupported", ["needs 12 GB of memory"])):
        machine = Machine.from_report(report(ram_gb=ram))
        assert fit_model(talk, huge, machine, fit_module(talk, machine)).to_dict()["state"] == state
        assert fit_model(talk, huge, machine, fit_module(talk, machine)).reasons == reasons
    # a slow module stays slow for every model, and says why
    module_fit = fit_module(manifest, old_driver)
    model_fit = fit_model(manifest, manifest.model("painter"), old_driver, module_fit)
    assert model_fit.state == "slow" and model_fit.reasons == module_fit.reasons


# ------------------------------------------------------------------ the view and install plans


def test_the_view_lists_fit_sizes_licences_and_what_is_installed(env):
    install(env, "talk", "any", ["tiny"])
    view = modules.view()
    assert view["machine"]["accelerator"] == "nvidia" and view["machine"]["target"] == "linux-x64"
    assert view["errors"] == [] and view["modules_dir"] == str(env.data.resolve() / "modules")
    items = {m["id"]: m for m in view["modules"]}
    assert set(items) == {"talk", "pics", "ocr"}
    talk = items["talk"]
    assert talk["installed"]["models"] == ["tiny"] and talk["update"] is False and talk["download_bytes"] == 1000
    models = {m["id"]: m for m in talk["models"]}
    assert models["tiny"]["installed"] and not models["other"]["installed"]
    assert models["huge"]["fit"]["state"] == "slow" and models["huge"]["accept_licence"] is True
    assert models["huge"]["verified"] is False
    pics = items["pics"]
    assert pics["accelerator"] == "nvidia" and pics["download_bytes"] == 3000 + 4000
    assert pics["components"][0]["licence"] == "GPL-3.0" and pics["runtime"] == "server"


def test_a_broken_manifest_is_reported_not_fatal(env):
    (env.catalog / "talk" / "module.json").write_text("{", encoding="utf-8")
    shutil.copytree(env.catalog / "ocr", env.catalog / "renamed")
    view = modules.view()
    assert {m["id"] for m in view["modules"]} == {"pics", "ocr"}
    assert len(view["errors"]) == 2 and any("folder is named 'renamed'" in e for e in view["errors"])


def test_an_install_plan_pins_every_file_and_picks_the_variant(env):
    plan = modules.plan("pics", ["painter"])
    assert plan["variant"] == "linux-x64-gpu" and plan["accelerator"] == "nvidia"
    assert plan["source"] == str(env.catalog.resolve() / "pics")
    assert plan["files"] == ["module.json", "fake_comfy.py", "workflows/i2v.json", "workflows/image.json",
                             "workflows/t2v.json", "locks/gpu.txt"]
    assert plan["lock"] == {"file": "locks/gpu.txt", "index": "https://download.pytorch.org/whl/cu132",
                            "extra_index": [], "download_bytes": 3000, "packages": 1}
    assert plan["archives"][0]["strip"] == 1 and plan["models"][0]["custom_nodes"][0]["format"] == "tar.gz"
    assert plan["download_bytes"] == 3000 + 4000 + 1000 + 50
    assert plan["installed"] is None and plan["same_environment"] is False
    modules.set_machine_report(report())
    assert modules.plan("pics", ["painter"])["variant"] == "linux-x64-cpu"


def test_a_plan_is_refused_with_a_reason(env):
    def refused(*args, **kw) -> tuple[str, str]:
        with pytest.raises(modules.PlanRefused) as exc:
            modules.plan(*args, **kw)
        return exc.value.code, exc.value.message

    assert refused("nope", [])[0] == "no_module"
    assert refused("talk", ["missing"]) == ("bad_request", "Talk has no model 'missing'")
    assert refused("talk", []) == ("bad_request", "choose at least one model for Talk")
    assert refused("talk", ["huge"]) == ("licence", "accept the licence of Huge (Huge Licence) first")
    assert modules.plan("talk", ["huge"], ["huge"])["models"][0]["id"] == "huge"
    modules.set_machine_report(report(ram_gb=8))
    assert refused("talk", ["huge"], ["huge"]) == ("unsupported",
                                                   "Huge does not run on this computer: needs 12 GB of memory")
    modules.set_machine_report(mac())
    assert refused("pics", ["painter"]) == ("unsupported",
                                            "Pictures does not run on this computer: needs Linux or Windows")


def test_changing_models_removes_only_files_no_chosen_model_uses(env):
    install(env, "talk", "any", ["tiny", "other"])
    plan = modules.plan("talk", ["tiny"])
    assert plan["remove"] == {"models": ["other/extra.bin"], "home": []}
    assert plan["same_environment"] is True and plan["installed"]["models"] == ["tiny", "other"]
    assert modules.plan("talk", ["tiny", "other"])["remove"] == {"models": [], "home": []}
    # an installed version that is not the catalogue's needs a new environment
    (env.data / "modules" / "talk" / "1.0.0" / "module.json").write_text(
        json.dumps({**talk_manifest(), "version": "0.9.0"}), encoding="utf-8")
    assert modules.read_installed("talk") is None  # the record says 1.0.0, the manifest 0.9.0


def test_only_a_complete_install_counts(env, monkeypatch):
    home = install(env, "talk", "any", ["tiny"])
    assert modules.read_installed("talk") is not None
    record = env.data / "modules" / "talk" / "installed.json"
    good = record.read_text(encoding="utf-8")
    for change in ({"schema": "x"}, {"id": "pics"}, {"version": "../1.0.0"}, {"variant": "nope"},
                   {"models": ["missing"]}):
        record.write_text(json.dumps({**json.loads(good), **change}), encoding="utf-8")
        assert modules.read_installed("talk") is None, change
    record.write_text(good, encoding="utf-8")
    monkeypatch.setattr(modules, "python_in", lambda venv: venv / "bin" / "python")
    assert modules.read_installed("talk") is None  # no environment: the install stopped part way
    record.unlink()
    assert modules.read_installed("talk") is None and modules.installed() == {}
    assert home.is_dir()


def test_capability_status_says_what_to_install_or_why_not(env):
    assert modules.capability_status("media.speak") == "install Talk (Tiny) in Modules"
    assert modules.capability_status("llm.chat") == "needs a module that provides llm.chat"
    install(env, "talk", "any", ["tiny"])
    assert modules.capability_status("media.speak") is None
    assert modules.capability_status("image.generate") == "install Pictures (Painter) in Modules"
    assert modules.capability_status("image.generate", mac()) == "unsupported: needs Linux or Windows"
    found = modules.provider("media.transcribe")
    assert found[0].id == "talk" and found[1].id == "tiny"
    assert modules.provider("media.transcribe", "other") is None  # not installed


# ------------------------------------------------------------------ job modules


def test_module_env_keeps_secrets_out_and_turns_downloads_off():
    env = jobs.module_env({"AEL_MODULE_HOME": "/m"}, base={"PATH": "/bin", "HOME": "/h", "OPENAI_API_KEY": "sk",
                                                           "AEL_TOKEN": "t", "LC_TIME": "C", "GH_PAT": "x"})
    assert env["PATH"] == "/bin" and env["HOME"] == "/h" and env["LC_TIME"] == "C" and env["AEL_MODULE_HOME"] == "/m"
    assert "OPENAI_API_KEY" not in env and "AEL_TOKEN" not in env and "GH_PAT" not in env
    assert env["HF_HUB_OFFLINE"] == "1" and env["TRANSFORMERS_OFFLINE"] == "1" and env["PYTHONNOUSERSITE"] == "1"


def test_a_job_reports_progress_and_returns_its_result(env, monkeypatch):
    install(env, "talk", "any", ["tiny"])
    module = modules.read_installed("talk")
    monkeypatch.setenv("AEL_TEST_SECRET", "do not pass")
    seen = []
    result = asyncio.run(jobs.run_job(module, {"op": "transcribe", "model": {"id": "tiny"}}, seen.append))
    assert result["text"] == "hello there" and result["device"] == "cpu"
    assert result["models_dir"] == str(module.models_dir) and result["home"] == str(module.home)
    assert result["secret"] is None and result["offline"] == "1"
    assert seen == [{"event": "log", "message": "loaded tiny"},
                    {"event": "progress", "fraction": 0.25, "message": "Transcribing"}]
    assert jobs.active("talk") == 0


def test_a_job_that_fails_says_why(env):
    install(env, "talk", "any", ["tiny"])
    module = modules.read_installed("talk")
    with pytest.raises(jobs.ModuleFailed) as exc:
        asyncio.run(jobs.run_job(module, {"op": "speak", "text": "fail", "out": str(env.tmp / "x.wav")}))
    assert (exc.value.type, exc.value.message) == ("VoiceFailed", "no such voice")
    with pytest.raises(jobs.ModuleFailed) as exc:
        asyncio.run(jobs.run_job(module, {"op": "crash"}))
    assert "stopped (exit code 3)" in exc.value.message and "RuntimeError: boom" in exc.value.message
    (module.home / "runner.py").unlink()
    with pytest.raises(jobs.ModuleFailed) as exc:
        asyncio.run(jobs.run_job(module, {"op": "crash"}))
    assert exc.value.type == "ModuleUnavailable" and "install it again" in exc.value.message


def test_cancelling_a_job_ends_its_process_at_once(env):
    install(env, "talk", "any", ["tiny"])
    module = modules.read_installed("talk")
    pidfile = env.tmp / "pid"

    async def scenario() -> int:
        task = asyncio.ensure_future(jobs.run_job(module, {"op": "sleep", "pidfile": str(pidfile)}))
        deadline = time.monotonic() + 30
        while not pidfile.exists() or not pidfile.read_text():
            assert time.monotonic() < deadline and not task.done()
            await asyncio.sleep(0.05)
        assert jobs.active("talk") == 1
        started = time.monotonic()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert time.monotonic() - started < 10
        return int(pidfile.read_text())

    pid = asyncio.run(scenario())
    assert jobs.active("talk") == 0
    if os.name == "posix":
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)


def test_a_job_can_run_without_an_event_loop(env):
    install(env, "talk", "any", ["tiny"])
    module = modules.read_installed("talk")
    assert jobs.run_job_sync(module, {"op": "image", "path": "/x/scan.png"}, 30) == ["text from scan.png"]
    with pytest.raises(jobs.ModuleFailed, match="took longer than 1 s"):
        jobs.run_job_sync(module, {"op": "sleep", "pidfile": str(env.tmp / "p")}, 1)
    with pytest.raises(jobs.ModuleFailed, match="unknown op"):
        jobs.run_job_sync(module, {"op": "what"}, 30)


# ------------------------------------------------------------------ the GPU arbiter


def test_a_media_job_holds_the_gpu_alone_and_goes_before_new_model_calls():
    arbiter = gpu.Arbiter()
    log: list[str] = []
    freed: list[int] = []
    arbiter.free_hooks.append(lambda: freed.append(1))

    async def call(name: str, hold: float) -> None:
        async with arbiter.call():
            log.append(f"{name} start")
            await asyncio.sleep(hold)
            log.append(f"{name} end")

    async def media(name: str, hold: float) -> None:
        async with arbiter.media(unload=lambda: log.append(f"{name} unload"), on_wait=lambda: log.append(f"{name} waits")):
            log.append(f"{name} start")
            await asyncio.sleep(hold)
            log.append(f"{name} end")

    async def scenario() -> None:
        first = asyncio.ensure_future(call("llm1", 0.5))
        await asyncio.sleep(0.05)
        job = asyncio.ensure_future(media("video", 0.5))
        await asyncio.sleep(0.05)
        later = asyncio.ensure_future(call("llm2", 0.05))  # must wait for the waiting media job
        await asyncio.gather(first, job, later)

    asyncio.run(scenario())
    assert log == ["llm1 start", "video waits", "llm1 end", "video unload", "video start", "video end",
                   "llm2 start", "llm2 end"]
    assert len(freed) == 2  # before each model call: idle ComfyUI servers free their memory
    assert arbiter.busy == {"media": False, "media_waiting": 0, "calls": 0}


def test_two_media_jobs_take_turns_and_a_failing_hook_does_not_fail_a_call():
    arbiter = gpu.Arbiter()
    arbiter.free_hooks.append(lambda: 1 / 0)
    log: list[str] = []

    async def media(name: str) -> None:
        async with arbiter.media():
            log.append(f"{name} start")
            await asyncio.sleep(0.2)
            log.append(f"{name} end")

    async def scenario() -> None:
        await asyncio.gather(media("a"), media("b"))
        async with arbiter.call():
            log.append("call")

    asyncio.run(scenario())
    assert log in (["a start", "a end", "b start", "b end", "call"], ["b start", "b end", "a start", "a end", "call"])


class FakeOllama(http.server.BaseHTTPRequestHandler):
    loaded = ["qwen3:8b", "qwen3-embedding:0.6b"]
    unloaded: list[dict] = []

    def do_GET(self):
        body = json.dumps({"models": [{"name": n} for n in self.loaded]}).encode()
        self.send_response(200 if self.path == "/api/ps" else 404)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        FakeOllama.unloaded.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


def test_ollama_is_asked_to_unload_its_models_and_only_local_servers_are_asked():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeOllama)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}"
        assert gpu.unload_ollama([url, "http://127.0.0.1:9"]) == ["qwen3:8b", "qwen3-embedding:0.6b"]
        assert FakeOllama.unloaded == [{"model": "qwen3:8b", "keep_alive": 0},
                                       {"model": "qwen3-embedding:0.6b", "keep_alive": 0}]
    finally:
        server.shutdown()
    role = lambda url, provider="ollama": SimpleNamespace(url=url, provider=provider)  # noqa: E731
    models = SimpleNamespace(roles={"chat": role("http://127.0.0.1:11434"), "code": role("http://127.0.0.1:11434"),
                                    "far": role("http://gpu-box.example:11434"),
                                    "cloud": role("https://api.anthropic.com", "anthropic")})
    assert gpu.ollama_urls(models) == ["http://127.0.0.1:11434"]
    assert gpu.ollama_urls(None) == []


# ------------------------------------------------------------------ ComfyUI


def test_graph_parameters_set_node_inputs_and_errors_read_well():
    graph = comfy.build_prompt(IMAGE_GRAPH, IMAGE_PARAMS, {"prompt": "a fox", "width": 768, "seed": 7})
    assert graph["2"]["inputs"]["text"] == "a fox" and graph["3"]["inputs"] == {"width": 768, "height": 512}
    assert IMAGE_GRAPH["2"]["inputs"]["text"] == ""  # the template is not changed
    with pytest.raises(jobs.ModuleFailed, match="no node 9"):
        comfy.build_prompt(IMAGE_GRAPH, {"seed": [["9", "seed"]]}, {"seed": 1})
    history = {"p": {"outputs": {"4": {"images": [{"filename": "a.png", "subfolder": "ael", "type": "output"},
                                                  {"filename": "b.png", "subfolder": "", "type": "temp"}]}}}}
    assert comfy.outputs_of(history, "p") == [{"filename": "a.png", "subfolder": "ael", "type": "output"}]
    assert comfy.outputs_of({}, "p") == []
    body = json.dumps({"error": {"message": "Prompt outputs failed validation"},
                       "node_errors": {"1": {"class_type": "KSampler", "errors": [{"message": "Value not in list",
                                                                                   "details": "sampler"}]}}})
    assert comfy.describe_refusal(body) == ("Prompt outputs failed validation; node 1 (KSampler): Value not in list: "
                                            "sampler")
    assert comfy.describe_refusal("plain text") == "plain text"
    assert comfy.round_to(833, 16) == 832 and comfy.round_to(3, 16) == 16


def test_comfyui_starts_on_demand_runs_a_graph_and_stops(env):
    home = install(env, "pics", "linux-x64-gpu", ["painter"])
    module = modules.read_installed("pics")
    model = module.manifest.model("painter")
    seen = []
    picture = env.tmp / "first.png"
    picture.write_bytes(b"\x89PNG\r\n\x1a\n")
    values = {"prompt": "a fox", "width": 640, "height": 640, "seed": 3, "length": 33, "fps": 16.0}
    files = asyncio.run(comfy.generate(module, model, "video.from_image", values, {"image": str(picture)}, seen.append))
    work = home.parent / "work"
    assert len(files) == 1 and files[0].suffix == ".mp4" and files[0].read_bytes()[4:8] == b"ftyp"
    assert (work / "output").resolve() in files[0].parents
    assert [e["message"] for e in seen][:2] == ["Starting ComfyUI", "Generating"]
    assert {"event": "progress", "fraction": 1.0, "message": "Generating: step 2 of 2"} in seen
    assert seen[-1]["message"] == "Saving"
    sent = [json.loads(line) for line in (work / "requests.jsonl").read_text().splitlines()]
    graph = sent[0]["data"]["prompt"]
    assert graph["3"]["inputs"] == {"width": 640, "height": 640, "length": 33} and graph["4"]["inputs"]["fps"] == 16.0
    assert graph["5"]["inputs"]["filename_prefix"].startswith("ael/")
    assert graph["6"]["inputs"]["image"].startswith("ael-") and graph["6"]["inputs"]["image"].endswith("-image.png")
    assert list((work / "input").iterdir()) == []  # the copied picture is removed afterwards
    status = POOL.status()["pics"]
    assert status["alive"] and status["active"] == 0
    assert (home.parent / "logs" / "server.log").is_file()
    POOL.free_gpu()
    assert json.loads((work / "requests.jsonl").read_text().splitlines()[-1]) == {
        "kind": "free", "data": {"unload_models": True, "free_memory": True}}
    assert POOL.stop("pics") is True and POOL.stop("pics") is False and "pics" not in POOL.status()


def test_comfyui_failures_and_cancelling(env):
    home = install(env, "pics", "linux-x64-gpu", ["painter"])
    module = modules.read_installed("pics")
    model = module.manifest.model("painter")
    base = {"width": 512, "height": 512, "seed": 1, "steps": 4}
    with pytest.raises(jobs.ModuleFailed) as exc:
        asyncio.run(comfy.generate(module, model, "image.generate", {**base, "prompt": "FAIL"}, {}))
    assert "ComfyUI failed in KSampler: CUDA out of memory" in exc.value.message and "smaller size" in exc.value.message
    with pytest.raises(jobs.ModuleFailed, match="refused the graph: Prompt outputs failed validation; node 1"):
        asyncio.run(comfy.generate(module, model, "image.generate", {**base, "prompt": "REFUSE"}, {}))

    async def cancel() -> None:
        seen: list[dict] = []
        task = asyncio.ensure_future(comfy.generate(module, model, "image.generate", {**base, "prompt": "SLOW"}, {},
                                                    seen.append))
        deadline = time.monotonic() + 30
        while not any(e.get("fraction") == 0.25 for e in seen):
            assert time.monotonic() < deadline and not task.done()
            await asyncio.sleep(0.05)
        assert jobs.active("pics") == 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel())
    assert jobs.active("pics") == 0
    kinds = [json.loads(line)["kind"] for line in (home.parent / "work" / "requests.jsonl").read_text().splitlines()]
    assert kinds[-2:] == ["queue", "interrupt"]


def test_a_server_that_cannot_start_says_why(env):
    home = install(env, "pics", "linux-x64-gpu", ["painter"])
    (home / "fake_comfy.py").write_text("import sys\nprint('ModuleNotFoundError: no module named torch')\nsys.exit(4)\n",
                                        encoding="utf-8")
    module = modules.read_installed("pics")
    with pytest.raises(jobs.ModuleFailed) as exc:
        POOL.ensure(module)
    assert exc.value.type == "ModuleUnavailable" and "exit code 4" in exc.value.message
    assert "no module named torch" in exc.value.message


# ------------------------------------------------------------------ the media capabilities


def png(width: int, height: int) -> bytes:
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", width, height) + b"\x08\x02\0\0\0"


def test_picture_sizes_are_read_from_headers(tmp_path):
    cases = {
        "a.png": png(1920, 1080),
        "b.bmp": b"BM" + b"\0" * 16 + struct.pack("<ii", 640, -480) + b"\0" * 30,
        "c.webp": b"RIFF\0\0\0\0WEBPVP8X" + b"\0" * 8 + (799).to_bytes(3, "little") + (599).to_bytes(3, "little"),
        "d.webp": b"RIFF\0\0\0\0WEBPVP8 " + b"\0" * 7 + b"\x9d\x01\x2a" + struct.pack("<HH", 300, 200),
        "e.jpg": b"\xff\xd8\xff\xe0" + struct.pack(">H", 4) + b"JF" + b"\xff\xc0" + struct.pack(">HBHH", 11, 8, 720, 1280)
                 + b"\0" * 5,
        "f.txt": b"hello",
    }
    sizes = {}
    for name, data in cases.items():
        (tmp_path / name).write_bytes(data)
        sizes[name] = media.picture_size(str(tmp_path / name))
    assert sizes == {"a.png": (1920, 1080), "b.bmp": (640, 480), "c.webp": (800, 600), "d.webp": (300, 200),
                     "e.jpg": (1280, 720), "f.txt": None}
    assert media.picture_size(str(tmp_path / "missing.png")) is None


def test_a_clip_keeps_the_pictures_shape_at_the_models_size():
    area, limits = 832 * 480, {"width": [64, 1280], "height": [64, 1280]}
    assert media.fit_aspect((1024, 1024), area, 32, limits) == (640, 640)
    assert media.fit_aspect((1920, 1080), area, 32, limits) == (832, 480)
    assert media.fit_aspect((1080, 1920), area, 32, limits) == (480, 832)
    assert media.fit_aspect((1920, 1080), area, 16, limits) == (848, 480)
    assert media.fit_aspect((10000, 100), area, 16, limits) == (1280, 64)  # held inside the model's limits
    assert media.fit_aspect((0, 0), area, 16, limits) == (624, 624)


def test_speech_and_voice_run_through_the_installed_module(env):
    install(env, "talk", "any", ["tiny"])
    (env.tmp / "in.wav").write_bytes(b"RIFF")
    ctx, events = ctx_for(env.tmp)
    out = asyncio.run(media.transcribe({"audio": "in.wav", "language": "EN"}, ctx))
    assert out == {"text": "hello there", "language": "en", "duration_s": 2.0, "model": "tiny",
                   "segments": [{"start": 0.0, "end": 2.0, "text": "hello there"}]}
    assert ("capability_progress", {"node": "make", "fraction": 0.25, "message": "Transcribing"}) in events
    assert ("capability_log", {"node": "make", "message": "loaded tiny"}) in events
    ctx, events = ctx_for(env.tmp, "media.speak@1.0.0")
    out = asyncio.run(media.speak({"text": "Hello", "path": "out/hello.wav"}, ctx))
    assert out == {"path": "out/hello.wav", "duration_s": 1.5, "voice": "af_heart", "model": "tiny"}
    assert (env.tmp / "out" / "hello.wav").read_bytes().startswith(b"RIFF")
    assert [p.name for p in (env.tmp / "out").iterdir()] == ["hello.wav"]  # no temporary file left


@pytest.mark.parametrize("call, args, kind, text", [
    ("transcribe", {"audio": "missing.wav"}, "NotFound", "file not found"),
    ("transcribe", {"audio": "notes.txt"}, "InvalidArgument", "not a recording"),
    ("transcribe", {"audio": "in.wav", "language": "english"}, "InputError", "ISO 639-1"),
    ("transcribe", {"audio": "in.wav", "model": "other"}, "ModuleNotInstalled", "no installed model 'other'"),
    ("speak", {"text": " ", "path": "a.wav"}, "InputError", "text is empty"),
    ("speak", {"text": "hi", "path": "a.mp3"}, "InvalidArgument", "must end in .wav"),
    ("speak", {"text": "hi", "path": "exists.wav"}, "Exists", "overwrite: true"),
    ("speak", {"text": "hi", "path": "a.wav", "speed": 3}, "InputError", "speed"),
    ("speak", {"text": "fail", "path": "a.wav"}, "VoiceFailed", "no such voice"),
])
def test_media_inputs_are_checked(env, call, args, kind, text):
    install(env, "talk", "any", ["tiny"])
    (env.tmp / "in.wav").write_bytes(b"RIFF")
    (env.tmp / "notes.txt").write_text("x")
    (env.tmp / "exists.wav").write_bytes(b"RIFF")
    ctx, _ = ctx_for(env.tmp)
    with pytest.raises(CapabilityError) as exc:
        asyncio.run(getattr(media, call)(args, ctx))
    assert exc.value.type == kind and text in exc.value.message
    assert not (env.tmp / "a.wav").exists()


def test_a_missing_or_unsupported_module_says_what_to_do(env):
    (env.tmp / "in.wav").write_bytes(b"RIFF")
    ctx, _ = ctx_for(env.tmp)
    with pytest.raises(CapabilityError) as exc:
        asyncio.run(media.transcribe({"audio": "in.wav"}, ctx))
    assert exc.value.type == "ModuleNotInstalled" and "install Talk (Tiny) in Modules" in exc.value.message
    modules.set_machine_report(mac())
    with pytest.raises(CapabilityError) as exc:
        asyncio.run(media.image_generate({"prompt": "a fox", "path": "fox.png"}, ctx))
    assert exc.value.type == "ModuleUnsupported"
    assert exc.value.message == "image.generate cannot run on this computer: needs Linux or Windows"


def test_pictures_and_clips_are_made_and_moved_where_the_workflow_asked(env):
    home = install(env, "pics", "linux-x64-gpu", ["painter"])
    ctx, events = ctx_for(env.tmp, "image.generate@1.0.0")
    out = asyncio.run(media.image_generate({"prompt": "a fox", "path": "out/fox.png", "seed": 42}, ctx))
    assert out == {"path": "out/fox.png", "width": 512, "height": 512, "seed": 42, "model": "painter"}
    assert (env.tmp / "out" / "fox.png").read_bytes().startswith(b"\x89PNG")
    assert any(e == "capability_progress" and d["message"] == "Generating: step 1 of 2" for e, d in events)
    with pytest.raises(CapabilityError, match="already exists"):
        asyncio.run(media.image_generate({"prompt": "a fox", "path": "out/fox.png"}, ctx))
    with pytest.raises(CapabilityError, match="width must be between 64 and 2048"):
        asyncio.run(media.image_generate({"prompt": "a fox", "path": "out/big.png", "width": 4096}, ctx))

    (env.tmp / "wide.png").write_bytes(png(1920, 1080))
    ctx, events = ctx_for(env.tmp, "video.from_image@1.0.0")
    out = asyncio.run(media.video_from_image({"image": "wide.png", "prompt": "the fox runs", "path": "out/fox.mp4",
                                              "seconds": 2, "seed": 1}, ctx))
    assert out == {"path": "out/fox.mp4", "width": 848, "height": 480, "frames": 33, "fps": 16.0, "seconds": 2.06,
                   "seed": 1, "model": "painter"}
    assert (env.tmp / "out" / "fox.mp4").read_bytes()[4:8] == b"ftyp"
    out = asyncio.run(media.video_from_text({"prompt": "waves", "path": "out/waves.mp4", "seconds": 1.0,
                                             "width": 500}, ctx))
    assert (out["width"], out["height"], out["frames"]) == (496, 480, 17)
    with pytest.raises(CapabilityError, match="seconds must be between 1 and 5"):
        asyncio.run(media.video_from_text({"prompt": "waves", "path": "out/long.mp4", "seconds": 30}, ctx))
    # the outputs were moved out of ComfyUI's folder
    assert not [p for p in (home.parent / "work" / "output").rglob("*") if p.is_file()]


def test_a_media_job_on_the_gpu_unloads_ollama_first(env, monkeypatch):
    install(env, "pics", "linux-x64-gpu", ["painter"])
    asked = []
    monkeypatch.setattr(gpu, "unload_ollama", lambda urls: asked.append(urls) or ["qwen3:8b"])
    models = SimpleNamespace(roles={"chat": SimpleNamespace(url="http://127.0.0.1:11434", provider="ollama")})
    ctx, events = ctx_for(env.tmp, "image.generate@1.0.0", models=models)
    asyncio.run(media.image_generate({"prompt": "a fox", "path": "fox.png"}, ctx))
    assert asked == [["http://127.0.0.1:11434"]]
    assert ("capability_log", {"node": "make", "message": "unloaded models from the GPU first",
                               "models": ["qwen3:8b"]}) in events
    # a module on the CPU leaves the GPU alone
    asked.clear()
    install(env, "talk", "any", ["tiny"])
    ctx, _ = ctx_for(env.tmp, "media.speak@1.0.0", models=models)
    asyncio.run(media.speak({"text": "hi", "path": "hi.wav"}, ctx))
    assert asked == []


def test_progress_events_are_limited_to_two_a_second():
    events = []
    ctx = SimpleNamespace(node="n", emit=lambda e, d: events.append(d), log=lambda m: events.append({"log": m}))
    progress = media.Progress(ctx)
    for i in range(50):
        progress({"event": "progress", "fraction": i / 100, "message": "Generating"})
    progress({"event": "progress", "fraction": 0.6, "message": "Decoding"})
    progress({"event": "progress", "fraction": 1, "message": "Decoding"})
    progress({"event": "log", "message": "a log line"})
    assert [e.get("message") for e in events] == ["Generating", "Decoding", "Decoding", None]
    assert events[0]["fraction"] == 0.0 and events[2]["fraction"] == 1.0 and events[3] == {"log": "a log line"}


def test_a_workflow_makes_a_clip_from_a_picture_within_its_grants(env):
    from ael.capabilities import Registry
    from ael.checker import check_source
    from ael.ir import lower
    from ael.policy import Policy
    from ael.runtime import Bindings, RunOptions, Runtime

    install(env, "pics", "linux-x64-gpu", ["painter"])
    (env.tmp / "in").mkdir()
    (env.tmp / "in" / "fox.png").write_bytes(png(1024, 1024))
    src = """workflow clip {
      input { picture: Path }
      permissions { filesystem.read: ["in"], filesystem.write: ["out"] }
      step make { use video.from_image image: input.picture, prompt: "the fox runs", path: "out/fox.mp4", seconds: 2 }
      output { video = make.path, frames = make.frames }
    }"""
    registry = Registry.default()
    result = check_source(src, registry)
    assert result.ok, [(d.code, d.message) for d in result.diagnostics.errors]
    doc = lower(result, src)
    bindings = Bindings()
    bindings.bind_contracts(doc["capabilities"])
    policy = Policy.from_dict({"permissions": {"filesystem.read": ["in"], "filesystem.write": ["out"]}}, str(env.tmp))
    events: list[dict] = []
    opts = RunOptions(policy=policy, workdir=str(env.tmp), on_event=events.append)
    run = Runtime(doc, bindings, opts).run_sync("clip", {"picture": "in/fox.png"})
    assert run.error is None, run.error
    assert run.outputs == {"video": "out/fox.mp4", "frames": 33}
    assert any(e["event"] == "capability_progress" and e["node"] == "make" for e in events)
    denied = Runtime(doc, bindings, opts).run_sync("clip", {"picture": "secret.png"})
    assert denied.error["type"] == "PermissionDenied"


# ------------------------------------------------------------------ OCR through the module


def test_ael_ocr_module_uses_the_installed_ocr_module(env, monkeypatch):
    monkeypatch.setenv("AEL_OCR", "module")
    ocr._choose.cache_clear()
    assert ocr.status() == {"engine": None, "reason": "the OCR module is not installed: install it in Modules"}
    install(env, "ocr", "linux-x64", [])
    assert ocr.status() == {"engine": "rapidocr", "reason": None}  # found without restarting the engine
    picture = env.tmp / "scan.png"
    picture.write_bytes(png(10, 10))
    assert ocr.engine().image(str(picture)) == "text from scan.png"


# ------------------------------------------------------------------ ael modules (/v1/modules: test_modules_serve.py)


def test_ael_modules_lists_the_fit_and_plans_an_install(env, capsys):
    install(env, "talk", "any", ["tiny"])
    args = ["--data-dir", str(env.data), "--catalog", str(env.catalog)]
    assert main(["modules", *args]) == 0
    out = capsys.readouterr().out
    assert "this computer: linux-x64, nvidia (NVIDIA GeForce RTX 3070, 8.0 GB video memory)" in out
    assert "talk: Talk: runs well, installed 1.0.0 [cpu]" in out
    assert "huge: Huge, 5 KB, Huge Licence (not verified, slow)" in out
    assert main(["modules", "plan", "pics", "--model", "painter", *args]) == 0
    assert "variant linux-x64-gpu (nvidia)" in capsys.readouterr().out
    assert main(["modules", "plan", "talk", "--model", "huge", *args]) == 1
    assert "accept the licence of Huge" in capsys.readouterr().err
    assert main(["modules", "--json", *args]) == 0
    assert {m["id"] for m in json.loads(capsys.readouterr().out)["modules"]} == {"talk", "pics", "ocr"}
