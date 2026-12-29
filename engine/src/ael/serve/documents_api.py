"""`/v1/documents`: AEL's document store for the Documents screen and its editor (decision 0025; ael.documents).

- `GET /v1/documents?query=&limit=&run=`: the documents, newest first; with `run`, the ones that run created or
  changed (the Tasks screen's run card links to them).
- `POST /v1/documents` `{title, markdown?}`: a new document of the person's.
- `GET /v1/documents/{id}`: its details, with its text as Markdown.
- `PATCH /v1/documents/{id}` `{title}`: rename it.
- `DELETE /v1/documents/{id}`: delete it (the user-presence token: only the person deletes from the app).
- `POST /v1/documents/import` `{path, title?}`: a Markdown, text, HTML, Word or PDF file the person picked, as a new
  document of theirs.
- `POST /v1/documents/{id}/export` `{format, page_size?}`: the document as an html, docx, md or pdf file,
  `{format, title, data}` with the bytes in base64; the app saves it where the person chose.
- `GET /v1/documents/{id}/history`: the runs that changed it. `POST /v1/documents/{id}/undo` `{run}`: put back
  what a run changed (the user-presence token).
- `GET /v1/documents/{id}/live`: a server-sent event stream for the editor: `state` (the whole Yjs document, base64,
  and where tasks are writing), then `update` (a Yjs update, base64, and who made it), `presence`, `meta` (a new
  title) and `deleted`. `POST /v1/documents/{id}/live` `{update}`: the person's edit, a Yjs update in base64.

Every endpoint needs the app token: documents are the person's, and the editor server's token cannot reach them.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import os

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .runs import ServeError

MAX_UPDATE = 16 * 1024 * 1024  # bytes of one edit from the editor (a pasted picture fits)
KEEPALIVE_S = 15.0


class _Call:
    """What document import needs from a call's context, for the person's own import."""

    def __init__(self, limits: dict):
        self.limits = limits

    def log(self, message: str, **data) -> None:
        pass


def documents_routes(profile, policy_of) -> list[Route]:
    from ..capabilities.impl import docstore
    from ..runtime.errors import CapabilityError
    from .app import body, field, require, sse, stream

    def store():
        try:
            from ..documents.store import Documents
        except ImportError:
            raise ServeError(501, "no_documents", "documents need the optional pycrdt package") from None
        return Documents.at(profile.root)

    def failed(exc) -> ServeError:
        from ..documents.model import ModelError

        if isinstance(exc, ModelError):
            return ServeError(422, "bad_document", str(exc))
        code = getattr(exc, "code", "bad_request")
        status = {"not_found": 404, "too_large": 413, "full": 409}.get(code, 422)
        return ServeError(status, code, str(exc))

    async def call(fn, *args, **kwargs):
        from ..documents.model import ModelError
        from ..documents.store import DocumentError

        try:
            return await asyncio.to_thread(fn, *args, **kwargs)
        except (DocumentError, ModelError) as exc:
            raise failed(exc) from None
        except CapabilityError as exc:
            status = {"NotFound": 404, "TooLarge": 413, "DesktopUnavailable": 409}.get(exc.type, 422)
            raise ServeError(status, exc.type, exc.message) from None

    def doc_id(request: Request) -> str:
        from ..documents.store import DOC_ID

        value = request.path_params["doc_id"]
        if not DOC_ID.fullmatch(value):
            raise ServeError(404, "not_found", f"no document {value[:40]!r}")
        return value

    async def list_documents(request: Request):
        require(request, app_only=True)
        query = request.query_params.get("query") or None
        run = request.query_params.get("run") or None
        try:
            limit = int(request.query_params.get("limit", "100"))
        except ValueError:
            raise ServeError(400, "bad_query", "limit must be a whole number") from None
        if not 1 <= limit <= 500:
            raise ServeError(400, "bad_query", "limit must be between 1 and 500")
        docs = store()
        return JSONResponse({"documents": await call(docs.list, query, limit, run)})

    async def create(request: Request):
        require(request, app_only=True)
        data = await body(request, {"title", "markdown"}, {"title"})
        docs = store()
        meta = await call(docs.create, field(data, "title", str), "you", markdown=field(data, "markdown", str))
        return JSONResponse({"document": meta}, status_code=201)

    async def get(request: Request):
        require(request, app_only=True)
        docs, ident = store(), doc_id(request)
        meta = await call(docs.meta, ident)

        def text() -> tuple[str, int]:
            from ..documents import model

            nodes = docs.nodes(ident)
            return model.to_markdown(nodes, ids=False), len(nodes)

        markdown, blocks = await call(text)
        return JSONResponse({"document": meta, "markdown": markdown, "blocks": blocks})

    async def rename(request: Request):
        require(request, app_only=True)
        data = await body(request, {"title"}, {"title"})
        docs = store()
        return JSONResponse({"document": await call(docs.rename, doc_id(request), field(data, "title", str))})

    async def delete(request: Request):
        require(request, presence=True)
        docs, ident = store(), doc_id(request)
        await call(docs.delete, ident)
        return JSONResponse({"deleted": ident})

    async def import_file(request: Request):
        require(request, app_only=True)
        data = await body(request, {"path", "title"}, {"path"})
        path = field(data, "path", str)
        if not path or not os.path.isabs(path):
            raise ServeError(400, "bad_field", "path is the absolute path of the file the person picked")
        policy = policy_of()
        limits = {"max_file_bytes": getattr(policy, "max_file_bytes", 10 * 1024 * 1024)}
        nodes, title = await call(docstore.read_file, path, os.path.basename(path), _Call(limits))
        docs = store()
        meta = await call(docs.create, (field(data, "title", str) or title)[:200], "you", nodes=nodes)
        return JSONResponse({"document": meta}, status_code=201)

    async def export(request: Request):
        require(request, app_only=True)
        data = await body(request, {"format", "page_size"}, {"format"})
        fmt = field(data, "format", str)
        if fmt not in ("html", "docx", "md", "pdf"):
            raise ServeError(400, "bad_field", "format must be html, docx, md or pdf")
        docs = store()
        raw, title = await call(docstore.export_bytes, docs, doc_id(request), fmt, None, field(data, "page_size", str))
        return JSONResponse({"format": fmt, "title": title, "data": base64.b64encode(raw).decode("ascii")})

    async def history(request: Request):
        require(request, app_only=True)
        docs = store()
        return JSONResponse({"runs": await call(docs.history, doc_id(request))})

    async def undo(request: Request):
        require(request, presence=True)
        data = await body(request, {"run"}, {"run"})
        docs = store()
        return JSONResponse({"undone": await call(docs.undo_run, doc_id(request), field(data, "run", str))})

    async def post_update(request: Request):
        require(request, app_only=True)
        data = await body(request, {"update"}, {"update"})
        text = field(data, "update", str)
        if len(text) > MAX_UPDATE * 4 // 3 + 4:
            raise ServeError(413, "too_large", "the edit is too large")
        try:
            update = base64.b64decode(text, validate=True)
        except (binascii.Error, ValueError):
            raise ServeError(400, "bad_field", "update is a Yjs update in base64") from None
        docs, ident = store(), doc_id(request)
        try:
            await call(docs.apply_update, ident, update, "you")
        except ServeError:
            raise
        except Exception as exc:  # noqa: BLE001 (pycrdt refuses a malformed update)
            raise ServeError(400, "bad_update", f"not a Yjs update: {str(exc)[:200]}") from None
        return JSONResponse({"ok": True})

    async def live(request: Request):
        require(request, app_only=True)
        docs, ident = store(), doc_id(request)
        await call(docs.meta, ident)
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def on_update(_doc: str, update: bytes, by: str) -> None:
            loop.call_soon_threadsafe(queue.put_nowait, ("update", {"update": base64.b64encode(update).decode(),
                                                                    "by": by}))

        def on_change(changed: str, what: str) -> None:
            if changed == ident:
                loop.call_soon_threadsafe(queue.put_nowait, (what, None))

        def presence() -> list[dict]:
            live_doc = docs.open(ident)
            with live_doc.lock:
                return [{"run": run, **p} for run, p in live_doc.presence.items()]

        def first() -> dict:
            live_doc = docs.open(ident)
            with live_doc.lock:  # the state and the subscription at once: no update falls between them
                state = live_doc.doc.get_update()
                live_doc.subscribers.append(on_update)
            return {"state": base64.b64encode(state).decode(), "presence": presence(), "document": docs.meta(ident)}

        docs.listeners.append(on_change)
        start = await call(first)

        async def events():
            try:
                yield sse(start, event="state")
                while True:
                    try:
                        kind, payload = await asyncio.wait_for(queue.get(), KEEPALIVE_S)
                    except asyncio.TimeoutError:
                        yield ": keep-alive\n\n"
                        continue
                    if kind == "update":
                        yield sse(payload, event="update")
                    elif kind == "presence":
                        yield sse({"presence": await asyncio.to_thread(presence)}, event="presence")
                    elif kind == "renamed":
                        yield sse({"document": await asyncio.to_thread(docs.meta, ident)}, event="meta")
                    elif kind == "deleted":
                        yield sse({"document": ident}, event="deleted")
                        return
            finally:
                if on_change in docs.listeners:
                    docs.listeners.remove(on_change)
                live_doc = docs.live.get(ident)
                if live_doc is not None:
                    with live_doc.lock:
                        if on_update in live_doc.subscribers:
                            live_doc.subscribers.remove(on_update)

        return stream(events())

    return [
        Route("/v1/documents", list_documents, methods=["GET"]),
        Route("/v1/documents", create, methods=["POST"]),
        Route("/v1/documents/import", import_file, methods=["POST"]),
        Route("/v1/documents/{doc_id}", get, methods=["GET"]),
        Route("/v1/documents/{doc_id}", rename, methods=["PATCH"]),
        Route("/v1/documents/{doc_id}", delete, methods=["DELETE"]),
        Route("/v1/documents/{doc_id}/export", export, methods=["POST"]),
        Route("/v1/documents/{doc_id}/history", history, methods=["GET"]),
        Route("/v1/documents/{doc_id}/undo", undo, methods=["POST"]),
        Route("/v1/documents/{doc_id}/live", live, methods=["GET"]),
        Route("/v1/documents/{doc_id}/live", post_update, methods=["POST"]),
    ]
