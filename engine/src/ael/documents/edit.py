"""Block edits of a document, as the document tools make them (decision 0025).

Every edit names blocks by id and is one Yjs transaction, sent live to the editor. A run's edits are recorded
first (Documents.record_run_edit) so that the person can undo them. Who edits is "you" or "run:<id>".
"""
from __future__ import annotations

import difflib
from typing import Any

from . import model, ydoc
from .store import DocumentError, Documents

HEADING_LEVEL = {t: i + 1 for i, t in enumerate(model.HEADINGS)}


def _run(by: str) -> str | None:
    return by[4:] if by.startswith("run:") else None


def _find(doc, block: str) -> tuple[int, Any, dict, int]:
    """(offset, XmlText, attributes, index among the blocks) of a block by id. Raises DocumentError, naming the
    id nearest the one given: a 9B model dropped a letter from an id, read the document, and dropped it again."""
    found = list(ydoc.blocks(doc))
    for i, (pos, x, attrs) in enumerate(found):
        if attrs.get("id") == block:
            return pos, x, attrs, i
    ids = [a["id"] for _, _, a in found if a.get("id")]
    near = difflib.get_close_matches(str(block), ids, n=1, cutoff=0.75)
    hint = " read it again for the ids"
    if near:
        node = next((n for n in ydoc.read_nodes(doc) if n.get("id") == near[0]), {})
        text = " ".join(model.plain_text(node).split())[:60] or f"a {node.get('type', 'block')}"
        hint = f" the nearest id is {near[0]} ({text})"
    if ids:
        hint += f"; the last block is {ids[-1]}, and insert or insert_chart with no block adds at the end"
    raise DocumentError(f"no block {block} in the document:{hint}", "no_block")


def _taken(doc) -> set[str]:
    return {a.get("id") for _, _, a in ydoc.blocks(doc)}


def read(docs: Documents, doc_id: str, start: str | None = None, max_chars: int = 20_000) -> dict:
    """The document as Markdown with block ids, from block `start` on, up to max_chars."""
    meta = docs.meta(doc_id)
    nodes = docs.nodes(doc_id)
    if start is not None:
        ids = [n.get("id") for n in nodes]
        if start not in ids:
            raise DocumentError(f"no block {start} in the document", "no_block")
        nodes = nodes[ids.index(start):]
    parts: list[str] = []
    used = 0
    truncated = False
    next_block = None
    for n in nodes:
        md = f"[{n.get('id')}] {model.block_markdown(n)}"
        if used + len(md) > max_chars and parts:
            truncated, next_block = True, n.get("id")
            break
        parts.append(md)
        used += len(md) + 2
    return {"document": doc_id, "title": meta["title"], "text": "\n\n".join(parts), "blocks": len(nodes),
            "truncated": truncated, "next": next_block}


def outline(docs: Documents, doc_id: str) -> dict:
    meta = docs.meta(doc_id)
    heads = [{"block": n["id"], "level": HEADING_LEVEL[n["type"]], "text": model.plain_text(n)[:300]}
             for n in docs.nodes(doc_id) if n.get("type") in HEADING_LEVEL]
    return {"document": doc_id, "title": meta["title"], "headings": heads}


def find(docs: Documents, doc_id: str, text: str, limit: int = 20) -> dict:
    if not isinstance(text, str) or not text.strip():
        raise DocumentError("say what to find")
    needle = text.strip().lower()
    hits = []
    for n in docs.nodes(doc_id):
        plain = model.plain_text(n)
        if needle in plain.lower():
            hits.append({"block": n["id"], "type": n["type"], "text": plain[:300]})
            if len(hits) >= limit:
                break
    return {"document": doc_id, "matches": hits}


MIN_REPEAT = 20  # characters of text: a shorter block written twice (a rule, "Notes") is no mistake


