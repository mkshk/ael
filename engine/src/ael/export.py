"""`document.export`: Markdown text written as HTML, DOCX, Markdown or PDF (decision 0015, item 10).

A model writes Markdown well, so a document is Markdown text: headings, paragraphs, bullet, numbered and
check lists (nested by indentation), quotes, fenced code, rules, pipe tables, and inline bold, italic, code
and links. That is parsed here into blocks, and the blocks are written:

- HTML: one self-contained page with a print style sheet. Text is escaped; links keep only http, https and
  mailto targets, so nothing in the text can run script.
- DOCX: AEL's own minimal WordprocessingML (styles, numbering, hyperlinks, tables, pictures), standard library
  only. An SVG picture (a chart) goes in as SVG with a PNG for programs that cannot show SVG: the desktop app
  draws that PNG when it is there (`pictures`), else the chart's description stands under a blank picture.
- PDF: the HTML, printed by the desktop app's Chromium with scripts and the network off (ael.desktop).

Standard library only.
"""
from __future__ import annotations

import base64
import html as htmllib
import io
import re
import struct
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable
from xml.sax.saxutils import escape as xml_escape

FORMATS = ("html", "docx", "pdf", "md")
MAX_TEXT = 2_000_000  # characters of Markdown
SAFE_LINK = re.compile(r"^(https?://|mailto:)", re.I)
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


# ---------------------------------------------------------------- Markdown into blocks

@dataclass
class Run:
    text: str
    bold: bool = False
    italic: bool = False
    code: bool = False
    link: str | None = None


@dataclass
class Block:
    kind: str  # heading, paragraph, item, code, quote, rule, table, image (from a document: text is a data URL)
    runs: list[Run] = field(default_factory=list)
    level: int = 0  # heading level (1-6), or the list depth (0-2)
    ordered: bool = False  # items: a numbered list
    check: bool | None = None  # items: a check list, ticked or not
    list_id: int = 0  # items of one list share it
    text: str = ""  # code
    rows: list[list[list[Run]]] = field(default_factory=list)  # table: the first row is the header


