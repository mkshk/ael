"""Local OCR: text from images and from PDF pages that have no text layer (scans), for document.extract_text; and
the lines of text on a screenshot with their boxes, for computer use (decision 0024: OCR finds a target between the
accessibility tree and the vision model).

Engines, in order of preference (decision 0009):

- **vision** (macOS 10.15 and later): Apple's Vision framework, through `osascript` (JavaScript for
  Automation). It is part of macOS, so there is nothing to install, Intel Macs included.
- **windows** (Windows 10 and 11): Windows.Media.Ocr, through Windows PowerShell 5.1. It is part of
  Windows and reads the languages the user has installed.
- **rapidocr**: RapidOCR (Apache-2.0) on ONNX Runtime, with its bundled models, wherever it is installed:
  `pip install 'ael[ocr]'` in the engine's own environment, or the OCR module the desktop app installs on
  Linux (`modules/ocr`, run in its own process: ael.modules).

`AEL_OCR` (`vision`, `windows`, `rapidocr`, `module` (the OCR module only) or `none`) picks one, for tests and for
people who prefer another. Everything runs on this machine: no engine downloads anything or sends anything anywhere.
One recognition runs at a time per process, because each already uses every CPU core it is given.
"""
from __future__ import annotations

import base64
import functools
import importlib.util
import json
import os
import platform
import shutil
import subprocess
import sys
import threading

ENGINES = ("vision", "windows", "rapidocr")
IMAGE_FORMATS = {"png", "jpg", "jpeg", "tif", "tiff", "bmp"}
DPI = 200  # PDF pages are rendered at this resolution before recognition
SCRIPT_TIMEOUT_S, PAGE_TIMEOUT_S = 60, 30
_lock = threading.Lock()


class OcrError(Exception):
    def __init__(self, message: str, type: str = "OcrFailed"):
        super().__init__(message)
        self.message, self.type = message, type


class Engine:
    name = ""

    def image(self, path: str) -> str:
        """The text of an image file, line by line, top to bottom."""
        raise NotImplementedError

    def pdf_pages(self, path: str, pages: list[int]) -> list[str]:
        """The text of these pages of a PDF (0-based), one string per page."""
        raise NotImplementedError

    def boxes(self, path: str) -> list[dict]:
        """The lines of text in an image, each {"text", "box": [x, y, width, height]} as fractions of the image's
        width and height from its top left, and, where the engine gives them, its "words" the same way."""
        raise NotImplementedError


MAX_LINES = 600


def clean_lines(raw) -> list[dict]:
    """An engine's lines, checked: text, and a box of four fractions inside the image."""
    def box(value):
        if not isinstance(value, list) or len(value) != 4:
            return None
        try:
            x, y, w, h = (float(v) for v in value)
        except (TypeError, ValueError):
            return None
        if not (w > 0 and h > 0 and -0.01 <= x <= 1 and -0.01 <= y <= 1 and x + w <= 1.01 and y + h <= 1.01):
            return None
        return [max(0.0, x), max(0.0, y), min(w, 1.0), min(h, 1.0)]

    if isinstance(raw, dict):  # PowerShell can unwrap an array of one
        raw = [raw]
    out = []
    for line in raw if isinstance(raw, list) else []:
        if not isinstance(line, dict) or not isinstance(line.get("text"), str) or not line["text"].strip():
            continue
        b = box(line.get("box"))
        if b is None:
            continue
        item = {"text": line["text"].strip()[:500], "box": b}
        words = line.get("words")
        if isinstance(words, dict):
            words = [words]
        if isinstance(words, list):
            kept = [{"text": w["text"].strip()[:200], "box": wb} for w in words
                    if isinstance(w, dict) and isinstance(w.get("text"), str) and w["text"].strip()
                    and (wb := box(w.get("box"))) is not None]
            if kept:
                item["words"] = kept[:100]
        out.append(item)
        if len(out) >= MAX_LINES:
            break
    return out


