"""Files into documents (document.import, decision 0025): HTML and Word keep their headings, lists, quotes, code,
tables, links, bold and italic; Markdown and text go through the Markdown parser; a PDF gives its text, one
paragraph per block of lines. Pictures come along as data URLs when they are PNG, JPEG, GIF or WebP and small
enough; pictures on the web are left out (a document never fetches anything).

Standard library only. The Office reader's limits (zip bombs, DTDs) are those of ael.capabilities.impl.document.
"""
from __future__ import annotations

import base64
import posixpath
import re
from html.parser import HTMLParser

from ..export import SAFE_LINK, Block, Run

MAX_PICTURE = 4 * 1024 * 1024  # bytes of one picture kept in a document
PICTURE_TYPES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
                 "webp": "image/webp"}
DATA_PICTURE = re.compile(r"^data:image/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$")


def _merge(runs: list[Run]) -> list[Run]:
    out: list[Run] = []
    for r in runs:
        if not r.text:
            continue
        if out and (out[-1].bold, out[-1].italic, out[-1].code, out[-1].link) == (r.bold, r.italic, r.code, r.link):
            out[-1] = Run(out[-1].text + r.text, r.bold, r.italic, r.code, r.link)
        else:
            out.append(r)
    return out


def _tidy(runs: list[Run]) -> list[Run]:
    """Runs with the spaces of HTML: runs of white space as one, none at the ends."""
    out = []
    for r in runs:
        text = r.text if r.code else re.sub(r"\s+", " ", r.text)
        out.append(Run(text, r.bold, r.italic, r.code, r.link))
    out = _merge(out)
    if out:
        out[0] = Run(out[0].text.lstrip(), out[0].bold, out[0].italic, out[0].code, out[0].link)
        out[-1] = Run(out[-1].text.rstrip(), out[-1].bold, out[-1].italic, out[-1].code, out[-1].link)
    return [r for r in out if r.text]


# ---------------------------------------------------------------- HTML

