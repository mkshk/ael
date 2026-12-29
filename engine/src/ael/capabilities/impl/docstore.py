"""document.* on AEL's document store (decision 0025): create, list, read and edit the person's documents, block by
block, while they watch in the editor. A tool's edit is one Yjs change, made as "run:<id>" and recorded so that the
person can undo the run's edits.

The engine decides what a call may touch (ael.documents.grants): the run's own documents and the ones the person
attached are free; any other one asks the person first, with the change shown (the `<name>_preview` functions);
a delete always asks.
"""
from __future__ import annotations

import os

from ...runtime.errors import CapabilityError

MAX_MARKDOWN = 200_000  # characters one call may write
MAX_READ = 60_000
CREATED_CHARS = 4_000  # of a new document's content, shown back to the task that wrote it
PRESENCE = "AEL task"


def _store(ctx):
    try:
        from ...documents.store import Documents
    except ImportError:
        raise CapabilityError("documents need the optional pycrdt package: pip install 'ael[documents]'",
                              type="MissingDependency", retryable=False) from None
    policy = getattr(ctx, "policy", None)
    base = getattr(policy, "base", None)
    if not base:
        raise CapabilityError("documents live in an AEL profile: run with a policy file (ael serve, or --policy)",
                              type="NoDocumentStore", retryable=False)
    return Documents.at(base)


def _by(ctx) -> str:
    return f"run:{ctx.run_id}"


def _fail(exc) -> CapabilityError:
    code = getattr(exc, "code", "bad_request")
    kind = {"not_found": "NotFound", "no_block": "NoBlock", "too_large": "TooLarge", "full": "StoreFull"}.get(
        code, "InputError")
    hint = " (document.list finds documents by title)" if code == "not_found" else ""
    return CapabilityError(f"{exc}{hint}", type=kind, retryable=False)


def _call(fn, *a, **k):
    from ...documents.model import ModelError
    from ...documents.store import DocumentError

    try:
        return fn(*a, **k)
    except (DocumentError, ModelError) as exc:
        raise _fail(exc) from None


def _markdown(args: dict, key: str = "markdown", required: bool = True) -> str:
    text = args.get(key)
    if text is None and not required:
        return ""
    if not isinstance(text, str) or (required and not text.strip()):
        raise CapabilityError(f"{key}: give the content as Markdown", type="InputError", retryable=False)
    if len(text) > MAX_MARKDOWN:
        raise CapabilityError(f"{key} is longer than {MAX_MARKDOWN} characters: write it in parts",
                              type="InputError", retryable=False)
    return text


def _present(docs, doc_id: str, ctx, blocks) -> None:
    """Show the person where the task is writing: its last block."""
    if blocks:
        try:
            docs.set_presence(doc_id, ctx.run_id, blocks[-1], PRESENCE)
        except Exception:  # noqa: BLE001 (presence is a courtesy)
            pass


def _ref(docs, doc_id: str) -> dict:
    meta = docs.meta(doc_id)
    return {"document": doc_id, "title": meta["title"], "blocks": len(docs.nodes(doc_id))}


# ---------------------------------------------------------------- the list

def create(args: dict, ctx) -> dict:
    docs = _store(ctx)
    text = _markdown(args, required=False)
    meta = _call(docs.create, args.get("title") or "", _by(ctx), markdown=text or None)
    ctx.log("created a document", document=meta["id"], title=meta["title"])
    nodes = docs.nodes(meta["id"])
    _present(docs, meta["id"], ctx, [n["id"] for n in nodes])
    out = {"document": meta["id"], "title": meta["title"], "blocks": len(nodes)}
    if text:  # what it wrote, with the block ids: told only the id, a small model wrote its list again
        from ...documents import edit

        shown = edit.read(docs, meta["id"], None, CREATED_CHARS)
        out["text"] = shown["text"] + (" …" if shown["truncated"] else "")
    return out


def list_documents(args: dict, ctx) -> list[dict]:
    docs = _store(ctx)
    limit = args.get("limit") or 50
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 200:
        raise CapabilityError("limit is a whole number from 1 to 200", type="InputError", retryable=False)
    out = []
    for m in _call(docs.list, args.get("query"), limit):
        by = m["created_by"]
        out.append({"document": m["id"], "title": m["title"], "updated": m["updated"],
                    "created_by": "this task" if by == _by(ctx) else "you" if by == "you" else "another task"})
    return out