def _repeats(now: list[dict], nodes: list[dict], own: set[str]) -> list[str]:
    """The blocks, one after another, that `nodes` would write again, when they are all this run's own (a small
    model wrote a list into a new document, then inserted it again); else []. Only text the same, block for
    block: a task may copy what the person wrote."""
    text = lambda n: " ".join(model.block_markdown(n).split())  # noqa: E731
    want = [text(n) for n in nodes]
    if not want or sum(len(model.plain_text(n).strip()) for n in nodes) < MIN_REPEAT:
        return []
    for i in range(len(now) - len(want) + 1):
        window = now[i:i + len(want)]
        if all(n.get("id") in own and text(n) == w for n, w in zip(window, want)):
            return [n["id"] for n in window]
    return []


def insert(docs: Documents, doc_id: str, by: str, markdown: str, after: str | None = None,
           before: str | None = None) -> dict:
    """New blocks from Markdown: after a block, before one, or at the end."""
    if after is not None and before is not None:
        raise DocumentError("give after or before, not both")
    run = _run(by)

    def go(doc) -> list[str]:
        nodes = model.parse_markdown(markdown, _taken(doc))
        if run:
            again = _repeats(ydoc.read_nodes(doc), nodes, docs.run_added(doc_id, run))
            if again:
                raise DocumentError(f"this task already wrote that text, in block{'s' if len(again) > 1 else ''} "
                                    f"{', '.join(again)}: insert only what the document does not have yet",
                                    "repeated")
        if before is not None:
            at = _find(doc, before)[0]
            prev = _prev_id(doc, before)
        elif after is not None:
            at = _find(doc, after)[0] + 1
            prev = after
        else:
            at, prev = ydoc.length(doc), _last_id(doc)
            now = ydoc.read_nodes(doc)
            if len(now) == 1 and now[0].get("type") == "p" and not model.to_markdown(now, ids=False).strip():
                # a new document's empty paragraph is a placeholder: the first text takes its place (undo puts it back)
                if run:
                    docs.record_run_edit(doc_id, run, now[0]["id"], now[0], None, added=False)
                ydoc.delete_at(doc, _find(doc, now[0]["id"])[0])
                at, prev = 0, None
        if run:
            for n in nodes:
                docs.record_run_edit(doc_id, run, n["id"], None, prev, added=True)
        ydoc.insert_nodes(doc, at, nodes)
        return [n["id"] for n in nodes]

    ids = docs.edit(doc_id, by, go)
    return {"document": doc_id, "blocks": ids}


def _prev_id(doc, block: str) -> str | None:
    prev = None
    for _, _, a in ydoc.blocks(doc):
        if a.get("id") == block:
            return prev
        prev = a.get("id")
    return prev


def _last_id(doc) -> str | None:
    found = ydoc.blocks(doc)
    return found[-1][2].get("id") if found else None


def update_block(docs: Documents, doc_id: str, by: str, block: str, markdown: str) -> dict:
    """Replace one block with the Markdown: its first block takes the block's place and id, any more follow it."""
    run = _run(by)

    def go(doc) -> list[str]:
        pos, x, _, _ = _find(doc, block)
        taken = _taken(doc)
        nodes = model.parse_markdown(markdown, taken)
        if run:
            docs.record_run_edit(doc_id, run, block, _node_of(doc, block), _prev_id(doc, block), added=False)
        first = {**nodes[0], "id": block}
        ydoc.replace_content(x, first)
        rest = nodes[1:]
        if run:
            for n in rest:
                docs.record_run_edit(doc_id, run, n["id"], None, block, added=True)
        ydoc.insert_nodes(doc, pos + 1, rest)
        return [block] + [n["id"] for n in rest]

    return {"document": doc_id, "blocks": docs.edit(doc_id, by, go)}


def _node_of(doc, block: str) -> dict:
    for n in ydoc.read_nodes(doc):
        if n.get("id") == block:
            return n
    raise DocumentError(f"no block {block}", "no_block")


def delete_blocks(docs: Documents, doc_id: str, by: str, blocks: list[str]) -> dict:
    if not isinstance(blocks, list) or not blocks or len(blocks) > 500:
        raise DocumentError("name 1 to 500 blocks to delete")
    run = _run(by)

    def go(doc) -> int:
        for bid in dict.fromkeys(blocks):
            pos = _find(doc, bid)[0]
            if run:
                docs.record_run_edit(doc_id, run, bid, _node_of(doc, bid), _prev_id(doc, bid), added=False)
            ydoc.delete_at(doc, pos)
        return len(set(blocks))

    return {"document": doc_id, "deleted": docs.edit(doc_id, by, go)}


