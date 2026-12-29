"""Document text extraction: plain text formats, HTML, Word, PowerPoint and Excel files (the Office Open XML
formats, with the standard library), and PDF when pypdf is installed. Images, and PDF pages with no text
layer (scans), are read with the machine's OCR engine when it has one (ael.ocr). document.chunk splits text."""
from __future__ import annotations

import os
import re
import sqlite3
import zipfile
from html.parser import HTMLParser
from xml.etree import ElementTree

from ...runtime.errors import CapabilityError

TEXT_FORMATS = {"txt", "md", "markdown", "rst", "csv", "tsv", "json", "log", "yaml", "yml", "toml", "xml", "ini"}
HTML_FORMATS = {"html", "htm"}
OFFICE_FORMATS = {"docx", "pptx", "xlsx"}
DOCUMENT_FORMATS = TEXT_FORMATS | HTML_FORMATS | OFFICE_FORMATS | {"pdf"}
IMAGE_FORMATS = {"png", "jpg", "jpeg", "tif", "tiff", "bmp"}  # read with OCR (ael.ocr.IMAGE_FORMATS)
# An Office file is a zip of XML parts. A part may expand to at most this much, all parts together to
# OFFICE_TOTAL, and to no more than OFFICE_RATIO times its compressed size: a zip bomb stops at a limit.
OFFICE_PART, OFFICE_TOTAL, OFFICE_RATIO = 32 * 1024 * 1024, 128 * 1024 * 1024, 200
XLSX_ROWS = 20_000  # rows read per sheet


class _Text(HTMLParser):
    SKIP = {"script", "style", "head", "noscript"}
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "pre"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skipping = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skipping += 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skipping:
            self.skipping -= 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skipping:
            self.parts.append(data)

    def text(self) -> str:
        lines = [" ".join(line.split()) for line in "".join(self.parts).splitlines()]
        out, blank = [], False
        for line in lines:
            if line:
                out.append(line)
                blank = False
            elif not blank and out:
                out.append("")
                blank = True
        return "\n".join(out).strip()


def extract_text(args: dict, ctx) -> dict:
    shown = args["path"]
    path = ctx.resolve(shown)
    if not os.path.isfile(path):
        raise CapabilityError(f"file not found: {shown}", type="NotFound", retryable=False)
    size = os.path.getsize(path)
    limit = ctx.limits.get("max_file_bytes", 10 * 1024 * 1024)
    if size > limit:
        raise CapabilityError(f"{shown} is {size} bytes, over the limit of {limit}", type="TooLarge", retryable=False)
    ext = os.path.splitext(path)[1].lower().lstrip(".")
    if ext in TEXT_FORMATS or ext == "":
        with open(path, encoding="utf-8", errors="replace") as fh:
            return {"path": shown, "content": fh.read(), "pages": 1, "format": ext or "txt"}
    if ext in HTML_FORMATS:
        parser = _Text()
        with open(path, encoding="utf-8", errors="replace") as fh:
            parser.feed(fh.read())
        return {"path": shown, "content": parser.text(), "pages": 1, "format": "html"}
    if ext == "pdf":
        return _pdf(path, shown, args.get("max_pages", 200), ctx)
    if ext in OFFICE_FORMATS:
        return _office(path, shown, ext, args.get("max_pages", 200), ctx)
    if ext in IMAGE_FORMATS:
        return _image(path, shown, ext, ctx)
    raise CapabilityError(f"cannot extract text from .{ext} files; supported: "
                          f"{', '.join(sorted(DOCUMENT_FORMATS | IMAGE_FORMATS))}",
                          type="UnsupportedFormat", retryable=False)


def _ocr_failure(exc) -> CapabilityError:
    return CapabilityError(exc.message, type=exc.type, retryable=exc.type == "Timeout")


def _image(path: str, shown: str, ext: str, ctx) -> dict:
    from ... import ocr

    try:
        text = ocr.recognize_image(path)
    except ocr.OcrError as exc:
        raise _ocr_failure(exc) from None
    ctx.log("OCR", engine=ocr.status()["engine"], pages=1)
    return {"path": shown, "content": text, "pages": 1, "format": ext}


