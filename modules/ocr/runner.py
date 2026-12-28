"""OCR for AEL on Linux: RapidOCR (Apache-2.0) on ONNX Runtime (MIT), with the models in its wheel, and
pypdfium2 to render scanned PDF pages; in this module's own Python environment. The engine's
document.extract_text calls it when it has no OCR of its own (ael/ocr.py). One call per process; the protocol
is in the engine's ael/modules/jobs.py.

Request: {"op": "image", "path": ...} or {"op": "pdf", "path": ..., "pages": [0-based], "dpi": 200}
Result:  a list of strings, one per image or page
Request: {"op": "boxes", "path": ...}, for computer use: the lines of text on a screenshot
Result:  [{"text", "box": [x, y, width, height]}], the box in fractions of the image from its top left
"""
import json
import logging
import os
import sys


def emit(**event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def no_downloads():
    """RapidOCR downloads a model again when the bundled one is missing or damaged; AEL downloads nothing at run
    time, so that becomes an error saying to reinstall the module."""
    try:
        from rapidocr.utils.download_file import DownloadFile
    except ImportError:
        return

    def refuse(cls, url, logger):
        raise RuntimeError("a model of the OCR module is missing or damaged: install the module again")

    if hasattr(DownloadFile, "_make_http_request"):
        DownloadFile._make_http_request = classmethod(refuse)


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    op, path = request.get("op"), request.get("path")
    if op not in ("image", "pdf", "boxes") or not isinstance(path, str) or not os.path.isfile(path):
        emit(event="error", type="InputError", message=f"cannot read {path!r} ({op!r})")
        return 1
    from rapidocr import RapidOCR

    no_downloads()
    engine = RapidOCR(params={"Global.log_level": "error"})
    logging.getLogger("RapidOCR").setLevel(logging.ERROR)

    def text(image):
        out = engine(image)
        return "\n".join(t for t in (getattr(out, "txts", None) or ()) if t)

    try:
        if op == "image":
            emit(event="result", value=[text(path)])
            return 0
        if op == "boxes":
            from PIL import Image

            with Image.open(path) as picture:
                width, height = picture.size
            out = engine(path)
            found = getattr(out, "boxes", None)
            lines = []
            for points, txt in zip(found if found is not None else [], getattr(out, "txts", None) or ()):
                xs, ys = [float(p[0]) for p in points], [float(p[1]) for p in points]
                x0, y0, x1, y1 = max(0.0, min(xs)), max(0.0, min(ys)), min(width, max(xs)), min(height, max(ys))
                if txt and x1 > x0 and y1 > y0:
                    lines.append({"text": str(txt), "box": [x0 / width, y0 / height, (x1 - x0) / width,
                                                            (y1 - y0) / height]})
            emit(event="result", value=lines)
            return 0
        import pypdfium2

        doc = pypdfium2.PdfDocument(path)
        texts = []
        try:
            for n in request.get("pages") or []:
                page = doc[int(n)]
                try:
                    picture = page.render(scale=float(request.get("dpi") or 200) / 72).to_pil()
                finally:
                    page.close()
                texts.append(text(picture))
        finally:
            doc.close()
        emit(event="result", value=texts)
        return 0
    except Exception as exc:
        emit(event="error", type="ModuleFailed", message=f"RapidOCR could not read the file: {str(exc)[:500]}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