def rename(args: dict, ctx) -> dict:
    docs = _store(ctx)
    meta = _call(docs.rename, args["document"], args.get("title") or "")
    return _ref(docs, meta["id"])


def delete(args: dict, ctx) -> dict:
    docs = _store(ctx)
    meta = _call(docs.meta, args["document"])
    _call(docs.delete, meta["id"])
    ctx.log("deleted a document", document=meta["id"], title=meta["title"])
    return {"document": meta["id"], "title": meta["title"], "deleted": True}


def delete_preview(args: dict, ctx) -> dict:
    docs = _store(ctx)
    meta = _call(docs.meta, args["document"])
    nodes = docs.nodes(meta["id"])
    from ...documents import model

    return {"kind": "document", "document": meta["id"], "title": meta["title"], "action": "delete",
            "blocks": len(nodes), "start": model.to_markdown(nodes[:8], ids=False)[:2000]}


# ---------------------------------------------------------------- reading

def read(args: dict, ctx) -> dict:
    from ...documents import edit

    docs = _store(ctx)
    limit = args.get("max_chars") or 20_000
    if isinstance(limit, bool) or not isinstance(limit, int) or not 500 <= limit <= MAX_READ:
        raise CapabilityError(f"max_chars is from 500 to {MAX_READ}", type="InputError", retryable=False)
    return _call(edit.read, docs, args["document"], args.get("start"), limit)


def outline(args: dict, ctx) -> dict:
    from ...documents import edit

    return _call(edit.outline, _store(ctx), args["document"])


def find(args: dict, ctx) -> dict:
    from ...documents import edit

    return _call(edit.find, _store(ctx), args["document"], args.get("text") or "", min(int(args.get("limit") or 20), 100))


def comments(args: dict, ctx) -> dict:
    from ...documents import edit

    return _call(edit.comments, _store(ctx), args["document"], bool(args.get("include_resolved")))


# ---------------------------------------------------------------- editing

def _edit(name: str, args: dict, ctx, docs=None) -> dict:
    from ...documents import edit

    docs = docs or _store(ctx)
    doc_id, by = args["document"], _by(ctx)
    if name == "insert":
        out = _call(edit.insert, docs, doc_id, by, _markdown(args), args.get("after_block"), args.get("before_block"))
    elif name == "update_block":
        out = _call(edit.update_block, docs, doc_id, by, args["block"], _markdown(args))
    elif name == "delete_blocks":
        out = _call(edit.delete_blocks, docs, doc_id, by, args.get("blocks"))
    elif name == "replace_section":
        out = _call(edit.replace_section, docs, doc_id, by, args["heading"], _markdown(args, required=False))
    elif name == "move_blocks":
        out = _call(edit.move_blocks, docs, doc_id, by, args.get("blocks"), args.get("after_block"))
    elif name == "comment":
        out = _call(edit.comment, docs, doc_id, by, args["block"], args.get("text") or "")
    elif name == "insert_chart":
        out = _chart(docs, doc_id, by, args)
    else:  # pragma: no cover
        raise AssertionError(name)
    return out


def _done(name: str, args: dict, ctx) -> dict:
    docs = _store(ctx)
    out = _edit(name, args, ctx, docs)
    if isinstance(out.get("blocks"), list):
        _present(docs, out["document"], ctx, out["blocks"])
    elif out.get("comment"):
        _present(docs, out["document"], ctx, [args["block"]])
    return out


def insert(args: dict, ctx) -> dict:
    return _done("insert", args, ctx)


def update_block(args: dict, ctx) -> dict:
    return _done("update_block", args, ctx)


def delete_blocks(args: dict, ctx) -> dict:
    return _done("delete_blocks", args, ctx)


def replace_section(args: dict, ctx) -> dict:
    return _done("replace_section", args, ctx)


def move_blocks(args: dict, ctx) -> dict:
    return _done("move_blocks", args, ctx)


def comment(args: dict, ctx) -> dict:
    return _done("comment", args, ctx)


def insert_chart(args: dict, ctx) -> dict:
    return _done("insert_chart", args, ctx)


def _chart(docs, doc_id: str, by: str, args: dict) -> dict:
    from ... import charts
    from ...documents import edit

    spec = {k: args.get(k) for k in ("kind", "title", "labels", "series", "y_label")}
    try:
        svg = charts.render(spec)
        alt = charts.describe(spec)
    except charts.ChartError as exc:
        raise CapabilityError(f"the chart: {exc}", type="InputError", retryable=False) from None
    alt = alt.replace("[", "(").replace("]", ")")
    return _call(edit.insert, docs, doc_id, by, f"![{alt}]({charts.data_url(svg)})", args.get("after_block"),
                 args.get("before_block"))