def _pdf(path: str, shown: str, max_pages: int, ctx) -> dict:
    try:
        from pypdf import PdfReader
        from pypdf.errors import PdfReadError
    except ImportError:
        raise CapabilityError("PDF support needs the optional pypdf package: pip install 'ael[pdf]'",
                              type="MissingDependency", retryable=False) from None
    try:
        reader = PdfReader(path)
        total = len(reader.pages)
        texts = [(page.extract_text() or "").strip() for page in reader.pages[:max_pages]]
    except PdfReadError as exc:
        raise CapabilityError(f"{shown} is not a readable PDF: {exc}", type="InvalidDocument",
                              retryable=False) from None
    if total > max_pages:
        ctx.log(f"read the first {max_pages} of {total} pages", pages=total)
    scanned = [i for i, text in enumerate(texts) if not text]
    if scanned:
        from ... import ocr

        if ocr.engine() is None:
            ctx.log(f"{len(scanned)} of {len(texts)} pages have no text layer, and there is no OCR here: "
                    f"{ocr.status()['reason']}", pages=len(scanned))
        else:
            try:
                for i, text in zip(scanned, ocr.recognize_pdf_pages(path, scanned)):
                    texts[i] = text
            except ocr.OcrError as exc:
                raise _ocr_failure(exc) from None
            ctx.log("OCR", engine=ocr.status()["engine"], pages=len(scanned))
    text = "\n\n".join(texts)
    return {"path": shown, "content": text.strip(), "pages": total, "format": "pdf"}


# ------------------------------------------------------------ Office Open XML (docx, pptx, xlsx)
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PKG = "{http://schemas.openxmlformats.org/package/2006/relationships}"


class _Package:
    """The parts of an Office file, read with limits."""

    def __init__(self, path: str, shown: str):
        self.shown = shown
        self.total = 0
        try:
            self.zip = zipfile.ZipFile(path)
        except (zipfile.BadZipFile, OSError) as exc:
            raise CapabilityError(f"{shown} is not a readable Office file: {exc}", type="InvalidDocument",
                                  retryable=False) from None
        self.names = set(self.zip.namelist())

    def bad(self, why: str) -> CapabilityError:
        return CapabilityError(f"{self.shown}: {why}", type="InvalidDocument", retryable=False)

    def read(self, name: str) -> bytes | None:
        if name not in self.names:
            return None
        info = self.zip.getinfo(name)
        limit = min(OFFICE_PART, OFFICE_TOTAL - self.total, max(1, info.compress_size) * OFFICE_RATIO + 65536)
        out = bytearray()
        try:
            with self.zip.open(info) as fh:
                while chunk := fh.read(1 << 20):
                    out += chunk
                    if len(out) > limit:
                        raise self.bad(f"part {name} expands too far (a zip bomb, or too large to read)")
        except (zipfile.BadZipFile, OSError, EOFError, RuntimeError) as exc:  # RuntimeError: encrypted
            raise self.bad(f"cannot read part {name}: {exc}") from None
        self.total += len(out)
        return bytes(out)

    def xml(self, name: str):
        data = self.read(name)
        if data is None:
            return None
        if b"<!DOCTYPE" in data[:4096].upper() or b"<!ENTITY" in data.upper():
            raise self.bad(f"part {name} declares a DTD, which Office files never do")
        try:
            return ElementTree.fromstring(data)
        except ElementTree.ParseError as exc:
            raise self.bad(f"part {name} is not valid XML: {exc}") from None

    def close(self) -> None:
        self.zip.close()


def _numbered(names, prefix: str, suffix: str = ".xml") -> list[str]:
    found = [n for n in names if n.startswith(prefix) and n.endswith(suffix) and "/" not in n[len(prefix):]]
    return sorted(found, key=lambda n: int(m.group()) if (m := re.search(r"\d+", n[len(prefix):])) else 0)


def _docx_paragraph(p) -> str:
    out = []
    for el in p.iter():
        if el.tag == W + "t" and el.text:
            out.append(el.text)
        elif el.tag == W + "tab":
            out.append("\t")
        elif el.tag in (W + "br", W + "cr"):
            out.append("\n")
    return "".join(out)


def _docx(pkg: _Package) -> tuple[str, int]:
    root = pkg.xml("word/document.xml")
    if root is None:
        raise pkg.bad("no word/document.xml: not a Word document")
    body = root.find(W + "body")
    blocks = []
    for el in (body if body is not None else []):
        if el.tag == W + "p":
            blocks.append(_docx_paragraph(el))
        elif el.tag == W + "tbl":
            for row in el.iter(W + "tr"):
                cells = [" ".join(_docx_paragraph(p) for p in tc.iter(W + "p")).strip() for tc in row.iter(W + "tc")]
                blocks.append("\t".join(cells))
    text = "\n".join(blocks)
    return re.sub(r"\n{3,}", "\n\n", text).strip(), 1


def _pptx(pkg: _Package, max_pages: int, ctx) -> tuple[str, int]:
    slides = _numbered(pkg.names, "ppt/slides/slide")
    if not slides and "ppt/presentation.xml" not in pkg.names:
        raise pkg.bad("no ppt/presentation.xml: not a PowerPoint file")
    parts = []
    for n, name in enumerate(slides[:max_pages], 1):
        root = pkg.xml(name)
        paras = ["".join(t.text or "" for t in p.iter(A + "t")) for p in root.iter(A + "p")] if root is not None else []
        body = "\n".join(p for p in paras if p.strip())
        parts.append(f"Slide {n}\n{body}".strip())
    if len(slides) > max_pages and ctx is not None:
        ctx.log(f"read the first {max_pages} of {len(slides)} slides", pages=len(slides))
    return "\n\n".join(parts), len(slides)


