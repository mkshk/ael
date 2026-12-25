"""media.transcribe, media.speak, image.generate, video.from_image, video.from_text: run by installed modules
(ael.modules; docs/modules.md).

Each call finds the installed module and model that provide the capability, takes the GPU for itself when the
module runs on one (ael.modules.gpu: Ollama's models are unloaded first), runs the module, reports progress
as `capability_progress` events, and moves the file the module made to the path the workflow asked for. A
cancelled run or a timeout ends the module's work at once.
"""
from __future__ import annotations

import math
import os
import shutil
import struct
import time
import uuid
from typing import Any

from ... import modules
from ...modules import comfy, gpu
from ...modules.jobs import ModuleFailed, run_job
from ...runtime.errors import CapabilityError
from .filesystem import _prepare_parent

MAX_SPEAK_CHARS = 20_000
PROGRESS_EVERY_S = 0.5
AUDIO_FORMATS = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".flac", ".webm", ".mp4", ".mov", ".mkv",
                 ".wma"}
IMAGE_FORMATS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}


def _fail(message: str, type: str = "InputError") -> CapabilityError:
    return CapabilityError(message, type=type, retryable=False)


def _provider(capability: str, model: str | None):
    found = modules.provider(capability, model)
    if found is not None:
        return found
    if model is not None and modules.provider(capability) is not None:
        raise _fail(f"no installed model {model!r} provides {capability}: install it in Modules, or leave model "
                    "out to use the default", "ModuleNotInstalled")
    why = modules.capability_status(capability) or "install its module in Modules"
    if why.startswith("unsupported: "):
        raise _fail(f"{capability} cannot run on this computer: {why[len('unsupported: '):]}", "ModuleUnsupported")
    raise _fail(f"{capability} needs a module that is not installed: {why}", "ModuleNotInstalled")


class Progress:
    """Turns a module's progress into `capability_progress` events, at most two a second unless the message
    changes."""

    def __init__(self, ctx: Any):
        self.ctx, self.last, self.message = ctx, 0.0, None

    def __call__(self, event: dict) -> None:
        if event.get("event") == "log":
            self.ctx.log(str(event.get("message") or "")[:500])
            return
        message = str(event.get("message") or "")[:200]
        fraction = event.get("fraction")
        fraction = max(0.0, min(1.0, float(fraction))) if isinstance(fraction, (int, float)) else None
        now = time.monotonic()
        if message == self.message and now - self.last < PROGRESS_EVERY_S and fraction not in (0.0, 1.0):
            return
        self.last, self.message = now, message
        self.ctx.emit("capability_progress", {"node": self.ctx.node, "fraction": fraction, "message": message})


async def _with_gpu(module: Any, ctx: Any, work):
    if module.accelerator not in ("nvidia", "apple", "amd"):
        return await work()
    urls = gpu.ollama_urls(ctx.models)

    def unload() -> None:
        asked = gpu.unload_ollama(urls)
        if asked:
            ctx.log("unloaded models from the GPU first", models=asked)

    def waiting() -> None:
        ctx.emit("capability_progress", {"node": ctx.node, "fraction": None,
                                         "message": "Waiting for the GPU (another job is using it)"})

    async with gpu.ARBITER.media(unload, waiting):
        return await work()


def _input_file(ctx: Any, shown: str, formats: set[str], what: str) -> str:
    path = ctx.resolve(shown)
    if not os.path.isfile(path):
        raise _fail(f"file not found: {shown}", "NotFound")
    if os.path.splitext(path)[1].lower() not in formats:
        raise _fail(f"{shown} is not {what} ({', '.join(sorted(formats))})", "InvalidArgument")
    return path


def _output_path(ctx: Any, shown: str, suffixes: tuple[str, ...], overwrite: bool) -> str:
    path = ctx.resolve(shown)
    if os.path.isdir(path):
        raise _fail(f"{shown} is a directory; give the file name", "InvalidArgument")
    if not path.lower().endswith(suffixes):
        raise _fail(f"{shown} must end in {' or '.join(suffixes)}", "InvalidArgument")
    if os.path.exists(path) and not overwrite:
        raise _fail(f"{shown} already exists; pass overwrite: true to replace it", "Exists")
    _prepare_parent(path, shown, ctx)
    return path


def _place(source: str, path: str, move: bool) -> None:
    """Put the module's file at `path` in one step (a temporary name in the same folder, then a rename)."""
    tmp = os.path.join(os.path.dirname(path), f".ael-{uuid.uuid4().hex[:8]}.tmp")
    try:
        if move:
            shutil.move(source, tmp)
        else:
            shutil.copyfile(source, tmp)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def _model_request(model: Any) -> dict:
    return {"id": model.id, "options": model.options} if model is not None else {}