# ---------------------------------------------------------------- previews: the change, as the person approves it

class _Trial:
    """A copy of one document to make an edit on, for its preview: nothing is kept, recorded or sent."""

    def __init__(self, docs, doc_id: str):
        from ...documents import ydoc

        self.docs, self.ydoc = docs, ydoc
        self.doc = ydoc.new_doc()
        self.doc.apply_update(docs.state(doc_id))
        ydoc.ensure_layout(self.doc)

    def meta(self, doc_id: str) -> dict:
        return self.docs.meta(doc_id)

    def nodes(self, doc_id: str) -> list[dict]:
        return self.ydoc.read_nodes(self.doc)

    def edit(self, doc_id: str, by: str, fn):
        with self.doc.transaction(origin=by):
            return fn(self.doc)

    def record_run_edit(self, *args, **kwargs) -> None:
        pass

    def run_added(self, doc_id: str, run_id: str) -> set[str]:
        return self.docs.run_added(doc_id, run_id)

    def set_presence(self, *args, **kwargs) -> None:
        pass


MAX_PREVIEW_CHANGES = 20
MAX_PREVIEW_CHARS = 1500


def _picture_free(md: str) -> str:
    return md if len(md) <= MAX_PREVIEW_CHARS else md[:MAX_PREVIEW_CHARS] + " …"


def _preview(name: str, args: dict, ctx) -> dict:
    """What the edit would change, block by block: each block's Markdown before and after (None: added or
    removed)."""
    from ...documents import model

    docs = _store(ctx)
    meta = _call(docs.meta, args["document"])
    before = {n["id"]: n for n in docs.nodes(meta["id"])}
    order_before = list(before)
    trial = _Trial(docs, meta["id"])
    _edit(name, args, ctx, trial)
    after_nodes = trial.nodes(meta["id"])
    after = {n["id"]: n for n in after_nodes}
    changes = []
    for n in after_nodes:
        old = before.get(n["id"])
        if old is None or old != n:
            changes.append({"block": n["id"], "before": None if old is None else _picture_free(model.block_markdown(old)),
                            "after": _picture_free(model.block_markdown(n))})
    for bid in order_before:
        if bid not in after:
            changes.append({"block": bid, "before": _picture_free(model.block_markdown(before[bid])), "after": None})
    moved = [bid for bid in order_before if bid in after] != [n["id"] for n in after_nodes if n["id"] in before]
    out = {"kind": "document", "document": meta["id"], "title": meta["title"], "action": name,
           "changes": changes[:MAX_PREVIEW_CHANGES], "total": len(changes)}
    if moved and name == "move_blocks":
        out["moved"] = list(dict.fromkeys(args.get("blocks") or []))[:MAX_PREVIEW_CHANGES]
    if name == "comment":
        out["comment"] = {"block": args.get("block"), "text": str(args.get("text") or "")[:MAX_PREVIEW_CHARS]}
    return out


def insert_preview(args: dict, ctx) -> dict:
    return _preview("insert", args, ctx)


def update_block_preview(args: dict, ctx) -> dict:
    return _preview("update_block", args, ctx)


def delete_blocks_preview(args: dict, ctx) -> dict:
    return _preview("delete_blocks", args, ctx)


def replace_section_preview(args: dict, ctx) -> dict:
    return _preview("replace_section", args, ctx)


def move_blocks_preview(args: dict, ctx) -> dict:
    return _preview("move_blocks", args, ctx)


def comment_preview(args: dict, ctx) -> dict:
    return _preview("comment", args, ctx)


def insert_chart_preview(args: dict, ctx) -> dict:
    return _preview("insert_chart", args, ctx)


def rename_preview(args: dict, ctx) -> dict:
    docs = _store(ctx)
    meta = _call(docs.meta, args["document"])
    return {"kind": "document", "document": meta["id"], "title": meta["title"], "action": "rename",
            "rename": {"before": meta["title"], "after": " ".join(str(args.get("title") or "").split())[:200]}}


# ---------------------------------------------------------------- files in

IMPORT_FORMATS = ("md", "markdown", "txt", "html", "htm", "docx", "pdf")