def _cell_ref_column(ref: str) -> int:
    col = 0
    for ch in ref:
        if not ch.isalpha():
            break
        col = col * 26 + (ord(ch.upper()) - 64)
    return max(col - 1, 0)


def _xlsx(pkg: _Package, max_pages: int, ctx) -> tuple[str, int]:
    book = pkg.xml("xl/workbook.xml")
    if book is None:
        raise pkg.bad("no xl/workbook.xml: not an Excel workbook")
    rels = pkg.xml("xl/_rels/workbook.xml.rels")
    targets = {}
    for rel in (rels if rels is not None else []):
        target = rel.get("Target", "")
        targets[rel.get("Id")] = target.lstrip("/") if target.startswith("/") else "xl/" + target
    shared_root = pkg.xml("xl/sharedStrings.xml")
    shared = ["".join(t.text or "" for t in si.iter(S + "t")) for si in shared_root.iter(S + "si")] \
        if shared_root is not None else []
    sheets = [(s.get("name") or f"Sheet{i}", targets.get(s.get(R + "id")))
              for i, s in enumerate(book.iter(S + "sheet"), 1)]
    parts = []
    for name, target in sheets[:max_pages]:
        root = pkg.xml(target) if target else None
        rows = []
        for r, row in enumerate(root.iter(S + "row") if root is not None else []):
            if r >= XLSX_ROWS:
                if ctx is not None:
                    ctx.log(f"sheet {name}: read the first {XLSX_ROWS} rows")
                break
            values: dict[int, str] = {}
            for c in row.iter(S + "c"):
                kind, v = c.get("t"), c.find(S + "v")
                if kind == "inlineStr":
                    value = "".join(t.text or "" for t in c.iter(S + "t"))
                elif v is None or v.text is None:
                    continue
                elif kind == "s":
                    i = int(v.text) if v.text.isdigit() else -1
                    value = shared[i] if 0 <= i < len(shared) else ""
                elif kind == "b":
                    value = "TRUE" if v.text == "1" else "FALSE"
                else:
                    value = v.text
                values[_cell_ref_column(c.get("r", ""))] = value.replace("\t", " ").replace("\n", " ")
            if values:
                width = max(values) + 1
                rows.append("\t".join(values.get(i, "") for i in range(width)).rstrip("\t"))
        parts.append(f"# {name}\n" + "\n".join(rows))
    return "\n\n".join(parts).strip(), len(sheets)


def _office(path: str, shown: str, ext: str, max_pages: int, ctx) -> dict:
    pkg = _Package(path, shown)
    try:
        if ext == "docx":
            text, pages = _docx(pkg)
        elif ext == "pptx":
            text, pages = _pptx(pkg, max_pages, ctx)
        else:
            text, pages = _xlsx(pkg, max_pages, ctx)
    finally:
        pkg.close()
    return {"path": shown, "content": text, "pages": pages, "format": ext}


# ------------------------------------------------------------ document.chunk
CHUNK_MIN, CHUNK_MAX = 100, 100_000
BREAKS = ("\n\n", "\n", ". ", "? ", "! ", "; ", ", ", " ")  # best first


def _cut(text: str, start: int, limit: int) -> int:
    """Where the chunk that starts at `start` ends: the last good break in its second half, else `limit`."""
    if limit >= len(text):
        return len(text)
    floor = start + (limit - start) // 2
    for sep in BREAKS:
        at = text.rfind(sep, floor, limit)
        if at != -1:
            return at + len(sep)
    return limit


def chunk(args: dict, ctx) -> list[dict]:
    text, source = args["text"], args.get("source")
    max_chars, overlap = args.get("max_chars", 1500), args.get("overlap", 200)
    if not CHUNK_MIN <= max_chars <= CHUNK_MAX:
        raise CapabilityError(f"max_chars must be between {CHUNK_MIN} and {CHUNK_MAX}", type="InvalidArgument",
                              retryable=False)
    if not 0 <= overlap <= max_chars // 2:
        raise CapabilityError("overlap must be between 0 and half of max_chars", type="InvalidArgument",
                              retryable=False)
    out: list[dict] = []
    start = 0
    while start < len(text):
        while start < len(text) and text[start].isspace():
            start += 1
        if start >= len(text):
            break
        end = _cut(text, start, start + max_chars)
        stop = end
        while stop > start and text[stop - 1].isspace():
            stop -= 1
        out.append({"text": text[start:stop], "source": source, "index": len(out), "start": start, "end": stop})
        if end >= len(text):
            break
        nxt = max(start + 1, end - overlap)
        if overlap and nxt < end:  # begin the overlap at a word, not inside one
            space = text.find(" ", nxt, end)
            nxt = space + 1 if space != -1 else nxt
        start = nxt
    return out