# ------------------------------------------------------------ speech and voice (job modules)
async def transcribe(args: dict, ctx) -> dict:
    audio = _input_file(ctx, args["audio"], AUDIO_FORMATS, "a recording")
    module, model = _provider("media.transcribe", args.get("model"))
    language = args.get("language")
    if language is not None and not (isinstance(language, str) and 2 <= len(language) <= 3 and language.isalpha()):
        raise _fail("language must be an ISO 639-1 code such as en or de")
    progress = Progress(ctx)
    request = {"op": "transcribe", "audio": audio, "language": language.lower() if language else None,
               "model": _model_request(model)}
    result = await _with_gpu(module, ctx, lambda: run_job(module, request, progress))
    if not isinstance(result, dict) or not isinstance(result.get("text"), str):
        raise ModuleFailed("the Speech to text module gave an unexpected answer")
    segments = [{"start": float(s.get("start", 0)), "end": float(s.get("end", 0)), "text": str(s.get("text", ""))}
                for s in result.get("segments") or [] if isinstance(s, dict)]
    out = {"text": result["text"], "language": str(result.get("language") or language or ""),
           "duration_s": float(result.get("duration_s") or 0), "segments": segments,
           "model": model.id if model else module.id}
    ctx.log("transcribed", seconds=round(out["duration_s"], 1), language=out["language"], model=out["model"])
    return out


async def speak(args: dict, ctx) -> dict:
    text = args["text"]
    if not text.strip():
        raise _fail("text is empty")
    if len(text) > MAX_SPEAK_CHARS:
        raise _fail(f"text is longer than {MAX_SPEAK_CHARS} characters: split it")
    speed = float(args.get("speed", 1.0))
    if not 0.5 <= speed <= 2.0:
        raise _fail("speed must be between 0.5 and 2")
    shown = args["path"]
    path = _output_path(ctx, shown, (".wav",), bool(args.get("overwrite")))
    module, model = _provider("media.speak", None)
    tmp = os.path.join(os.path.dirname(path), f".ael-{uuid.uuid4().hex[:8]}.wav")
    request = {"op": "speak", "text": text, "voice": args.get("voice"), "speed": speed, "out": tmp,
               "model": _model_request(model)}
    try:
        result = await _with_gpu(module, ctx, lambda: run_job(module, request, Progress(ctx)))
        if not os.path.isfile(tmp):
            raise ModuleFailed("the Voice module did not write the file")
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    result = result if isinstance(result, dict) else {}
    out = {"path": shown, "duration_s": float(result.get("duration_s") or 0), "voice": str(result.get("voice") or ""),
           "model": model.id if model else module.id}
    ctx.log("spoke", path=str(shown), seconds=round(out["duration_s"], 1), voice=out["voice"])
    return out


# ------------------------------------------------------------ images and video (ComfyUI)
def _int(args: dict, key: str, default: Any, limits: dict, multiple: int = 1) -> int:
    value = args.get(key)
    value = default if value is None else value
    if not isinstance(value, int) or isinstance(value, bool):
        raise _fail(f"{key} must be a whole number")
    low, high = limits.get(key, [None, None])
    if low is not None and value < low or high is not None and value > high:
        raise _fail(f"{key} must be between {low} and {high} for this model")
    return comfy.round_to(value, multiple) if multiple > 1 else value


def picture_size(path: str) -> tuple[int, int] | None:
    """Width and height of a PNG, JPEG, WebP or BMP file from its header, or None when it cannot be told."""
    try:
        with open(path, "rb") as f:
            head = f.read(64)
            if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
                return struct.unpack(">II", head[16:24])
            if head[:2] == b"BM" and len(head) >= 26:
                w, h = struct.unpack("<ii", head[18:26])
                return abs(w), abs(h)
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                kind = head[12:16]
                if kind == b"VP8 " and head[23:26] == b"\x9d\x01\x2a":
                    w, h = struct.unpack("<HH", head[26:30])
                    return w & 0x3FFF, h & 0x3FFF
                if kind == b"VP8L" and head[20:21] == b"\x2f":
                    bits = int.from_bytes(head[21:25], "little")
                    return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
                if kind == b"VP8X":
                    return int.from_bytes(head[24:27], "little") + 1, int.from_bytes(head[27:30], "little") + 1
                return None
            if head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    marker = f.read(2)
                    if len(marker) < 2 or marker[0] != 0xFF:
                        return None
                    if marker[1] in (0xD8, 0x01) or 0xD0 <= marker[1] <= 0xD7:
                        continue
                    length = struct.unpack(">H", f.read(2))[0]
                    if marker[1] in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                        h, w = struct.unpack(">xHH", f.read(5))
                        return w, h
                    f.seek(length - 2, 1)
    except (OSError, struct.error):
        return None
    return None