def read_file(path: str, shown: str, ctx, max_pages: int = 200) -> tuple[list[dict], str]:
    """A Markdown, text, HTML, Word or PDF file as document nodes, and a title for it (its first heading, else its
    file name). `ctx` gives limits and log, as a call's context does. Raises CapabilityError."""
    from ...documents import convert, model
    from . import document as files

    if not os.path.isfile(path):
        raise CapabilityError(f"file not found: {shown}", type="NotFound", retryable=False)
    size = os.path.getsize(path)
    limit = ctx.limits.get("max_file_bytes", 10 * 1024 * 1024)
    if size > limit:
        raise CapabilityError(f"{shown} is {size} bytes, over the limit of {limit}", type="TooLarge", retryable=False)
    ext = os.path.splitext(path)[1].lower().lstrip(".")
    if ext not in IMPORT_FORMATS:
        raise CapabilityError(f"document.import reads {', '.join(IMPORT_FORMATS)} files, not .{ext or 'no extension'}"
                              " (document.extract_text reads more kinds as text)", type="UnsupportedFormat",
                              retryable=False)
    if ext in ("md", "markdown", "txt"):
        with open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        nodes = _call(model.parse_markdown, text) if ext != "txt" else model.blocks_to_nodes(convert.text_blocks(text))
    else:
        if ext in ("html", "htm"):
            with open(path, encoding="utf-8", errors="replace") as fh:
                blocks = convert.html_blocks(fh.read())
        elif ext == "docx":
            pkg = files._Package(path, shown)
            try:
                blocks = convert.docx_blocks(pkg)
            finally:
                pkg.close()
        else:
            blocks = convert.text_blocks(files._pdf(path, shown, max_pages, ctx)["content"])
        nodes = model.blocks_to_nodes(blocks)
    if not nodes:
        raise CapabilityError(f"{shown} holds no text to import", type="EmptyDocument", retryable=False)
    if len(nodes) > model.MAX_BLOCKS:
        raise CapabilityError(f"{shown} has more than {model.MAX_BLOCKS} blocks", type="TooLarge", retryable=False)
    return nodes, (_title(nodes) or os.path.splitext(os.path.basename(path))[0] or "Imported")[:200]


def import_file(args: dict, ctx) -> dict:
    """document.import: a Markdown, text, HTML, Word or PDF file into a new document of the run's."""
    shown = args["path"]
    nodes, title = read_file(ctx.resolve(shown), shown, ctx, int(args.get("max_pages") or 200))
    docs = _store(ctx)
    meta = _call(docs.create, (args.get("title") or title)[:200], _by(ctx), nodes=nodes)
    ctx.log("imported a document", document=meta["id"], path=str(shown), blocks=len(nodes))
    return {"document": meta["id"], "title": meta["title"], "blocks": len(nodes)}


# ---------------------------------------------------------------- files out

def export_bytes(docs, doc_id: str, fmt: str, title: str | None = None, page_size: str | None = None) -> tuple[bytes, str]:
    """One of AEL's documents as a file's bytes (html, docx, md or pdf), and its title. PDF and the pictures of
    charts in Word need the desktop app (ael.desktop). Raises CapabilityError."""
    from ... import desktop
    from ... import export as exporting
    from ...documents import model

    meta = _call(docs.meta, doc_id)
    nodes = docs.nodes(meta["id"])
    title = (title or "").strip() or meta["title"]
    blocks = model.to_blocks(nodes)
    hub = desktop.app_desktop()
    if fmt == "md":
        return model.to_markdown(nodes, ids=False).encode("utf-8"), title
    if fmt == "html":
        return exporting.to_html(blocks, title).encode("utf-8"), title
    if fmt == "docx":
        return exporting.to_docx(blocks, title, pictures=hub.png if hub is not None else None), title
    if fmt != "pdf":
        raise CapabilityError(f"format must be one of {', '.join(exporting.FORMATS)}", type="InputError",
                              retryable=False)
    if hub is None:
        raise CapabilityError("PDF export needs the AEL desktop app, which prints it; export html or docx instead",
                              type="DesktopUnavailable", retryable=False)
    page = page_size or "A4"
    if page not in desktop.PAGE_SIZES:
        raise CapabilityError(f"page_size must be one of {', '.join(desktop.PAGE_SIZES)}", type="InputError",
                              retryable=False)
    return hub.pdf(exporting.to_html(blocks, title), page), title


def _title(nodes: list[dict]) -> str | None:
    from ...documents import model

    for n in nodes[:20]:
        if n.get("type") in model.HEADINGS:
            text = " ".join(model.plain_text(n).split())
            if text:
                return text[:200]
    return None
