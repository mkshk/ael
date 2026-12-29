"""Documents as Plate's nodes (the app's editor, decision 0025), and as Markdown with block ids for the agent.

A document is a list of top-level blocks, each a Slate element with an `id`:

    {"type": "h1", "id": "b3k9x2q", "children": [{"text": "Quarterly report"}]}
    {"type": "p", "id": "b7m2q1z", "children": [{"text": "Sales rose "}, {"text": "12%", "bold": True}]}
    {"type": "p", "id": "b0a1c4d", "listStyleType": "disc", "indent": 1, "children": [{"text": "North"}]}

The types are Plate's: p, h1 to h6, blockquote, code_block (code_line children), hr, img, table (tr, th, td,
each cell holding p blocks); a list item is a p with listStyleType (disc, decimal, todo) and indent (1 for the
top level), as Plate's indent lists keep them, so every item is a block of its own. Inline: a (a link, with
url). Marks: bold, italic, underline, strikethrough, code.

The agent reads a document as Markdown, each block after its id in brackets:

    [b3k9x2q] # Quarterly report
    [b7m2q1z] Sales rose **12%** this quarter.

and writes Markdown without ids: the engine parses it (ael.export.parse) and gives each new block an id.
Standard library only.
"""
from __future__ import annotations

import re
import secrets
from typing import Any, Iterable

from .. import export
from ..export import Block, Run

BLOCK_ID = re.compile(r"b[0-9a-z]{6}")
ID_PREFIX = re.compile(r"^\s*\[(b[0-9a-z]{6})\]\s?", re.M)
HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")
TEXT_BLOCKS = ("p", *HEADINGS, "blockquote")
VOID = ("hr", "img")
TOP_TYPES = (*TEXT_BLOCKS, "code_block", "hr", "img", "table")
MARKS = ("bold", "italic", "underline", "strikethrough", "code")
LIST_STYLES = ("disc", "decimal", "todo")
MAX_BLOCKS = 5000
MAX_INDENT = 8
# Pictures are kept in the document, as data URLs: showing a document never fetches anything from the web.
SAFE_IMAGE = re.compile(r"^data:image/(png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$")


class ModelError(ValueError):
    """A node or a piece of Markdown AEL does not keep."""


def new_id(taken: Iterable[str] = ()) -> str:
    """A block id: b and six letters or digits, not one of `taken`."""
    used = set(taken)
    while True:
        alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
        candidate = "b" + "".join(secrets.choice(alphabet) for _ in range(6))
        if candidate not in used:
            return candidate


# ---------------------------------------------------------------- Markdown into nodes

def _leaves(runs: list[Run]) -> list[dict]:
    """export.Run into Slate children: text leaves with marks, links as `a` elements."""
    out: list[dict] = []
    for r in runs:
        leaf: dict[str, Any] = {"text": r.text}
        if r.bold:
            leaf["bold"] = True
        if r.italic:
            leaf["italic"] = True
        if r.code:
            leaf["code"] = True
        if r.link:
            out.append({"type": "a", "url": r.link, "children": [leaf]})
        else:
            out.append(leaf)
    return out or [{"text": ""}]


def _cell(runs: list[Run], header: bool) -> dict:
    return {"type": "th" if header else "td", "children": [{"type": "p", "children": _leaves(runs)}]}


def blocks_to_nodes(blocks: list[Block], taken: Iterable[str] = ()) -> list[dict]:
    """export.Block into top-level nodes, each with a new id (not one of `taken`)."""
    used = set(taken)
    nodes: list[dict] = []
    for b in blocks:
        if b.kind == "heading":
            node = {"type": HEADINGS[min(max(b.level, 1), 6) - 1], "children": _leaves(b.runs)}
        elif b.kind == "paragraph":
            node = {"type": "p", "children": _leaves(b.runs)}
        elif b.kind == "item":
            style = "todo" if b.check is not None else "decimal" if b.ordered else "disc"
            node = {"type": "p", "listStyleType": style, "indent": min(b.level + 1, MAX_INDENT),
                    "children": _leaves(b.runs)}
            if b.check is not None:
                node["checked"] = bool(b.check)
        elif b.kind == "quote":
            node = {"type": "blockquote", "children": _leaves(b.runs)}
        elif b.kind == "code":
            node = {"type": "code_block", "children": [{"type": "code_line", "children": [{"text": line}]}
                                                      for line in (b.text.split("\n") or [""])]}
        elif b.kind == "rule":
            node = {"type": "hr", "children": [{"text": ""}]}
        elif b.kind == "image":
            node = {"type": "img", "url": b.text, "children": [{"text": ""}]}
            if b.runs:
                node["alt"] = export.plain(b.runs)
        elif b.kind == "table":
            node = {"type": "table", "children": [{"type": "tr", "children": [_cell(c, i == 0) for c in row]}
                                                  for i, row in enumerate(b.rows)]}
        else:
            continue
        node["id"] = new_id(used)
        used.add(node["id"])
        nodes.append(node)
    return nodes


