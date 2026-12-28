"""OCR (ael.ocr) and its use in document.extract_text and watched folders: with a fake engine everywhere, and
with the machine's real engine where there is one (macOS Vision, Windows OCR, or RapidOCR when installed)."""
import base64
import os
import shutil
import sys
from pathlib import Path

import pytest

from ael import ocr
from ael.capabilities.impl.document import extract_text
from ael.runtime.bindings import CallContext
from ael.runtime.errors import CapabilityError

FIXTURES = Path(__file__).parent / "fixtures" / "ocr"
SCAN_TEXT = "Invoice 4417 from Lisbon Tiles"


def ctx(tmp_path):
    logs = []
    c = CallContext("r", "n", "document.extract_text@1.0.0", 1, workdir=str(tmp_path),
                    limits={"max_file_bytes": 10 * 1024 * 1024})
    c.log = lambda message, **fields: logs.append((message, fields))  # type: ignore[method-assign]
    return c, logs


class FakeEngine(ocr.Engine):
    name = "fake"

    def __init__(self):
        self.calls = []

    def image(self, path):
        self.calls.append(("image", os.path.basename(path)))
        return "text from the picture"

    def pdf_pages(self, path, pages):
        self.calls.append(("pdf", list(pages)))
        return [f"scanned page {p + 1}" for p in pages]


@pytest.fixture
def fake(monkeypatch):
    engine = FakeEngine()
    monkeypatch.setattr(ocr, "_choose", lambda choice: (engine, ""))
    return engine


@pytest.fixture
def no_ocr(monkeypatch):
    monkeypatch.setattr(ocr, "_choose", lambda choice: (None, "the OCR module (RapidOCR) is not installed"))