def boxes_from_points(points_list, texts, width: int, height: int) -> list[dict]:
    """RapidOCR's detections (four corner points each, in pixels) as lines with fractional boxes."""
    out = []
    for points, text in zip(points_list, texts):
        xs = [float(p[0]) for p in points]
        ys = [float(p[1]) for p in points]
        x0, y0, x1, y1 = max(0.0, min(xs)), max(0.0, min(ys)), min(float(width), max(xs)), min(float(height), max(ys))
        if text and x1 > x0 and y1 > y0:
            out.append({"text": str(text), "box": [x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height]})
    return out


# ------------------------------------------------------------ macOS: Vision through osascript
VISION_JS = r"""
ObjC.import('Foundation');
ObjC.import('AppKit');
ObjC.import('Vision');
ObjC.import('PDFKit');

function recognize(handler) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;  // VNRequestTextRecognitionLevelAccurate
  request.usesLanguageCorrection = true;
  if (request.respondsToSelector('setAutomaticallyDetectsLanguage:')) request.automaticallyDetectsLanguage = true;
  const error = Ref();
  if (!handler.performRequestsError($.NSArray.arrayWithObject(request), error)) {
    const e = error[0];
    throw new Error('Vision could not read the image' + (e && e.localizedDescription ? ': ' + e.localizedDescription.js : ''));
  }
  const found = [];
  const results = request.results;
  for (let i = 0; i < results.count; i++) {
    const observation = results.objectAtIndex(i);
    const top = observation.topCandidates(1);
    if (top.count === 0) continue;
    const box = observation.boundingBox;  // normalised, origin at the bottom left
    found.push({ y: box.origin.y + box.size.height, x: box.origin.x, text: top.objectAtIndex(0).string.js });
  }
  found.sort((a, b) => (Math.abs(a.y - b.y) > 0.01 ? b.y - a.y : a.x - b.x));
  return found.map((f) => f.text).join('\n');
}

function lines(handler) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;
  request.usesLanguageCorrection = false;  // labels on a screen are not sentences
  const error = Ref();
  if (!handler.performRequestsError($.NSArray.arrayWithObject(request), error)) throw new Error('Vision could not read the image');
  const found = [];
  const results = request.results;
  for (let i = 0; i < results.count; i++) {
    const observation = results.objectAtIndex(i);
    const top = observation.topCandidates(1);
    if (top.count === 0) continue;
    const b = observation.boundingBox;  // normalised, origin at the bottom left: turned to the top left
    found.push({ text: top.objectAtIndex(0).string.js, box: [b.origin.x, 1 - b.origin.y - b.size.height, b.size.width, b.size.height] });
  }
  return found;
}

function run(argv) {
  const mode = argv[0], path = argv[1];
  const url = $.NSURL.fileURLWithPath(path);
  if (mode === 'boxes') {
    return JSON.stringify(lines($.VNImageRequestHandler.alloc.initWithURLOptions(url, $.NSDictionary.dictionary)));
  }
  if (mode === 'image') {
    return JSON.stringify([recognize($.VNImageRequestHandler.alloc.initWithURLOptions(url, $.NSDictionary.dictionary))]);
  }
  const doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) throw new Error('not a readable PDF');
  const texts = [];
  for (const part of (argv[2] || '').split(',').filter((p) => p !== '')) {
    const page = doc.pageAtIndex(Number(part));
    const bounds = page.boundsForBox(0);  // kPDFDisplayBoxMediaBox
    const scale = DPI / 72;
    const size = { width: Math.round(bounds.size.width * scale), height: Math.round(bounds.size.height * scale) };
    const picture = page.thumbnailOfSizeForBox(size, 0);
    texts.push(recognize($.VNImageRequestHandler.alloc.initWithDataOptions(picture.TIFFRepresentation, $.NSDictionary.dictionary)));
  }
  return JSON.stringify(texts);
}
""".replace("DPI", str(DPI))


def _mac_version() -> tuple[int, ...]:
    try:
        return tuple(int(p) for p in platform.mac_ver()[0].split(".") if p.isdigit())
    except ValueError:  # pragma: no cover - an odd version string
        return ()