IMAGE_LINE = re.compile(r"^\s*!\[([^\]]*)\]\((\S+?)\)\s*$")


def strip_ids(markdown: str) -> str:
    """Markdown the agent wrote, without block ids it copied from a document's text."""
    return ID_PREFIX.sub("", markdown)


def parse_markdown(markdown: str, taken: Iterable[str] = ()) -> list[dict]:
    """Markdown (as the agent writes it) into new top-level nodes. An image on a line of its own becomes an img
    block when its address is a data URL of an image (pictures from the web are not kept: showing a document
    never fetches anything). Raises ModelError when it holds nothing."""
    if not isinstance(markdown, str):
        raise ModelError("the content is Markdown text")
    text = strip_ids(markdown)
    if len(text) > export.MAX_TEXT:
        raise ModelError(f"the content is longer than {export.MAX_TEXT} characters")
    blocks: list[Block] = []
    chunk: list[str] = []

    def flush() -> None:
        if chunk:
            blocks.extend(export.parse("\n".join(chunk)))
            chunk.clear()

    fenced = False
    for line in text.replace("\r\n", "\n").split("\n"):
        if export.FENCE.match(line):
            fenced = not fenced
        image = None if fenced else IMAGE_LINE.match(line)
        if image and SAFE_IMAGE.match(image.group(2)):
            flush()
            blocks.append(Block("image", export.inline(image.group(1)) if image.group(1) else [], text=image.group(2)))
        else:
            chunk.append(line)
    flush()
    nodes = blocks_to_nodes(blocks, taken)
    if not nodes:
        raise ModelError("the content holds no blocks: write Markdown, such as a paragraph or a heading")
    return nodes


# ---------------------------------------------------------------- nodes into Markdown

def _escape(text: str) -> str:
    return re.sub(r"([\\`*_\[\]])", r"\\\1", text)


def inline_markdown(children: list[dict]) -> str:
    """A block's children as Markdown text."""
    out: list[str] = []
    for c in children or []:
        if "text" in c:
            t = c["text"]
            if not t:
                continue
            if c.get("code"):
                out.append(f"`{t}`")
                continue
            t = _escape(t)
            if c.get("bold") and c.get("italic"):
                t = f"***{t}***"
            elif c.get("bold"):
                t = f"**{t}**"
            elif c.get("italic"):
                t = f"*{t}*"
            if c.get("strikethrough"):
                t = f"~~{t}~~"
            out.append(t)
        elif c.get("type") == "a":
            out.append(f"[{inline_markdown(c.get('children', []))}]({c.get('url', '')})")
        else:
            out.append(inline_markdown(c.get("children", [])))
    return "".join(out)


def plain_text(node: dict) -> str:
    """The text of a node, without marks."""
    if "text" in node:
        return node["text"]
    sep = "\n" if node.get("type") in ("code_block", "table", "tr") else ""
    return sep.join(plain_text(c) for c in node.get("children", []))


def block_markdown(node: dict) -> str:
    """One top-level block as Markdown."""
    t = node.get("type")
    if t in HEADINGS:
        return "#" * (HEADINGS.index(t) + 1) + " " + inline_markdown(node.get("children", []))
    if t == "blockquote":
        return "> " + inline_markdown(node.get("children", []))
    if t == "code_block":
        lines = [plain_text(c) for c in node.get("children", [])]
        return f"```{node.get('lang') or ''}\n" + "\n".join(lines) + "\n```"
    if t == "hr":
        return "---"
    if t == "img":
        alt = node.get("alt") or "image"
        url = node.get("url") or ""
        return f"![{alt}]({'(a picture of ' + str(len(url)) + ' characters)' if url.startswith('data:') else url})"
    if t == "table":
        rows = [[inline_markdown(sum((p.get("children", []) for p in cell.get("children", [])), []))
                 .replace("|", "\\|") for cell in row.get("children", [])] for row in node.get("children", [])]
        if not rows:
            return ""
        width = max(len(r) for r in rows)
        rows = [r + [""] * (width - len(r)) for r in rows]
        lines = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * width]
        lines += ["| " + " | ".join(r) + " |" for r in rows[1:]]
        return "\n".join(lines)
    text = inline_markdown(node.get("children", []))
    style = node.get("listStyleType")
    if style in LIST_STYLES:
        pad = "  " * (max(int(node.get("indent") or 1), 1) - 1)
        if style == "todo":
            return f"{pad}- [{'x' if node.get('checked') else ' '}] {text}"
        return f"{pad}{'1.' if style == 'decimal' else '-'} {text}"
    return text


