"""What the desktop app does for the engine besides pages and computer use: notifications and PDF printing.

`ael serve` installs an `AppDesktop` hub while it runs (the app follows `GET /v1/desktop/jobs`, see
ael.appjobs and docs/SERVE.md). Two kinds of job:

- `{"op": "notify", "title", "body", "run_id"}`: a desktop notification. Sent without waiting; when no app is
  connected, `notify.send` reports that nothing was shown.
- `{"op": "pdf", "html", "page_size"}`: the app prints the HTML to PDF in a hidden window of its own
  Chromium, with scripts off and every network request refused, and answers `{"pdf": base64}`.
  `document.export` uses it for `format: pdf` (decision 0015, item 10).
- `{"op": "png", "svg", "width", "height"}`: the app draws an SVG picture (a chart) as a PNG the same way and
  answers `{"png": base64}`: the picture a DOCX holds for programs that cannot show SVG (decision 0025).
"""
from __future__ import annotations

import base64
import binascii

from .appjobs import AppJobs
from .runtime.errors import CapabilityError

APP_ENV = "AEL_APP_DESKTOP"  # "1" when the desktop app starts `ael serve` and will follow the job stream
PDF_TIMEOUT_S = 120.0
MAX_HTML = 8 * 1024 * 1024
MAX_PDF = 32 * 1024 * 1024  # base64 of it fits the API's limit for this answer (48 MiB)
MAX_SVG = 2 * 1024 * 1024
MAX_PNG = 16 * 1024 * 1024
PNG_TIMEOUT_S = 30.0
PAGE_SIZES = ("A4", "Letter", "Legal", "A5")


class AppDesktop(AppJobs):
    what = "the desktop app"
    unavailable = "DesktopUnavailable"
    capability = "the desktop app"

    def notify(self, title: str, body: str, run_id: str | None) -> bool:
        if not self.attached:
            return False
        self.post({"op": "notify", "title": title, "body": body, "run_id": run_id})
        return True

    def pdf(self, html: str, page_size: str = "A4") -> bytes:
        if len(html) > MAX_HTML:
            raise CapabilityError("the document is too large to print", type="InputError", retryable=False)
        answer = self.submit({"op": "pdf", "html": html, "page_size": page_size}, PDF_TIMEOUT_S,
                             CapabilityError("the app did not print the PDF in time", type="DesktopTimeout",
                                             retryable=True))
        if "error" in answer:
            error = answer["error"] if isinstance(answer["error"], dict) else {}
            raise CapabilityError(f"the app could not print the PDF: {str(error.get('message', ''))[:300]}",
                                  type="PrintFailed", retryable=error.get("code") == "gone")
        try:
            data = base64.b64decode(str(answer.get("pdf", "")), validate=True)
        except (binascii.Error, ValueError):
            raise CapabilityError("the app's PDF was not base64", type="PrintFailed", retryable=False) from None
        if not data.startswith(b"%PDF-") or len(data) > MAX_PDF:
            raise CapabilityError("the app's answer is not a PDF", type="PrintFailed", retryable=False)
        return data


    def png(self, svg: str, width: int, height: int) -> bytes:
        if len(svg) > MAX_SVG or not (1 <= width <= 4000 and 1 <= height <= 4000):
            raise CapabilityError("the picture is too large to draw", type="InputError", retryable=False)
        answer = self.submit({"op": "png", "svg": svg, "width": int(width), "height": int(height)}, PNG_TIMEOUT_S,
                             CapabilityError("the app did not draw the picture in time", type="DesktopTimeout",
                                             retryable=True))
        if "error" in answer:
            error = answer["error"] if isinstance(answer["error"], dict) else {}
            raise CapabilityError(f"the app could not draw the picture: {str(error.get('message', ''))[:300]}",
                                  type="PrintFailed", retryable=False)
        try:
            data = base64.b64decode(str(answer.get("png", "")), validate=True)
        except (binascii.Error, ValueError):
            raise CapabilityError("the app's picture was not base64", type="PrintFailed", retryable=False) from None
        if not data.startswith(b"\x89PNG\r\n\x1a\n") or len(data) > MAX_PNG:
            raise CapabilityError("the app's answer is not a PNG", type="PrintFailed", retryable=False)
        return data


_APP: AppDesktop | None = None


def install(hub: AppDesktop | None, previous: AppDesktop | None = None) -> None:
    """`ael serve` installs its hub while it runs; uninstalling leaves a newer one in place."""
    global _APP
    if hub is None and previous is not None and _APP is not previous:
        return
    _APP = hub


def app_desktop() -> AppDesktop | None:
    return _APP if _APP is not None and _APP.active else None