class Vision(Engine):
    name = "vision"

    def __init__(self, osascript: str):
        self.osascript = osascript

    def _run(self, args: list[str], pages: int) -> list[str]:
        try:
            done = subprocess.run([self.osascript, "-l", "JavaScript", "-e", VISION_JS, *args], capture_output=True,
                                  text=True, encoding="utf-8", timeout=SCRIPT_TIMEOUT_S + PAGE_TIMEOUT_S * pages)
        except subprocess.TimeoutExpired:
            raise OcrError("macOS Vision took too long to read the file", "Timeout") from None
        if done.returncode != 0:
            raise OcrError("macOS Vision could not read the file: " + (done.stderr.strip() or "no reason given")[-500:])
        return _texts(done.stdout)

    def image(self, path):
        return self._run(["image", os.path.abspath(path)], 1)[0]

    def pdf_pages(self, path, pages):
        return self._run(["pdf", os.path.abspath(path), ",".join(str(p) for p in pages)], len(pages))

    def boxes(self, path):
        try:
            done = subprocess.run([self.osascript, "-l", "JavaScript", "-e", VISION_JS, "boxes", os.path.abspath(path)],
                                  capture_output=True, text=True, encoding="utf-8", timeout=SCRIPT_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            raise OcrError("macOS Vision took too long to read the screen", "Timeout") from None
        if done.returncode != 0:
            raise OcrError("macOS Vision could not read the screen: " + (done.stderr.strip() or "no reason given")[-300:])
        return clean_lines(_json(done.stdout))


# ------------------------------------------------------------ Windows: Windows.Media.Ocr through PowerShell 5.1
WINDOWS_PS = r"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$methods = [System.WindowsRuntimeSystemExtensions].GetMethods()
$asTaskOp = $methods | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$asTaskAction = $methods | Where-Object { $_.Name -eq 'AsTask' -and -not $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Await($op, [Type]$type) { $task = $asTaskOp.MakeGenericMethod($type).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }
function AwaitAction($op) { $task = $asTaskAction.Invoke($null, @($op)); [void]$task.Wait(-1) }
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { [Console]::Error.WriteLine('Windows has no OCR language installed (Settings, Time and language, Language)'); exit 3 }
$max = [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
function Recognize($stream) {
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $scale = [Math]::Min(1.0, $max / [Math]::Max($decoder.PixelWidth, $decoder.PixelHeight))
  $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
  $transform.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor($decoder.PixelWidth * $scale))
  $transform.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor($decoder.PixelHeight * $scale))
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  ($result.Lines | ForEach-Object { $_.Text }) -join "`n"
}
function Lines($stream) {
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $scale = [Math]::Min(1.0, $max / [Math]::Max($decoder.PixelWidth, $decoder.PixelHeight))
  $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
  $w = [uint32][Math]::Max(1, [Math]::Floor($decoder.PixelWidth * $scale))
  $h = [uint32][Math]::Max(1, [Math]::Floor($decoder.PixelHeight * $scale))
  $transform.ScaledWidth = $w
  $transform.ScaledHeight = $h
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $out = New-Object System.Collections.ArrayList
  foreach ($line in $result.Lines) {
    $words = New-Object System.Collections.ArrayList
    $x0 = [double]::MaxValue; $y0 = [double]::MaxValue; $x1 = 0.0; $y1 = 0.0
    foreach ($word in $line.Words) {
      $r = $word.BoundingRect
      $x0 = [Math]::Min($x0, $r.X); $y0 = [Math]::Min($y0, $r.Y)
      $x1 = [Math]::Max($x1, $r.X + $r.Width); $y1 = [Math]::Max($y1, $r.Y + $r.Height)
      [void]$words.Add(@{ text = $word.Text; box = @(($r.X / $w), ($r.Y / $h), ($r.Width / $w), ($r.Height / $h)) })
    }
    if ($words.Count -gt 0) {
      [void]$out.Add(@{ text = $line.Text; box = @(($x0 / $w), ($y0 / $h), (($x1 - $x0) / $w), (($y1 - $y0) / $h)); words = $words })
    }
  }
  ,$out
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
if ($Mode -eq 'boxes') {
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  [Console]::Out.Write((ConvertTo-Json -InputObject (Lines $stream) -Depth 6 -Compress))
  [Console]::Out.Flush()
  [Environment]::Exit(0)
}
$texts = New-Object 'System.Collections.Generic.List[string]'
if ($Mode -eq 'image') {
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $texts.Add((Recognize $stream))
} else {
  $pdf = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  foreach ($n in $Pages) {
    $page = $pdf.GetPage([uint32]$n)
    $long = [Math]::Max($page.Size.Width, $page.Size.Height)
    $scale = [Math]::Min($long * DPI / 96, $max) / $long
    $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
    $options.DestinationWidth = [uint32][Math]::Max(1, [Math]::Floor($page.Size.Width * $scale))
    $options.DestinationHeight = [uint32][Math]::Max(1, [Math]::Floor($page.Size.Height * $scale))
    $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    AwaitAction ($page.RenderToStreamAsync($stream, $options))
    $texts.Add((Recognize $stream))
    $stream.Dispose()
    $page.Dispose()
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject $texts.ToArray() -Compress))
[Console]::Out.Flush()
# Exit at once: after the PDF objects are used, PowerShell's own shutdown can crash (0xC0000005) once the
# answer is written, which would turn a good result into a failure.
[Environment]::Exit(0)
""".replace("DPI", str(DPI))


def _ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def windows_command(powershell: str, mode: str, path: str, pages: list[int]) -> list[str]:
    """The command line: the script with its arguments as variables, passed as -EncodedCommand (UTF-16LE,
    base64), so no script file is written and the execution policy for script files does not apply."""
    header = (f"$Mode = {_ps_quote(mode)}\n$Path = {_ps_quote(path)}\n"
              f"$Pages = @({', '.join(str(int(p)) for p in pages)})\n")
    encoded = base64.b64encode((header + WINDOWS_PS).encode("utf-16-le")).decode("ascii")
    return [powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]


class WindowsOcr(Engine):
    name = "windows"

    def __init__(self, powershell: str):
        self.powershell = powershell

    def _run(self, mode: str, path: str, pages: list[int]) -> list[str]:
        return _texts(self._call(mode, path, pages))

    def _call(self, mode: str, path: str, pages: list[int]) -> str:
        command = windows_command(self.powershell, mode, os.path.abspath(path), pages)
        try:
            done = subprocess.run(command, capture_output=True, timeout=SCRIPT_TIMEOUT_S + PAGE_TIMEOUT_S * max(1, len(pages)),
                                  creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except subprocess.TimeoutExpired:
            raise OcrError("Windows OCR took too long to read the file", "Timeout") from None
        err = done.stderr.decode("utf-8", "replace").strip()
        if done.returncode == 3:
            raise OcrError(err or "Windows has no OCR language installed", "OcrUnavailable")
        if done.returncode != 0:
            raise OcrError("Windows OCR could not read the file: " + (err or "no reason given")[-500:])
        return done.stdout.decode("utf-8", "replace")

    def image(self, path):
        return self._run("image", path, [])[0]

    def pdf_pages(self, path, pages):
        return self._run("pdf", path, pages)

    def boxes(self, path):
        return clean_lines(_json(self._call("boxes", path, [])))


# ------------------------------------------------------------ RapidOCR (any OS where it is installed)
def _no_downloads() -> None:
    """RapidOCR downloads a model again when the bundled one is missing or fails its checksum. AEL downloads
    nothing at run time, so that request becomes an error that says to reinstall the module."""
    try:
        from rapidocr.utils.download_file import DownloadFile
    except ImportError:  # pragma: no cover - another layout: the version is pinned below 4
        return

    def refuse(cls, url, logger):
        raise OcrError("a model of the OCR module (RapidOCR) is missing or damaged, and AEL does not download at "
                       "run time: install the module again", "OcrUnavailable")

    if hasattr(DownloadFile, "_make_http_request"):
        DownloadFile._make_http_request = classmethod(refuse)



class Rapid(Engine):
    name = "rapidocr"

    def __init__(self):
        self._ocr = None

    def _engine(self):
        if self._ocr is None:
            import logging

            from rapidocr import RapidOCR

            _no_downloads()
            try:
                self._ocr = RapidOCR(params={"Global.log_level": "error"})
            except OcrError:
                raise
            except Exception as exc:
                raise OcrError(f"RapidOCR could not start: {exc}", "OcrUnavailable") from None
            logging.getLogger("RapidOCR").setLevel(logging.ERROR)
        return self._ocr

    def _text(self, image) -> str:
        try:
            out = self._engine()(image)
        except OcrError:
            raise
        except Exception as exc:  # the library raises its own and OpenCV's errors
            raise OcrError(f"RapidOCR could not read the image: {exc}") from None
        return "\n".join(t for t in (getattr(out, "txts", None) or ()) if t)

    def image(self, path):
        if not os.path.isfile(path):
            raise OcrError(f"no such image: {path}")
        return self._text(path)

    def boxes(self, path):
        if not os.path.isfile(path):
            raise OcrError(f"no such image: {path}")
        try:
            from PIL import Image

            with Image.open(path) as picture:
                width, height = picture.size
            out = self._engine()(path)
        except OcrError:
            raise
        except Exception as exc:
            raise OcrError(f"RapidOCR could not read the screen: {exc}") from None
        found = getattr(out, "boxes", None)
        return clean_lines(boxes_from_points(found if found is not None else [], getattr(out, "txts", None) or (),
                                             width, height))

    def pdf_pages(self, path, pages):
        try:
            import pypdfium2
        except ImportError:
            raise OcrError("reading scanned PDF pages needs pypdfium2: pip install 'ael[ocr]'",
                           "MissingDependency") from None
        doc = pypdfium2.PdfDocument(path)
        try:
            texts = []
            for n in pages:
                page = doc[n]
                try:
                    picture = page.render(scale=DPI / 72).to_pil()
                finally:
                    page.close()
                texts.append(self._text(picture))
            return texts
        finally:
            doc.close()


class ModuleRapid(Engine):
    """RapidOCR in the OCR module the desktop app installs on Linux (ael.modules, `modules/ocr`): one process
    per file, in the module's own Python environment."""
    name = "rapidocr"

    def __init__(self, module):
        self.module = module

    def _ask(self, request: dict, timeout: float) -> list[str]:
        from .modules.jobs import ModuleFailed, run_job_sync

        try:
            texts = run_job_sync(self.module, request, timeout)
        except ModuleFailed as exc:
            raise OcrError(exc.message, "OcrUnavailable" if exc.type == "ModuleUnavailable" else "OcrFailed") from None
        if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
            raise OcrError("the OCR module gave an unexpected answer")
        return texts

    def image(self, path):
        if not os.path.isfile(path):
            raise OcrError(f"no such image: {path}")
        return self._ask({"op": "image", "path": path}, SCRIPT_TIMEOUT_S)[0]

    def pdf_pages(self, path, pages):
        return self._ask({"op": "pdf", "path": path, "pages": list(pages), "dpi": DPI},
                         SCRIPT_TIMEOUT_S + PAGE_TIMEOUT_S * len(pages))

    def boxes(self, path):
        from .modules.jobs import ModuleFailed, run_job_sync

        if not os.path.isfile(path):
            raise OcrError(f"no such image: {path}")
        try:  # a module installed before boxes existed answers InputError: then OCR does not find targets
            return clean_lines(run_job_sync(self.module, {"op": "boxes", "path": path}, SCRIPT_TIMEOUT_S))
        except ModuleFailed as exc:
            raise OcrError(exc.message, "OcrUnavailable" if exc.type in ("ModuleUnavailable", "InputError")
                           else "OcrFailed") from None


def _module_engine() -> Engine | None:
    from . import modules

    found = modules.read_installed("ocr")
    return ModuleRapid(found) if found is not None else None


# ------------------------------------------------------------ choosing an engine
def _json(stdout: str):
    try:
        return json.loads(stdout.strip() or "[]")
    except ValueError:
        raise OcrError("the OCR engine gave an answer that is not JSON") from None


def _texts(stdout: str) -> list[str]:
    try:
        value = json.loads(stdout.strip() or "[]")
    except ValueError:
        raise OcrError("the OCR engine gave an answer that is not JSON") from None
    if isinstance(value, str):  # PowerShell can unwrap an array of one
        value = [value]
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise OcrError("the OCR engine gave an unexpected answer")
    return [v.replace("\r\n", "\n").strip() for v in value]


def _powershell() -> str | None:
    root = os.environ.get("SystemRoot") or os.environ.get("WINDIR") or r"C:\Windows"
    path = os.path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    return path if os.path.isfile(path) else shutil.which("powershell.exe")


def _probe(name: str) -> tuple[Engine | None, str]:
    if name == "vision":
        if sys.platform != "darwin":
            return None, "macOS Vision is only on macOS"
        if _mac_version() < (10, 15):
            return None, "macOS Vision reads text from macOS 10.15 on"
        osascript = shutil.which("osascript") or "/usr/bin/osascript"
        return (Vision(osascript), "") if os.path.exists(osascript) else (None, "osascript is missing")
    if name == "windows":
        if sys.platform != "win32":
            return None, "Windows OCR is only on Windows"
        if sys.getwindowsversion().major < 10:  # type: ignore[attr-defined]
            return None, "Windows OCR needs Windows 10 or later"
        ps = _powershell()
        return (WindowsOcr(ps), "") if ps else (None, "Windows PowerShell is missing")
    if name == "rapidocr":
        if importlib.util.find_spec("rapidocr") is not None and importlib.util.find_spec("onnxruntime") is not None:
            return Rapid(), ""
        module = _module_engine()
        if module is not None:
            return module, ""
        return None, ("the OCR module (RapidOCR) is not installed: install it in Modules, or "
                      "pip install 'ael[ocr]'")
    if name == "module":  # the OCR module's RapidOCR only, even where the engine has its own
        module = _module_engine()
        return (module, "") if module is not None else (None, "the OCR module is not installed: install it in Modules")
    return None, f"unknown OCR engine {name!r}; AEL_OCR takes {', '.join(ENGINES)}, module or none"


@functools.lru_cache(maxsize=None)
def _choose_cached(choice: str) -> tuple[Engine | None, str]:
    return _choose_now(choice)


def _choose(choice: str) -> tuple[Engine | None, str]:
    """The engine for `choice`. A found engine is kept; a missing one is looked for again each time, because
    the desktop app may install the OCR module while the engine runs."""
    found, why = _choose_cached(choice)
    if found is None:
        _choose_cached.cache_clear()
        found, why = _choose_cached(choice)
    return found, why


_choose.cache_clear = _choose_cached.cache_clear  # type: ignore[attr-defined]


def _choose_now(choice: str) -> tuple[Engine | None, str]:
    if choice == "none":
        return None, "OCR is turned off (AEL_OCR=none)"
    if choice:
        return _probe(choice)
    reasons = []
    for name in ENGINES:
        found, why = _probe(name)
        if found is not None:
            return found, ""
        reasons.append(why)
    return None, reasons[-1]  # on any OS, the module is the way to get OCR


def engine() -> Engine | None:
    """The OCR engine of this machine, or None."""
    return _choose(os.environ.get("AEL_OCR", "").strip().lower())[0]


def status() -> dict:
    """{"engine": name or None, "reason": why there is none}."""
    found, why = _choose(os.environ.get("AEL_OCR", "").strip().lower())
    return {"engine": found.name if found else None, "reason": None if found else why}


def recognize_image(path: str) -> str:
    found = engine()
    if found is None:
        raise OcrError(f"cannot read text from images here: {status()['reason']}", "OcrUnavailable")
    with _lock:
        return found.image(path)


def screen_lines(path: str) -> list[dict]:
    """The lines of text on a screenshot, with boxes (Engine.boxes), for computer use."""
    found = engine()
    if found is None:
        raise OcrError(f"cannot read text on the screen here: {status()['reason']}", "OcrUnavailable")
    with _lock:
        return found.boxes(path)


def recognize_pdf_pages(path: str, pages: list[int]) -> list[str]:
    found = engine()
    if found is None:
        raise OcrError(f"cannot read scanned pages here: {status()['reason']}", "OcrUnavailable")
    if not pages:
        return []
    with _lock:
        texts = found.pdf_pages(path, pages)
    if len(texts) != len(pages):
        raise OcrError(f"the OCR engine read {len(texts)} of {len(pages)} pages")
    return texts