def section_of(nodes: list[dict], heading: str) -> tuple[int, int]:
    """(start, end) indexes of the blocks under a heading: up to the next heading of its level or higher."""
    ids = [n.get("id") for n in nodes]
    if heading not in ids:
        raise DocumentError(f"no block {heading} in the document", "no_block")
    i = ids.index(heading)
    level = HEADING_LEVEL.get(nodes[i].get("type"))
    if level is None:
        raise DocumentError(f"block {heading} is not a heading: replace_section takes a heading's id")
    j = i + 1
    while j < len(nodes) and HEADING_LEVEL.get(nodes[j].get("type"), 99) > level:
        j += 1
    return i + 1, j


def replace_section(docs: Documents, doc_id: str, by: str, heading: str, markdown: str) -> dict:
    """Replace what is under a heading (to the next heading of its level or higher) with the Markdown."""
    run = _run(by)

    def go(doc) -> list[str]:
        nodes = ydoc.read_nodes(doc)
        start, end = section_of(nodes, heading)
        old = nodes[start:end]
        new = model.parse_markdown(markdown, _taken(doc)) if markdown and markdown.strip() else []
        for n in old:
            if run:
                docs.record_run_edit(doc_id, run, n["id"], n, _prev_id(doc, n["id"]), added=False)
            ydoc.delete_at(doc, _find(doc, n["id"])[0])
        at = _find(doc, heading)[0] + 1
        prev = heading
        for n in new:
            if run:
                docs.record_run_edit(doc_id, run, n["id"], None, prev, added=True)
            prev = n["id"]
        ydoc.insert_nodes(doc, at, new)
        return [n["id"] for n in new]

    return {"document": doc_id, "blocks": docs.edit(doc_id, by, go)}


def move_blocks(docs: Documents, doc_id: str, by: str, blocks: list[str], after: str | None) -> dict:
    """Move blocks (in their order) after another block, or to the start (after None). They keep their ids."""
    if not isinstance(blocks, list) or not blocks or len(blocks) > 500:
        raise DocumentError("name 1 to 500 blocks to move")
    if after in blocks:
        raise DocumentError("a block cannot move after itself")
    run = _run(by)

    def go(doc) -> list[str]:
        moving = []
        for bid in dict.fromkeys(blocks):
            node = _node_of(doc, bid)
            if run:
                docs.record_run_edit(doc_id, run, bid, node, _prev_id(doc, bid), added=False)
            moving.append(node)
            ydoc.delete_at(doc, _find(doc, bid)[0])
        at = _find(doc, after)[0] + 1 if after is not None else 0
        ydoc.insert_nodes(doc, at, moving)
        return [n["id"] for n in moving]

    return {"document": doc_id, "blocks": docs.edit(doc_id, by, go)}


def comment(docs: Documents, doc_id: str, by: str, block: str, text: str) -> dict:
    if not isinstance(text, str) or not text.strip() or len(text) > 4000:
        raise DocumentError("a comment is text of 1 to 4000 characters")
    from datetime import datetime, timezone

    from .store import new_doc_id
    cid = "c" + new_doc_id()[1:]

    def go(doc) -> str:
        _find(doc, block)
        ydoc.comments(doc)[cid] = {"block": block, "text": text.strip(), "by": by,
                                   "at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "resolved": False}
        return cid

    return {"document": doc_id, "comment": docs.edit(doc_id, by, go)}


def comments(docs: Documents, doc_id: str, include_resolved: bool = False) -> dict:
    live = docs.open(doc_id)
    with live.lock:
        items = [{"comment": k, **{kk: (int(vv) if isinstance(vv, float) and vv.is_integer() else vv)
                                   for kk, vv in dict(v).items()}}
                 for k, v in ydoc.comments(live.doc).items()]
    if not include_resolved:
        items = [c for c in items if not c.get("resolved")]
    return {"document": doc_id, "comments": sorted(items, key=lambda c: c.get("at") or "")}
