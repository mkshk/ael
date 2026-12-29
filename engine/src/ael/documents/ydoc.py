"""A document's shared state: a Yjs document (pycrdt) laid out as the app's editor reads it (decision 0025).

    doc  (XmlFragment, the root)  -> its first child: the XmlText that @slate-yjs/core binds the editor to
    comments  (Map)               -> comment id: {block, text, by, at, resolved}

slate-yjs's encoding: an element is an XmlText whose attributes are the element's properties (type, id, url,
listStyleType, ...) and whose content is its children: text runs with their marks as formatting attributes, and
child elements embedded as XmlText. (The editor usually binds a root XmlText; y-crdt, the Rust Yjs that pycrdt
wraps, has no root XmlText, so the root here is a fragment holding one.) The bytes are Yjs's, so the editor's
updates and these merge either way.
"""
from __future__ import annotations

from typing import Any

from pycrdt import Doc, Map, XmlFragment, XmlText

ROOT = "doc"
COMMENTS = "comments"


def new_doc() -> Doc:
    doc = Doc()
    doc.get(ROOT, type=XmlFragment)
    doc.get(COMMENTS, type=Map)
    return doc


def ensure_layout(doc: Doc) -> XmlText:
    """The editor's XmlText, made if the document has none yet."""
    frag = doc.get(ROOT, type=XmlFragment)
    doc.get(COMMENTS, type=Map)
    if len(frag.children) == 0:
        with doc.transaction(origin="layout"):
            frag.children.append(XmlText())
    return frag.children[0]


def root(doc: Doc) -> XmlText:
    frag = doc.get(ROOT, type=XmlFragment)
    return frag.children[0]


def comments(doc: Doc) -> Map:
    return doc.get(COMMENTS, type=Map)


def _value(v: Any) -> Any:
    """Yjs numbers are doubles: a whole one back to an int."""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


def dump(x: XmlText) -> list[dict]:
    """An XmlText's content as Slate children."""
    out: list[dict] = []
    for part, attrs in x.diff():
        if isinstance(part, str):
            leaf: dict[str, Any] = {"text": part}
            for k, v in (attrs or {}).items():
                if v is not None:
                    leaf[k] = _value(v)
            out.append(leaf)
        elif isinstance(part, XmlText):
            node = {k: _value(v) for k, v in part.attributes}
            node["children"] = dump(part) or [{"text": ""}]
            out.append(node)
    return out


def read_nodes(doc: Doc) -> list[dict]:
    """The document's top-level blocks (Slate elements; stray top-level text is left out)."""
    return [n for n in dump(root(doc)) if "type" in n]


def _fill(x: XmlText, node: dict) -> None:
    for k, v in node.items():
        if k != "children" and v is not None:
            x.attributes[k] = v
    i = 0
    for child in node.get("children") or []:
        i += _put(x, i, child)


def _embed_at(parent: XmlText, index: int) -> XmlText:
    pos = 0
    for part, _ in parent.diff():
        if isinstance(part, str):
            pos += len(part)
            continue
        if pos == index:
            return part
        pos += 1
    raise LookupError(f"no element at {index}")


def _put(parent: XmlText, index: int, node: dict) -> int:
    """Insert one Slate node at index; the length it takes in its parent."""
    if "text" in node:
        if not node["text"]:
            return 0
        marks = {k: v for k, v in node.items() if k != "text" and v is not None}
        parent.insert(index, node["text"], marks or None)
        return len(node["text"])
    parent.insert_embed(index, XmlText())
    _fill(_embed_at(parent, index), node)
    return 1


def blocks(doc: Doc) -> list[tuple[int, XmlText, dict]]:
    """The top-level blocks with their offsets in the root and their attributes."""
    out = []
    pos = 0
    for part, _ in root(doc).diff():
        if isinstance(part, str):
            pos += len(part)
            continue
        out.append((pos, part, {k: _value(v) for k, v in part.attributes}))
        pos += 1
    return out


def insert_nodes(doc: Doc, at: int, nodes: list[dict]) -> None:
    """Insert top-level nodes before the block at offset `at` (the root's length for the end). In the caller's
    transaction."""
    r = root(doc)
    offset = at
    for n in nodes:
        offset += _put(r, offset, n)


def replace_content(x: XmlText, node: dict) -> None:
    """Make an existing block's XmlText hold `node`: its attributes, then its children. Text merges with the
    person's concurrent typing as Yjs merges any edit."""
    for k, _ in list(x.attributes):
        if k not in node and k != "id":
            del x.attributes[k]
    for k, v in node.items():
        if k not in ("children", "id") and v is not None and x.attributes.get(k) != v:
            x.attributes[k] = v
    if len(x):
        del x[0:len(x)]
    i = 0
    for child in node.get("children") or []:
        i += _put(x, i, child)


def delete_at(doc: Doc, offset: int) -> None:
    r = root(doc)
    del r[offset:offset + 1]


def length(doc: Doc) -> int:
    return len(root(doc))