def text_pdf(text: str) -> bytes:
    """A one-page PDF with a text layer, built by hand with a correct cross-reference table."""
    content = f"BT /F1 18 Tf 20 100 Td ({text}) Tj ET".encode()
    objects = [b"<</Type/Catalog/Pages 2 0 R>>", b"<</Type/Pages/Kids[3 0 R]/Count 1>>",
               b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
               b"<</Length %d>>stream\n%s\nendstream" % (len(content), content),
               b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    out, offsets = bytearray(b"%PDF-1.4\n"), []
    for n, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (n, body)
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


def mixed_pdf(tmp_path):
    """A PDF with a text page, then the scanned fixture page."""
    pypdf = pytest.importorskip("pypdf")
    (tmp_path / "typed.pdf").write_bytes(text_pdf("Typed page."))
    writer = pypdf.PdfWriter()
    writer.append(str(tmp_path / "typed.pdf"))
    writer.append(str(FIXTURES / "scan.pdf"))
    out = tmp_path / "mixed.pdf"
    with open(out, "wb") as fh:
        writer.write(fh)
    return out


# ------------------------------------------------------------------ choosing an engine


def test_ael_ocr_picks_or_turns_off_the_engine(monkeypatch):
    ocr._choose.cache_clear()
    try:
        monkeypatch.setenv("AEL_OCR", "none")
        assert ocr.engine() is None and ocr.status() == {"engine": None, "reason": "OCR is turned off (AEL_OCR=none)"}
        monkeypatch.setenv("AEL_OCR", "tesseract")
        assert ocr.engine() is None and "AEL_OCR takes vision, windows, rapidocr, module or none" in ocr.status()["reason"]
        monkeypatch.setenv("AEL_OCR", "vision" if sys.platform != "darwin" else "windows")
        assert ocr.engine() is None and "only on" in ocr.status()["reason"]
    finally:
        ocr._choose.cache_clear()


def test_the_windows_command_carries_its_arguments_as_data():
    command = ocr.windows_command(r"C:\ps.exe", "pdf", r"C:\Users\o'brien\scan.pdf", [0, 2])
    assert command[:4] == [r"C:\ps.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"]
    script = base64.b64decode(command[4]).decode("utf-16-le")
    assert script.startswith("$Mode = 'pdf'\n$Path = 'C:\\Users\\o''brien\\scan.pdf'\n$Pages = @(0, 2)\n")
    assert "[Environment]::Exit(0)" in script and "200 / 96" in script


def test_engine_answers_are_checked():
    assert ocr._texts('["a\\r\\nb ", ""]') == ["a\nb", ""]
    assert ocr._texts('"one"') == ["one"]  # PowerShell unwraps an array of one
    for bad in ("nope", "[1]", '{"a": 1}'):
        with pytest.raises(ocr.OcrError):
            ocr._texts(bad)


# ------------------------------------------------------------------ document.extract_text


def test_images_are_read_with_ocr(tmp_path, fake):
    shutil.copy(FIXTURES / "scan.png", tmp_path / "scan.png")
    c, logs = ctx(tmp_path)
    out = extract_text({"path": "scan.png"}, c)
    assert out == {"path": "scan.png", "content": "text from the picture", "pages": 1, "format": "png"}
    assert fake.calls == [("image", "scan.png")] and logs == [("OCR", {"engine": "fake", "pages": 1})]


def test_without_ocr_an_image_fails_and_says_why(tmp_path, no_ocr):
    shutil.copy(FIXTURES / "scan.png", tmp_path / "scan.png")
    with pytest.raises(CapabilityError) as e:
        extract_text({"path": "scan.png"}, ctx(tmp_path)[0])
    assert e.value.type == "OcrUnavailable" and "RapidOCR" in e.value.message


def test_only_pages_without_text_are_scanned(tmp_path, fake):
    path = mixed_pdf(tmp_path)
    c, logs = ctx(tmp_path)
    out = extract_text({"path": str(path)}, c)
    assert out["content"] == "Typed page.\n\nscanned page 2" and out["pages"] == 2
    assert fake.calls == [("pdf", [1])] and ("OCR", {"engine": "fake", "pages": 1}) in logs


def test_without_ocr_scanned_pages_stay_empty_and_the_log_says_so(tmp_path, no_ocr):
    path = mixed_pdf(tmp_path)
    c, logs = ctx(tmp_path)
    assert extract_text({"path": str(path)}, c)["content"] == "Typed page."
    assert any("1 of 2 pages have no text layer" in m for m, _ in logs)


def test_an_ocr_failure_fails_the_step(tmp_path, monkeypatch):
    class Broken(FakeEngine):
        def pdf_pages(self, path, pages):
            raise ocr.OcrError("Windows has no OCR language installed", "OcrUnavailable")

    monkeypatch.setattr(ocr, "_choose", lambda choice: (Broken(), ""))
    with pytest.raises(CapabilityError) as e:
        extract_text({"path": str(mixed_pdf(tmp_path))}, ctx(tmp_path)[0])
    assert e.value.type == "OcrUnavailable" and not e.value.retryable


def test_watched_folders_take_images_only_with_ocr(monkeypatch):
    from ael.ingest import supported

    monkeypatch.setattr(ocr, "_choose", lambda choice: (None, "none here"))
    assert supported("notes.pdf") and not supported("scan.png")
    monkeypatch.setattr(ocr, "_choose", lambda choice: (FakeEngine(), ""))
    assert supported("scan.PNG") and supported("photo.jpeg") and not supported("clip.mp4")


# ------------------------------------------------------------------ the real engine of this machine

# CI sets AEL_OCR_REQUIRED where an engine must exist: macOS (Vision), Windows (Windows OCR) and the Linux job
# that installs the ocr extra. Elsewhere, no engine skips these tests.
REQUIRED = os.environ.get("AEL_OCR_REQUIRED") == "1"


def real_engine():
    ocr._choose.cache_clear()
    if ocr.engine() is None:
        if REQUIRED:
            pytest.fail(f"no OCR engine here: {ocr.status()['reason']}")
        pytest.skip(f"no OCR engine here: {ocr.status()['reason']}")
    return ocr.engine()


def test_the_real_engine_reads_an_image():
    engine = real_engine()
    text = ocr.recognize_image(str(FIXTURES / "scan.png"))
    assert SCAN_TEXT in text and "312.50" in text, (engine.name, text)


def test_the_real_engine_reads_a_scanned_pdf(tmp_path):
    engine = real_engine()
    pytest.importorskip("pypdf")
    out = extract_text({"path": str(FIXTURES / "scan.pdf")}, ctx(tmp_path)[0])
    # The page is a 200 dpi scan, the resolution pages are rendered at, so OCR sees it as it was scanned.
    assert SCAN_TEXT in out["content"] and "312.50" in out["content"], (engine.name, out)


def test_the_real_engine_finds_text_on_a_screen_with_its_box():
    """For computer use (decision 0024): the lines and their boxes, as fractions of the image."""
    from ael import computer as cu

    engine = real_engine()
    lines = ocr.screen_lines(str(FIXTURES / "scan.png"))
    first = next(line for line in lines if "Invoice 4417" in line["text"])
    x, y, w, h = first["box"]
    assert 0 <= x < 0.1 and 0.1 < y < 0.35 and 0.4 < w < 0.7 and 0 < h < 0.25, (engine.name, lines)
    [(text, box)] = cu.ocr_matches(lines, cu.ocr_query("312.50"))
    assert "312" in text and 0.15 < box[0] < 0.4 and box[1] > y and box[2] < 0.3, (engine.name, lines)


def test_engine_lines_are_checked():
    assert ocr.clean_lines([{"text": " Save ", "box": [0.1, 0.2, 0.3, 0.1], "words": {"text": "Save", "box": [0.1, 0.2, 0.3, 0.1]}},
                            {"text": "", "box": [0, 0, 1, 1]}, {"text": "off", "box": [0.9, 0.9, 0.5, 0.5]},
                            {"text": "nan", "box": [0, 0, "x", 1]}, "junk"]) == [
        {"text": "Save", "box": [0.1, 0.2, 0.3, 0.1], "words": [{"text": "Save", "box": [0.1, 0.2, 0.3, 0.1]}]}]
    assert ocr.clean_lines({"text": "one", "box": [0, 0, 1, 1]}) == [{"text": "one", "box": [0.0, 0.0, 1.0, 1.0]}]
    assert ocr.boxes_from_points([[[10, 20], [110, 20], [110, 40], [10, 40]]], ["Hi"], 200, 100) == [
        {"text": "Hi", "box": [0.05, 0.2, 0.5, 0.2]}]