PICTURE = re.compile(r"^data:image/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$")
INLINE = re.compile(r"(`+)(.+?)\1|\*\*(.+?)\*\*|__(.+?)__|\*(?!\s)(.+?)(?<!\s)\*|(?<![\w])_(?!\s)(.+?)(?<!\s)_(?![\w])"
                    r"|\[([^\]]+)\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
ESCAPED = re.compile(r"\\([\\`*_{}\[\]()#+\-.!|>~])")


def inline(text: str, bold: bool = False, italic: bool = False, link: str | None = None) -> list[Run]:
    runs: list[Run] = []
    pos = 0
    for m in INLINE.finditer(text):
        if m.start() > pos:
            runs.append(Run(ESCAPED.sub(r"\1", text[pos:m.start()]), bold, italic, False, link))
        if m.group(2) is not None:
            runs.append(Run(m.group(2).strip(" ") or m.group(2), bold, italic, True, link))
        elif m.group(3) is not None or m.group(4) is not None:
            runs.extend(inline(m.group(3) or m.group(4), True, italic, link))
        elif m.group(5) is not None or m.group(6) is not None:
            runs.extend(inline(m.group(5) or m.group(6), bold, True, link))
        else:
            target = m.group(8)
            runs.extend(inline(m.group(7), bold, italic, target if SAFE_LINK.match(target) else None))
        pos = m.end()
    if pos < len(text):
        runs.append(Run(ESCAPED.sub(r"\1", text[pos:]), bold, italic, False, link))
    return [r for r in runs if r.text]


def plain(runs: list[Run]) -> str:
    return "".join(r.text for r in runs)


HEADING = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
ITEM = re.compile(r"^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$")
CHECK = re.compile(r"^\[([ xX])\]\s+(.*)$")
RULE = re.compile(r"^\s{0,3}([-*_])(\s*\1){2,}\s*$")
FENCE = re.compile(r"^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$")
TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")


def _cells(line: str) -> list[str]:
    line = line.strip()
    if line.startswith("|"):
        line = line[1:]
    if line.endswith("|") and not line.endswith("\\|"):
        line = line[:-1]
    return [c.strip().replace("\\|", "|") for c in re.split(r"(?<!\\)\|", line)]


def parse(text: str) -> list[Block]:
    lines = CONTROL.sub("", text.replace("\r\n", "\n").replace("\r", "\n")).split("\n")
    blocks: list[Block] = []
    paragraph: list[str] = []
    list_id = 0
    in_list = False
    top_ordered = False
    i = 0

    def flush() -> None:
        if paragraph:
            blocks.append(Block("paragraph", inline(" ".join(s.strip() for s in paragraph))))
            paragraph.clear()

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        fence = FENCE.match(line)
        if fence:
            flush()
            in_list = False
            mark = fence.group(1)
            body: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith(mark[0] * len(mark)):
                body.append(lines[i])
                i += 1
            blocks.append(Block("code", text="\n".join(body)))
            i += 1
            continue
        if not stripped:
            flush()
            i += 1
            continue
        heading = HEADING.match(line)
        if heading:
            flush()
            in_list = False
            blocks.append(Block("heading", inline(heading.group(2)), level=len(heading.group(1))))
            i += 1
            continue
        if RULE.match(line):
            flush()
            in_list = False
            blocks.append(Block("rule"))
            i += 1
            continue
        if "|" in stripped and i + 1 < len(lines) and TABLE_SEP.match(lines[i + 1]) and "-" in lines[i + 1]:
            flush()
            in_list = False
            rows = [[inline(c) for c in _cells(line)]]
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip():
                rows.append([inline(c) for c in _cells(lines[i])])
                i += 1
            width = len(rows[0])
            rows = [(r + [[] for _ in range(width)])[:width] for r in rows]
            blocks.append(Block("table", rows=rows))
            continue
        item = ITEM.match(line)
        if item and not (paragraph and not in_list and item.group(1) == "" and item.group(2)[0].isdigit()
                         and item.group(2) not in ("1.", "1)")):
            flush()
            depth = min(len(item.group(1).expandtabs(4)) // 2, 2)
            ordered = item.group(2)[0].isdigit()
            if not in_list or (depth == 0 and ordered != top_ordered):
                list_id += 1  # a new list, or a bullet list right after a numbered one (or the other way round)
            if depth == 0:
                top_ordered = ordered
            in_list = True
            body = item.group(3)
            check = None
            ticked = CHECK.match(body)
            if ticked:
                check, body = ticked.group(1) in "xX", ticked.group(2)
            blocks.append(Block("item", inline(body), level=depth, ordered=ordered, check=check, list_id=list_id))
            i += 1
            continue
        if stripped.startswith(">"):
            flush()
            in_list = False
            quoted: list[str] = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                quoted.append(lines[i].strip()[1:].strip())
                i += 1
            blocks.append(Block("quote", inline(" ".join(q for q in quoted if q))))
            continue
        if in_list and line.startswith((" ", "\t")) and blocks and blocks[-1].kind == "item":
            blocks[-1].runs.extend([Run(" ")] + inline(stripped))  # a continuation line of the item
            i += 1
            continue
        in_list = False
        paragraph.append(line)
        i += 1
    flush()
    return blocks


def title_of(blocks: list[Block], given: str | None) -> str:
    if given and given.strip():
        return given.strip()
    for b in blocks:
        if b.kind == "heading":
            return plain(b.runs)
    return "Document"


# ---------------------------------------------------------------- HTML

CSS = """
:root { color-scheme: light; }
body { font: 11pt/1.55 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: #1f2328;
  max-width: 46em; margin: 2.5em auto; padding: 0 1.5em; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.6em 0 0.6em; break-after: avoid; }
h1 { font-size: 2em; margin-top: 0; } h2 { font-size: 1.5em; } h3 { font-size: 1.2em; }
p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
ul, ol { padding-left: 1.6em; } li { margin: 0.2em 0; }
li.check { list-style: none; margin-left: -1.3em; }
blockquote { border-left: 3px solid #d0d7de; padding: 0 1em; color: #59636e; }
code { font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-size: 0.92em; background: #f3f4f6;
  padding: 0.1em 0.3em; border-radius: 4px; }
pre { background: #f6f8fa; padding: 0.9em 1em; border-radius: 6px; overflow-x: auto; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; width: 100%; } th, td { border: 1px solid #d0d7de; padding: 0.4em 0.6em;
  text-align: left; vertical-align: top; } th { background: #f6f8fa; }
hr { border: 0; border-top: 1px solid #d0d7de; margin: 2em 0; }
figure { margin: 0 0 1em; break-inside: avoid; } figure img { max-width: 100%; height: auto; }
a { color: #0969da; }
@page { margin: 2cm; }
@media print { body { margin: 0; max-width: none; } a { color: inherit; } }
"""


def _html_runs(runs: list[Run]) -> str:
    out = []
    for r in runs:
        text = htmllib.escape(r.text, quote=False)
        if r.code:
            text = f"<code>{text}</code>"
        if r.italic:
            text = f"<em>{text}</em>"
        if r.bold:
            text = f"<strong>{text}</strong>"
        if r.link:
            text = f'<a href="{htmllib.escape(r.link, quote=True)}">{text}</a>'
        out.append(text)
    return "".join(out)


def to_html(blocks: list[Block], title: str) -> str:
    body: list[str] = []
    stack: list[tuple[str, int, int]] = []  # the open lists: (tag, depth, list id)

    def close(depth: int = -1) -> None:
        """Close the open lists deeper than `depth` (all of them by default)."""
        while stack and stack[-1][1] > depth:
            body.append(f"</li></{stack.pop()[0]}>")

    for b in blocks:
        if b.kind != "item":
            close()
        if b.kind == "heading":
            body.append(f"<h{b.level}>{_html_runs(b.runs)}</h{b.level}>")
        elif b.kind == "paragraph":
            body.append(f"<p>{_html_runs(b.runs)}</p>")
        elif b.kind == "quote":
            body.append(f"<blockquote><p>{_html_runs(b.runs)}</p></blockquote>")
        elif b.kind == "code":
            body.append(f"<pre><code>{htmllib.escape(b.text, quote=False)}</code></pre>")
        elif b.kind == "rule":
            body.append("<hr>")
        elif b.kind == "image":
            if PICTURE.match(b.text):
                alt = htmllib.escape(plain(b.runs), quote=True)
                body.append(f'<figure><img src="{b.text}" alt="{alt}"></figure>')
        elif b.kind == "table":
            head, *rows = b.rows
            cells = "".join(f"<th>{_html_runs(c)}</th>" for c in head)
            lines = [f"<table><thead><tr>{cells}</tr></thead><tbody>"]
            for row in rows:
                lines.append("<tr>" + "".join(f"<td>{_html_runs(c)}</td>" for c in row) + "</tr>")
            lines.append("</tbody></table>")
            body.append("".join(lines))
        elif b.kind == "item":
            tag = "ol" if b.ordered else "ul"
            if stack and stack[0][2] != b.list_id:
                close()
            close(b.level)
            if stack and stack[-1][1] == b.level:
                if stack[-1][0] != tag:
                    body.append(f"</li></{stack.pop()[0]}>")
                else:
                    body.append("</li>")
            if not stack or stack[-1][1] < b.level:
                body.append(f"<{tag}>")
                stack.append((tag, b.level, b.list_id))
            box = "" if b.check is None else ("☑ " if b.check else "☐ ")
            cls = ' class="check"' if b.check is not None else ""
            body.append(f"<li{cls}>{box}{_html_runs(b.runs)}")
    close()
    return ("<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n"
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\">\n"
            f"<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>{htmllib.escape(title)}</title>\n"
            f"<meta name=\"generator\" content=\"AEL\">\n<style>{CSS}</style>\n</head>\n<body>\n" + "\n".join(body)
            + "\n</body>\n</html>\n")


# ---------------------------------------------------------------- DOCX

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
FIXED_TIME = (1980, 1, 1, 0, 0, 0)


def _x(text: str) -> str:
    return xml_escape(CONTROL.sub("", text))


def _docx_runs(runs: list[Run], links: list[str]) -> str:
    out = []
    for r in runs:
        props = []
        if r.link:
            props.append('<w:rStyle w:val="Hyperlink"/>')
        if r.code:
            props.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>')
        if r.bold:
            props.append("<w:b/>")
        if r.italic:
            props.append("<w:i/>")
        rpr = f"<w:rPr>{''.join(props)}</w:rPr>" if props else ""
        run = f'<w:r>{rpr}<w:t xml:space="preserve">{_x(r.text)}</w:t></w:r>'
        if r.link:
            links.append(r.link)
            run = f'<w:hyperlink r:id="rIdLink{len(links)}" w:history="1">{run}</w:hyperlink>'
        out.append(run)
    return "".join(out)


def _para(style: str | None, content: str, extra: str = "") -> str:
    ppr = f'<w:pStyle w:val="{style}"/>' if style else ""
    return f"<w:p><w:pPr>{ppr}{extra}</w:pPr>{content}</w:p>"


# ---------------------------------------------------------------- DOCX pictures

WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
DML = "http://schemas.openxmlformats.org/drawingml/2006/main"
PIC = "http://schemas.openxmlformats.org/drawingml/2006/picture"
SVG_EXT = "{96DAC541-7B7A-43D3-8B79-37D633B846F1}"
ASVG = "http://schemas.microsoft.com/office/drawing/2016/SVG/main"
EMU_PER_PX = 9525  # at 96 dots an inch
MAX_WIDTH_EMU = 6_120_000  # the text width of an A4 page with AEL's margins
# a 1x1 white PNG: what a program that cannot show SVG shows when nothing drew the chart for it
BLANK_PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
DOCX_PICTURES = {"png": "png", "jpeg": "jpeg", "gif": "gif"}


def picture_size(kind: str, data: bytes) -> tuple[int, int] | None:
    """A picture's width and height in pixels, from its header; None when it cannot be read."""
    try:
        if kind == "png" and data[:8] == b"\x89PNG\r\n\x1a\n":
            return struct.unpack(">II", data[16:24])
        if kind == "gif" and data[:3] == b"GIF":
            return struct.unpack("<HH", data[6:10])
        if kind == "jpeg" and data[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    return None
                marker, length = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
                if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    h, w = struct.unpack(">HH", data[i + 5:i + 9])
                    return w, h
                i += 2 + length
        if kind == "svg+xml":
            head = data[:4096].decode("utf-8", "replace")
            w = re.search(r'<svg[^>]*\swidth="(\d+(?:\.\d+)?)(?:px)?"', head)
            h = re.search(r'<svg[^>]*\sheight="(\d+(?:\.\d+)?)(?:px)?"', head)
            if w and h:
                return round(float(w.group(1))), round(float(h.group(1)))
            return 720, 400
    except (struct.error, ValueError, IndexError):
        return None
    return None


class _Media:
    """The pictures of a DOCX: word/media files and their relationships."""

    def __init__(self, pictures: Callable[[str, int, int], bytes | None] | None):
        self.files: list[tuple[str, str, bytes]] = []  # (relationship id, part name, data)
        self.pictures = pictures
        self.count = 0

    def add(self, ext: str, data: bytes) -> str:
        rid = f"rIdImg{len(self.files) + 1}"
        self.files.append((rid, f"media/image{len(self.files) + 1}.{ext}", data))
        return rid

    def drawing(self, b: Block) -> str | None:
        m = PICTURE.match(b.text)
        if not m:
            return None
        kind = m.group(1)
        data = base64.b64decode(b.text.split(",", 1)[1])
        size = picture_size(kind, data)
        if size is None or kind == "webp":
            return None  # Word shows no WebP: the picture's text stands instead
        w, h = max(1, size[0]), max(1, size[1])
        cx, cy = w * EMU_PER_PX, h * EMU_PER_PX
        if cx > MAX_WIDTH_EMU:
            cx, cy = MAX_WIDTH_EMU, round(cy * MAX_WIDTH_EMU / cx)
        if kind == "svg+xml":
            png = None
            if self.pictures is not None:
                try:
                    png = self.pictures(data.decode("utf-8", "replace"), w, h)
                except Exception:  # noqa: BLE001 (the blank fallback below)
                    png = None
            fallback = self.add("png", png or BLANK_PNG)
            svg = self.add("svg", data)
            ext = (f'<a:extLst><a:ext uri="{SVG_EXT}"><asvg:svgBlip xmlns:asvg="{ASVG}" r:embed="{svg}"/></a:ext>'
                   "</a:extLst>")
            blip = f'<a:blip r:embed="{fallback}">{ext}</a:blip>'
        else:
            blip = f'<a:blip r:embed="{self.add(DOCX_PICTURES[kind], data)}"/>'
        self.count += 1
        n = self.count
        alt = _x(plain(b.runs))[:500].replace('"', "&quot;")
        return (f'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="{WP}">'
                f'<wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{n}" name="Picture {n}" descr="{alt}"/>'
                f'<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="{DML}" noChangeAspect="1"/></wp:cNvGraphicFramePr>'
                f'<a:graphic xmlns:a="{DML}"><a:graphicData uri="{PIC}"><pic:pic xmlns:pic="{PIC}">'
                f'<pic:nvPicPr><pic:cNvPr id="{n}" name="Picture {n}" descr="{alt}"/><pic:cNvPicPr/></pic:nvPicPr>'
                f'<pic:blipFill>{blip}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
                f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
                f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>'
                "</wp:inline></w:drawing></w:r>")


def _document_xml(blocks: list[Block], links: list[str], nums: list[tuple[int, bool]],
                  media: _Media | None = None) -> str:
    body: list[str] = []
    list_nums: dict[int, int] = {}
    media = media or _Media(None)
    for b in blocks:
        if b.kind == "heading":
            body.append(_para(f"Heading{min(b.level, 4)}", _docx_runs(b.runs, links)))
        elif b.kind == "paragraph":
            body.append(_para(None, _docx_runs(b.runs, links)))
        elif b.kind == "quote":
            body.append(_para("Quote", _docx_runs(b.runs, links)))
        elif b.kind == "code":
            lines = b.text.split("\n") or [""]
            runs = "".join(("<w:r><w:br/></w:r>" if n else "") + f'<w:r><w:t xml:space="preserve">{_x(line)}</w:t></w:r>'
                           for n, line in enumerate(lines))
            body.append(_para("Code", runs))
        elif b.kind == "image":
            drawing = media.drawing(b)
            if drawing is not None:
                body.append(_para(None, drawing, '<w:keepNext/>' if b.runs else ""))
            if b.runs:  # the picture's description, as its caption
                body.append(_para("Caption", _docx_runs(b.runs, links)))
        elif b.kind == "rule":
            body.append(_para(None, "", '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D0D7DE"/></w:pBdr>'))
        elif b.kind == "item":
            if b.check is not None:
                runs = [Run("☑ " if b.check else "☐ ")] + b.runs
                indent = 360 * (b.level + 1)
                body.append(_para("ListParagraph", _docx_runs(runs, links), f'<w:ind w:left="{indent}"/>'))
                continue
            if b.list_id not in list_nums:
                nums.append((b.list_id, b.ordered))
                list_nums[b.list_id] = len(nums)
            num = list_nums[b.list_id]
            body.append(_para("ListParagraph", _docx_runs(b.runs, links),
                              f'<w:numPr><w:ilvl w:val="{b.level}"/><w:numId w:val="{num}"/></w:numPr>'))
        elif b.kind == "table":
            width = max(1, len(b.rows[0]))
            grid = "".join('<w:gridCol w:w="%d"/>' % (9000 // width) for _ in range(width))
            rows = []
            for n, row in enumerate(b.rows):
                cells = []
                for cell in row:
                    runs = [Run(r.text, True if n == 0 else r.bold, r.italic, r.code, r.link) for r in cell]
                    cells.append(f'<w:tc><w:tcPr><w:tcW w:w="{9000 // width}" w:type="dxa"/></w:tcPr>'
                                 f'{_para(None, _docx_runs(runs, links))}</w:tc>')
                header = "<w:trPr><w:tblHeader/></w:trPr>" if n == 0 else ""
                rows.append(f"<w:tr>{header}{''.join(cells)}</w:tr>")
            border = '<w:{0} w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>'
            borders = "".join(border.format(side) for side in ("top", "left", "bottom", "right", "insideH", "insideV"))
            body.append(f'<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>{borders}</w:tblBorders>'
                        f'<w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>'
                        f"</w:tblPr><w:tblGrid>{grid}</w:tblGrid>{''.join(rows)}</w:tbl>")
            body.append(_para(None, ""))
    sect = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" '
            'w:left="1134" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>')
    return (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="{W}" xmlns:r="{R}">'
            f"<w:body>{''.join(body)}{sect}</w:body></w:document>")


def _numbering_xml(nums: list[tuple[int, bool]]) -> str:
    def levels(ordered: bool) -> str:
        out = []
        for lvl in range(3):
            if ordered:
                fmt, text = ("decimal", "lowerLetter", "lowerRoman")[lvl], f"%{lvl + 1}."
            else:
                fmt, text = "bullet", ("•", "◦", "▪")[lvl]
            out.append(f'<w:lvl w:ilvl="{lvl}"><w:start w:val="1"/><w:numFmt w:val="{fmt}"/>'
                       f'<w:lvlText w:val="{text}"/><w:lvlJc w:val="left"/>'
                       f'<w:pPr><w:ind w:left="{720 * (lvl + 1)}" w:hanging="360"/></w:pPr></w:lvl>')
        return "".join(out)

    abstract = (f'<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>{levels(False)}'
                f'</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>'
                f"{levels(True)}</w:abstractNum>")
    instances = "".join(
        f'<w:num w:numId="{n}"><w:abstractNumId w:val="{1 if ordered else 0}"/>'
        + ('<w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride>' if ordered else "") + "</w:num>"
        for n, (_, ordered) in enumerate(nums, start=1))
    return f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:numbering xmlns:w="{W}">{abstract}{instances}</w:numbering>'


STYLES = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="{W}">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:rPr><w:sz w:val="52"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="300" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="60"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:i/><w:sz w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="567"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="D0D7DE"/></w:pBdr></w:pPr><w:rPr><w:i/><w:color w:val="59636E"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/><w:spacing w:after="160" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:contextualSpacing/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="200"/></w:pPr><w:rPr><w:i/><w:color w:val="59636E"/><w:sz w:val="18"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0969DA"/><w:u w:val="single"/></w:rPr></w:style>
</w:styles>"""


def to_docx(blocks: list[Block], title: str, now: datetime | None = None,
            pictures: Callable[[str, int, int], bytes | None] | None = None) -> bytes:
    """`pictures(svg, width, height)`: a PNG of an SVG picture, for programs that cannot show SVG (the desktop app
    draws it); None or a failure leaves a blank one."""
    links: list[str] = []
    nums: list[tuple[int, bool]] = []
    media = _Media(pictures)
    document = _document_xml(blocks, links, nums, media)
    when = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rels = "".join(f'<Relationship Id="rIdLink{n}" Type="{R}/hyperlink" Target="{xml_escape(url, {chr(34): "&quot;"})}" '
                   'TargetMode="External"/>' for n, url in enumerate(links, start=1))
    rels += "".join(f'<Relationship Id="{rid}" Type="{R}/image" Target="{name}"/>' for rid, name, _ in media.files)
    kinds = sorted({name.rsplit(".", 1)[1] for _, name, _ in media.files})
    defaults = "".join(f'<Default Extension="{k}" ContentType="image/{"svg+xml" if k == "svg" else k}"/>' for k in kinds)
    files = {
        "[Content_Types].xml": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            f'<Default Extension="xml" ContentType="application/xml"/>{defaults}'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
            "</Types>"),
        "_rels/.rels": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            f'<Relationship Id="rId3" Type="{R}/extended-properties" Target="docProps/app.xml"/>'
            "</Relationships>"),
        "word/_rels/document.xml.rels": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rIdStyles" Type="{R}/styles" Target="styles.xml"/>'
            f'<Relationship Id="rIdNumbering" Type="{R}/numbering" Target="numbering.xml"/>{rels}'
            "</Relationships>"),
        "word/document.xml": document,
        "word/styles.xml": STYLES,
        "word/numbering.xml": _numbering_xml(nums),
        "docProps/core.xml": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties '
            'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            f"<dc:title>{_x(title)}</dc:title><dc:creator>AEL</dc:creator>"
            f'<dcterms:created xsi:type="dcterms:W3CDTF">{when}</dcterms:created>'
            f'<dcterms:modified xsi:type="dcterms:W3CDTF">{when}</dcterms:modified></cp:coreProperties>'),
        "docProps/app.xml": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties '
            'xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>AEL</Application></Properties>'),
    }
    parts: dict[str, bytes] = {name: text.encode("utf-8") for name, text in files.items()}
    for _, name, data in media.files:
        parts[f"word/{name}"] = data
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in parts.items():
            info = zipfile.ZipInfo(name, FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
    return buffer.getvalue()


def format_of(path: str, given: str | None) -> str:
    if given:
        fmt = given.lower().lstrip(".")
        fmt = "md" if fmt == "markdown" else fmt
    else:
        suffix = path.rsplit(".", 1)[-1].lower() if "." in path.rsplit("/", 1)[-1] else ""
        fmt = {"htm": "html", "markdown": "md"}.get(suffix, suffix)
    if fmt not in FORMATS:
        raise ValueError(f"format must be one of {', '.join(FORMATS)} (or a file name ending .html, .docx, .pdf "
                         "or .md)")
    return fmt