class _Html(HTMLParser):
    SKIP = {"script", "style", "head", "noscript", "template", "svg", "math", "iframe", "object"}
    HEAD = {"h1": 1, "h2": 2, "h3": 3, "h4": 4, "h5": 5, "h6": 6}
    BLOCKS = {"p", "div", "section", "article", "header", "footer", "main", "aside", "nav", "figure", "figcaption",
              "dd", "dt", "address", "center"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks: list[Block] = []
        self.runs: list[Run] = []
        self.kind = "paragraph"
        self.level = 0
        self.skipping = 0
        self.bold = self.italic = self.code = 0
        self.links: list[str | None] = []
        self.lists: list[dict] = []  # {"ordered", "id"}
        self.list_ids = 0
        self.check: bool | None = None
        self.pre: list[str] | None = None
        self.quote = 0
        self.table: list[list[list[Run]]] | None = None
        self.row: list[list[Run]] | None = None
        self.cell: list[Run] | None = None

    def flush(self) -> None:
        runs = _tidy(self.runs)
        self.runs = []
        if not runs:
            self.kind, self.check = ("quote" if self.quote else "paragraph"), None
            return
        if self.kind == "heading":
            self.blocks.append(Block("heading", runs, level=self.level))
        elif self.kind == "item" and self.lists:
            top = self.lists[-1]
            self.blocks.append(Block("item", runs, level=min(len(self.lists) - 1, 2), ordered=top["ordered"],
                                     check=self.check, list_id=top["id"]))
        else:
            self.blocks.append(Block("quote" if self.quote else "paragraph", runs))
        self.kind, self.check = ("quote" if self.quote else "paragraph"), None

    def run(self, text: str) -> None:
        target = self.cell if self.cell is not None else self.runs
        target.append(Run(text, self.bold > 0, self.italic > 0, self.code > 0,
                          next((link for link in reversed(self.links) if link), None)))

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if self.skipping or tag in self.SKIP:
            if tag in self.SKIP:
                self.skipping += 1
            return
        if self.pre is not None:
            if tag == "br":
                self.pre.append("\n")
            return
        if tag in self.HEAD:
            self.flush()
            self.kind, self.level = "heading", self.HEAD[tag]
        elif tag in ("ul", "ol"):
            self.flush()
            self.list_ids += 1 if not self.lists else 0
            self.lists.append({"ordered": tag == "ol", "id": self.list_ids})
        elif tag == "li":
            self.flush()
            self.kind = "item"
        elif tag == "input" and a.get("type") == "checkbox" and self.kind == "item":
            self.check = "checked" in a
        elif tag == "blockquote":
            self.flush()
            self.quote += 1
            self.kind = "quote"
        elif tag == "pre":
            self.flush()
            self.pre = []
        elif tag in ("b", "strong"):
            self.bold += 1
        elif tag in ("i", "em"):
            self.italic += 1
        elif tag in ("code", "kbd", "samp", "tt"):
            self.code += 1
        elif tag == "a":
            href = (a.get("href") or "").strip()
            self.links.append(href if SAFE_LINK.match(href) else None)
        elif tag == "br":
            self.run(" ")
        elif tag == "hr":
            self.flush()
            self.blocks.append(Block("rule"))
        elif tag == "img":
            src = (a.get("src") or "").strip()
            if DATA_PICTURE.match(src) and len(src) * 3 // 4 <= MAX_PICTURE and self.table is None:
                self.flush()
                alt = (a.get("alt") or "").strip()
                self.blocks.append(Block("image", [Run(alt)] if alt else [], text=src))
        elif tag == "table":
            self.flush()
            self.table = []
        elif tag == "tr" and self.table is not None:
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.cell = []
        elif tag in self.BLOCKS:
            self.flush()

    def handle_endtag(self, tag):
        if self.skipping:
            if tag in self.SKIP:
                self.skipping -= 1
            return
        if self.pre is not None:
            if tag == "pre":
                text = "".join(self.pre).strip("\n")
                self.pre = None
                if text.strip():
                    self.blocks.append(Block("code", text=text))
            return
        if tag in self.HEAD or tag == "li" or tag in self.BLOCKS:
            self.flush()
        elif tag in ("ul", "ol") and self.lists:
            self.flush()
            self.lists.pop()
            self.kind = "item" if self.lists else ("quote" if self.quote else "paragraph")
        elif tag == "blockquote" and self.quote:
            self.flush()
            self.quote -= 1
            self.kind = "quote" if self.quote else "paragraph"
        elif tag in ("b", "strong"):
            self.bold = max(0, self.bold - 1)
        elif tag in ("i", "em"):
            self.italic = max(0, self.italic - 1)
        elif tag in ("code", "kbd", "samp", "tt"):
            self.code = max(0, self.code - 1)
        elif tag == "a" and self.links:
            self.links.pop()
        elif tag in ("td", "th") and self.cell is not None and self.row is not None:
            self.row.append(_tidy(self.cell))
            self.cell = None
        elif tag == "tr" and self.row is not None and self.table is not None:
            if self.row:
                self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            rows, self.table = self.table, None
            if rows:
                width = max(len(r) for r in rows)
                self.blocks.append(Block("table", rows=[r + [[] for _ in range(width - len(r))] for r in rows]))

    def handle_data(self, data):
        if self.skipping:
            return
        if self.pre is not None:
            self.pre.append(data)
        else:
            self.run(data)


def html_blocks(text: str) -> list[Block]:
    parser = _Html()
    parser.feed(text)
    parser.close()
    parser.flush()
    return parser.blocks


# ---------------------------------------------------------------- Word

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
PR = "{http://schemas.openxmlformats.org/package/2006/relationships}"
HEADING_STYLE = re.compile(r"^(?:heading|titre|überschrift|encabezado|kop)\s*(\d)$", re.I)


class _Docx:
    def __init__(self, pkg):
        self.pkg = pkg
        self.rels = self._rels()
        self.styles = self._styles()
        self.ordered = self._numbering()
        self.list_ids: dict[str, int] = {}
        self.pictures = 0

    def _rels(self) -> dict[str, tuple[str, str]]:
        root = self.pkg.xml("word/_rels/document.xml.rels")
        out = {}
        for rel in (root if root is not None else []):
            if rel.tag == PR + "Relationship":
                out[rel.get("Id")] = (rel.get("Target") or "", rel.get("TargetMode") or "")
        return out

    def _styles(self) -> dict[str, str]:
        """Style id -> name, lower case ("Heading1" -> "heading 1")."""
        root = self.pkg.xml("word/styles.xml")
        out = {}
        for st in (root.iter(W + "style") if root is not None else []):
            name = st.find(W + "name")
            out[st.get(W + "styleId") or ""] = (name.get(W + "val") if name is not None else "").lower()
        return out

    def _numbering(self) -> dict[tuple[str, int], bool]:
        """(numId, level) -> whether the list is numbered."""
        root = self.pkg.xml("word/numbering.xml")
        if root is None:
            return {}
        abstract = {}
        for an in root.iter(W + "abstractNum"):
            levels = {}
            for lvl in an.iter(W + "lvl"):
                fmt = lvl.find(W + "numFmt")
                levels[int(lvl.get(W + "ilvl") or 0)] = (fmt.get(W + "val") if fmt is not None else "bullet") \
                    not in ("bullet", "none")
            abstract[an.get(W + "abstractNumId")] = levels
        out = {}
        for num in root.iter(W + "num"):
            ref = num.find(W + "abstractNumId")
            for level, ordered in abstract.get(ref.get(W + "val") if ref is not None else None, {}).items():
                out[(num.get(W + "numId"), level)] = ordered
        return out

    def runs(self, p) -> tuple[list[Run], list[Block]]:
        """A paragraph's text runs, and the pictures in it."""
        out: list[Run] = []
        pictures: list[Block] = []

        def walk(el, link: str | None) -> None:
            for child in el:
                if child.tag == W + "hyperlink":
                    rel = self.rels.get(child.get(R + "id") or "", ("", ""))
                    target = rel[0] if rel[1] == "External" and SAFE_LINK.match(rel[0]) else None
                    walk(child, target or link)
                elif child.tag == W + "r":
                    pr = child.find(W + "rPr")
                    bold = pr is not None and _on(pr.find(W + "b"))
                    italic = pr is not None and _on(pr.find(W + "i"))
                    style = pr.find(W + "rStyle") if pr is not None else None
                    code = style is not None and "code" in (style.get(W + "val") or "").lower()
                    for part in child:
                        if part.tag == W + "t" and part.text:
                            out.append(Run(part.text, bold, italic, code, link))
                        elif part.tag == W + "tab":
                            out.append(Run("\t", bold, italic, code, link))
                        elif part.tag in (W + "br", W + "cr"):
                            out.append(Run(" ", bold, italic, code, link))
                        elif part.tag == W + "drawing":
                            picture = self.picture(part)
                            if picture is not None:
                                pictures.append(picture)
                elif child.tag in (W + "smartTag", W + "sdt", W + "sdtContent", W + "ins", W + "fldSimple"):
                    walk(child, link)

        walk(p, None)
        return _merge(out), pictures

    def picture(self, drawing) -> Block | None:
        blip = next(drawing.iter(A + "blip"), None)
        if blip is None or self.pictures >= 100:
            return None
        target, mode = self.rels.get(blip.get(R + "embed") or "", ("", ""))
        if mode == "External" or not target:
            return None  # a picture on the web: never fetched
        name = posixpath.normpath(posixpath.join("word", target)) if not target.startswith("/") else target[1:]
        kind = PICTURE_TYPES.get(name.rsplit(".", 1)[-1].lower())
        if kind is None:
            return None
        data = self.pkg.read(name)
        if not data or len(data) > MAX_PICTURE:
            return None
        self.pictures += 1
        alt = next((d.get("descr") for d in drawing.iter() if d.tag.endswith("}docPr") and d.get("descr")), "")
        return Block("image", [Run(alt)] if alt else [], text=f"data:{kind};base64,{base64.b64encode(data).decode()}")

    def blocks(self) -> list[Block]:
        root = self.pkg.xml("word/document.xml")
        if root is None:
            raise self.pkg.bad("no word/document.xml: not a Word document")
        body = root.find(W + "body")
        out: list[Block] = []
        for el in (body if body is not None else []):
            if el.tag == W + "p":
                out.extend(self.paragraph(el))
            elif el.tag == W + "tbl":
                rows = []
                for tr in el.iter(W + "tr"):
                    cells = []
                    for tc in tr.findall(W + "tc"):
                        cell: list[Run] = []
                        for p in tc.iter(W + "p"):
                            if cell:
                                cell.append(Run(" "))
                            cell.extend(self.runs(p)[0])
                        cells.append(_merge(cell))
                    if cells:
                        rows.append(cells)
                if rows:
                    width = max(len(r) for r in rows)
                    out.append(Block("table", rows=[r + [[] for _ in range(width - len(r))] for r in rows]))
        return out

    def paragraph(self, p) -> list[Block]:
        runs, pictures = self.runs(p)
        pr = p.find(W + "pPr")
        style_el = pr.find(W + "pStyle") if pr is not None else None
        style_id = style_el.get(W + "val") if style_el is not None else ""
        name = self.styles.get(style_id, style_id.lower())
        num = pr.find(W + "numPr") if pr is not None else None
        text = "".join(r.text for r in runs).strip()
        out: list[Block] = []
        if text:
            heading = HEADING_STYLE.match(name.replace("heading", "heading ").replace("  ", " ")) \
                or HEADING_STYLE.match(style_id)
            if name == "title":
                out.append(Block("heading", runs, level=1))
            elif heading and 1 <= int(heading.group(1)) <= 6:
                out.append(Block("heading", runs, level=int(heading.group(1))))
            elif num is not None or name.startswith("list"):
                ilvl = num.find(W + "ilvl") if num is not None else None
                num_id = num.find(W + "numId") if num is not None else None
                level = int(ilvl.get(W + "val") or 0) if ilvl is not None else 0
                nid = num_id.get(W + "val") if num_id is not None else "list"
                ordered = self.ordered.get((nid, level), "number" in name)
                list_id = self.list_ids.setdefault(nid, len(self.list_ids) + 1)
                out.append(Block("item", runs, level=min(level, 2), ordered=ordered, list_id=list_id))
            elif name in ("quote", "intense quote"):
                out.append(Block("quote", runs))
            elif "code" in name or name in ("html preformatted", "plain text"):
                out.append(Block("code", text="".join(r.text for r in runs)))
            else:
                out.append(Block("paragraph", runs))
        return out + pictures


def _on(el) -> bool:
    return el is not None and (el.get(W + "val") or "true").lower() not in ("0", "false", "off", "none")


def docx_blocks(pkg) -> list[Block]:
    """The blocks of a Word document, from an opened package (ael.capabilities.impl.document._Package)."""
    blocks = _Docx(pkg).blocks()
    # consecutive code paragraphs are one code block; a picture's caption that repeats its description goes
    out: list[Block] = []
    for b in blocks:
        if b.kind == "paragraph" and out and out[-1].kind == "image" and out[-1].runs \
                and "".join(r.text for r in b.runs).strip() == "".join(r.text for r in out[-1].runs).strip():
            continue
        if b.kind == "code" and out and out[-1].kind == "code":
            out[-1] = Block("code", text=out[-1].text + "\n" + b.text)
        else:
            out.append(b)
    return out


def text_blocks(text: str) -> list[Block]:
    """Plain text (a PDF's, a .txt file): one paragraph per block of lines."""
    out = []
    for part in re.split(r"\n\s*\n", text.replace("\r\n", "\n")):
        line = " ".join(part.split())
        if line:
            out.append(Block("paragraph", [Run(line)]))
    return out