def to_markdown(nodes: list[dict], ids: bool = True) -> str:
    """The document as Markdown; with ids, each block after its id in brackets (what document.read returns)."""
    parts = []
    for n in nodes:
        md = block_markdown(n)
        parts.append(f"[{n.get('id', '?')}] {md}" if ids else md)
    return "\n\n".join(parts)


# ---------------------------------------------------------------- nodes into export blocks (DOCX, HTML, PDF)

def _runs(children: list[dict], link: str | None = None) -> list[Run]:
    out: list[Run] = []
    for c in children or []:
        if "text" in c:
            if c["text"]:
                out.append(Run(c["text"], bool(c.get("bold")), bool(c.get("italic")), bool(c.get("code")), link))
        elif c.get("type") == "a":
            url = c.get("url") or ""
            out.extend(_runs(c.get("children", []), url if export.SAFE_LINK.match(url) else None))
        else:
            out.extend(_runs(c.get("children", []), link))
    return out


def to_blocks(nodes: list[dict]) -> list[Block]:
    """The document as export blocks, for document.export."""
    blocks: list[Block] = []
    list_id = 0
    in_list = False
    for n in nodes:
        t = n.get("type")
        style = n.get("listStyleType")
        if t == "p" and style in LIST_STYLES:
            if not in_list:
                list_id += 1
            in_list = True
            blocks.append(Block("item", _runs(n.get("children", [])), level=min(max(int(n.get("indent") or 1), 1) - 1, 2),
                                ordered=style == "decimal", check=bool(n.get("checked")) if style == "todo" else None,
                                list_id=list_id))
            continue
        in_list = False
        if t in HEADINGS:
            blocks.append(Block("heading", _runs(n.get("children", [])), level=HEADINGS.index(t) + 1))
        elif t == "blockquote":
            blocks.append(Block("quote", _runs(n.get("children", []))))
        elif t == "code_block":
            blocks.append(Block("code", text="\n".join(plain_text(c) for c in n.get("children", []))))
        elif t == "hr":
            blocks.append(Block("rule"))
        elif t == "img":
            blocks.append(Block("image", [Run(n.get("alt") or "")] if n.get("alt") else [], text=n.get("url") or ""))
        elif t == "table":
            rows = [[_runs(sum((p.get("children", []) for p in cell.get("children", [])), []))
                     for cell in row.get("children", [])] for row in n.get("children", [])]
            if rows:
                width = max(len(r) for r in rows)
                blocks.append(Block("table", rows=[r + [[] for _ in range(width - len(r))] for r in rows]))
        else:
            blocks.append(Block("paragraph", _runs(n.get("children", []))))
    return blocks


# ---------------------------------------------------------------- checks

def check_nodes(nodes: Any) -> list[dict]:
    """Nodes from the editor or a client, checked for what AEL keeps: top-level types, ids, sizes. Raises
    ModelError."""
    if not isinstance(nodes, list) or len(nodes) > MAX_BLOCKS:
        raise ModelError(f"a document is a list of at most {MAX_BLOCKS} blocks")
    seen: set[str] = set()
    for n in nodes:
        if not isinstance(n, dict) or n.get("type") not in TOP_TYPES or not isinstance(n.get("children"), list):
            raise ModelError(f"not a block AEL keeps: {str(n)[:80]}")
        bid = n.get("id")
        if not isinstance(bid, str) or not BLOCK_ID.fullmatch(bid) or bid in seen:
            raise ModelError(f"each block needs an id of its own (b and six letters or digits): {bid!r}")
        seen.add(bid)
        if n["type"] == "img" and not SAFE_IMAGE.match(str(n.get("url") or "")):
            raise ModelError("an image is kept as a data URL of a PNG, JPEG, GIF, WebP or SVG picture")
    return nodes