def fit_aspect(size: tuple[int, int], area: int, multiple: int, limits: dict) -> tuple[int, int]:
    """A width and height with the picture's aspect ratio and about `area` pixels (the model's default size),
    each a multiple of `multiple` and inside the model's limits."""
    w, h = size
    aspect = w / h if w > 0 and h > 0 else 1.0
    width = math.sqrt(area * aspect)
    height = width / aspect

    def clamp(value: float, key: str) -> int:
        low, high = limits.get(key, [multiple, 16384])
        rounded = max(multiple, round(value / multiple) * multiple)
        return int(min(max(rounded, math.ceil(low / multiple) * multiple), high // multiple * multiple))

    return clamp(width, "width"), clamp(height, "height")


def _seed(args: dict) -> int:
    seed = args.get("seed")
    if seed is None:
        return comfy.new_seed()
    if not isinstance(seed, int) or isinstance(seed, bool) or not 0 <= seed < 2 ** 63:
        raise _fail("seed must be a whole number from 0")
    return seed


async def _generate(capability: str, args: dict, ctx, suffixes: tuple[str, ...], images: dict[str, str]) -> tuple:
    shown = args["path"]
    path = _output_path(ctx, shown, suffixes, bool(args.get("overwrite")))
    module, model = _provider(capability, args.get("model"))
    workflow = model.workflows.get(capability)
    if workflow is None:
        raise ModuleFailed(f"{model.name} has no graph for {capability}", "ModuleUnavailable")
    d, limits, options = workflow.defaults, workflow.limits, model.options
    multiple = int(options.get("size_multiple", 16))
    width, height = d.get("width", 1024), d.get("height", 1024)
    picture = picture_size(images["image"]) if "image" in images else None
    if picture and args.get("width") is None and args.get("height") is None:
        # a clip from a picture keeps the picture's shape, at the model's usual number of pixels
        width, height = fit_aspect(picture, width * height, multiple, limits)
    values: dict[str, Any] = {
        "prompt": args["prompt"],
        "width": _int(args, "width", width, limits, multiple),
        "height": _int(args, "height", height, limits, multiple),
        "seed": _seed(args),
    }
    if not values["prompt"].strip():
        raise _fail("prompt is empty")
    if "steps" in workflow.params:
        values["steps"] = _int(args, "steps", d.get("steps", 20), limits)
    if capability.startswith("video."):
        fps = float(options.get("fps", 24))
        step = int(options.get("frame_multiple", 4))
        seconds = args.get("seconds")
        seconds = float(d.get("seconds", 3) if seconds is None else seconds)
        low, high = limits.get("seconds", [1, 10])
        if not low <= seconds <= high:
            raise _fail(f"seconds must be between {low} and {high} for this model")
        values["length"] = max(1, round(seconds * fps / step)) * step + 1
        values["fps"] = fps
    progress = Progress(ctx)
    files = await _with_gpu(module, ctx, lambda: comfy.generate(module, model, capability, values, images, progress))
    _place(str(files[-1]), path, move=True)
    for extra in files[:-1]:
        try:
            os.unlink(extra)
        except OSError:
            pass
    return shown, model, values


async def image_generate(args: dict, ctx) -> dict:
    shown, model, values = await _generate("image.generate", args, ctx, (".png",), {})
    ctx.log("generated an image", path=str(shown), model=model.id, seed=values["seed"])
    return {"path": shown, "width": values["width"], "height": values["height"], "seed": values["seed"],
            "model": model.id}


def _video_result(shown: str, model: Any, values: dict) -> dict:
    frames = values["length"]
    return {"path": shown, "width": values["width"], "height": values["height"], "frames": frames,
            "fps": values["fps"], "seconds": round(frames / values["fps"], 2), "seed": values["seed"],
            "model": model.id}


async def video_from_image(args: dict, ctx) -> dict:
    image = _input_file(ctx, args["image"], IMAGE_FORMATS, "a picture")
    shown, model, values = await _generate("video.from_image", args, ctx, (".mp4",), {"image": image})
    ctx.log("made a clip", path=str(shown), model=model.id, frames=values["length"], seed=values["seed"])
    return _video_result(shown, model, values)


async def video_from_text(args: dict, ctx) -> dict:
    shown, model, values = await _generate("video.from_text", args, ctx, (".mp4",), {})
    ctx.log("made a clip", path=str(shown), model=model.id, frames=values["length"], seed=values["seed"])
    return _video_result(shown, model, values)