def _made_by_run(ctx) -> list[tuple[str, str]]:
    """The documents this run made, newest first, as (id, title): for an error that says which to give."""
    base, run_id = getattr(getattr(ctx, "policy", None), "base", None), getattr(ctx, "run_id", None)
    if not base or not run_id:
        return []
    try:
        from ...documents import grants
        return [(i, t) for i, t, why in grants.of_run(base, run_id, limit=5) if why == "made by this task"]
    except (ImportError, OSError, sqlite3.Error):  # no store yet: the error says what to give without them
        return []


def export(args: dict, ctx) -> dict:
    """document.export: Markdown text, or a document of the store, into an HTML, DOCX, Markdown or PDF file
    (ael.export). The engine has checked document.read on the document, as on any document tool."""
    from ... import desktop
    from ... import export as exporting
    from .filesystem import _atomic_write, _prepare_parent, _same_content

    shown = args["path"]
    text, doc_id = args.get("text"), args.get("document")
    if text is None and doc_id is None:
        # A 9B model left the id out again and again, though the error named it (decision 0027): with neither, the
        # one document this task made is the one to export. It is the run's own, so it may read it.
        made = _made_by_run(ctx)
        if not made:  # a file's Markdown, read before: the text (a model then kept looking for an id)
            raise CapabilityError("give text: the Markdown to export (such as a file's content you read), or "
                                  "document: the id of one of AEL's documents", type="InputError", retryable=False)
        if len(made) > 1:
            raise CapabilityError("give document: the id of the document to export (document.create returns it as "
                                  f"\"document\"); this task made {', '.join(f'{i} ({t})' for i, t in made)}; or "
                                  "the text to export", type="InputError", retryable=False)
        doc_id = made[0][0]
    if text is not None and doc_id is not None:
        raise CapabilityError("give the text to export or the document's id, not both", type="InputError",
                              retryable=False)
    if text is not None and len(text) > exporting.MAX_TEXT:
        raise CapabilityError(f"the text is longer than {exporting.MAX_TEXT} characters", type="InputError",
                              retryable=False)
    try:
        fmt = exporting.format_of(str(shown), args.get("format"))
    except ValueError as exc:
        raise CapabilityError(str(exc), type="InputError", retryable=False) from None
    path = ctx.resolve(shown)
    if os.path.isdir(path):
        raise CapabilityError(f"{shown} is a directory; give the file name", type="InvalidArgument", retryable=False)
    hub = desktop.app_desktop()
    if doc_id is not None:
        from . import docstore

        data, title = docstore.export_bytes(docstore._store(ctx), doc_id, fmt, args.get("title"), args.get("page_size"))
    else:
        data, title = _from_text(text, fmt, args, hub)
    if os.path.exists(path) and not args.get("overwrite", False):
        if fmt in ("html", "md") and _same_content(path, data):  # the same text again: nothing to do
            return {"path": shown, "format": fmt, "bytes": len(data), "title": title}
        raise CapabilityError(f"{shown} already exists; pass overwrite: true to replace it", type="Exists",
                              retryable=False)
    _prepare_parent(path, shown, ctx)
    _atomic_write(path, data)
    ctx.log("exported", path=str(shown), format=fmt, bytes=len(data))
    return {"path": shown, "format": fmt, "bytes": len(data), "title": title}


def _from_text(text: str, fmt: str, args: dict, hub) -> tuple[bytes, str]:
    from ... import desktop
    from ... import export as exporting

    blocks = exporting.parse(text)
    title = exporting.title_of(blocks, args.get("title"))
    markdown = text
    if fmt == "md":
        data = markdown.encode("utf-8")
    elif fmt == "html":
        data = exporting.to_html(blocks, title).encode("utf-8")
    elif fmt == "docx":
        data = exporting.to_docx(blocks, title, pictures=hub.png if hub is not None else None)
    else:
        if hub is None:
            raise CapabilityError("PDF export needs the AEL desktop app, which prints it; export html or docx instead",
                                  type="DesktopUnavailable", retryable=False)
        page = args.get("page_size") or "A4"
        if page not in desktop.PAGE_SIZES:
            raise CapabilityError(f"page_size must be one of {', '.join(desktop.PAGE_SIZES)}", type="InputError",
                                  retryable=False)
        data = hub.pdf(exporting.to_html(blocks, title), page)
    return data, title
